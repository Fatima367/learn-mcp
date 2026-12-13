// Tenant isolation tests over MCP.
//
// These call the MCP handler directly with a tenant the test controls, which is
// exactly what src/index.ts does after it has verified the token. That keeps
// the test about the rules (a role gate, and one company never seeing another's
// roster) rather than about minting an OAuth token (test/auth.test.ts).

import { testEnv } from "./env";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const NOW = "2026-12-03";

async function seedCompany(orgId: string, userId: string, role: string): Promise<void> {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, `${userId}@example.test`, NOW, NOW)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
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

// A staff member and a manager of the same company. Their roles are the only
// difference: the token for each was issued for the same company.
const staff: TenantContext = { orgId: "org-roles", userId: "u-staff", role: "staff" };
const manager: TenantContext = { orgId: "org-roles", userId: "u-manager", role: "manager" };

describe("role gates over MCP", () => {
  it("refuses staff and allows a manager on the same company tool", async () => {
    await seedCompany("org-roles", "u-staff", "staff");
    await seedCompany("org-roles", "u-manager", "manager");

    const refused = await call(staff, TOOLS_CALL("list_company_members", {}));
    expect(refused.result.isError).toBe(true);
    expect(String(refused.result.content[0].text)).toMatch(/403/);
    expect(String(refused.result.content[0].text)).toMatch(/owner or manager/);
    expect(refused.result.structuredContent.error).toBe("forbidden");
    expect(refused.result.structuredContent.role).toBe("staff");

    const allowed = await call(manager, TOOLS_CALL("list_company_members", {}));
    expect(allowed.result.isError).toBeUndefined();
    const emails = allowed.result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails).toContain("u-manager@example.test");
    expect(emails).toContain("u-staff@example.test");
  });

  it("one company's roster never contains another company's people", async () => {
    await seedCompany("org-roster-a", "u-roster-a-owner", "owner");
    await seedCompany("org-roster-a", "u-roster-a-staff", "staff");
    await seedCompany("org-roster-b", "u-roster-b-owner", "owner");

    const a = await call(
      { orgId: "org-roster-a", userId: "u-roster-a-owner", role: "owner" },
      TOOLS_CALL("list_company_members", {}),
    );
    const emails = a.result.structuredContent.members.map((m: { email: string }) => m.email);

    expect(emails).toContain("u-roster-a-owner@example.test");
    expect(emails).toContain("u-roster-a-staff@example.test");
    expect(emails).not.toContain("u-roster-b-owner@example.test");
  });

  it("only an owner may invite: a manager is refused", async () => {
    await seedCompany("org-owner-gate", "u-owner-gate-manager", "manager");

    const res = await call(
      { orgId: "org-owner-gate", userId: "u-owner-gate-manager", role: "manager" },
      TOOLS_CALL("invite_member", { email: "new@example.test", role: "staff" }),
    );
    expect(res.result.isError).toBe(true);
    expect(res.result.structuredContent.error).toBe("forbidden");
    expect(res.result.structuredContent.requiredRole).toBe("owner");
  });
});
