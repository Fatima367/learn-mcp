// src/report-tasks.ts
//
// The MCP Tasks face of the sales-report Workflow (step 14).
//
// A task ID is the report's UUID, which is also the Workflow instance ID, so
// any copy of the worker can answer for it:
//   * the report row says what has happened (status, stage, totals, owner)
//   * the Workflow instance says whether the run is still alive
//
// tasks/get maps those two onto the extension's five statuses. The handlers
// are registered by hand with explicit schemas, because the SDK has no Tasks
// runtime: the wire shapes below come from the Tasks extension's 2026-07-28
// schema (io.modelcontextprotocol/tasks), not from the SDK's deprecated 2025
// task vocabulary.
//
// Everything below registerReportTaskHandlers is pure, or takes its data as
// arguments, so the tests can prove the ownership rule, the status mapping,
// cancellation and the removed-member answer without a database.

import { z } from "zod";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, type AuthInfo, type McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor, type TenantScope } from "./db";
import { membershipFor, type TenantContext } from "./tenant";
import { hasScope } from "./security";
import { cancelReport } from "./report-core";
import { CONFIRM_EVENT } from "./report-workflow";
import { periodRange } from "./report-compute";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** The key the elicitation answer comes back under in tasks/update. */
export const CONFIRM_INPUT_KEY = "confirm-report";
export const POLL_INTERVAL_MS = 2000;
/** Implementation-defined JSON-RPC code (the -32000..-32019 range) for a task the caller cannot see. */
export const TASK_NOT_FOUND = -32001;

export type TaskEnv = {
  HYPERDRIVE?: { connectionString: string };
  DB: D1Database;
  SALES_REPORT?: {
    get(id: string): {
      status(): Promise<{ status: string }>;
      terminate(): Promise<void>;
      sendEvent(event: { type: string; payload: unknown }): Promise<void>;
    };
  };
};

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The columns of sales.reports a task needs. */
export type ReportTaskRow = {
  org_id: string;
  id: string;
  owner_user_id: string;
  report_year: number;
  report_months: number;
  status: string;
  stage: string | null;
  summary: string | null;
  error: string | null;
  totals: unknown;
  expected_orders: number | string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

/** The DetailedTask shape (2026-07-28): a task plus its status-specific fields. */
export type TaskDetail = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

const TERMINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);

const iso = (value: string | Date): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** Whether the request's client declared the Tasks extension (per-request capabilities in _meta). */
export function clientSupportsTasks(meta: Record<string, unknown> | undefined): boolean {
  const capabilities = meta?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return typeof capabilities?.extensions === "object" && capabilities.extensions !== null && TASKS_EXTENSION in capabilities.extensions;
}

/**
 * The ownership rule. The company comes from the verified token, the row from
 * a query already filtered on the same company, and the owner from the row.
 * A task ID from another company (or belonging to a colleague) never matches.
 */
export function taskAccess(row: ReportTaskRow, tenant: TenantContext): boolean {
  return row.org_id === tenant.orgId && row.owner_user_id === tenant.userId;
}

/** A tool result that hands the client a task handle instead of the answer. */
export type TaskHandleResult = {
  resultType: "task";
  taskId: string;
  status: TaskStatus;
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  content: { type: "text"; text: string }[];
} & Record<string, unknown>;

/** The task handle a task-capable client gets instead of the plain text result. */
export function createTaskHandle(reportId: string, message: string, now: Date): TaskHandleResult {
  return {
    resultType: "task",
    taskId: reportId,
    status: "working" as TaskStatus,
    statusMessage: "Queued. The report runs in the background; poll tasks/get for progress.",
    createdAt: now.toISOString(),
    lastUpdatedAt: now.toISOString(),
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
    content: [{ type: "text", text: message }],
  };
}

/**
 * The status a task reports. The report row is the business truth; the
 * Workflow instance status only covers what the row cannot know (a run that
 * was terminated or errored before it could write). "input_required" is used
 * only for the one thing this server asks the *caller* to answer: confirming a
 * report longer than a year. Approval is an admin action through
 * approve_report, so a report waiting for approval is still "working".
 */
export function taskStatusFor(row: ReportTaskRow, instanceStatus: string | null): TaskStatus {
  if (row.status === "published" || row.status === "refused" || row.status === "expired") return "completed";
  if (row.status === "failed") return "failed";
  if (row.status === "cancelled") return "cancelled";
  if (instanceStatus === "terminated") return "cancelled";
  if (instanceStatus === "errored") return "failed";
  if (row.status === "running" && row.stage === "waiting for confirmation") return "input_required";
  return "working";
}

function progressMessage(row: ReportTaskRow): string {
  if (row.status === "awaiting_approval") return "The report is ready and waits for an admin to approve it with approve_report.";
  if (row.stage === "queued") return "Queued. The Workflow has not started yet.";
  if (row.stage) return `Working: ${row.stage}.`;
  return "Working.";
}

/** The elicitation form the client shows when a report covers more than a year. */
export function confirmationRequest(row: ReportTaskRow): Record<string, unknown> {
  const { period } = periodRange(Number(row.report_year), Number(row.report_months));
  const count = row.expected_orders === null ? null : Number(row.expected_orders);
  const size = count === null ? "more than a year of orders" : `about ${count.toLocaleString("en-US")} orders`;
  const message = `This report covers ${period} (${Number(row.report_months)} months) and will read ${size}. Reports longer than a year take much longer to run. Run it?`;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Run this long report",
            description: "Tick to read the orders and build the report. Leave it unticked to cancel.",
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** Builds the tasks/get result for one row. */
export function taskDetail(row: ReportTaskRow, instanceStatus: string | null): TaskDetail {
  const status = taskStatusFor(row, instanceStatus);
  const base: TaskDetail = {
    taskId: row.id,
    status,
    createdAt: iso(row.created_at),
    lastUpdatedAt: iso(row.updated_at),
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  if (status === "input_required") {
    const { period } = periodRange(Number(row.report_year), Number(row.report_months));
    return {
      ...base,
      statusMessage: `Waiting for the user to confirm a ${period} report.`,
      inputRequests: { [CONFIRM_INPUT_KEY]: confirmationRequest(row) },
    };
  }
  if (status === "working") return { ...base, statusMessage: progressMessage(row) };
  if (status === "cancelled") {
    return { ...base, statusMessage: row.error ?? "This report was cancelled. Nothing was published." };
  }
  if (status === "failed") {
    return { ...base, error: { code: -32603, message: row.error ?? "The report could not be generated. Start it again." } };
  }
  // completed: the saved report is the result. A refusal or expiry is a finished
  // run with a business answer, not a broken request.
  const { period } = periodRange(Number(row.report_year), Number(row.report_months));
  const text = row.summary ?? `The ${period} report ended as ${row.status}.`;
  return {
    ...base,
    statusMessage: row.status === "published" ? `The ${period} report is published.` : `The run ended as ${row.status}.`,
    result: {
      content: [{ type: "text", text: row.error ? `${text}\n${row.error}` : text }],
      structuredContent: {
        reportId: row.id,
        state: row.status,
        year: Number(row.report_year),
        months: Number(row.report_months),
        period,
        summary: row.summary,
        totals: row.totals,
      },
    },
  };
}

// --- Cancelling ---------------------------------------------------------------

export type CancelDeps = {
  loadRow: () => Promise<ReportTaskRow | null>;
  terminate: () => Promise<void>;
  markCancelled: (reason: string) => Promise<void>;
};

export type CancelOutcome =
  | { ok: true; cancelled: boolean; reason?: string }
  | { ok: false; reason: "not_found" };

/**
 * Cancelling is cooperative: stop the Workflow instance first, then record the
 * final state on the report row. A run that already finished is left alone.
 */
export async function cancelTask(deps: CancelDeps): Promise<CancelOutcome> {
  const row = await deps.loadRow();
  if (!row) return { ok: false, reason: "not_found" };
  if (TERMINAL.has(row.status)) return { ok: true, cancelled: false };
  const reason = "Cancelled from the chat task. Nothing was published.";
  try {
    await deps.terminate();
  } catch {
    // The instance had already stopped (or its retention lapsed). The report
    // row is still open, so recording the cancellation is the right outcome.
  }
  await deps.markCancelled(reason);
  return { ok: true, cancelled: true, reason };
}

// --- Answering the confirmation ----------------------------------------------

export type Confirmation = { answered: boolean; confirmed: boolean; action: string | null };

/** Reads the elicitation answer out of tasks/update's inputResponses. */
export function readConfirmation(responses: Record<string, unknown> | undefined): Confirmation {
  const entry = responses?.[CONFIRM_INPUT_KEY];
  if (typeof entry !== "object" || entry === null) return { answered: false, confirmed: false, action: null };
  const value = entry as { action?: unknown; content?: Record<string, unknown> };
  const action = typeof value.action === "string" ? value.action : null;
  const confirmed = action === "accept" && value.content?.confirm === true;
  return { answered: true, confirmed, action };
}

export type AnswerDeps = {
  loadRow: () => Promise<ReportTaskRow | null>;
  /** Re-reads the membership from the database now, not when the task started. */
  isMember: () => Promise<boolean>;
  continueRun: () => Promise<void>;
  declineRun: (reason: string) => Promise<void>;
  cancelRun: (reason: string) => Promise<void>;
};

export type AnswerOutcome =
  | { ok: true; outcome: "continued" | "declined" | "removed" }
  | { ok: false; reason: "not_found" | "not_waiting" | "no_answer" };

/**
 * Applies the user's answer to a task waiting in input_required.
 *
 * The caller must be the person who started the run (the row is loaded with
 * their company and user in the WHERE clause). Their membership is re-checked
 * before anything happens, so a user removed while the task waited stops the
 * run instead of confirming it.
 */
export async function applyTaskAnswer(
  deps: AnswerDeps,
  responses: Record<string, unknown> | undefined,
): Promise<AnswerOutcome> {
  const row = await deps.loadRow();
  if (!row) return { ok: false, reason: "not_found" };
  if (!(row.status === "running" && row.stage === "waiting for confirmation")) {
    return { ok: false, reason: "not_waiting" };
  }
  const answer = readConfirmation(responses);
  if (!answer.answered) return { ok: false, reason: "no_answer" };

  if (!(await deps.isMember())) {
    await deps.cancelRun("The person who started this report is no longer a member of the company. The task was cancelled.");
    return { ok: true, outcome: "removed" };
  }
  if (answer.confirmed) {
    await deps.continueRun();
    return { ok: true, outcome: "continued" };
  }
  await deps.declineRun(
    answer.action === "decline"
      ? "The user declined this long report. It was cancelled."
      : "The user did not confirm this long report. It was cancelled.",
  );
  return { ok: true, outcome: "declined" };
}

// --- SQL (the company and owner are always in the WHERE clause) ---------------

export const GET_TASK_SQL = `select org_id, id, owner_user_id, report_year, report_months, status, stage, summary, error, totals, expected_orders, created_at, updated_at
   from sales.reports
  where org_id = $1 and id = $2 and owner_user_id = $3`;

export const COUNT_ORDERS_SQL = `select count(*)::int as n
   from sales.orders
  where org_id = $1 and order_date >= $2::date and order_date < $3::date`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A guessed or malformed ID still reaches the handler, so it gets the same
// "not found" answer as a real ID from another company.
const taskIdSchema = z.object({ taskId: z.string().min(1).max(200).describe("The task ID returned when the report was started.") });
const updateSchema = z.object({
  taskId: z.string().min(1).max(200),
  inputResponses: z.record(z.string(), z.unknown()),
});

function notFound(): ProtocolError {
  return new ProtocolError(TASK_NOT_FOUND, "No task with this ID was started by your account.");
}

function loadRow(scope: TenantScope, tenant: TenantContext, taskId: string): Promise<ReportTaskRow | null> {
  return forTenant(scope, async (db) => {
    const r = await db.query(GET_TASK_SQL, [tenant.orgId, taskId, tenant.userId]);
    return (r.rows[0] as ReportTaskRow | undefined) ?? null;
  });
}

/**
 * Registers tasks/get, tasks/update and tasks/cancel on the request protocol.
 * The Tasks extension's methods are not in the SDK's 2026 wire registry, so
 * each one is registered with the schema it validates, which is also what
 * makes the era gate route an extension method to a handler.
 */
export function registerReportTaskHandlers(server: McpServer, env: TaskEnv, tenant: TenantContext, authInfo?: AuthInfo): void {
  const protocol = server.server;
  const routed = () => scopeFor(env as never, tenant);

  // tasks/* are extension methods, so the SDK's per-tool scope resolver does not
  // see them. Check the token's scope here, with the same scopes the report
  // tools use: reading a task needs reports:read, changing or cancelling one
  // needs reports:write. Unit tests call this without authInfo; a live request
  // always arrives with it from src/index.ts.
  const requireScope = (scope: "reports:read" | "reports:write") => {
    if (authInfo === undefined) return;
    if (hasScope(authInfo, scope)) return;
    throw new ProtocolError(
      -32003,
      `Forbidden (403): this connection's token does not include the "${scope}" scope. Reconnect and approve it.`,
    );
  };

  const loader = (taskId: string) => async (): Promise<ReportTaskRow | null> => {
    const scope = routed();
    // Fail closed: no database access means no task information at all.
    if (!scope.ok) return null;
    return loadRow(scope.scope, tenant, taskId);
  };

  const instance = (taskId: string) => {
    if (!env.SALES_REPORT) return null;
    return env.SALES_REPORT.get(taskId);
  };

  const stopRun = async (taskId: string): Promise<void> => {
    const inst = instance(taskId);
    if (!inst) throw new ProtocolError(-32603, "The report workflow is not configured.");
    await inst.terminate();
  };

  protocol.setRequestHandler("tasks/get", { params: taskIdSchema }, async (params) => {
    requireScope("reports:read");
    const row = await loader(params.taskId)();
    if (!row || !taskAccess(row, tenant)) throw notFound();
    let status: string | null = null;
    try {
      status = (await instance(params.taskId)?.status())?.status ?? null;
    } catch {
      status = null; // retention can drop an old instance; the row still answers
    }
    return { resultType: "complete", ...taskDetail(row, status) };
  });

  protocol.setRequestHandler("tasks/update", { params: updateSchema }, async (params) => {
    requireScope("reports:write");
    const scope = routed();
    if (!scope.ok) throw new ProtocolError(-32603, "The report database is not configured.");
    const send = async (confirmed: boolean, reason?: string) => {
      const inst = instance(params.taskId);
      if (!inst) throw new ProtocolError(-32603, "The report workflow is not configured.");
      await inst.sendEvent({ type: CONFIRM_EVENT, payload: { confirmed, userId: tenant.userId, reason } });
    };
    const outcome = await applyTaskAnswer(
      {
        loadRow: loader(params.taskId),
        isMember: async () => (await membershipFor(env as never, tenant.orgId, tenant.userId)) !== null,
        continueRun: () => send(true),
        declineRun: (reason) => send(false, reason),
        cancelRun: async (reason) => {
          try {
            await stopRun(params.taskId);
          } catch {
            // already stopped; still record the cancellation below
          }
          await cancelReport(scope.scope, tenant.orgId, tenant.userId, params.taskId, reason);
        },
      },
      params.inputResponses,
    );
    if (!outcome.ok) {
      const message =
        outcome.reason === "not_found"
          ? "No task with this ID was started by your account."
          : outcome.reason === "not_waiting"
            ? "This task is not waiting for input."
            : "The update carried no answer for this task's request.";
      const code = outcome.reason === "not_found" ? TASK_NOT_FOUND : -32602;
      throw new ProtocolError(code, message);
    }
    return {}; // an empty acknowledgement; the SDK stamps resultType "complete"
  });

  protocol.setRequestHandler("tasks/cancel", { params: taskIdSchema }, async (params) => {
    requireScope("reports:write");
    const row = await loader(params.taskId)();
    if (!row || !taskAccess(row, tenant)) throw notFound();
    const scope = routed();
    if (!scope.ok) throw new ProtocolError(-32603, "The report database is not configured.");
    const outcome = await cancelTask({
      loadRow: async () => row,
      terminate: () => stopRun(params.taskId),
      markCancelled: (reason) => cancelReport(scope.scope, tenant.orgId, tenant.userId, params.taskId, reason),
    });
    if (!outcome.ok) throw notFound();
    return {};
  });
}
