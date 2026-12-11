// Integration tests over MCP (JSON-RPC), as two users of one company.
//
// Each request goes through the same MCP server the Worker uses (createTenantHandler),
// with a tenant that the verified token would have produced. The token check itself
// is covered by test/auth.test.ts, which calls the real Worker through SELF.fetch.
//
// What these tests prove, end to end over MCP:
//   1. A user's notes are visible to that user only.
//   2. A user cannot read, delete or list another user's data by guessing an ID.
//   3. No tool asks the caller for a company or user ID (AGENTS.md: tenant comes from the token).

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const ORG = "org-two-users-step17";
const ana: TenantContext = { orgId: ORG, userId: "ana-user", role: "member", tier: "shared" };
const ben: TenantContext = { orgId: ORG, userId: "ben-user", role: "member", tier: "shared" };

let nextId = 1;

/** Sends one JSON-RPC request as the given tenant and returns the parsed reply. */
async function rpc(tenant: TenantContext, method: string, params?: object): Promise<any> {
  const res = await createTenantHandler(env, tenant)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function callTool(tenant: TenantContext, name: string, args: object): Promise<any> {
  return rpc(tenant, "tools/call", { name, arguments: args });
}

/** True only when the reply is an explicit refusal: a JSON-RPC error, or a tool result with isError set. */
function wasRefused(reply: any): boolean {
  return reply.error !== undefined || reply.result?.isError === true;
}

/** Everything a tool returned, as one string, so a test can check what a user could see. */
function visibleText(reply: any): string {
  return JSON.stringify(reply.result ?? reply.error ?? reply);
}

describe("two users, one company, over MCP", () => {
  it("each user's note is visible to its owner", async () => {
    const anaNote = await callTool(ana, "create_note", {
      title: "Ana's renewal plan",
      body: "Ana will call the Cedar Ridge buyer on Monday.",
    });
    const benNote = await callTool(ben, "create_note", {
      title: "Ben's discount idea",
      body: "Ben wants a 5% discount for Brightline.",
    });

    expect(anaNote.result).toBeDefined();
    expect(benNote.result).toBeDefined();

    const anaList = visibleText(await callTool(ana, "list_notes", {}));
    expect(anaList).toContain("Ana's renewal plan");

    const benList = visibleText(await callTool(ben, "list_notes", {}));
    expect(benList).toContain("Ben's discount idea");
  });

  it("a user's list never shows the other user's notes", async () => {
    await callTool(ana, "create_note", { title: "Ana only: pricing", body: "Ana's pricing notes." });
    await callTool(ben, "create_note", { title: "Ben only: pricing", body: "Ben's pricing notes." });

    const anaList = visibleText(await callTool(ana, "list_notes", {}));
    const benList = visibleText(await callTool(ben, "list_notes", {}));

    expect(anaList).not.toContain("Ben only: pricing");
    expect(benList).not.toContain("Ana only: pricing");
  });

  it("Ben cannot read Ana's note by guessing its ID over MCP", async () => {
    const created = await callTool(ana, "create_note", {
      title: "Ana secret",
      body: "Do not show Ben this.",
    });
    const anaNoteId = created.result.structuredContent.id;

    const seenByBen = await callTool(ben, "get_note", { id: anaNoteId });
    expect(visibleText(seenByBen)).not.toContain("Do not show Ben this.");
    expect(wasRefused(seenByBen), "Ben's get_note must be refused").toBe(true);
  });

  it("Ben cannot delete Ana's note, and Ana's note survives", async () => {
    const created = await callTool(ana, "create_note", {
      title: "Ana keeper",
      body: "This must survive Ben's delete attempt.",
    });
    const anaNoteId = created.result.structuredContent.id;

    const benDelete = await callTool(ben, "delete_note", { id: anaNoteId });
    expect(wasRefused(benDelete), "Ben's delete_note must be refused").toBe(true);

    const stillThere = await callTool(ana, "get_note", { id: anaNoteId });
    expect(visibleText(stillThere)).toContain("This must survive Ben's delete attempt.");
  });

  it("the tool list is the same for both users and offers no tenant input", async () => {
    const anaTools = await rpc(ana, "tools/list", {});
    const benTools = await rpc(ben, "tools/list", {});

    const names = (reply: any) => reply.result.tools.map((t: any) => t.name).sort();
    expect(names(anaTools)).toEqual(names(benTools));
    expect(names(anaTools)).toContain("create_note");

    // AGENTS.md: no tool or prompt takes a company or user ID as input.
    const forbidden = ["orgId", "org_id", "userId", "user_id", "companyId", "tenantId"];
    for (const tool of anaTools.result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const bad of forbidden) {
        expect(props, `${tool.name} must not take ${bad}`).not.toContain(bad);
      }
    }
  });
});
