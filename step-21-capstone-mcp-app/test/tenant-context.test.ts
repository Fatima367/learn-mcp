// Negative tests and unit tests for the tenant context.
//
//   * a removed member's token stops working on the next call
//   * a demoted manager loses the manager tool on their next call
//   * a tool argument that names another company changes nothing
//   * no tool accepts org_id or user_id as input
//   * tenantKey / tenantObjectName / TenantEnvelope behave as specified
//
// resolveTenant() is the exact function src/index.ts runs after it verifies
// the token, so these tests exercise the real request path minus the JWT
// plumbing (which test/auth.test.ts covers separately).

import { testEnv } from "./env";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import {
  isManager,
  isOwner,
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
  await testEnv.DB.prepare(
    'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, `${userId}@example.test`, NOW, NOW)
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, `Org ${orgId}`, `slug-${orgId}`, NOW)
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(`m-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

async function call(tenant: TenantContext, params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, tenant)(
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
    await seedCompany(orgId, userId, "manager");
    const claims = { sub: userId, orgId };

    // First call: the membership exists, so the token works.
    const before = await resolveTenant(testEnv, claims);
    expect(before.ok).toBe(true);
    if (before.ok) expect(before.tenant.role).toBe("manager");

    // The member is removed. The token itself is unchanged and still valid —
    // what changed is the database, and the next call re-reads it.
    await testEnv.DB.prepare(
      'DELETE FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(orgId, userId)
      .run();

    const after = await resolveTenant(testEnv, claims);
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.status).toBe(403);
      expect(after.message).toMatch(/not a member|removed/i);
    }
  });

  it("a demoted manager loses the manager tool on their next call", async () => {
    const orgId = "org-demoted-manager";
    const userId = "u-demoted-manager";
    await seedCompany(orgId, userId, "manager");
    const claims = { sub: userId, orgId };

    // While still a manager, the roster tool is allowed.
    const asManager = await resolveTenant(testEnv, claims);
    expect(asManager.ok).toBe(true);
    if (!asManager.ok) return;
    expect(isManager(asManager.tenant)).toBe(true);
    expect(isOwner(asManager.tenant)).toBe(false);
    const allowed = await call(asManager.tenant, TOOLS_CALL("list_company_members", {}));
    expect(allowed.result.isError).toBeUndefined();

    // Demote. The next resolve reads the new role from the membership table.
    await testEnv.DB.prepare('UPDATE member SET role = ? WHERE "organizationId" = ? AND "userId" = ?')
      .bind("staff", orgId, userId)
      .run();

    const asStaff = await resolveTenant(testEnv, claims);
    expect(asStaff.ok).toBe(true);
    if (!asStaff.ok) return;
    expect(asStaff.tenant.role).toBe("staff");
    expect(isManager(asStaff.tenant)).toBe(false);

    // And the manager tool now refuses, with a 403-shaped error naming the role.
    const refused = await call(asStaff.tenant, TOOLS_CALL("list_company_members", {}));
    expect(refused.result.isError).toBe(true);
    expect(String(refused.result.content[0].text)).toMatch(/403/);
    expect(refused.result.structuredContent.error).toBe("forbidden");
    expect(refused.result.structuredContent.role).toBe("staff");
  });

  it("reads the membership role, and treats an unknown role as staff", async () => {
    await seedCompany("org-role-owner", "u-role-owner", "owner");
    expect(await membershipFor(testEnv, "org-role-owner", "u-role-owner")).toEqual({ role: "owner" });

    await seedCompany("org-role-legacy", "u-role-legacy", "member");
    expect(await membershipFor(testEnv, "org-role-legacy", "u-role-legacy")).toEqual({ role: "staff" });

    // No membership anywhere: nothing to resolve, whatever the token claims.
    expect(await membershipFor(testEnv, "org-role-owner", "u-nobody")).toBeNull();
  });

  it("refuses a token that is not bound to a company", async () => {
    const resolved = await resolveTenant(testEnv, { sub: "somebody" });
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
    role: "owner",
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
    await seedCompany("org-input-scan", "caller", "owner");
    await seedCompany("org-victim", "victim-user", "owner");

    // The unknown argument is stripped by the input schema, so the answer
    // still comes from the caller's own company.
    const listed = await call(ours, TOOLS_CALL("list_company_members", { org_id: "org-victim" }));
    expect(listed.result.isError).toBeUndefined();
    const emails = listed.result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails).toContain("caller@example.test");
    expect(emails).not.toContain("victim-user@example.test");
  });
});

describe("tenant helpers", () => {
  const a: TenantContext = { orgId: "org-a", userId: "user-1", role: "staff" };
  const b: TenantContext = { orgId: "org-b", userId: "user-2", role: "manager" };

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
    // Nothing else from the context leaks in — role is re-read from the
    // database when the background work runs, never trusted from a message.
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
