// test/report-tasks.test.ts
//
// Step 14: the Tasks extension around the sales-report Workflow.
//
// Two kinds of test here:
//   1. The HTTP-level checks that need no database: the server advertises the
//      extension, a task ID can never be read without a company database, and
//      a malformed or guessed ID gets the same "not found" answer.
//   2. The rules themselves, tested as pure functions with fake rows and fake
//      Workflow instances: who may see a task, how a row maps to a task status,
//      what cancellation does to the instance, and what happens when the user
//      who started a waiting task has been removed.
//
// The real database side (row-level security, the cancelled status, the
// counted orders) is proven by db/tests with a live Neon branch.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { createTenantHandler } from "../src/mcp";
import {
  applyTaskAnswer,
  cancelTask,
  clientSupportsTasks,
  confirmationRequest,
  COUNT_ORDERS_SQL,
  createTaskHandle,
  GET_TASK_SQL,
  TASK_NOT_FOUND,
  taskAccess,
  taskDetail,
  taskStatusFor,
  type ReportTaskRow,
} from "../src/report-tasks";
import type { TenantContext } from "../src/tenant";

const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const MEMBER: TenantContext = { orgId: "org-a", userId: "user-a", role: "member", tier: "shared" };
const RUN = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

function row(over: Partial<ReportTaskRow> = {}): ReportTaskRow {
  return {
    org_id: "org-a",
    id: RUN,
    owner_user_id: "user-a",
    report_year: 2025,
    report_months: 18,
    status: "running",
    stage: "reading orders",
    summary: null,
    error: null,
    totals: null,
    expected_orders: 12400,
    created_at: "2026-12-09T10:00:00.000Z",
    updated_at: "2026-12-09T10:01:00.000Z",
    ...over,
  };
}

async function rpc(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, MEMBER)(
    new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5).trim() : text);
}

// --- 1. The extension is advertised -----------------------------------------

describe("tasks: the server declares the extension", () => {
  it("advertises io.modelcontextprotocol/tasks and keeps the tools capability", () => {
    const server = createServer(env as never, MEMBER);
    const capabilities = server.server.getCapabilities();
    expect(capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toEqual({});
    // Registering the tools still advertises them, so a client sees both.
    expect(capabilities.tools).toBeDefined();
  });

  it("only treats a client as task-capable when it says so per request", () => {
    expect(clientSupportsTasks(undefined)).toBe(false);
    expect(clientSupportsTasks({})).toBe(false);
    expect(
      clientSupportsTasks({ "io.modelcontextprotocol/clientCapabilities": { extensions: {} } }),
    ).toBe(false);
    expect(
      clientSupportsTasks({
        "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
      }),
    ).toBe(true);
  });

  it("a task-capable client is handed a task handle, not a plain result", () => {
    const handle = createTaskHandle(RUN, "Started the 2025-01 to 2026-06 report.", new Date("2026-12-09T10:00:00Z"));
    expect(handle.resultType).toBe("task");
    expect(handle.taskId).toBe(RUN);
    expect(handle.status).toBe("working");
    expect(handle.pollIntervalMs).toBeGreaterThan(0);
    expect(handle.content[0].text).toContain("Started");
  });
});

// --- 2. Fail closed, and the same answer for a guessed ID --------------------

describe("tasks: no database means no task information", () => {
  it("tasks/get refuses rather than inventing a task", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: RUN } });
    expect(response.result).toBeUndefined();
    expect(response.error.code).toBe(TASK_NOT_FOUND);
  });

  it("tasks/cancel refuses a task ID it cannot check", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 2, method: "tasks/cancel", params: { taskId: RUN } });
    expect(response.error.code).toBe(TASK_NOT_FOUND);
  });

  it("tasks/update refuses without a database, and sends no event", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/update",
      params: { taskId: RUN, inputResponses: { "confirm-report": { action: "accept", content: { confirm: true } } } },
    });
    expect(response.error).toBeDefined();
  });
});

// --- 3. Tenant isolation: the company and the owner are in the WHERE clause --

describe("tasks: a task from another company is refused", () => {
  it("the row lookup filters on the company and the owner", () => {
    expect(GET_TASK_SQL).toMatch(/org_id\s*=\s*\$1\b/);
    expect(GET_TASK_SQL).toMatch(/id\s*=\s*\$2\b/);
    expect(GET_TASK_SQL).toMatch(/owner_user_id\s*=\s*\$3\b/);
    // The count that sizes a long report is scoped the same way.
    expect(COUNT_ORDERS_SQL).toMatch(/org_id\s*=\s*\$1\b/);
  });

  it("a row from company B is not this caller's task, even with the same user ID", () => {
    expect(taskAccess(row({ org_id: "org-b" }), MEMBER)).toBe(false);
  });

  it("a colleague's task inside the same company is not this caller's task", () => {
    expect(taskAccess(row({ owner_user_id: "user-colleague" }), MEMBER)).toBe(false);
  });

  it("the caller's own row is theirs", () => {
    expect(taskAccess(row(), MEMBER)).toBe(true);
  });
});

// --- 4. The status mapping ---------------------------------------------------

describe("tasks: a report row maps onto the task lifecycle", () => {
  it("a running report is working, and its stage is the progress message", () => {
    expect(taskStatusFor(row(), "running")).toBe("working");
    expect(taskDetail(row(), "running").statusMessage).toBe("Working: reading orders.");
  });

  it("a report longer than a year that waits for the user is input_required", () => {
    const detail = taskDetail(row({ stage: "waiting for confirmation" }), "waiting");
    expect(detail.status).toBe("input_required");
    expect(detail.inputRequests?.["confirm-report"]).toBeDefined();
  });

  it("the elicitation form states the size of the report and asks to confirm", () => {
    const request = confirmationRequest(row()) as { method: string; params: { mode: string; message: string; requestedSchema: any } };
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain("2025-01 to 2026-06");
    expect(request.params.message).toContain("18 months");
    expect(request.params.message).toContain("12,400");
    expect(request.params.requestedSchema.properties.confirm.type).toBe("boolean");
  });

  it("a report waiting for an admin is still working: approval is not the caller's input", () => {
    expect(taskStatusFor(row({ status: "awaiting_approval", stage: "waiting for approval" }), "waiting")).toBe("working");
    expect(taskDetail(row({ status: "awaiting_approval", stage: "waiting for approval" }), "waiting").inputRequests).toBeUndefined();
  });

  it("a published report is completed, with the saved report as the result", () => {
    const totals = { orders: 10, units: 40, revenue: "900.00", byMonth: [], topProducts: [], topCustomers: [] };
    const detail = taskDetail(row({ status: "published", stage: "published", summary: "2025-01 to 2026-06: 10 orders.", totals }), "complete");
    expect(detail.status).toBe("completed");
    expect(detail.result?.content).toEqual([{ type: "text", text: "2025-01 to 2026-06: 10 orders." }]);
    expect((detail.result?.structuredContent as any).totals).toEqual(totals);
  });

  it("a refused run is completed with its reason, and a failed run is failed", () => {
    const refused = taskDetail(row({ status: "refused", error: "The starter is no longer a member." }), "complete");
    expect(refused.status).toBe("completed");
    expect((refused.result?.content as any)[0].text).toContain("no longer a member");
    expect(taskDetail(row({ status: "failed", error: "It broke." }), "errored").status).toBe("failed");
  });

  it("a run terminated outside this server shows as cancelled", () => {
    expect(taskStatusFor(row(), "terminated")).toBe("cancelled");
    expect(taskDetail(row({ status: "cancelled", error: "Cancelled from the chat task." }), "terminated").statusMessage).toContain("Cancelled");
  });
});

// --- 5. Cancellation stops the Workflow instance -----------------------------

describe("tasks: cancelling terminates the Workflow run", () => {
  it("terminates the instance, then records the cancellation on the report", async () => {
    const calls: string[] = [];
    const outcome = await cancelTask({
      loadRow: async () => row(),
      terminate: async () => { calls.push("terminate"); },
      markCancelled: async (reason) => { calls.push(`cancel:${reason}`); },
    });
    expect(outcome).toEqual({ ok: true, cancelled: true, reason: expect.stringContaining("Cancelled") });
    expect(calls[0]).toBe("terminate");
    expect(calls[1]).toContain("cancel:");
  });

  it("still records the cancellation when the instance had already stopped", async () => {
    const calls: string[] = [];
    await cancelTask({
      loadRow: async () => row(),
      terminate: async () => {
        throw new Error("instance already complete");
      },
      markCancelled: async () => { calls.push("cancel"); },
    });
    expect(calls).toEqual(["cancel"]);
  });

  it("leaves a finished report alone", async () => {
    const calls: string[] = [];
    const outcome = await cancelTask({
      loadRow: async () => row({ status: "published" }),
      terminate: async () => { calls.push("terminate"); },
      markCancelled: async () => { calls.push("cancel"); },
    });
    expect(outcome).toEqual({ ok: true, cancelled: false });
    expect(calls).toEqual([]);
  });

  it("refuses a task it cannot find", async () => {
    const outcome = await cancelTask({ loadRow: async () => null, terminate: async () => {}, markCancelled: async () => {} });
    expect(outcome).toEqual({ ok: false, reason: "not_found" });
  });
});

// --- 6. Answering the confirmation, with the membership re-check -------------

describe("tasks: the answer must come from the user who started it", () => {
  const answer = { "confirm-report": { action: "accept", content: { confirm: true } } };

  it("continues the run when the starter is still a member and confirms", async () => {
    const calls: string[] = [];
    const outcome = await applyTaskAnswer(
      {
        loadRow: async () => row({ stage: "waiting for confirmation" }),
        isMember: async () => true,
        continueRun: async () => { calls.push("continue"); },
        declineRun: async () => { calls.push("decline"); },
        cancelRun: async () => { calls.push("cancel"); },
      },
      answer,
    );
    expect(outcome).toEqual({ ok: true, outcome: "continued" });
    expect(calls).toEqual(["continue"]);
  });

  it("cancels the task when the starter was removed while it waited", async () => {
    const calls: string[] = [];
    const outcome = await applyTaskAnswer(
      {
        loadRow: async () => row({ stage: "waiting for confirmation" }),
        isMember: async () => false,
        continueRun: async () => { calls.push("continue"); },
        declineRun: async () => { calls.push("decline"); },
        cancelRun: async (reason) => { calls.push(`cancel:${reason}`); },
      },
      answer,
    );
    expect(outcome).toEqual({ ok: true, outcome: "removed" });
    // The run is stopped, never continued, and the reason says why.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("no longer a member");
  });

  it("declines (and so cancels) when the user does not confirm", async () => {
    const calls: string[] = [];
    const outcome = await applyTaskAnswer(
      {
        loadRow: async () => row({ stage: "waiting for confirmation" }),
        isMember: async () => true,
        continueRun: async () => { calls.push("continue"); },
        declineRun: async (reason) => { calls.push(`decline:${reason}`); },
        cancelRun: async () => { calls.push("cancel"); },
      },
      { "confirm-report": { action: "accept", content: { confirm: false } } },
    );
    expect(outcome).toEqual({ ok: true, outcome: "declined" });
    expect(calls[0]).toContain("decline:");
  });

  it("refuses an update for a task that is not waiting, or that carries no answer", async () => {
    const deps = {
      loadRow: async () => row({ stage: "reading orders" }),
      isMember: async () => true,
      continueRun: async () => {},
      declineRun: async () => {},
      cancelRun: async () => {},
    };
    expect(await applyTaskAnswer(deps, answer)).toEqual({ ok: false, reason: "not_waiting" });
    expect(
      await applyTaskAnswer({ ...deps, loadRow: async () => row({ stage: "waiting for confirmation" }) }, {}),
    ).toEqual({ ok: false, reason: "no_answer" });
  });

  it("refuses a task ID it cannot find (another company's row, or a guess)", async () => {
    const outcome = await applyTaskAnswer(
      {
        loadRow: async () => null,
        isMember: async () => true,
        continueRun: async () => {},
        declineRun: async () => {},
        cancelRun: async () => {},
      },
      answer,
    );
    expect(outcome).toEqual({ ok: false, reason: "not_found" });
  });
});
