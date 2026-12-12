import { checkRunEntitlement } from "./billing-gate";
// src/order-import-queue.ts
//
// The queue consumers. Two queues, one handler, told apart by batch.queue:
//   learn-mcp-step-12-order-imports      the main queue: validate, check, save rows
//   learn-mcp-step-12-order-imports-dlq  the dead-letter queue: messages that ran out
//                                        of retries. Their rows are marked failed, so
//                                        the import finishes instead of waiting forever.
//
// Delivery is at least once: the same message can arrive twice. Every row is
// keyed by (company, import, row number), and processRow skips rows already
// recorded, so a second delivery changes nothing.
//
// Which errors retry the message: only transient ones (database connection lost,
// serialisation conflict, shutdown). A bad row, a duplicate order number, a
// removed member, or an import that is not in this company is a fact, not a
// glitch: it is recorded or dropped and the message is acknowledged.

import { membershipFor, parseTenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { forTenant, scopeFor, type TenantScope } from "./db";
import { importRefusal, importStatus, isTransientError, markRefused, processRow } from "./order-import-core";

export const ORDER_IMPORT_QUEUE = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORT_DLQ = "learn-mcp-step-12-order-imports-dlq";
export const DLQ_REASON = "This row could not be processed after several attempts, so it was not imported. Import these rows again.";

/** What one queue message carries. The tenant envelope is the only identity; routing says which database holds the company. */
export type ImportMessage = {
  tenant: TenantEnvelope;
  importId: string;
  tier: "shared" | "enterprise";
  databaseBinding: string | null;
  rows: { rowNo: number; cells: string[] }[];
  /** The plan when the import was queued. A change stops the import at its next message. */
  queuedPlan?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Checks a message's shape before anything in it is trusted. Malformed messages are dropped, not retried. */
export function parseImportMessage(body: unknown): ImportMessage | null {
  if (typeof body !== "object" || body === null) return null;
  const v = body as Record<string, unknown>;
  const tenant = parseTenantEnvelope(v.tenant);
  if (!tenant || typeof v.importId !== "string" || !UUID.test(v.importId)) return null;
  if (v.tier !== "shared" && v.tier !== "enterprise") return null;
  if (v.databaseBinding !== null && typeof v.databaseBinding !== "string") return null;
  if (!Array.isArray(v.rows) || v.rows.length === 0 || v.rows.length > 50) return null;
  const rows: ImportMessage["rows"] = [];
  for (const r of v.rows as unknown[]) {
    if (typeof r !== "object" || r === null) return null;
    const row = r as Record<string, unknown>;
    if (!Number.isInteger(row.rowNo) || (row.rowNo as number) < 1) return null;
    if (!Array.isArray(row.cells) || row.cells.length !== 5 || !row.cells.every((c) => typeof c === "string")) return null;
    rows.push({ rowNo: row.rowNo as number, cells: row.cells as string[] });
  }
  return { tenant, importId: v.importId, tier: v.tier, databaseBinding: v.databaseBinding as string | null, rows };
}

type QueueEnv = { HYPERDRIVE?: { connectionString: string }; DB: D1Database; [key: string]: unknown };

function routeFor(body: ImportMessage, role: string): TenantContext {
  return {
    orgId: body.tenant.orgId,
    userId: body.tenant.userId,
    role: role as TenantContext["role"],
    tier: body.tier,
    databaseBinding: body.databaseBinding,
  } as TenantContext;
}

/** Processes one message from the main queue. Throws only for transient errors, so the caller retries it. */
export async function processImportMessage(env: QueueEnv, body: ImportMessage): Promise<void> {
  const { orgId, userId } = body.tenant;
  // Run-time plan check: a cancelled or changed plan stops the import before any row is written.
  const entitled = await checkRunEntitlement(env as never, orgId, body.queuedPlan);
  if (!entitled.ok) {
    await failRemainingRows(env, body);
    return;
  }
  // Authority: membership is read fresh from the database, never from the message.
  const member = await membershipFor(env as never, orgId, userId);
  const routed = scopeFor(env as never, routeFor(body, member?.role ?? "member"));
  if (!routed.ok) {
    console.error(JSON.stringify({ event: "order_import_no_route", importId: body.importId }));
    return;
  }
  const scope: TenantScope = routed.scope;

  const status = await importStatus(scope, orgId, body.importId);
  if (status === null) {
    // The import is not in this company. Drop the message; never touch another company's data.
    console.error(JSON.stringify({ event: "order_import_not_in_company", importId: body.importId }));
    return;
  }
  if (status === "refused") return;

  // Re-check the starter's authority now, not when the import was queued.
  const refusal = importRefusal(member);
  if (refusal !== null) {
    await markRefused(scope, orgId, body.importId, refusal);
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  for (const row of body.rows) {
    await processRow(scope, orgId, body.importId, row.rowNo, row.cells, today);
  }
}

/** Marks a dead-lettered message's rows failed, so its import can finish. Rows already recorded keep their result. */
export async function failRemainingRows(env: QueueEnv, body: ImportMessage): Promise<void> {
  const routed = scopeFor(env as never, routeFor(body, "member"));
  if (!routed.ok) return;
  const status = await importStatus(routed.scope, body.tenant.orgId, body.importId);
  if (status !== "queued") return; // refused or gone: nothing left to finish
  for (const row of body.rows) {
    await forTenant(routed.scope, (db) =>
      db.query(
        `insert into sales.order_import_rows (org_id, import_id, row_no, status, reason, order_number)
         values ($1, $2, $3, 'failed', $4, null) on conflict (org_id, import_id, row_no) do nothing`,
        [body.tenant.orgId, body.importId, row.rowNo, DLQ_REASON],
      ),
    );
  }
}

/** The queue() entry point for both queues. */
export async function handleOrderImportQueue(batch: MessageBatch<unknown>, env: QueueEnv): Promise<void> {
  const dead = batch.queue === ORDER_IMPORT_DLQ;
  for (const message of batch.messages) {
    const body = parseImportMessage(message.body);
    if (!body) {
      console.error(JSON.stringify({ event: "order_import_bad_message", queue: batch.queue }));
      message.ack();
      continue;
    }
    try {
      if (dead) await failRemainingRows(env, body);
      else await processImportMessage(env, body);
      message.ack();
    } catch (err) {
      if (isTransientError(err)) {
        // Retry later. Rows already recorded are skipped when the message comes back.
        message.retry({ delaySeconds: 15 });
      } else {
        console.error(JSON.stringify({ event: "order_import_failed", queue: batch.queue, name: err instanceof Error ? err.name : "unknown" }));
        message.ack();
      }
    }
  }
}
