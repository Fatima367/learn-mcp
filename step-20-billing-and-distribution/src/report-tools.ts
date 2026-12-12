import { readPlan } from "./billing-gate";
// src/report-tools.ts
//
//   start_sales_report   (write, rate-limited) starts a Workflow run for the caller's company.
//                        Returns a task handle when the client supports the Tasks
//                        extension, and the run ID as text when it does not (step 13's
//                        fallback), so the same tool serves both kinds of client.
//   get_report_status    (read-only) the caller's own run: stage, error, and the summary when ready.
//                        Also opens the TaskStatus widget.
//   approve_report       (write, admin only) sends the approval event to a run awaiting approval.
//
// The Tasks extension's own methods (tasks/get, tasks/update, tasks/cancel) are
// registered in src/report-tasks.ts.

import { z } from "zod";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor } from "./db";
import { scopeErrorText } from "./sales-tools";
import { requireAdmin } from "./guards";
import { writeLimitRefusal } from "./rate-limit";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { APPROVAL_EVENT, APPROVAL_TIMEOUT, type ReportParams } from "./report-workflow";
import { SalesReportWorkflow } from "./report-workflow";
import { periodRange } from "./report-compute";
import { clientSupportsTasks, COUNT_ORDERS_SQL, createTaskHandle } from "./report-tasks";
import { WIDGET_URIS } from "./widgets";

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

export const REPORT_STATES = ["running", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

/** One calendar year is 12 months; anything longer needs the user's confirmation first. */
export const DEFAULT_MONTHS = 12;
export const MAX_MONTHS = 36;

type StartResult =
  | { ok: true; reportId: string; year: number; months: number; period: string; expectedOrders: number | null }
  | { ok: false; result: ReturnType<typeof refusal> };

/**
 * The one place a report is started, shared by the task tool and its fallback.
 * Order of work: check the route, size a long report, record the row (so the
 * task exists before the Workflow does), then create the instance.
 */
async function startReport(env: Env, tenant: TenantContext, year: number | undefined, months: number | undefined): Promise<StartResult> {
  const limited = await writeLimitRefusal(env, tenant);
  if (limited) return { ok: false, result: limited as ReturnType<typeof refusal> };
  const reportYear = year ?? new Date().getUTCFullYear() - 1;
  const reportMonths = months ?? DEFAULT_MONTHS;

  const routed = scopeFor(env as never, tenant);
  if (!routed.ok) return { ok: false, result: refusal(scopeErrorText(routed.reason)) };
  if (!env.SALES_REPORT) return { ok: false, result: refusal("The report workflow is not configured. Nothing was started.") };

  const { from, to, period } = periodRange(reportYear, reportMonths);

  // A long report is expensive, so say how big it is (and store that number
  // for the confirmation form) before anything is queued.
  let expectedOrders: number | null = null;
  if (reportMonths > 12) {
    try {
      expectedOrders = await forTenant(routed.scope, async (db) => {
        const r = await db.query(COUNT_ORDERS_SQL, [tenant.orgId, from, to]);
        return Number((r.rows[0] as { n: number } | undefined)?.n ?? 0);
      });
    } catch (err) {
      console.error(JSON.stringify({ event: "report_count_error", name: err instanceof Error ? err.name : "unknown" }));
      return { ok: false, result: refusal("The size of that report could not be checked right now. Nothing was started. Try again in a moment.") };
    }
  }

  const reportId = crypto.randomUUID();
  try {
    await forTenant(routed.scope, (db) =>
      db.query(
        "insert into sales.reports (org_id, id, owner_user_id, report_year, report_months, expected_orders, status, stage) values ($1, $2, $3, $4, $5, $6, 'running', 'queued')",
        [tenant.orgId, reportId, tenant.userId, reportYear, reportMonths, expectedOrders],
      ),
    );
  } catch (err) {
    console.error(JSON.stringify({ event: "report_create_error", name: err instanceof Error ? err.name : "unknown" }));
    return { ok: false, result: refusal("The report could not be recorded right now. Nothing was started. Try again in a moment.") };
  }

  try {
    await env.SALES_REPORT.create({
      id: reportId,
      params: {
        tenant: tenantEnvelope(tenant, crypto.randomUUID()),
        reportId,
        year: reportYear,
        months: reportMonths,
        tier: tenant.tier,
        queuedPlan: await readPlan(env as never, tenant.orgId),
        databaseBinding: tenant.databaseBinding ?? null,
      },
    });
  } catch (err) {
    console.error(JSON.stringify({ event: "report_start_error", name: err instanceof Error ? err.name : "unknown" }));
    await forTenant(routed.scope, (db) =>
      db.query("update sales.reports set status = 'failed', error = $3 where org_id = $1 and id = $2", [tenant.orgId, reportId, "The run could not be started. Start it again."]),
    );
    return { ok: false, result: refusal("The report could not be started. Try again in a moment.") };
  }

  return { ok: true, reportId, year: reportYear, months: reportMonths, period, expectedOrders };
}

function startedText(started: { reportId: string; months: number; period: string; expectedOrders: number | null }): string {
  return (
    `Started the ${started.period} sales report. ` +
    (started.months > 12
      ? `It covers more than a year, so it waits for the user to confirm before reading ${started.expectedOrders ?? "the"} orders. `
      : "") +
    `Run ID: ${started.reportId}.`
  );
}

const reportPeriod = {
  year: z.number().int().min(2000).max(2100).optional().describe("The calendar year the report starts in, for example 2025. Defaults to last year."),
  months: z
    .number()
    .int()
    .min(1)
    .max(MAX_MONTHS)
    .optional()
    .describe("How many months to cover, starting in January of year. Defaults to 12 (that year only). More than 12 waits for the user to confirm first, for example 18 for a year and a half."),
};

export function registerReportTools(server: McpServer, env: Env, tenant: TenantContext): void {
  // --- The task-based entry point (step 14) ---
  registerAppTool(
    server,
    "generate_sales_report",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
      description:
        "Start a sales report for this company as an MCP task: totals by month, product and customer, built by a background Workflow. Use this when the user wants a report or says they will check back later. A client that supports MCP Tasks gets a task handle back at once and reads progress with tasks/get; any other client gets the run ID and checks progress with get_report_status, exactly like start_sales_report. The report covers the last full calendar year by default; months can make it longer (for example 18 for a year and a half), and a report longer than a year asks the user to confirm through a form before it reads anything. An admin still approves the finished report with approve_report. Confirm the period with the user before starting. Rate limit: 20 write calls per user per minute.",
      inputSchema: z.object(reportPeriod),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year, months }, ctx) => {
      const started = await startReport(env, tenant, year, months);
      if (!started.ok) return started.result;
      const text = startedText(started);
      const meta = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
      if (clientSupportsTasks(meta)) return createTaskHandle(started.reportId, text, new Date());
      return reply(`${text} Your client does not support MCP Tasks, so check progress with get_report_status.`, {
        reportId: started.reportId,
        year: started.year,
        months: started.months,
        period: started.period,
      });
    },
  );

  // --- The fallback (step 13), unchanged for clients without Tasks ---
  server.registerTool(
    "start_sales_report",
    {
      description:
        "Start a sales report for this company for one calendar year (or a longer period) and return its run ID at once. The report runs in the background. This is the plain, non-task way to start a report: use it when the client does not support MCP Tasks, and prefer generate_sales_report when it does. Check progress with get_report_status. When the report is ready, an admin approves it with approve_report; it then waits up to 72 hours for approval. Year defaults to the last full calendar year. Confirm the period with the user before starting. Rate limit: 20 write calls per user per minute.",
      inputSchema: reportPeriod,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year, months }) => {
      const started = await startReport(env, tenant, year, months);
      if (!started.ok) return started.result;
      return reply(`${startedText(started)} Check progress with get_report_status.`, {
        reportId: started.reportId,
        year: started.year,
        months: started.months,
        period: started.period,
      });
    },
  );

  registerAppTool(
    server,
    "get_report_status",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
      description:
        "Check one of this user's sales-report runs and show it as an interactive task-status card: its state, the current stage, any error, and, once the report is ready, a short summary and totals. Read-only. Shows only runs this user started. The card refreshes itself while the run is working, so use it when the user wants to watch a report or asks how it is going. Runs waiting for approval show a reminder that an admin must approve them.",
      inputSchema: z.object({ reportId: z.string().uuid().describe("The task or run ID that start_sales_report returned.") }),
      annotations: { readOnlyHint: true },
    },
    async ({ reportId }) => {
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      try {
        const row = await forTenant(routed.scope, async (db) => {
          const r = await db.query(
            "select status, stage, summary, error, report_year, report_months, totals from sales.reports where org_id = $1 and id = $2 and owner_user_id = $3",
            [tenant.orgId, reportId, tenant.userId],
          );
          return r.rows[0] ?? null;
        });
        if (!row) return refusal("No report run with this ID was started by your account.");
        const { period } = periodRange(Number(row.report_year), Number(row.report_months));
        const lines = [`Report ${period}: ${row.status}. Stage: ${row.stage ?? "unknown"}.`];
        if (row.status === "awaiting_approval") lines.push(`An admin must approve it with approve_report. It waits up to ${APPROVAL_TIMEOUT}.`);
        if (row.stage === "waiting for confirmation") lines.push("It waits for the user to confirm this long report.");
        if (row.error) lines.push(`Problem: ${row.error}`);
        if (row.summary && row.status !== "running" && row.status !== "failed") lines.push(`Summary: ${row.summary}`);
        return reply(lines.join("\n"), {
          reportId,
          state: row.status,
          stage: row.stage ?? null,
          year: Number(row.report_year),
          months: Number(row.report_months),
          period,
          summary: row.summary ?? null,
          totals: row.totals ?? null,
        });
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
