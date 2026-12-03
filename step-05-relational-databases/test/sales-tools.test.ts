import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

// These tests cover the parts of the sales tools that do not need a database:
// the tool list, the read-only flags, and that only named questions are
// accepted. The SQL itself is tested against a real Postgres database.
//
// These tests must never reach a database. wrangler reads .dev.vars during
// tests, and .dev.vars holds the real DATABASE_URL for local runs. So every
// call here uses a copy of the test env with DATABASE_URL removed. A test
// that reached Neon would make these tests depend on the network.
const testEnv = { ...env, DATABASE_URL: undefined } as unknown as typeof env;

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const MCP_URL = "https://example.com/mcp";
const TENANT: TenantContext = { orgId: "org-tests", userId: "user-tests", role: "member" };

async function callMcp(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, TENANT)(
    new Request(MCP_URL, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const TOOLS_CALL = (name: string, args: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("sales tools: registration", () => {
  it("lists the three sales tools, each marked read-only", async () => {
    const payload = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = payload.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is registered`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, `${name} is read-only`).toBe(true);
    }
  });

  it("offers the ten named questions as the only allowed values", async () => {
    const payload = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tool = (payload.result.tools as any[]).find((t) => t.name === "answer_business_question");
    const questionSchema = tool.inputSchema.properties.question;
    expect(questionSchema.enum).toHaveLength(10);
    expect(questionSchema.enum).toContain("monthly_revenue");
    expect(questionSchema.enum).toContain("top_products");
  });
});

describe("sales tools: input is limited to named questions", () => {
  it("rejects SQL typed in place of a question name", async () => {
    const payload = await callMcp(
      TOOLS_CALL("answer_business_question", { question: "select * from sales.orders" }),
    );
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });

  it("rejects an unknown question name in compare_designs", async () => {
    const payload = await callMcp(TOOLS_CALL("compare_designs", { question: "drop_table_orders" }));
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });

  it("rejects a limit above 50", async () => {
    const payload = await callMcp(
      TOOLS_CALL("answer_business_question", { question: "monthly_revenue", limit: 500 }),
    );
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });
});

describe("sales tools: without a configured database", () => {
  // The test Worker has no DATABASE_URL, so each tool must say so plainly
  // instead of failing with a crash.
  it("answer_business_question explains that the database is not configured", async () => {
    const payload = await callMcp(
      TOOLS_CALL("answer_business_question", { question: "monthly_revenue" }),
    );
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });

  it("describe_schema explains that the database is not configured", async () => {
    const payload = await callMcp(TOOLS_CALL("describe_schema", {}));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });

  it("compare_designs explains that the database is not configured", async () => {
    const payload = await callMcp(TOOLS_CALL("compare_designs", { question: "top_products" }));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });
});
