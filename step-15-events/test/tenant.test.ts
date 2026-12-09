// Tenant isolation tests.
//
// These call the MCP handler directly with a tenant the test controls, which is
// exactly what src/index.ts does after it has verified the token. That keeps
// the test about the rule ("one user cannot touch another user's notes") rather
// than about minting an OAuth token.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const alice: TenantContext = { orgId: "org-isolation", userId: "alice", role: "member", tier: "shared" };
const bob: TenantContext = { orgId: "org-isolation", userId: "bob", role: "member", tier: "shared" };

async function call(tenant: TenantContext, params: object): Promise<any> {
  const res = await createTenantHandler(env, tenant)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(params),
    }),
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

describe("note isolation", () => {
  it("stores notes under the company and user prefix", async () => {
    const created = await call(alice, TOOLS_CALL("create_note", {
      title: "Alice pricing call",
      body: "Ali wants pricing by Friday.",
    }));
    const id = created.result.structuredContent.id;

    // The key itself carries the tenant, which is what makes prefix listing safe.
    const key = `org:${alice.orgId}:user:${alice.userId}:note:${id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("one user cannot read another user's note", async () => {
    const created = await call(alice, TOOLS_CALL("create_note", {
      title: "Alice private note",
      body: "Only Alice should see this.",
    }));
    const id = created.result.structuredContent.id;

    // Alice can read her own note.
    const own = await call(alice, TOOLS_CALL("get_note", { id }));
    expect(own.result.isError).toBeUndefined();
    expect(own.result.structuredContent.title).toBe("Alice private note");

    // Bob, in the same company, cannot, and gets the same "not found" answer as
    // for a note that does not exist, so the tool leaks nothing.
    const other = await call(bob, TOOLS_CALL("get_note", { id }));
    expect(other.result.isError).toBe(true);
    expect(other.result.content[0].text).toMatch(/not found/i);

    // Bob's list does not include it either.
    const list = await call(bob, TOOLS_CALL("list_notes", {}));
    const ids = list.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).not.toContain(id);
  });

  it("one user cannot delete another user's note", async () => {
    const created = await call(alice, TOOLS_CALL("create_note", {
      title: "Alice keeps this",
      body: "Bob must not remove it.",
    }));
    const id = created.result.structuredContent.id;

    const attempt = await call(bob, TOOLS_CALL("delete_note", { id, confirm: true }));
    expect(attempt.result.isError).toBe(true);

    const still = await call(alice, TOOLS_CALL("get_note", { id }));
    expect(still.result.structuredContent.title).toBe("Alice keeps this");
  });
});

describe("list_company_members", () => {
  it("refuses a member with a 403-style error", async () => {
    const res = await call(alice, TOOLS_CALL("list_company_members", {}));
    expect(res.result.isError).toBe(true);
    const text = String(res.result.content[0].text);
    expect(text).toMatch(/403/);
    expect(text).toMatch(/owner or admin/);
    expect(res.result.structuredContent.error).toBe("forbidden");
  });
});
