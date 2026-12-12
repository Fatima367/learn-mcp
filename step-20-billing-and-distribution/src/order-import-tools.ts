import { readPlan } from "./billing-gate";
// src/order-import-tools.ts
//
// bulk_import_orders (write) takes CSV text, checks it, records an import in
// Neon, splits the rows into batches of 50, and queues each batch wrapped in the
// tenant envelope. It returns the import ID at once. The queue consumer does the
// work; get_import_status (read-only) reports on it.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor } from "./db";
import { scopeErrorText } from "./sales-tools";
import { writeLimitRefusal } from "./rate-limit";
import { IMPORT_LIMITS, parseCsv, CSV_HEADER } from "./order-import-core";
import { requireConfirmation, confirmationShape } from "./confirm";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { ImportMessage } from "./order-import-queue";

type Env = {
  HYPERDRIVE?: { connectionString: string };
  DB: D1Database;
  USER_STATE?: unknown;
  ORDER_IMPORTS?: { sendBatch(messages: { body: unknown }[]): Promise<void> };
  REQUEST_STATE_SECRET?: string;
};

const refusal = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
const text = (t: string, structuredContent?: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structuredContent ? { structuredContent } : {}),
});

export function registerOrderImportTools(server: McpServer, env: Env, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      description:
        `Import many orders from CSV text. The first line must be exactly: ${CSV_HEADER.join(",")}. Each later line is one order with one product: order_number (unique), customer_email (an existing customer), order_date (optional, YYYY-MM-DD, default today), product_name (an exact product name), quantity (whole number, 1 to 1000). Limits: ${IMPORT_LIMITS.maxRows} rows and ${IMPORT_LIMITS.maxChars} characters per import. The import runs in the background and this call returns an import ID straight away. Check progress with get_import_status. Confirm the file with the user before importing. Rate limit: 20 write calls per user per minute.`,
      inputSchema: {
        csv: z.string().min(1).max(IMPORT_LIMITS.maxChars).describe("The CSV text, including the header line."),
        ...confirmationShape,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv, confirmation, confirmationState }, ctx) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;

      const parsed = parseCsv(csv);
      if (!parsed.ok) return refusal(`${parsed.message} Nothing was imported.`);

      // An import writes many orders at once and there is no undo: the whole
      // CSV is hashed into the sealed state, so confirming one file cannot
      // start a second, different import.
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "bulk_import_orders",
        args: { csv },
        word: "IMPORT",
        action: `This imports ${parsed.rows.length} orders from the CSV you provided. Imported orders cannot be edited or deleted.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;

      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      if (!env.ORDER_IMPORTS) return refusal("The import queue is not configured. Nothing was imported.");

      const importId = crypto.randomUUID();
      try {
        await forTenant(routed.scope, (db) =>
          db.query(
            "insert into sales.order_imports (org_id, id, started_by, status, total_rows) values ($1, $2, $3, 'queued', $4)",
            [tenant.orgId, importId, tenant.userId, parsed.rows.length],
          ),
        );
      } catch (err) {
        console.error(JSON.stringify({ event: "order_import_create_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The import could not be recorded right now. Nothing was imported. Try again in a moment.");
      }

      const requestId = crypto.randomUUID();
      const rows = parsed.rows.map((cells, i) => ({ rowNo: i + 1, cells }));
      const messages: { body: ImportMessage }[] = [];
      const queuedPlan = await readPlan(env as never, tenant.orgId);
      for (let i = 0; i < rows.length; i += IMPORT_LIMITS.batchSize) {
        messages.push({
          body: {
            tenant: tenantEnvelope(tenant, requestId),
            importId,
            tier: tenant.tier,
            databaseBinding: tenant.databaseBinding ?? null,
            rows: rows.slice(i, i + IMPORT_LIMITS.batchSize),
            queuedPlan,
          },
        });
      }

      try {
        await env.ORDER_IMPORTS.sendBatch(messages);
      } catch (err) {
        // The import row exists but nothing is queued: mark it refused so it does not sit as "queued" forever.
        console.error(JSON.stringify({ event: "order_import_enqueue_error", name: err instanceof Error ? err.name : "unknown" }));
        await forTenant(routed.scope, (db) =>
          db.query(
            "update sales.order_imports set status = 'refused', refusal_reason = $3 where org_id = $1 and id = $2",
            [tenant.orgId, importId, "The import could not be queued. Nothing was imported. Start it again."],
          ),
        );
        return refusal("The import could not be queued. Nothing was imported. Try again in a moment.");
      }

      const t = `Import ${importId} is queued: ${rows.length} rows in ${messages.length} batches. Check progress with get_import_status and this import ID.`;
      return text(t, { importId, totalRows: rows.length, batches: messages.length });
    },
  );

  server.registerTool(
    "get_import_status",
    {
      description:
        "Check one of this user's order imports: how many rows are done, how many failed and why, and whether the import has finished. Read-only. Shows only imports this user started. The response is summarised: at most 10 failed rows are listed, with the most common reasons.",
      inputSchema: { importId: z.string().uuid().describe("The import ID that bulk_import_orders returned.") },
      outputSchema: undefined,
      annotations: { readOnlyHint: true },
    },
    async ({ importId }) => {
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      try {
        const out = await forTenant(routed.scope, async (db) => {
          const imp = await db.query(
            "select status, refusal_reason, total_rows from sales.order_imports where org_id = $1 and id = $2 and started_by = $3",
            [tenant.orgId, importId, tenant.userId],
          );
          if (imp.rows.length === 0) return null;
          const counts = await db.query(
            "select count(*) filter (where status = 'ok')::int as ok, count(*) filter (where status = 'failed')::int as failed from sales.order_import_rows where org_id = $1 and import_id = $2",
            [tenant.orgId, importId],
          );
          const failures = await db.query(
            "select row_no, reason from sales.order_import_rows where org_id = $1 and import_id = $2 and status = 'failed' order by row_no limit 10",
            [tenant.orgId, importId],
          );
          const reasons = await db.query(
            "select reason, count(*)::int as n from sales.order_import_rows where org_id = $1 and import_id = $2 and status = 'failed' group by reason order by n desc limit 3",
            [tenant.orgId, importId],
          );
          return { imp: imp.rows[0], counts: counts.rows[0], failures: failures.rows, reasons: reasons.rows };
        });
        if (!out) return refusal("No import with this ID was started by your account.");

        const total = Number(out.imp.total_rows);
        const ok = Number(out.counts.ok);
        const failed = Number(out.counts.failed);
        const refused = out.imp.status === "refused";
        const finished = refused || ok + failed >= total;
        const state = refused ? "refused" : finished ? "finished" : "running";

        const lines = [`Import ${importId}: ${state}. ${ok + failed} of ${total} rows handled: ${ok} imported, ${failed} failed.`];
        if (refused) lines.push(`Reason: ${out.imp.refusal_reason}`);
        if (out.reasons.length > 0) {
          lines.push("Most common failures:");
          for (const r of out.reasons) lines.push(`- ${r.n} × ${String(r.reason).slice(0, 160)}`);
        }
        if (out.failures.length > 0) {
          lines.push("Failed rows (first 10):");
          for (const f of out.failures) lines.push(`- row ${f.row_no}: ${String(f.reason).slice(0, 160)}`);
          if (failed > out.failures.length) lines.push(`…and ${failed - out.failures.length} more.`);
        }
        return text(lines.join("\n"), { importId, state, totalRows: total, imported: ok, failed, finished });
      } catch (err) {
        console.error(JSON.stringify({ event: "import_status_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The import status could not be read right now. Try again in a moment.");
      }
    },
  );
}
