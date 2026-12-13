// src/imports-core.ts: the stock-count CSV import (step 21 extra).
//
// A manager uploads a count: one row per product and location, with the counted quantity.
// Each row becomes a "count" movement for the difference from what the system shows.
// Rules:
//   - a cell starting with = + - @ (or a tab or carriage return) is refused: a spreadsheet
//     would run it as a formula (CSV formula injection), so the row fails and says why;
//   - each row has an idempotency key from its SKU, location and count date, so a file
//     sent twice changes stock once;
//   - at most MAX_DIRECT_ROWS rows in one call. Larger files need the queued job (not built
//     in this version; see NOTES.md, known limits).

import { DomainError, getProduct, type Queryable } from "./stock-core";

export const MAX_DIRECT_ROWS = 200;
const MAX_ROW_BYTES = 500;
const FORMULA_START = /^[=+\-@\t\r]/;

/** Parses CSV with double-quoted fields and "" escapes. Returns the header and the data rows. */
export function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((x) => x.length)) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.length)) rows.push(row);
  const [header = [], ...data] = rows;
  return { header: header.map((h) => h.trim().toLowerCase()), rows: data };
}

export type CountRow = { line: number; sku: string; location: string; counted: number; countDate: string };
export type RowFailure = { line: number; reason: string };

const REQUIRED = ["sku", "location", "counted", "count_date"];

/** Checks one data row. Returns the parsed row, or the reason it fails. */
export function checkCountRow(cells: string[], header: string[], line: number): CountRow | RowFailure {
  const joined = cells.join(",");
  if (joined.length > MAX_ROW_BYTES) return { line, reason: "row is too long" };
  for (const cell of cells) {
    if (FORMULA_START.test(cell.trim())) return { line, reason: "a cell starts with a formula character (= + - @), so the row is refused" };
  }
  const get = (name: string) => (cells[header.indexOf(name)] ?? "").trim();
  const sku = get("sku");
  const location = get("location");
  const countedText = get("counted");
  const countDate = get("count_date");
  if (!sku || !location) return { line, reason: "sku and location are required" };
  if (!/^-?\d+$/.test(countedText) || Number(countedText) < 0) return { line, reason: "counted must be a whole number, zero or more" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(countDate)) return { line, reason: "count_date must be YYYY-MM-DD" };
  return { line, sku, location, counted: Number(countedText), countDate };
}

export function headerProblem(header: string[]): string | null {
  const missing = REQUIRED.filter((r) => !header.includes(r));
  return missing.length ? `The file is missing columns: ${missing.join(", ")}.` : null;
}

export type ImportSummary = {
  total: number; applied: number; alreadyApplied: number; failed: number;
  failures: RowFailure[];
};

/** Applies valid count rows as movements, and records the job. Runs inside the caller's company scope. */
export async function importStockCounts(db: Queryable, orgId: string, rows: string[][], header: string[], actorId: string): Promise<ImportSummary> {
  if (rows.length > MAX_DIRECT_ROWS) {
    throw new DomainError(`This file has ${rows.length} rows. A direct import takes up to ${MAX_DIRECT_ROWS}. Split the file, or wait for the queued import.`);
  }
  const summary: ImportSummary = { total: rows.length, applied: 0, alreadyApplied: 0, failed: 0, failures: [] };
  for (let i = 0; i < rows.length; i++) {
    const line = i + 2; // header is line 1
    const parsed = checkCountRow(rows[i], header, line);
    if ("reason" in parsed) { summary.failed++; summary.failures.push(parsed); continue; }

    const prod = await db.query("select id from products where sku = $1", [parsed.sku]);
    if (prod.rows.length === 0) { summary.failed++; summary.failures.push({ line, reason: `unknown SKU ${parsed.sku}` }); continue; }
    const loc = await db.query("select id from locations where name = $1", [parsed.location]);
    if (loc.rows.length === 0) { summary.failed++; summary.failures.push({ line, reason: `unknown location ${parsed.location}` }); continue; }

    const product = await getProduct(db, String(prod.rows[0].id));
    const diff = parsed.counted - (product?.onHand ?? 0);
    const key = `count:${parsed.sku}:${parsed.location}:${parsed.countDate}`;
    if (diff === 0) { summary.alreadyApplied++; continue; }
    const ins = await db.query(
      `insert into stock_movements (org_id, product_id, location_id, qty_change, reason, idempotency_key, actor_id)
       values ($1, $2, $3, $4, 'count', $5, $6)
       on conflict (org_id, idempotency_key) do nothing returning id`,
      [orgId, prod.rows[0].id, loc.rows[0].id, diff, key, actorId],
    );
    if (ins.rows.length) summary.applied++; else summary.alreadyApplied++;
  }
  const status = summary.failed === 0 ? "done" : "partial";
  await db.query(
    `insert into import_jobs (org_id, kind, status, rows_total, rows_ok, rows_failed, failures, created_by)
     values ($1, 'stock_count', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, status, summary.total, summary.applied + summary.alreadyApplied, summary.failed, JSON.stringify(summary.failures.slice(0, 50)), actorId],
  );
  return summary;
}
