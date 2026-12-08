// src/report-workflow.ts
//
// The sales-report Workflow. Each named step saves its result before the next
// one starts, so after a crash or a retry the run resumes where it stopped and
// finished steps are not repeated. Every database step goes through the tenant
// router (forTenant), so row-level security applies inside the Workflow too.
//
// Steps:
//   1. "mark reading"         status: running
//   2. "read orders page N"   one per page of 500 orders; each result is saved
//   3. "compute totals"       adds the saved pages together (no database)
//   4. "save report"          stores the totals; status: awaiting_approval
//   5. "wait for approval"    waitForEvent, 72 hours. The instance sleeps here.
//   6. "publish"              re-checks the approver and the starter, then publishes or refuses

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { membershipFor, parseTenantEnvelope, type TenantEnvelope } from "./tenant";
import { scopeFor } from "./db";
import { forTenant } from "./db";
import { readOrderPage } from "./report-data";
import { mergePages, publishCheck, summarize, type PageTotals } from "./report-compute";
import { finish, saveReport, setStage } from "./report-core";
import type { TenantContext } from "./tenant";

export const APPROVAL_EVENT = "report-approved";
export const APPROVAL_TIMEOUT = "72 hours";

export type ReportParams = {
  tenant: TenantEnvelope;
  reportId: string;
  year: number;
  tier: "shared" | "enterprise";
  databaseBinding: string | null;
};

// Reading a page is retried with backoff. A page that keeps failing ends the run.
const PAGE_STEP = {
  retries: { limit: 5, delay: "5 seconds" as const, backoff: "exponential" as const },
  timeout: "2 minutes" as const,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseReportParams(value: unknown): ReportParams | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const tenant = parseTenantEnvelope(v.tenant);
  if (!tenant || typeof v.reportId !== "string" || !UUID.test(v.reportId)) return null;
  if (typeof v.year !== "number" || !Number.isInteger(v.year) || v.year < 2000 || v.year > 2100) return null;
  if (v.tier !== "shared" && v.tier !== "enterprise") return null;
  if (v.databaseBinding !== null && typeof v.databaseBinding !== "string") return null;
  return { tenant, reportId: v.reportId, year: v.year, tier: v.tier, databaseBinding: v.databaseBinding as string | null };
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Cloudflare.Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep) {
    const p = parseReportParams(event.payload);
    if (!p) throw new NonRetryableError("The report parameters are not valid. The run was not started.");
    const env = this.env;
    const { orgId, userId } = p.tenant;

    // The database route comes from the params the tools checked when the run started.
    // Who may do what is always re-read from the database before a consequential step.
    const scope = () => {
      const routed = scopeFor(env as never, { orgId, userId, role: "member", tier: p.tier, databaseBinding: p.databaseBinding } as TenantContext);
      if (!routed.ok) throw new NonRetryableError("The company's database is not configured.");
      return routed.scope;
    };

    try {
      await step.do("mark reading", () => setStage(scope(), orgId, p.reportId, "reading orders"));

      const pages: PageTotals[] = [];
      let afterId = "0";
      for (let n = 1; ; n++) {
        // Each page is a separate step: its result is saved, so a retry never re-reads a finished page.
        const page = (await step.do(`read orders page ${n}`, PAGE_STEP, async () =>
          forTenant(scope(), (db) => readOrderPage(db, p.year, afterId)),
        )) as unknown as PageTotals;
        pages.push(page);
        if (page.done || page.lastOrderId === null) break;
        afterId = page.lastOrderId;
      }

      // Pure arithmetic over saved results. Repeating it gives the same answer.
      const report = (await step.do("compute totals", async () => mergePages(p.year, pages))) as unknown as ReturnType<typeof mergePages>;
      await step.do("save report", () => saveReport(scope(), orgId, p.reportId, report, summarize(report)));

      let approval: { payload: { approverUserId: string } };
      try {
        approval = await step.waitForEvent<{ approverUserId: string }>("wait for approval", {
          type: APPROVAL_EVENT,
          timeout: APPROVAL_TIMEOUT,
        });
      } catch {
        await step.do("mark expired", () =>
          finish(scope(), orgId, p.reportId, "expired", "No one approved this report within 72 hours."),
        );
        return { state: "expired" as const };
      }

      return await step.do("publish", async () => {
        const approverRole = (await membershipFor(env as never, orgId, approval.payload.approverUserId))?.role ?? null;
        const starterRole = (await membershipFor(env as never, orgId, userId))?.role ?? null;
        const check = publishCheck(approverRole, starterRole);
        if (!check.ok) {
          await finish(scope(), orgId, p.reportId, "refused", check.reason);
          return { state: "refused" as const, reason: check.reason };
        }
        await finish(scope(), orgId, p.reportId, "published", null);
        return { state: "published" as const };
      });
    } catch (err) {
      // Any other failure: record it on the report so the user can see it, then let the Workflow show it as errored.
      await step.do("mark failed", () =>
        finish(scope(), orgId, p.reportId, "failed", "The report could not be generated. Start it again."),
      );
      throw err;
    }
  }
}
