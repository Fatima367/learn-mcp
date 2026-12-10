// src/order-import-core.ts
//
// The rules for a bulk order import, with no Cloudflare-specific code so the
// database tests can run it against a real Postgres. Everything here runs inside
// forTenant (src/db.ts): the company is set for each transaction and row-level
// security applies to every query.
//
// One CSV line = one order with one product line. Columns:
//   order_number, customer_email, order_date (optional), product_name, quantity

import { forTenant, dbErrorFields, type TenantScope } from "./db";
import { createOrderInput, placeOrder, type Issue } from "./order-create";

export const CSV_HEADER = ["order_number", "customer_email", "order_date", "product_name", "quantity"] as const;
export const IMPORT_LIMITS = { maxChars: 200_000, maxRows: 500, batchSize: 50 } as const;
// Every role may import, because create_order is open to members. The check is
// kept so that a removed member, or a role added later, is refused.
export const IMPORT_ROLES = ["owner", "admin", "member"] as const;

/**
 * The authority check a queued import must pass when it runs, not when it was
 * queued. Membership is read fresh from the database just before this is
 * called, so a starter who was removed or demoted while the message waited is
 * refused and the import is finished instead of hanging.
 *
 * Returns the reason to record on the import, or null when the person may
 * import. Exported so the rule can be tested without a live database.
 */
export function importRefusal(member: { role: string } | null): string | null {
  if (member === null) {
    return "The user who started this import is no longer a member of the company. Nothing was imported.";
  }
  if (!(IMPORT_ROLES as readonly string[]).includes(member.role)) {
    return `The role "${member.role}" may not import orders. Nothing was imported.`;
  }
  return null;
}

export type ParsedCsv = { ok: true; rows: string[][] } | { ok: false; message: string };

/** Splits CSV text into records, honouring double quotes ("a, b" is one cell). */
function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { record.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record.push(cell); records.push(record); record = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || record.length > 0) { record.push(cell); records.push(record); }
  return records.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

/** Checks the header and size limits, and returns the data rows. Nothing is saved here. */
export function parseCsv(text: string): ParsedCsv {
  if (text.length > IMPORT_LIMITS.maxChars) {
    return { ok: false, message: `This file is ${text.length} characters. The limit is ${IMPORT_LIMITS.maxChars}. Split it into several imports.` };
  }
  const records = parseRecords(text);
  if (records.length === 0) return { ok: false, message: "The CSV is empty. Send the header line and at least one row." };
  const header = records[0].map((h) => h.trim());
  if (header.join(",") !== CSV_HEADER.join(",")) {
    return { ok: false, message: `The header must be exactly: ${CSV_HEADER.join(",")}. Found: ${header.join(",")}.` };
  }
  const rows = records.slice(1);
  if (rows.length === 0) return { ok: false, message: "The CSV has a header but no rows." };
  if (rows.length > IMPORT_LIMITS.maxRows) {
    return { ok: false, message: `This file has ${rows.length} rows. The limit is ${IMPORT_LIMITS.maxRows} per import. Split it into several imports.` };
  }
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].length !== CSV_HEADER.length) {
      return { ok: false, message: `Row ${i + 1} has ${rows[i].length} columns, but each row needs ${CSV_HEADER.length}. Nothing was imported.` };
    }
  }
  return { ok: true, rows };
}

/** Validates one row with the same rules as create_order. Returns the order input or the reason it is wrong. */
export function rowToOrderInput(cells: string[]): { ok: true; input: unknown } | { ok: false; reason: string } {
  const [orderNumber, customerEmail, orderDate, productName, quantity] = cells.map((c) => c.trim());
  const parsed = createOrderInput.safeParse({
    orderNumber,
    customerEmail,
    orderDate: orderDate === "" ? undefined : orderDate,
    items: [{ productName, quantity: Number(quantity) }],
  });
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 380) };
  }
  return { ok: true, input: parsed.data };
}

export type RowOutcome = "ok" | "failed" | "skipped";

/** Errors that a retry can fix (connection, serialisation, shutdown). Everything else is a fact about the row. */
export function isTransientError(err: unknown): boolean {
  const code = dbErrorFields(err).code;
  if (code === undefined) return true; // unknown: retry; the dead-letter queue catches it after the last try
  return code.startsWith("08") || code === "40001" || code === "40P01" || code === "57P01" || code === "57014" || code === "53300";
}

async function recordRow(
  scope: TenantScope,
  orgId: string,
  importId: string,
  rowNo: number,
  status: "ok" | "failed",
  reason: string | null,
  orderNumber: string | null,
): Promise<void> {
  await forTenant(scope, (db) =>
    db.query(
      `insert into sales.order_import_rows (org_id, import_id, row_no, status, reason, order_number)
       values ($1, $2, $3, $4, $5, $6) on conflict (org_id, import_id, row_no) do nothing`,
      [orgId, importId, rowNo, status, reason, orderNumber],
    ),
  );
}

/** Reads the import's status in this company. null means it does not exist here. */
export async function importStatus(scope: TenantScope, orgId: string, importId: string): Promise<string | null> {
  return forTenant(scope, async (db) => {
    const r = await db.query("select status from sales.order_imports where org_id = $1 and id = $2", [orgId, importId]);
    return r.rows.length === 0 ? null : String(r.rows[0].status);
  });
}

export async function markRefused(scope: TenantScope, orgId: string, importId: string, reason: string): Promise<void> {
  await forTenant(scope, (db) =>
    db.query(
      "update sales.order_imports set status = 'refused', refusal_reason = $3 where org_id = $1 and id = $2 and status = 'queued'",
      [orgId, importId, reason.slice(0, 380)],
    ),
  );
}

/**
 * Handles one CSV line. Idempotent: if the line is already recorded, nothing
 * happens and the result is "skipped". The order and its row record are saved in
 * ONE transaction, so a line is never half done. Permanent errors become a
 * "failed" row with a reason; transient errors are thrown so the caller retries.
 */
export async function processRow(
  scope: TenantScope,
  orgId: string,
  importId: string,
  rowNo: number,
  cells: string[],
  today: string,
): Promise<RowOutcome> {
  const checked = rowToOrderInput(cells);
  if (!checked.ok) {
    await recordRow(scope, orgId, importId, rowNo, "failed", checked.reason, null);
    return "failed";
  }
  const input = checked.input as Parameters<typeof placeOrder>[2];
  try {
    return await forTenant(scope, async (db) => {
      const seen = await db.query(
        "select 1 from sales.order_import_rows where org_id = $1 and import_id = $2 and row_no = $3",
        [orgId, importId, rowNo],
      );
      if (seen.rows.length > 0) return "skipped" as const;
      const result = await placeOrder(db, orgId, input, today);
      if (result.ok) {
        await db.query(
          `insert into sales.order_import_rows (org_id, import_id, row_no, status, reason, order_number)
           values ($1, $2, $3, 'ok', null, $4)`,
          [orgId, importId, rowNo, result.order.orderNumber],
        );
        return "ok" as const;
      }
      const reason = result.issues.map((i: Issue) => `${i.field}: ${i.problem}`).join("; ").slice(0, 380);
      await db.query(
        `insert into sales.order_import_rows (org_id, import_id, row_no, status, reason, order_number)
         values ($1, $2, $3, 'failed', $4, null)`,
        [orgId, importId, rowNo, reason],
      );
      return "failed" as const;
    });
  } catch (err) {
    const code = dbErrorFields(err).code;
    if (code === "23505") {
      // The order number is already used by another order in this company. The transaction rolled back, so record the row now.
      await recordRow(scope, orgId, importId, rowNo, "failed", `The order number "${checked.input && (checked.input as { orderNumber: string }).orderNumber}" is already used in this company.`, null);
      return "failed";
    }
    if (isTransientError(err)) throw err;
    await recordRow(scope, orgId, importId, rowNo, "failed", "The row could not be saved. It was not imported.", null);
    return "failed";
  }
}
