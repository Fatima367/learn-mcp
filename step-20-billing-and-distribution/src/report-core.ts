// src/report-core.ts
//
// Writes to the reports table. Each function is safe to run twice: saving the
// report upserts the same row, and status changes are guarded so a later step
// cannot undo an earlier final state. No Cloudflare code, so the database tests
// can run it against a real Postgres.

import { forTenant, type TenantScope } from "./db";
import type { Report } from "./report-compute";

export async function setStage(scope: TenantScope, orgId: string, reportId: string, stage: string): Promise<void> {
  await forTenant(scope, (db) =>
    db.query(
      "update sales.reports set stage = $3, updated_at = now() where org_id = $1 and id = $2 and status = 'running'",
      [orgId, reportId, stage],
    ),
  );
}

/** Stores the finished totals and moves the report to awaiting_approval. Upserts, so a retry overwrites the same row. */
export async function saveReport(scope: TenantScope, orgId: string, reportId: string, report: Report, summary: string): Promise<void> {
  await forTenant(scope, (db) =>
    db.query(
      `update sales.reports
          set status = 'awaiting_approval', stage = 'waiting for approval', summary = $3, totals = $4::jsonb, updated_at = now()
        where org_id = $1 and id = $2 and status in ('running', 'awaiting_approval')`,
      [orgId, reportId, summary, JSON.stringify(report)],
    ),
  );
}

/** Ends the run in a final state. Only moves a report that is still open, so a published report is never changed. */
export function finish(
  scope: TenantScope,
  orgId: string,
  reportId: string,
  status: "published" | "refused" | "expired" | "failed" | "cancelled",
  reason: string | null,
): Promise<void> {
  return forTenant(scope, async (db) => {
    await db.query(
      `update sales.reports
          set status = $3, stage = $3, error = $4, updated_at = now()
        where org_id = $1 and id = $2 and status in ('running', 'awaiting_approval')`,
      [orgId, reportId, status, reason],
    );
  });
}

/**
 * Cancels a run on the owner's behalf (their chat cancelled the task). The
 * owner is part of the WHERE clause, so a caller can never cancel someone
 * else's run even inside the same company. Only open runs can be cancelled.
 */
export function cancelReport(
  scope: TenantScope,
  orgId: string,
  ownerUserId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  return forTenant(scope, async (db) => {
    await db.query(
      `update sales.reports
          set status = 'cancelled', stage = 'cancelled', error = $4, updated_at = now()
        where org_id = $1 and id = $2 and owner_user_id = $3 and status in ('running', 'awaiting_approval')`,
      [orgId, reportId, ownerUserId, reason],
    );
  });
}
