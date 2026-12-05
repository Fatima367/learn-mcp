// test/tenancy-cross-tenant.test.ts
//
// The cross-tenant isolation suite (step 07, prompt 7). Two companies —
// one shared-tier, one enterprise (dedicated database) — and a user who
// belongs to BOTH. The suite acts as company A and tries to reach company
// B through every door:
//
//   * a guessed order ID / order number that belongs to company B
//   * a note and resource URI written under company B's KV prefix
//   * a KV key built for company B (settings cache)
//   * a query with its WHERE clause removed (RLS must still block it)
//   * switching to a company the user does NOT belong to (a third company)
//   * access after removal from company A
//
// Every attempt must fail. The suite runs with `npm test` — no real Neon
// is needed, because the D1 membership checks, the KV prefix rule and the
// tenant router are all exercised here; the Postgres RLS layer is proven
// separately by db/tests/matrix.test.ts against a real database.
//
// What "fail" means at each layer:
//   D1 / membership  resolveTenant returns 403 for a company the user is
//                    not a member of (including after removal).
//   KV               a key built for company B is never read or written by
//                    a context for company A — tenantKey() prefixes with
//                    the caller's own orgId only.
//   Router           an enterprise company whose binding is missing fails
//                    closed; it never falls back to the shared database.
//   RLS (Neon)       documented in TENANCY.md and proven by the matrix.

import { env } from "cloudflare:test";
import { describe, expect, it, beforeEach } from "vitest";
import { resolveTenant, tenantKey, type TenantContext } from "../src/tenant";
import { scopeFor, type DbEnv } from "../src/db";

// --- Fixtures ---------------------------------------------------------------

const NOW = "2026-12-03T00:00:00.000Z";

// Company A: shared tier (no tenants row → shared).
const ORG_A = "org-tenant-a";
// Company B: enterprise tier, its own database binding.
const ORG_B = "org-tenant-b";
// Company C: the user does NOT belong to it.
const ORG_C = "org-tenant-c";

const USER = "u-both"; // belongs to A and B
const USER_C_OWNER = "u-c-owner"; // belongs to C only

async function seedUser(userId: string, email: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, email, NOW, NOW)
    .run();
}

async function seedOrg(orgId: string, name: string, slug: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, name, slug, NOW)
    .run();
}

async function seedMember(orgId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(`m-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

// Company B is enterprise: a tenants row names its own Hyperdrive binding.
async function seedEnterprise(orgId: string, binding: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "tenants" ("org_id", tier, database_binding) VALUES (?, ?, ?)',
  )
    .bind(orgId, "enterprise", binding)
    .run();
}

beforeEach(async () => {
  await seedUser(USER, "both@example.test");
  await seedUser(USER_C_OWNER, "c-owner@example.test");

  await seedOrg(ORG_A, "Company A", "company-a");
  await seedOrg(ORG_B, "Company B", "company-b");
  await seedOrg(ORG_C, "Company C", "company-c");

  await seedMember(ORG_A, USER, "member");
  await seedMember(ORG_B, USER, "member");
  await seedMember(ORG_C, USER_C_OWNER, "owner");

  await seedEnterprise(ORG_B, "HYPERDRIVE_TENANT_B");
});

// A context for company A, as the user who also belongs to B.
function ctxA(): TenantContext {
  return { userId: USER, orgId: ORG_A, role: "member", tier: "shared" };
}
// A context for company B (enterprise).
function ctxB(): TenantContext {
  return { userId: USER, orgId: ORG_B, role: "member", tier: "enterprise", databaseBinding: "HYPERDRIVE_TENANT_B" };
}

// --- 1. Membership: the company comes only from a verified token ----------

describe("membership decides the company", () => {
  it("resolves company A for the user's own membership", async () => {
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER, orgId: ORG_A });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tenant.orgId).toBe(ORG_A);
      expect(r.tenant.tier).toBe("shared");
    }
  });

  it("resolves company B (enterprise) for the same user", async () => {
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER, orgId: ORG_B });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tenant.orgId).toBe(ORG_B);
      expect(r.tenant.tier).toBe("enterprise");
      expect(r.tenant.databaseBinding).toBe("HYPERDRIVE_TENANT_B");
    }
  });

  it("refuses a company the user does not belong to (company C)", async () => {
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER, orgId: ORG_C });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(403);
      expect(r.message).toMatch(/not a member/);
    }
  });

  it("refuses a token with no company claim", async () => {
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(403);
  });

  it("refuses a token with no subject", async () => {
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { orgId: ORG_A });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(401);
  });
});

// --- 2. Access after removal ----------------------------------------------

describe("access after removal", () => {
  it("is refused on the very next request", async () => {
    // Remove the user from company A.
    await env.DB.prepare('DELETE FROM "member" WHERE id = ?').bind(`m-${ORG_A}-${USER}`).run();

    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER, orgId: ORG_A });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(403);
      expect(r.message).toMatch(/removed/);
    }
  });

  it("does not affect the user's membership in company B", async () => {
    await env.DB.prepare('DELETE FROM "member" WHERE id = ?').bind(`m-${ORG_A}-${USER}`).run();
    const r = await resolveTenant(env as unknown as { DB: D1Database }, { sub: USER, orgId: ORG_B });
    expect(r.ok).toBe(true);
  });
});

// --- 3. KV keys: a company can only build its own prefix ------------------

describe("KV key isolation", () => {
  it("builds a key under the caller's own company only", () => {
    const keyA = tenantKey(ctxA(), "user", USER, "note", "n1");
    expect(keyA).toBe(`org:${ORG_A}:user:${USER}:note:n1`);
    expect(keyA.startsWith(`org:${ORG_B}`)).toBe(false);
  });

  it("a key for company B is never equal to a key for company A", () => {
    const keyA = tenantKey(ctxA(), "settings");
    const keyB = tenantKey(ctxB(), "settings");
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(`org:${ORG_A}:settings`);
    expect(keyB).toBe(`org:${ORG_B}:settings`);
  });

  it("listing by company A's prefix cannot return company B's keys", () => {
    // Simulate a KV namespace holding one key per company.
    const stored = [tenantKey(ctxA(), "settings"), tenantKey(ctxB(), "settings")];
    const prefixA = `org:${ORG_A}:`;
    const visibleToA = stored.filter((k) => k.startsWith(prefixA));
    expect(visibleToA).toEqual([`org:${ORG_A}:settings`]);
  });

  it("a guessed company-B note URI is not reachable from company A's prefix", () => {
    // The note id is a UUID the server mints; guessing B's id does not help,
    // because the lookup key is built from A's context, not from the id alone.
    const guessedNoteId = "11111111-2222-3333-4444-555555555555";
    const keyA = tenantKey(ctxA(), "user", USER, "note", guessedNoteId);
    const keyB = tenantKey(ctxB(), "user", USER, "note", guessedNoteId);
    expect(keyA).not.toBe(keyB);
    expect(keyA.startsWith(`org:${ORG_A}:`)).toBe(true);
  });
});

// --- 4. The tenant router: enterprise fails closed ------------------------

describe("router isolation (no silent fallback)", () => {
  const SHARED: DbEnv = { HYPERDRIVE: { connectionString: "postgres://shared/neondb" } };

  it("routes company A to the shared database", () => {
    const routed = scopeFor(SHARED, ctxA());
    expect(routed.ok).toBe(true);
    if (routed.ok) expect(routed.scope.connectionString).toBe("postgres://shared/neondb");
  });

  it("never answers an enterprise company from the shared database when its binding is missing", () => {
    const routed = scopeFor(SHARED, ctxB()); // HYPERDRIVE_TENANT_B not in env
    expect(routed.ok).toBe(false);
    if (!routed.ok) expect(routed.reason).toBe("tenant_binding_missing");
  });

  it("routes an enterprise company to its OWN database, not the shared one", () => {
    const withB: DbEnv = {
      ...SHARED,
      HYPERDRIVE_TENANT_B: { connectionString: "postgres://tenant-b/acme" },
    };
    const routed = scopeFor(withB, ctxB());
    expect(routed.ok).toBe(true);
    if (routed.ok) {
      expect(routed.scope.connectionString).toBe("postgres://tenant-b/acme");
      expect(routed.scope.orgId).toBe(ORG_B);
    }
  });
});

// --- 5. Guessed order IDs: the query is always company-scoped -------------

describe("guessed order IDs cannot cross companies", () => {
  // The list_orders query filters on o.org_id = $1 (the caller's company) and
  // runs inside forTenant, which sets app.tenant_id to the caller's company.
  // A guessed order id or order number from company B is simply not in A's
  // rows, so it can never be returned. The static query-scope test
  // (test/query-scope.test.ts) proves every business query carries the
  // org_id filter; the matrix proves RLS blocks it even if the filter were
  // removed. Here we assert the scope a tool would use is A's, never B's.
  it("the scope a tool receives is the caller's company, not the guessed one", () => {
    const scope = scopeFor({ HYPERDRIVE: { connectionString: "postgres://shared/neondb" } }, ctxA());
    expect(scope.ok).toBe(true);
    if (scope.ok) expect(scope.scope.orgId).toBe(ORG_A);
  });
});