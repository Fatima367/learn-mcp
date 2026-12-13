// Tests for the company tools:
//
//   * list_my_companies lists the caller's companies and says "reconnect to
//     switch"; it never changes the company the token speaks for
//   * role gates: staff get a 403 for the roster, managers may read it, and
//     only the owner may invite or remove
//   * invite_member writes a pending invitation row; remove_member deletes the
//     member row, and the removed person's token then gets a 403 (the same
//     membership re-check every request performs)
//   * annotations on the company tools are set correctly
//
// The organization adapter is built from a Better Auth instance configured
// with an explicit test secret and URL, so these tests never depend on local
// .dev.vars being present (forks run the suite without it).

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import { resolveTenant, type TenantContext } from "../src/tenant";
import type { AuthEnv } from "../src/auth";

// Everything the tools need, with the auth values pinned so the Better Auth
// instance the invite/remove tools build has a usable secret and base URL.
// The URL is not the deployed one, and that is deliberate: the fixtures must
// pass in a fork whose wrangler.jsonc names a different subdomain. The double
// cast widens only the literal URL type; every key of Env is still required.
const testEnv = {
  ...env,
  BETTER_AUTH_SECRET: "test-secret-that-is-longer-than-thirty-two-characters",
  BETTER_AUTH_URL: "https://example.com",
} as unknown as typeof env & AuthEnv;

const NOW = "2026-12-03";

async function seedCompany(orgId: string, userId: string, role: string): Promise<void> {
  // A test may seed the same person into several companies, so both the user
  // and the organization rows are inserted only once (their keys are unique).
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, `${userId}@example.test`, NOW, NOW)
    .run();
  // A test may seed two people into the same company, so the organization row
  // is inserted only once (id and slug are both unique).
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, `Org ${orgId}`, `slug-${orgId}`, NOW)
    .run();
  await env.DB.prepare(
    'INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(`m-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

async function call(
  tenant: TenantContext,
  params: object,
  e: typeof testEnv = testEnv,
): Promise<any> {
  const res = await createTenantHandler(e, tenant)(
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

describe("list_my_companies", () => {
  it("lists the caller's companies, marks the current one, says reconnect to switch", async () => {
    await seedCompany("org-list-a", "u-list", "manager");
    await seedCompany("org-list-b", "u-list", "owner");

    const tenant: TenantContext = {
      orgId: "org-list-a",
      userId: "u-list",
      role: "manager",
    };
    const res = await call(tenant, TOOLS_CALL("list_my_companies", {}));
    expect(res.result.isError).toBeUndefined();

    const { companies, currentOrgId } = res.result.structuredContent;
    expect(companies).toHaveLength(2);
    expect(currentOrgId).toBe("org-list-a");

    const current = companies.find((c: { orgId: string }) => c.orgId === "org-list-a");
    const other = companies.find((c: { orgId: string }) => c.orgId === "org-list-b");
    expect(current.current).toBe(true);
    expect(current.role).toBe("manager");
    expect(other.current).toBe(false);
    expect(other.role).toBe("owner");

    const text = String(res.result.content[0].text);
    expect(text).toMatch(/reconnect/i);
    // The list must not promise a switch: no tool changes the token's company.
    expect(text).toMatch(/no tool can change/i);
  });
});

describe("role gates on the company tools", () => {
  it("a staff member cannot list the roster or invite anyone", async () => {
    const staff: TenantContext = { orgId: "org-gates", userId: "u-gates-staff", role: "staff" };

    const roster = await call(staff, TOOLS_CALL("list_company_members", {}));
    expect(roster.result.isError).toBe(true);
    expect(String(roster.result.content[0].text)).toMatch(/403/);
    expect(roster.result.structuredContent.error).toBe("forbidden");
    expect(roster.result.structuredContent.requiredRole).toBe("owner or manager");

    const invite = await call(
      staff,
      TOOLS_CALL("invite_member", { email: "someone@example.test", role: "staff" }),
    );
    expect(invite.result.isError).toBe(true);
    expect(invite.result.structuredContent.error).toBe("forbidden");
  });

  it("a manager may list the roster but not invite or remove", async () => {
    await seedCompany("org-manager-gate", "u-manager-gate", "manager");
    const manager: TenantContext = {
      orgId: "org-manager-gate",
      userId: "u-manager-gate",
      role: "manager",
    };

    const roster = await call(manager, TOOLS_CALL("list_company_members", {}));
    expect(roster.result.isError).toBeUndefined();

    const invite = await call(
      manager,
      TOOLS_CALL("invite_member", { email: "someone@example.test", role: "staff" }),
    );
    expect(invite.result.isError).toBe(true);
    expect(invite.result.structuredContent.requiredRole).toBe("owner");
  });
});

describe("invite and remove a member", () => {
  const owner: TenantContext = {
    orgId: "org-invite",
    userId: "u-invite-owner",
    role: "owner",
  };

  it("invites, writes a pending invitation row, then removal 403s the removed person", async () => {
    await seedCompany("org-invite", "u-invite-owner", "owner");
    await seedCompany("org-invite", "u-invite-target", "staff");

    // 1. The owner invites a brand-new address.
    const invited = await call(
      owner,
      TOOLS_CALL("invite_member", { email: "New.Hire@Example.Test", role: "staff" }),
    );
    expect(invited.result.isError).toBeUndefined();
    const { invitation, acceptUrl } = invited.result.structuredContent;
    expect(invitation.email).toBe("new.hire@example.test"); // stored lowercase
    expect(invitation.role).toBe("staff");
    expect(acceptUrl).toContain("/invite?invitation=");

    // 2. A pending invitation row exists in the database, for this company.
    const row = await env.DB.prepare(
      'SELECT status, role, "organizationId" FROM invitation WHERE id = ?',
    )
      .bind(invitation.id)
      .first<{ status: string; role: string; organizationId: string }>();
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
    expect(row!.organizationId).toBe("org-invite");

    // 3. Inviting the same address twice is refused, not duplicated.
    const again = await call(
      owner,
      TOOLS_CALL("invite_member", { email: "new.hire@example.test", role: "staff" }),
    );
    expect(again.result.isError).toBe(true);
    expect(again.result.structuredContent.error).toMatch(/already/);

    // 4. Someone who is already a member cannot be invited either.
    const existing = await call(
      owner,
      TOOLS_CALL("invite_member", { email: "u-invite-target@example.test", role: "staff" }),
    );
    expect(existing.result.isError).toBe(true);
    expect(existing.result.structuredContent.error).toBe("already_a_member");

    // 5. The owner removes the existing member: the first call only offers a
    // sealed confirmation, and the second call with the typed email removes.
    const before = await resolveTenant(testEnv, { sub: "u-invite-target", orgId: "org-invite" });
    expect(before.ok).toBe(true);

    const offer = await call(
      owner,
      TOOLS_CALL("remove_member", { email: "u-invite-target@example.test" }),
    );
    expect(offer.result.structuredContent.confirmationRequired).toBe(true);
    expect(offer.result.structuredContent.confirmationWord).toBe("u-invite-target@example.test");

    const removed = await call(
      owner,
      TOOLS_CALL("remove_member", {
        email: "u-invite-target@example.test",
        confirmation: "u-invite-target@example.test",
        confirmationState: offer.result.structuredContent.confirmationState,
      }),
    );
    expect(removed.result.isError).toBeUndefined();
    expect(removed.result.structuredContent.removed.userId).toBe("u-invite-target");

    const memberRow = await env.DB.prepare(
      'SELECT id FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-invite", "u-invite-target")
      .first();
    expect(memberRow).toBeNull();

    // 6. The token itself never changed — but the next call re-reads the
    // membership table and is refused with a 403.
    const after = await resolveTenant(testEnv, { sub: "u-invite-target", orgId: "org-invite" });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.status).toBe(403);
  });

  it("refuses to remove the last owner and unknown addresses", async () => {
    await seedCompany("org-remove-guard", "u-remove-guard-owner", "owner");
    const guard: TenantContext = {
      orgId: "org-remove-guard",
      userId: "u-remove-guard-owner",
      role: "owner",
    };

    // Removing yourself is refused outright.
    const self = await call(
      guard,
      TOOLS_CALL("remove_member", { email: "u-remove-guard-owner@example.test", confirmation: "x" }),
    );
    expect(self.result.isError).toBe(true);
    expect(self.result.structuredContent.error).toBe("invalid_target");

    // An address that belongs to nobody: a clear "not found", no write.
    const unknown = await call(
      guard,
      TOOLS_CALL("remove_member", { email: "nobody@example.test", confirmation: "x" }),
    );
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.structuredContent.error).toBe("not_found");

    // And there is still exactly one member: the owner.
    const rows = await env.DB.prepare(
      'SELECT count(*) AS n FROM member WHERE "organizationId" = ?',
    )
      .bind("org-remove-guard")
      .first<{ n: number }>();
    expect(rows!.n).toBe(1);
  });
});

describe("annotations on the company tools", () => {
  it("marks reads, writes and the destructive tool correctly", async () => {
    const tenant: TenantContext = {
      orgId: "org-annotations",
      userId: "u-annotations",
      role: "manager",
    };
    const res = await call(tenant, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = res.result.tools as Array<{
      name: string;
      annotations?: Record<string, unknown>;
    }>;
    const by = (name: string) => tools.find((t) => t.name === name)!;

    expect(by("list_my_companies").annotations?.readOnlyHint).toBe(true);
    expect(by("list_company_members").annotations?.readOnlyHint).toBe(true);

    expect(by("invite_member").annotations?.readOnlyHint).toBe(false);
    expect(by("invite_member").annotations?.destructiveHint).toBe(false);

    expect(by("remove_member").annotations?.readOnlyHint).toBe(false);
    expect(by("remove_member").annotations?.destructiveHint).toBe(true);
  });
});
