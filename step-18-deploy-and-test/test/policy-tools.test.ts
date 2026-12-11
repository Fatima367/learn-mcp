import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

// Like the sales tool tests: nothing here reaches a database. HYPERDRIVE is
// removed from the test env, so the tools report "not configured" and never
// open a connection. The embedder is the deterministic test one (EMBEDDER=test).
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const MCP_URL = "https://example.com/mcp";
const ADMIN: TenantContext = { orgId: "org-tests", userId: "user-admin", role: "admin", tier: "shared" };
const MEMBER: TenantContext = { orgId: "org-tests", userId: "user-member", role: "member", tier: "shared" };

async function callMcp(tenant: TenantContext, params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, tenant)(
    new Request(MCP_URL, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const call = (name: string, args: object) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

describe("policy tools: registration", () => {
  it("lists the search tools as read-only and the upload as a destructive write", async () => {
    const payload = await callMcp(MEMBER, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = payload.result.tools as { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    for (const name of ["search_sales_policy", "find_products"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, `${name} is read-only`).toBe(true);
    }
    const upload = tools.find((t) => t.name === "add_policy_document");
    expect(upload?.annotations?.readOnlyHint).toBe(false);
    expect(upload?.annotations?.destructiveHint).toBe(true);
  });
});

describe("policy tools: who may do what", () => {
  it("refuses a member who tries to add a policy document, with a clear 403", async () => {
    const payload = await callMcp(MEMBER, call("add_policy_document", { name: "returns", text: "1. Thirty days." }));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("Forbidden (403)");
    expect(payload.result.content[0].text).toContain("owner or admin");
  });

  it("refuses a document that is too large, with the limit named", async () => {
    const payload = await callMcp(ADMIN, call("add_policy_document", { name: "huge", text: "1. " + "x".repeat(21_000) }));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("too large");
    expect(payload.result.content[0].text).toContain("20000");
  });

  it("rejects a document name with spaces or capitals before any work", async () => {
    const payload = await callMcp(ADMIN, call("add_policy_document", { name: "Bad Name!", text: "1. x" }));
    expect(payload.error ?? payload.result?.isError).toBeTruthy();
  });
});

describe("policy tools: search fails closed without a database", () => {
  it("search_sales_policy reports that the database is not configured", async () => {
    const payload = await callMcp(MEMBER, call("search_sales_policy", { question: "Can I give a 15% discount?" }));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });

  it("find_products reports that the database is not configured", async () => {
    const payload = await callMcp(MEMBER, call("find_products", { question: "something for a desk" }));
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });
});
