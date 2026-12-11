// test/tasks-wire.test.ts
//
// The Tasks wire check: what a 2026-07-28 client actually receives.
//
// The SDK has no Tasks runtime, so the extension's shapes are hand-built in
// src/report-tasks.ts. This test posts real 2026-era requests (envelope in
// _meta, Mcp-Method/Mcp-Name headers) and asserts the bytes on the wire:
//
//   * server/discover advertises io.modelcontextprotocol/tasks next to tools
//   * a tool may answer with a task handle (resultType "task", taskId, ...)
//   * a tasks/get handler's flat DetailedTask result survives encoding
//
// The handlers here are small stand-ins, so the test needs no database.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createTaskHandle, TASKS_EXTENSION } from "../src/report-tasks";

const VERSION = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } },
};
const RUN = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

function probeServer(): McpServer {
  const server = new McpServer(
    { name: "wire-probe", version: "0" },
    { capabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
  );
  // Stand-in for start_sales_report: a tool that answers with a task handle.
  server.registerTool("start_a_task", { inputSchema: {} }, async () => createTaskHandle(RUN, "Started.", new Date()));
  // Stand-in for tasks/get: the flat DetailedTask shape, plus resultType.
  server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string() }) }, async () => ({
    resultType: "complete",
    taskId: RUN,
    status: "working",
    statusMessage: "Working: reading orders.",
    createdAt: "2026-12-09T10:00:00.000Z",
    lastUpdatedAt: "2026-12-09T10:01:00.000Z",
    ttlMs: null,
    pollIntervalMs: 2000,
  }));
  return server;
}

async function send(body: { method: string; params?: Record<string, unknown> }): Promise<any> {
  const handler = createMcpHandler(() => probeServer());
  const taskId = typeof body.params?.taskId === "string" ? (body.params.taskId as string) : undefined;
  const toolName = typeof body.params?.name === "string" ? (body.params.name as string) : undefined;
  const res = await handler.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION,
        "Mcp-Method": body.method,
        // SEP-2243: the task ID (or tool name) in the body must match this header.
        ...((taskId ?? toolName) ? { "Mcp-Name": taskId ?? toolName } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: body.method, params: { ...body.params, _meta: ENVELOPE } }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5).trim() : text);
}

describe("tasks on the wire (2026-07-28)", () => {
  it("server/discover advertises the extension and the tools", async () => {
    const response = await send({ method: "server/discover", params: {} });
    expect(response.result.capabilities.extensions[TASKS_EXTENSION]).toEqual({});
    expect(response.result.capabilities.tools).toBeDefined();
  });

  it("a task-capable client receives a task handle, not the tool's ordinary result", async () => {
    const response = await send({ method: "tools/call", params: { name: "start_a_task", arguments: {} } });
    expect(response.result.resultType).toBe("task");
    expect(response.result.taskId).toBe(RUN);
    expect(response.result.status).toBe("working");
    expect(response.result.ttlMs).toBeNull();
    expect(response.result.pollIntervalMs).toBe(2000);
  });

  it("tasks/get returns the flat task detail with resultType", async () => {
    const response = await send({ method: "tasks/get", params: { taskId: RUN } });
    expect(response.result.resultType).toBe("complete");
    expect(response.result.status).toBe("working");
    expect(response.result.taskId).toBe(RUN);
  });
});
