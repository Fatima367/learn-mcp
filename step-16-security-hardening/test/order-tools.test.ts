import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";
import {
  LIST_ORDERS_SQL,
  containsPattern,
  decodeCursor,
  encodeCursor,
  isIsoDate,
  listOrdersParams,
  summaryParams,
  summarySql,
} from "../src/order-queries";

// Tool-level checks that need no database. The test env has no HYPERDRIVE
// binding, so any call that reached the query step would report "not
// configured". Input checks run first, so they never get that far.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const MCP_URL = "https://example.com/mcp";
const TENANT: TenantContext = { orgId: "org-tests", userId: "user-tests", role: "member", tier: "shared" };

async function callMcp(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, TENANT)(
    new Request(MCP_URL, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const callTool = (name: string, args: object) =>
  callMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

describe("order tools: registration", () => {
  it("registers list_orders and get_sales_summary as read-only", async () => {
    const payload = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = payload.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    for (const name of ["list_orders", "get_sales_summary"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is registered`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, `${name} is read-only`).toBe(true);
    }
  });

  it("limits the summary grouping to month, product or customer", async () => {
    const payload = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tool = (payload.result.tools as any[]).find((t) => t.name === "get_sales_summary");
    expect(tool.inputSchema.properties.groupBy.enum).toEqual(["month", "product", "customer"]);
  });
});

describe("order tools: input checks run before any query", () => {
  it("rejects a date range that runs backwards", async () => {
    const payload = await callTool("list_orders", { fromDate: "2026-06-01", toDate: "2026-01-01" });
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("fromDate is after toDate");
  });

  it("rejects an impossible calendar date", async () => {
    const payload = await callTool("list_orders", { fromDate: "2026-02-31" });
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });

  it("rejects a cursor this server did not issue", async () => {
    const payload = await callTool("list_orders", { cursor: "not-a-cursor" });
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("cursor is not valid");
  });

  it("rejects a limit above the page maximum", async () => {
    const payload = await callTool("list_orders", { limit: 500 });
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });

  it("rejects a group-by value outside the fixed list", async () => {
    const payload = await callTool("get_sales_summary", { groupBy: "customer_email; drop table x" });
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });
});

describe("order queries: pure helpers", () => {
  it("accepts only real YYYY-MM-DD dates", () => {
    expect(isIsoDate("2026-12-03")).toBe(true);
    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("03/12/2026")).toBe(false);
  });

  it("escapes LIKE wildcards so they match literally", () => {
    expect(containsPattern("100%")).toBe("%100\\%%");
    expect(containsPattern("a_b")).toBe("%a\\_b%");
  });

  it("round-trips a cursor and rejects forged ones", () => {
    const cursor = { date: "2026-03-04", id: "42" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    expect(decodeCursor(Buffer.from('{"d":"x","i":"1"}').toString("base64url"))).toBeNull();
    expect(decodeCursor(Buffer.from('{"d":"2026-03-04","i":"1; drop"}').toString("base64url"))).toBeNull();
    expect(decodeCursor("%%%")).toBeNull();
  });

  it("passes the company as $1 and the limit as the last parameter", () => {
    const params = listOrdersParams("org-a", { fromDate: null, toDate: null, customer: null, product: null }, null, 10);
    expect(params[0]).toBe("org-a");
    expect(params[params.length - 1]).toBe(11);
    expect(LIST_ORDERS_SQL).toContain("o.org_id = $1");
  });

  it("builds every summary query with the company filter and a fixed group key", () => {
    for (const group of ["month", "product", "customer"] as const) {
      const sql = summarySql(group);
      expect(sql).toContain("oi.org_id = $1");
      expect(sql).not.toMatch(/\$[7-9]/);
    }
    expect(summaryParams("org-a", { fromDate: null, toDate: null, customer: null, product: null }, 12)).toHaveLength(6);
    expect(summaryParams("org-a", { fromDate: null, toDate: null, customer: null, product: null }, null)).toHaveLength(5);
  });
});
