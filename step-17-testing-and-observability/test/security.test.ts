// test/security.test.ts
//
// Step 16's request-wide guards, tested without a database:
//   * the verified token's claims become AuthInfo (scopes, client id, expiry)
//     and the raw token is never retained
//   * a tool call needs its tool's scope; a token without it gets a 403 that
//     names the missing scope, before the tool runs
//   * every tool call writes one audit line with who/tool/outcome, and never
//     the arguments, a note body or a secret

import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTenantHandler } from "../src/mcp";
import {
  authInfoFromClaims,
  requiredScopeFor,
  scopesFromClaims,
  TOOL_SCOPES,
} from "../src/security";
import type { TenantContext } from "../src/tenant";

const testEnv = env as unknown as typeof env;
const MCP_URL = "https://example.com/mcp";
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const TENANT: TenantContext = { orgId: "org-security", userId: "user-security", role: "member", tier: "shared" };

async function call(
  name: string,
  args: object,
  authInfo?: Parameters<typeof createTenantHandler>[2],
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await createTenantHandler(testEnv, TENANT, authInfo)(
    new Request(MCP_URL, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return { status: res.status, body: JSON.parse(line ? line.slice(5) : text), headers: res.headers };
}

async function rpc(method: string, params: object = {}, authInfo?: Parameters<typeof createTenantHandler>[2]): Promise<any> {
  const res = await createTenantHandler(testEnv, TENANT, authInfo)(
    new Request(MCP_URL, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text);
}

function tokenWith(scopes: string[]) {
  return {
    token: "not-the-real-token",
    clientId: "test-client",
    scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL(MCP_URL),
  };
}

describe("token claims become AuthInfo without keeping the raw token", () => {
  it("reads space-separated scopes, the client id and the expiry", () => {
    const claims = { scope: "sales:read  notes:write", client_id: "client-1", exp: 1_900_000_000 };
    const info = authInfoFromClaims(claims, MCP_URL);
    expect(info.scopes).toEqual(["sales:read", "notes:write"]);
    expect(info.clientId).toBe("client-1");
    expect(info.expiresAt).toBe(1_900_000_000);
    expect(info.token).not.toContain("client-1");
    expect(info.resource?.toString()).toBe(MCP_URL);
  });

  it("treats a missing scope claim as no scopes, never as all scopes", () => {
    expect(scopesFromClaims({})).toEqual([]);
    expect(scopesFromClaims({ scope: 42 })).toEqual([]);
  });

  it("maps a tool call to exactly one scope, and an unknown tool to none", () => {
    expect(requiredScopeFor({ method: "tools/call", params: { name: "create_order" } } as never)).toBe("sales:write");
    expect(requiredScopeFor({ method: "tools/call", params: { name: "no_such_tool" } } as never)).toBeUndefined();
    expect(requiredScopeFor({ method: "resources/read", params: { uri: "note://abc" } } as never)).toBe("notes:read");
    expect(requiredScopeFor({ method: "tools/list", params: {} } as never)).toBeUndefined();
  });

  it("has a scope for every destructive tool", () => {
    for (const tool of ["delete_note", "clear_draft", "unsubscribe_events", "bulk_import_orders", "create_order"]) {
      expect(TOOL_SCOPES[tool], tool).toBeDefined();
    }
  });

  it("maps every registered tool to exactly one scope, and names no tool that is gone", async () => {
    const listed = await rpc("tools/list");
    const names: string[] = listed.result.tools.map((tool: { name: string }) => tool.name).sort();
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) expect(TOOL_SCOPES[name], name).toBeDefined();
    for (const name of Object.keys(TOOL_SCOPES)) expect(names, name).toContain(name);
  });
});

describe("per-tool scopes are enforced before the tool runs", () => {
  it("refuses a write with a token that carries only the read scope", async () => {
    const res = await call("create_note", { title: "x", body: "y" }, tokenWith(["notes:read"]));
    expect(res.status).toBe(403);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("notes:write");
    // The tool never ran: no note exists to show.
    expect(JSON.stringify(res.body)).not.toContain('"id"');
  });

  it("allows a read with the read scope", async () => {
    const res = await call("list_notes", {}, tokenWith(["notes:read"]));
    expect(res.status).toBe(200);
    expect(res.body.result).toBeDefined();
  });
});

describe("audit lines have who/tool/outcome and no arguments or secrets", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs one audit line per tool call", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await call("list_notes", {}, tokenWith(["notes:read"]));
    const lines = spy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes("audit_tool_call"))
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "audit_tool_call",
      orgId: TENANT.orgId,
      userId: TENANT.userId,
      tool: "list_notes",
      outcome: "ok",
    });
    expect(lines[0].durationMs).toBeTypeOf("number");
    // Self-contained time, so the line still says when it happened if it is
    // copied out of the log store.
    expect(new Date(lines[0].at).toISOString()).toBe(lines[0].at);
  });

  it("does not log the arguments or the note body", async () => {
    const secretBody = "salary details and a private address";
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await call("create_note", { title: "Private", body: secretBody }, tokenWith(["notes:write"]));
    const joined = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(joined).toContain("audit_tool_call");
    expect(joined).not.toContain(secretBody);
    expect(joined).not.toContain("Private");
  });
});
