// src/report-tools.ts
//
//   start_sales_report   (write, rate-limited) starts a Workflow run for the caller's company
//   get_report_status    (read-only) the caller's own run: stage, error, and the summary when ready
//   approve_report       (write, admin only) sends the approval event to a run awaiting approval

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor } from "./db";
import { scopeErrorText } from "./sales-tools";
import { requireAdmin } from "./guards";
import { writeLimitRefusal } from "./rate-limit";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { APPROVAL_EVENT, APPROVAL_TIMEOUT, type ReportParams } from "./report-workflow";
import { SalesReportWorkflow } from "./report-workflow";

type Env = {
  HYPERDRIVE?: { connectionString: string };
  DB: D1Database;
  USER_STATE?: unknown;
  SALES_REPORT?: { create(o: { id: string; params: ReportParams }): Promise<{ id: string }>; get(id: string): Promise<{ status(): Promise<{ status: string; error?: { message: string } }>; sendEvent(e: { type: string; payload: unknown }): Promise<void> }> };
};

const refusal = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
const reply = (text: string, structuredContent?: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text }],
  ...(structuredContent ? { structuredContent } : {}),
});

export const REPORT_STATES = ["running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;

export function registerReportTools(server: McpServer, env: Env, tenant: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      description:
        "Start a sales report for this company for one calendar year: totals by month, product and customer. The report runs in the background and this call returns its run ID at once. Check progress with get_report_status. When the report is ready, an admin approves it with approve_report; it then waits up to 72 hours for approval. Year defaults to the last full calendar year. Confirm the year with the user before starting. Rate limit: 20 write calls per user per minute.",
      inputSchema: {
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, for example 2025. Defaults to last year."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const reportYear = year ?? new Date().getUTCFullYear() - 1;

      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      if (!env.SALES_REPORT) return refusal("The report workflow is not configured. Nothing was started.");

      const reportId = crypto.randomUUID();
      try {
        await forTenant(routed.scope, (db) =>
          db.query(
            "insert into sales.reports (org_id, id, owner_user_id, report_year, status, stage) values ($1, $2, $3, $4, 'running', 'queued')",
            [tenant.orgId, reportId, tenant.userId, reportYear],
          ),
        );
      } catch (err) {
        console.error(JSON.stringify({ event: "report_create_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The report could not be recorded right now. Nothing was started. Try again in a moment.");
      }

      try {
        await env.SALES_REPORT.create({
          id: reportId,
          params: {
            tenant: tenantEnvelope(tenant, crypto.randomUUID()),
            reportId,
            year: reportYear,
            tier: tenant.tier,
            databaseBinding: tenant.databaseBinding ?? null,
          },
        });
      } catch (err) {
        console.error(JSON.stringify({ event: "report_start_error", name: err instanceof Error ? err.name : "unknown" }));
        await forTenant(routed.scope, (db) =>
          db.query("update sales.reports set status = 'failed', error = $3 where org_id = $1 and id = $2", [tenant.orgId, reportId, "The run could not be started. Start it again."]),
        );
        return refusal("The report could not be started. Try again in a moment.");
      }

      return reply(`Started the ${reportYear} sales report. Run ID: ${reportId}. Check progress with get_report_status.`, { reportId, year: reportYear });
    },
  );

  server.registerTool(
    "get_report_status",
    {
      description:
        "Check one of this user's sales-report runs: its state, the current stage, any error, and, once the report is ready, a short summary. Read-only. Shows only runs this user started. Runs waiting for approval show a reminder that an admin must approve them.",
      inputSchema: { reportId: z.string().uuid().describe("The run ID that start_sales_report returned.") },
      annotations: { readOnlyHint: true },
    },
    async ({ reportId }) => {
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      try {
        const row = await forTenant(routed.scope, async (db) => {
          const r = await db.query(
            "select status, stage, summary, error, report_year from sales.reports where org_id = $1 and id = $2 and owner_user_id = $3",
            [tenant.orgId, reportId, tenant.userId],
          );
          return r.rows[0] ?? null;
        });
        if (!row) return refusal("No report run with this ID was started by your account.");
        const lines = [`Report ${row.report_year}: ${row.status}. Stage: ${row.stage ?? "unknown"}.`];
        if (row.status === "awaiting_approval") lines.push(`An admin must approve it with approve_report. It waits up to ${APPROVAL_TIMEOUT}.`);
        if (row.error) lines.push(`Problem: ${row.error}`);
        if (row.summary && row.status !== "running" && row.status !== "failed") lines.push(`Summary: ${row.summary}`);
        return reply(lines.join("\n"), { reportId, state: row.status, stage: row.stage ?? null, year: Number(row.report_year) });
      } catch (err) {
        console.error(JSON.stringify({ event: "report_status_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The report status could not be read right now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      description:
        "Approve a sales report that is awaiting approval, so it is published. Admins and owners only. The run re-checks, before publishing, that the approver is still an admin and that the person who started the report is still a member; if either has lost the right, the report is refused with the reason. Confirm with the user before approving.",
      inputSchema: { reportId: z.string().uuid().describe("The run ID of the report to approve.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ reportId }) => {
      const denied = requireAdmin("approving a sales report", tenant);
      if (denied) return denied;
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      if (!env.SALES_REPORT) return refusal("The report workflow is not configured. Nothing was approved.");

      const row = await forTenant(routed.scope, async (db) => {
        const r = await db.query("select status from sales.reports where org_id = $1 and id = $2", [tenant.orgId, reportId]);
        return r.rows[0] ?? null;
      });
      if (!row) return refusal("No report with this ID exists in this company.");
      if (row.status !== "awaiting_approval") return refusal(`This report is ${row.status}, so it cannot be approved now.`);

      try {
        await env.SALES_REPORT.get(reportId).then((inst) =>
          inst.sendEvent({ type: APPROVAL_EVENT, payload: { approverUserId: tenant.userId } }),
        );
      } catch (err) {
        console.error(JSON.stringify({ event: "approve_send_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The approval could not be sent. Nothing was published. Try again in a moment.");
      }
      return reply("Approval sent. The report will be published once the run re-checks the approver and the starter.", { reportId });
    },
  );
}

export { SalesReportWorkflow };
