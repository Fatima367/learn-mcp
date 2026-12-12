// The checks the Claude directory asks for, run against the live tool list:
// every tool has a title, and every tool says whether it is read-only or destructive.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const tenant: TenantContext = { orgId: "company-directory", userId: "dir-user", role: "owner", tier: "shared" };

async function tools(): Promise<any[]> {
  const res = await createTenantHandler(env, tenant)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5).trim() : text).result.tools;
}

describe("Claude directory checklist", () => {
  it("every tool has a title", async () => {
    const list = await tools();
    expect(list.length).toBeGreaterThan(30);
    expect(list.filter((t) => !t.title).map((t) => t.name)).toEqual([]);
  });

  it("every tool says whether it only reads or can change data", async () => {
    const list = await tools();
    const missing = list.filter((t) => t.annotations?.readOnlyHint !== true && t.annotations?.destructiveHint !== true && t.annotations?.readOnlyHint !== false);
    expect(missing.map((t) => t.name)).toEqual([]);
  });
});
