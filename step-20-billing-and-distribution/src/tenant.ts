// src/tenant.ts
//
// Works out who is calling, which company they are acting for, which isolation
// tier that company is on, and what they may do there. Resolved ONCE per
// request in src/index.ts, then passed into every tool, resource and prompt
// handler for the whole request (src/mcp.ts).
//
// Three rules from the bootcamp matter here:
//   1. The company comes only from the verified access token. The user picked
//      it when they connected, and that token speaks for that one company for
//      its whole life. No tool ever takes a company or user ID as an argument.
//   2. Membership and role are re-read from the database on EVERY request, so a
//      removed member or a demoted admin loses access on their next call.
//      Membership decides which company's data a call may touch; the role
//      decides what the call may do there.
//   3. Tier says which isolation model the company's data sits behind
//      ("shared": shared tables + row-level security, "enterprise": its own
//      database). It is read in the same lookup, because the tenant router
//      needs it before any database connection is chosen.

export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TENANT_TIERS)[number];

/** Who is calling, for which company, with which role right now, on which tier. */
export interface TenantContext {
  userId: string;
  orgId: string;
  role: Role;
  tier: Tier;
  /**
   * Routing metadata for the tenant router (src/db.ts): the Hyperdrive binding
   * that reaches this company's database. Null for shared-tier companies,
   * which use the shared HYPERDRIVE config. Tools never read this — they hand
   * the whole context to runQuery/forTenant, which routes without telling the
   * tool which tier it is on.
   */
  databaseBinding?: string | null;
}

/** The claims we rely on. Everything else in the token is ignored. */
export interface AccessTokenClaims {
  /** The signed-in user's ID (the JWT subject). */
  sub?: string;
  /** The company the token was issued for, added by customAccessTokenClaims. */
  orgId?: string;
}

export type TenantResolution =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403; message: string };

type Env = { DB: D1Database };

// Each user gets one personal company at sign-up, so the oldest membership is
// the company a token is issued for. Used when minting a token, not per call.
//
// One company wins, and the order of preference is written down here because
// it decides which company a connection speaks for when someone belongs to
// two (book 18.10: one token, one company — never a choice made by a tool):
//
//   1. The company whose identity provider they signed in with. SSO is how a
//      company's staff arrive, so their connection must speak for THAT
//      company even when they also keep a personal one from sign-up. The
//      membership is re-checked in the same query, so a person who has since
//      been removed from the company falls through to rule 2 instead of
//      receiving a token for a company they can no longer reach.
//   2. Otherwise the oldest membership — the personal company from sign-up.
//
// A company they were removed from is never selected: resolveTenant() checks
// membership again on every request, and this keeps the token itself useful.
export async function primaryOrganizationId(env: Env, userId: string): Promise<string | null> {
  const viaSso = await env.DB.prepare(
    'SELECT p."organizationId" AS "organizationId" ' +
      'FROM account a ' +
      'JOIN "ssoProvider" p ON p."providerId" = a."providerId" ' +
      'JOIN member m ON m."organizationId" = p."organizationId" AND m."userId" = a."userId" ' +
      'WHERE a."userId" = ? ' +
      'ORDER BY a."createdAt" DESC ' +
      'LIMIT 1',
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  if (viaSso) return viaSso.organizationId;

  const row = await env.DB.prepare(
    'SELECT "organizationId" FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * The membership row and the company's tier, read fresh from D1 for every
 * request. One query: the membership decides whether the caller may act for
 * this company and in which role; the tenants catalog says which tier the
 * company is on and (for enterprise) which Hyperdrive binding reaches its
 * own database. A company with no tenants row is shared-tier.
 *
 * Returns null when the membership does not exist (removed member) or never
 * did — callers turn that into a 403 rather than trusting the token.
 */
export async function membershipFor(
  env: Env,
  orgId: string,
  userId: string,
): Promise<{ role: Role; tier: Tier; databaseBinding: string | null } | null> {
  const row = await env.DB.prepare(
    'SELECT m.role AS role, t.tier AS tier, t.database_binding AS databaseBinding ' +
      'FROM member m LEFT JOIN tenants t ON t."org_id" = m."organizationId" ' +
      'WHERE m."organizationId" = ? AND m."userId" = ? LIMIT 1',
  )
    .bind(orgId, userId)
    .first<{ role: string; tier: string | null; databaseBinding: string | null }>();
  if (!row) return null;
  // Unknown role strings are treated as the least privileged role rather than
  // failing open; a missing or unknown tier falls back to the shared plan.
  const role = (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : "member";
  const tier =
    row.tier !== null && (TENANT_TIERS as readonly string[]).includes(row.tier)
      ? (row.tier as Tier)
      : "shared";
  return { role, tier, databaseBinding: row.databaseBinding };
}

// Turns verified token claims into a tenant context, or explains why not.
export async function resolveTenant(
  env: Env,
  claims: AccessTokenClaims,
): Promise<TenantResolution> {
  if (!claims.sub) {
    return { ok: false, status: 401, message: "The access token has no subject (user ID)." };
  }
  if (!claims.orgId) {
    return {
      ok: false,
      status: 403,
      message:
        "This access token is not bound to a company. Reconnect the app so it can ask for one.",
    };
  }
  const membership = await membershipFor(env, claims.orgId, claims.sub);
  if (!membership) {
    return {
      ok: false,
      status: 403,
      message: "You are not a member of this company, or your membership was removed.",
    };
  }
  return {
    ok: true,
    tenant: {
      userId: claims.sub,
      orgId: claims.orgId,
      role: membership.role,
      tier: membership.tier,
      databaseBinding: membership.databaseBinding,
    },
  };
}

/** Owner and admin may see the company roster; members may not. */
export function isCompanyAdmin(tenant: TenantContext): boolean {
  return tenant.role === "owner" || tenant.role === "admin";
}

// --- Tenant-scoped names -----------------------------------------------------
//
// Every name this server stores or sends starts with the company, and is built
// from the resolved context only — never from tool input. Two companies can
// therefore never collide on a key or an object name, and listing by prefix
// returns one company's entries and nobody else's.

/**
 * Workers KV keys: `tenantKey(ctx, "user", ctx.userId, "note", id)`
 * produces `org:<orgId>:user:<userId>:note:<id>`.
 *
 * Parts are joined as-is, so IDs that already contain ":" would break prefix
 * listing — IDs this server mints (UUIDs) never do.
 */
export function tenantKey(ctx: TenantContext, ...parts: (string | number)[]): string {
  return ["org", ctx.orgId, ...parts.map(String)].join(":");
}

/**
 * Durable Object names (step 11 onward). Same shape as tenantKey, kept as a
 * separate function because a DO name must never change once state lives in
 * it, while KV keys may gain suffixes later.
 *
 *   tenantObjectName(ctx)                          → "org:<orgId>"       company-wide state
 *   tenantObjectName(ctx, "user", ctx.userId)      → "org:<orgId>:user:<userId>"   per-user state
 */
export function tenantObjectName(ctx: TenantContext, ...parts: (string | number)[]): string {
  return ["org", ctx.orgId, ...parts.map(String)].join(":");
}

/**
 * Durable Object name for the company's events object (step 15).
 * One CompanyEvents object per company, holds all subscriptions for that company.
 */
export function companyEventsName(ctx: TenantContext): string {
  return tenantObjectName(ctx, "events");
}

// --- Tenant envelope ---------------------------------------------------------
//
// Steps 12–15 (Queues, Workflows, Tasks, Events) hand every background message
// one of these, so a handler that runs long after the request still knows whose
// work it is doing. Membership and role are deliberately NOT in the envelope:
// they can go stale while a job waits, so the handler re-reads them (via
// membershipFor) before each consequential action.

/** The company, user and request that started some background work. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: TenantContext, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/**
 * Validates an envelope that arrived from a queue, Workflow, task or event
 * before it is trusted. Only three bounded, non-empty strings pass; anything
 * else (missing fields, wrong types, an over-long value) is refused rather
 * than defaulted.
 */
export function parseTenantEnvelope(value: unknown): TenantEnvelope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const read = (key: keyof TenantEnvelope): string | null => {
    const raw = v[key];
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 128) return null;
    return raw;
  };
  const orgId = read("orgId");
  const userId = read("userId");
  const requestId = read("requestId");
  if (!orgId || !userId || !requestId) return null;
  return { orgId, userId, requestId };
}

/**
 * The name of one company's events object. The only place the company-events
 * name is built (architecture rule R5). Changing it renames the object, so keep it stable.
 */
export function companyEventsObjectName(orgId: string): string {
  return `org:${orgId}:events`;
}

/**
 * The name of one company's usage counter (plan units and calls per minute). Like the
 * other names here, this is the only place it is built (architecture rule R5).
 */
export function usageObjectName(orgId: string): string {
  return `org:${orgId}:usage`;
}
