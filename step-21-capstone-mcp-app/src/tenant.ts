// src/tenant.ts
//
// Works out who is calling, which company they are acting for, and what they
// may do there. Resolved ONCE per request in src/index.ts, then passed into
// every tool, resource and prompt handler for the whole request (src/mcp.ts).
//
// Three rules from the bootcamp matter here:
//   1. The company comes only from the verified access token. The user picked
//      it when they connected, and that token speaks for that one company for
//      its whole life. No tool ever takes a company or user ID as an argument.
//   2. Membership and role are re-read from the database on EVERY request, so a
//      removed member or a demoted manager loses access on their next call.
//      Membership decides which company's data a call may touch; the role
//      decides what the call may do there.
//   3. Every company shares one Neon database, and row-level security keeps its
//      rows separate. There is no per-customer database in this product.

export const ROLES = ["owner", "manager", "staff"] as const;
export type Role = (typeof ROLES)[number];

/** Who is calling, for which company, with which role right now. */
export interface TenantContext {
  userId: string;
  orgId: string;
  role: Role;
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
// the oldest membership is the personal company from sign-up.
//
// A company they were removed from is never selected: resolveTenant() checks
// membership again on every request, and this keeps the token itself useful.
export async function primaryOrganizationId(env: Env, userId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT "organizationId" FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * The membership row, read fresh from D1 for every request. It decides whether
 * the caller may act for this company and in which role.
 *
 * Returns null when the membership does not exist (removed member) or never
 * did — callers turn that into a 403 rather than trusting the token.
 */
export async function membershipFor(
  env: Env,
  orgId: string,
  userId: string,
): Promise<{ role: Role } | null> {
  const row = await env.DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  // Unknown role strings are treated as the least privileged role rather than
  // failing open.
  const role = (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : "staff";
  return { role };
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
    },
  };
}

/** Owner and manager may approve purchases and change reorder rules. */
export function isManager(tenant: TenantContext): boolean {
  return tenant.role === "owner" || tenant.role === "manager";
}

/** Only an owner manages the company's members. */
export function isOwner(tenant: TenantContext): boolean {
  return tenant.role === "owner";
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
 * The name of one company's usage counter (plan units and calls per minute). Like the
 * other names here, this is the only place it is built.
 */
export function usageObjectName(orgId: string): string {
  return `org:${orgId}:usage`;
}

// --- Tenant envelope ---------------------------------------------------------
//
// Background work (a queued CSV import, from step 6) hands every message one of
// these, so a handler that runs long after the request still knows whose work
// it is doing. Membership and role are deliberately NOT in the envelope: they
// can go stale while a job waits, so the handler re-reads them (via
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
 * Validates an envelope that arrived from a queue before it is trusted. Only
 * three bounded, non-empty strings pass; anything else (missing fields, wrong
 * types, an over-long value) is refused rather than defaulted.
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
