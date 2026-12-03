// src/tenant.ts
//
// Works out who is calling and which company they are acting for.
//
// Two rules from the bootcamp matter here:
//   1. The company comes only from the verified access token. No tool ever
//      takes a company or user ID as an argument.
//   2. The role is re-read from the membership table on every request, so
//      removing or demoting someone takes effect on their next call.

export const ROLES = ["owner", "admin", "member"] as const;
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
export async function primaryOrganizationId(env: Env, userId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT "organizationId" FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

// The role, read fresh from the database on every request.
export async function roleInOrganization(
  env: Env,
  orgId: string,
  userId: string,
): Promise<Role | null> {
  const row = await env.DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  // Unknown role strings are treated as the least privileged role rather than
  // failing open.
  return (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : "member";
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
  const role = await roleInOrganization(env, claims.orgId, claims.sub);
  if (!role) {
    return {
      ok: false,
      status: 403,
      message: "You are not a member of this company, or your membership was removed.",
    };
  }
  return { ok: true, tenant: { userId: claims.sub, orgId: claims.orgId, role } };
}

/** Owner and admin may see the company roster; members may not. */
export function isCompanyAdmin(tenant: TenantContext): boolean {
  return tenant.role === "owner" || tenant.role === "admin";
}
