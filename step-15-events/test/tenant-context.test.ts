// Negative tests and unit tests for the tenant context (step 07, prompt 3).
//
//   * a removed member's token stops working on the next call
//   * a demoted admin loses the admin tool on their next call
//   * a tool argument that names another company changes nothing
//   * no tool accepts org_id or user_id as input
//   * tenantKey / tenantObjectName / TenantEnvelope behave as specified
//
// resolveTenant() is the exact function src/index.ts runs after it verifies
// the token, so these tests exercise the real request path minus the JWT
// plumbing (which test/auth.test.ts covers separately).

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import {
  isCompanyAdmin,
  membershipFor,
  parseTenantEnvelope,
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/tenant";

const NOW = "2026-12-03";

// Seeds a company, one user and that user's membership row, exactly the rows
// Better Auth would create. Each test picks its own IDs.
async function seedCompany(orgId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, `${userId}@example.test`, NOW, NOW)
    .run();
  await env.DB.prepare(
    'INSERT INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, `Org ${orgId}`, `slug-${orgId}`, NOW)
    .run();
  await env.DB.prepare(
    'INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(`m-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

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

describe("membership and role are re-read on every request", () => {
  it("a removed member's token stops working on the next call", async () => {
    const orgId = "org-removed-member";
    const userId = "u-removed-member";
    await seedCompany(orgId, userId, "admin");
    const claims = { sub: userId, orgId };

    // First call: the membership exists, so the token works.
    const before = await resolveTenant(env, claims);
    expect(before.ok).toBe(true);
    if (before.ok) expect(before.tenant.role).toBe("admin");

    // The member is removed. The token itself is unchanged and still valid —
    // what changed is the database, and the next call re-reads it.
    await env.DB.prepare(
      'DELETE FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(orgId, userId)
      .run();

    const after = await resolveTenant(env, claims);
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.status).toBe(403);
      expect(after.message).toMatch(/not a member|removed/i);
    }
  });

  it("a demoted admin loses the admin tool on their next call", async () => {
    const orgId = "org-demoted-admin";
    const userId = "u-demoted-admin";
    await seedCompany(orgId, userId, "admin");
    const claims = { sub: userId, orgId };

    // While still an admin, the roster tool is allowed.
    const asAdmin = await resolveTenant(env, claims);
    expect(asAdmin.ok).toBe(true);
    if (!asAdmin.ok) return;
    expect(isCompanyAdmin(asAdmin.tenant)).toBe(true);
    const allowed = await call(asAdmin.tenant, TOOLS_CALL("list_company_members", {}));
    expect(allowed.result.isError).toBeUndefined();

    // Demote. The next resolve reads the new role from the membership table.
    await env.DB.prepare('UPDATE member SET role = ? WHERE "organizationId" = ? AND "userId" = ?')
      .bind("member", orgId, userId)
      .run();

    const asMember = await resolveTenant(env, claims);
    expect(asMember.ok).toBe(true);
    if (!asMember.ok) return;
    expect(asMember.tenant.role).toBe("member");
    expect(isCompanyAdmin(asMember.tenant)).toBe(false);

    // And the admin tool now refuses, with a 403-shaped error naming the role.
    const refused = await call(asMember.tenant, TOOLS_CALL("list_company_members", {}));
    expect(refused.result.isError).toBe(true);
    expect(String(refused.result.content[0].text)).toMatch(/403/);
    expect(refused.result.structuredContent.error).toBe("forbidden");
    expect(refused.result.structuredContent.role).toBe("member");
  });

  it("reads the company's tier alongside the membership", async () => {
    // A company with no tenants row is shared-tier (the LEFT JOIN default).
    await seedCompany("org-tier-shared", "u-tier-shared", "member");
    const shared = await membershipFor(env, "org-tier-shared", "u-tier-shared");
    expect(shared).toEqual({ role: "member", tier: "shared", databaseBinding: null });

    // An enterprise company's row is read in the same lookup, binding included.
    await seedCompany("org-tier-enterprise", "u-tier-enterprise", "owner");
    await env.DB.prepare('INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, ?, ?)')
      .bind("org-tier-enterprise", "enterprise", "HYPERDRIVE_TEST")
      .run();
    const enterprise = await membershipFor(env, "org-tier-enterprise", "u-tier-enterprise");
    expect(enterprise).toEqual({ role: "owner", tier: "enterprise", databaseBinding: "HYPERDRIVE_TEST" });

    // No membership anywhere: nothing to resolve, whatever the token claims.
    expect(await membershipFor(env, "org-tier-shared", "u-nobody")).toBeNull();
  });

  it("the tenants table refuses an enterprise row that names no database", async () => {
    await seedCompany("org-tenants-check", "u-tenants-check", "owner");

    // Migration 0003's CHECK: tier='enterprise' without database_binding fails.
    await expect(
      env.DB.prepare('INSERT INTO "tenants" ("org_id", "tier") VALUES (?, ?)')
        .bind("org-tenants-check", "enterprise")
        .run(),
    ).rejects.toThrow(/constraint/i);

    // The shared row needs no binding and inserts fine.
    await env.DB.prepare('INSERT INTO "tenants" ("org_id", "tier") VALUES (?, ?)')
      .bind("org-tenants-check", "shared")
      .run();
  });

  it("refuses a token that is not bound to a company", async () => {
    const resolved = await resolveTenant(env, { sub: "somebody" });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.status).toBe(403);
      expect(resolved.message).toMatch(/not bound to a company/i);
    }
  });
});

describe("no tool accepts a company or user as input", () => {
  const ours: TenantContext = {
    orgId: "org-input-scan",
    userId: "caller",
    role: "member",
    tier: "shared",
  };

  it("tools/list exposes no org_id, user_id or company argument on any tool", async () => {
    const res = await call(ours, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = res.result.tools as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    expect(tools.length).toBeGreaterThan(0);

    const banned = [
      "org_id",
      "orgId",
      "user_id",
      "userId",
      "organizationId",
      "company",
      "company_id",
      "tenant",
      "tenant_id",
    ];
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema?.properties ?? {});
      for (const name of properties) {
        expect(banned, `tool ${tool.name} exposes argument ${name}`).not.toContain(name);
      }
    }
  });

  it("a tool argument naming another company is ignored, never obeyed", async () => {
    const created = await call(
      ours,
      TOOLS_CALL("create_note", {
        title: "Sneaky note",
        body: "This tries to land in another company.",
        org_id: "org-victim",
        user_id: "victim-user",
      }),
    );

    // The unknown arguments are stripped by the input schema (F9 accepts
    // "refused" or "ignored" — what may never happen is the note landing
    // outside the caller's own tenant prefix).
    expect(created.result.isError).toBeUndefined();
    const id = created.result.structuredContent.id as string;
    expect(await env.NOTES.get(tenantKey(ours, "user", ours.userId, "note", id))).not.toBeNull();

    // Nothing was written anywhere under the named company.
    const victimKeys = await env.NOTES.list({ prefix: "org:org-victim:" });
    expect(victimKeys.keys).toHaveLength(0);
  });

  it("a read tool with another company's org_id still sees only the caller's data", async () => {
    // Its own company, so the list contains exactly what this test creates.
    const reader: TenantContext = {
      orgId: "org-input-read",
      userId: "reader",
      role: "member",
      tier: "shared",
    };
    const created = await call(reader, TOOLS_CALL("create_note", {
      title: "Our own note",
      body: "Belongs to the caller's company.",
    }));
    const id = created.result.structuredContent.id as string;

    const list = await call(reader, TOOLS_CALL("list_notes", { org_id: "org-victim" }));
    expect(list.result.isError).toBeUndefined();
    const ids = list.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(id);
    // The argument names a company with no notes for this caller, and asking
    // for it changes nothing: the answer is still the caller's own notes.
    expect(ids).toHaveLength(1);
  });
});

describe("tenant helpers", () => {
  const a: TenantContext = { orgId: "org-a", userId: "user-1", role: "member", tier: "shared" };
  const b: TenantContext = { orgId: "org-b", userId: "user-2", role: "admin", tier: "enterprise" };

  it("tenantKey builds org-prefixed KV keys from structured parts", () => {
    expect(tenantKey(a, "user", a.userId, "note", "n1")).toBe("org:org-a:user:user-1:note:n1");
    expect(tenantKey(a, "settings")).toBe("org:org-a:settings");
    // Two companies can never collide on the same key.
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
    // Parts may be numbers (counts, versions) and are stringified in order.
    expect(tenantKey(a, "page", 2)).toBe("org:org-a:page:2");
  });

  it("tenantObjectName scopes state to the company, or to a user when asked", () => {
    expect(tenantObjectName(a)).toBe("org:org-a");
    expect(tenantObjectName(a, "user", a.userId)).toBe("org:org-a:user:user-1");
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
  });

  it("tenantEnvelope carries exactly company, user and request", () => {
    const envelope = tenantEnvelope(a, "req-1");
    expect(envelope).toEqual({ orgId: "org-a", userId: "user-1", requestId: "req-1" });
    // Nothing else from the context leaks in — role and tier are re-read from
    // the database when the background work runs, never trusted from a message.
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("parseTenantEnvelope accepts a good envelope and refuses bad ones", () => {
    const good = { orgId: "org-a", userId: "user-1", requestId: "req-1" };
    expect(parseTenantEnvelope(good)).toEqual(good);

    expect(parseTenantEnvelope(null)).toBeNull();
    expect(parseTenantEnvelope("org:org-a")).toBeNull();
    expect(parseTenantEnvelope({ orgId: "org-a", userId: "user-1" })).toBeNull(); // missing requestId
    expect(parseTenantEnvelope({ orgId: "", userId: "u", requestId: "r" })).toBeNull(); // empty
    expect(parseTenantEnvelope({ orgId: 1, userId: "u", requestId: "r" })).toBeNull(); // wrong type
    expect(
      parseTenantEnvelope({ ...good, payload: { anything: true } }),
    ).toEqual(good); // the message's own payload rides along
  });
});
