// src/company-tools.ts
//
// The company's own tools (step 07, prompt 5):
//   list_my_companies        which companies the signed-in user belongs to
//                            (any member) — and how to work in another one
//   get_company_settings     currency, fiscal year start, sales threshold (any member)
//   update_company_settings  the same, changed (owner/admin only)
//   invite_member            pending invitation for an email (owner/admin only)
//   remove_member            remove a member by email (owner/admin only)
//
// Two rules hold for every tool in this file:
//
//   1. No tool changes the company a token speaks for. The company comes only
//      from the tenant context (the verified token); list_my_companies merely
//      says "reconnect to switch". No org_id or user_id is ever an argument.
//
//   2. The membership writes go through Better Auth's organization ADAPTER,
//      not its HTTP endpoints: those endpoints verify a signed-in browser
//      session cookie, and an MCP connector arrives with an OAuth access token
//      instead. So the tools check the caller's own role (src/guards.ts) and
//      write the same tables the plugin would, inside the tenant context. The
//      invitee later accepts on the signed-in /invite page, where the plugin's
//      session and email checks apply for real.
//
// Settings are stored in Neon under row-level security (migration 0010) and
// cached in Workers KV under tenantKey(ctx, "settings") for at most a minute;
// update_company_settings clears the cache so the next read is the database's.

import "./zod-init";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthEnv } from "./auth";
import type { User } from "better-auth/types";
import { dbErrorFields, forTenant, scopeFor, type ScopeResult } from "./db";
import { requireAdmin } from "./guards";
import { requireConfirmation, confirmationShape, confirmationOutputShape } from "./confirm";
import { writeLimitRefusal } from "./rate-limit";
import { orgAdapter } from "./org-adapter";
import type { Queryable } from "./sales-queries";
import { scopeErrorText } from "./sales-tools";
import { ROLES, TENANT_TIERS, tenantKey, type Role, type TenantContext, type Tier } from "./tenant";

export type CompanyEnv = AuthEnv & {
  NOTES: KVNamespace;
  HYPERDRIVE?: { connectionString: string };
  REQUEST_STATE_SECRET?: string;
};

const INVITE_ROLES = ["member", "admin"] as const;

// --- Company settings -------------------------------------------------------

type Settings = {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  updatedAt: string | null;
};

// The same defaults as db/migrations/0010_company_settings.sql, so a company
// that has never saved settings gets sensible values without a row being
// written on a read.
const DEFAULT_SETTINGS: Settings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 10000,
  updatedAt: null,
};

const SETTINGS_CACHE_TTL_SECONDS = 60;

type SettingsRow = {
  currency?: unknown;
  fiscal_year_start_month?: unknown;
  sales_threshold?: unknown;
  updated_at?: unknown;
};

// numeric comes back from pg as a string and timestamptz as a Date; keep the
// tool's structured output as clean JSON numbers and strings.
function settingsFromRow(row: SettingsRow | undefined): Settings {
  if (!row) return DEFAULT_SETTINGS;
  const asNumber = (value: unknown, fallback: number): number =>
    typeof value === "number" || (typeof value === "string" && value !== "") ? Number(value) : fallback;
  return {
    currency: typeof row.currency === "string" ? row.currency : DEFAULT_SETTINGS.currency,
    fiscalYearStartMonth: asNumber(row.fiscal_year_start_month, DEFAULT_SETTINGS.fiscalYearStartMonth),
    salesThreshold: asNumber(row.sales_threshold, DEFAULT_SETTINGS.salesThreshold),
    updatedAt: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : null,
  };
}

const SELECT_SETTINGS =
  "select currency, fiscal_year_start_month, sales_threshold, updated_at " +
  "from sales.company_settings where org_id = $1";

// One company, one transaction, like every other database path here: the
// tenant router picks the database and forTenant sets the company on it, so
// the SQL below never has to know which tier it is serving — and RLS stops it
// from reading another company's settings even if its WHERE clause were lost.
async function withSettingsDb<T>(
  env: CompanyEnv,
  tenant: TenantContext,
  job: (db: Queryable) => Promise<T>,
): Promise<
  | { ok: true; value: T }
  | { ok: false; reason: Extract<ScopeResult, { ok: false }>["reason"] | "unavailable"; message: string }
> {
  const routed = scopeFor(env, tenant);
  if (!routed.ok) return { ok: false, reason: routed.reason, message: scopeErrorText(routed.reason) };
  try {
    return { ok: true, value: await forTenant(routed.scope, job) };
  } catch (err) {
    console.error(JSON.stringify({ event: "settings_error", ...dbErrorFields(err) }));
    return {
      ok: false,
      reason: "unavailable",
      message: "The company settings could not be reached right now. Try again in a moment.",
    };
  }
}

function settingsDbError(result: { reason: string; message: string }) {
  return {
    content: [{ type: "text" as const, text: result.message }],
    isError: true,
    structuredContent: {
      error: result.reason === "unavailable" ? "unavailable" : "not_configured",
    },
  };
}

function settingsCacheKey(tenant: TenantContext): string {
  return tenantKey(tenant, "settings");
}

function formatSettings(s: Settings): string {
  return [
    "- Currency: " + s.currency,
    "- Fiscal year starts in month: " + s.fiscalYearStartMonth,
    "- Sales threshold: " + s.salesThreshold,
    s.updatedAt ? "- Last updated: " + s.updatedAt : "- Not saved yet (defaults shown)",
  ].join("\n");
}

const settingsShape = z.object({
  currency: z.string().describe("Three-letter ISO 4217 code, for example USD, EUR or PKR."),
  fiscalYearStartMonth: z
    .number()
    .int()
    .min(1)
    .max(12)
    .describe("Month the fiscal year starts in: 1 = January, 4 = April, 7 = July."),
  salesThreshold: z
    .number()
    .min(0)
    .describe("Sales total the assistant treats as the threshold for this company."),
  updatedAt: z.string().nullable().describe("When the settings were last saved, or null if never."),
});

const getOutput = z.object({
  settings: settingsShape,
  fromCache: z.boolean().describe("True when served from the KV cache instead of the database."),
  configured: z.boolean().describe("False when the company has no saved row and defaults are shown."),
  // The answer depends on who is asking, so no shared cache may reuse it for
  // another company (AGENTS.md: caller-dependent reads are private).
  cacheScope: z.literal("private"),
});

const updateOutput = z.object({ settings: settingsShape });

const companiesOutput = z.object({
  companies: z.array(
    z.object({
      orgId: z.string(),
      name: z.string(),
      role: z.enum(ROLES),
      tier: z.enum(TENANT_TIERS),
      current: z.boolean().describe("True for the company this session's token speaks for."),
    }),
  ),
  currentOrgId: z.string(),
  // The list depends on who is asking; only their own memberships, only private.
  cacheScope: z.literal("private"),
});

const inviteOutput = z.object({
  invitation: z.object({
    id: z.string(),
    email: z.string(),
    role: z.enum(INVITE_ROLES),
    expiresAt: z.string(),
  }),
  acceptUrl: z.string(),
});

const removeOutput = z.object({
  removed: z.object({ userId: z.string(), email: z.string(), role: z.enum(ROLES) }).optional(),
  ...confirmationOutputShape,
});

// The caller's own row from the user table — Better Auth's adapter wants a
// User object for the invitation's inviter (it stores the inviter's ID).
async function fetchUserRow(
  env: CompanyEnv,
  userId: string,
): Promise<Partial<User> | null> {
  const row = await env.DB.prepare(
    'SELECT id, name, email, "emailVerified", image, "createdAt", "updatedAt" FROM "user" WHERE id = ?',
  )
    .bind(userId)
    .first<{ id: string; name: string; email: string; emailVerified: number; image: string | null; createdAt: string; updatedAt: string }>();
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: Boolean(row.emailVerified),
    image: row.image,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

function simpleError(error: string, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
    structuredContent: { error },
  };
}

export function registerCompanyTools(server: McpServer, env: CompanyEnv, tenant: TenantContext): void {
  // --- list_my_companies (tool, read-only, any member) ---
  server.registerTool(
    "list_my_companies",
    {
      description:
        "List the companies the signed-in user belongs to, with their role and isolation tier, marking the company this session is working in. Use this when the user asks which companies they have access to, or wants to work in a different company. Important: a connection speaks for exactly ONE company — its token was issued for that company and no tool can change it — so tell the user to reconnect the app and pick the other company when they sign in.",
      inputSchema: {},
      outputSchema: companiesOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await env.DB.prepare(
        'SELECT m."organizationId" AS "orgId", o.name AS name, m.role AS role, t.tier AS tier ' +
          'FROM member m JOIN "organization" o ON o.id = m."organizationId" ' +
          'LEFT JOIN tenants t ON t."org_id" = m."organizationId" ' +
          'WHERE m."userId" = ? ORDER BY m."createdAt" ASC',
      )
        .bind(tenant.userId)
        .all<{ orgId: string; name: string; role: string; tier: string | null }>();

      const companies = (result.results ?? []).map((row) => ({
        orgId: row.orgId,
        name: row.name,
        role: ((ROLES as readonly string[]).includes(row.role) ? row.role : "member") as Role,
        tier: ((TENANT_TIERS as readonly string[]).includes(row.tier ?? "") ? row.tier : "shared") as Tier,
        current: row.orgId === tenant.orgId,
      }));

      const text = companies.length
        ? companies
            .map(
              (c) =>
                "- " +
                c.name +
                " (" + c.role + ", " + c.tier + " tier)" +
                (c.current ? " — you are working here now" : ""),
            )
            .join("\n") +
          '\n\nThis connection speaks only for the company marked "you are working here now". ' +
          "To work in another company, reconnect the app from your account in that company; " +
          "no tool can change which company this connection speaks for."
        : "You are not a member of any company on this server.";

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { companies, currentOrgId: tenant.orgId, cacheScope: "private" as const },
      };
    },
  );

  // --- get_company_settings (tool, read-only, any member) ---
  server.registerTool(
    "get_company_settings",
    {
      description:
        "Read this company's settings: currency, the month its fiscal year starts, and the sales threshold. Any member may read them. Served from a short-lived cache in Workers KV under the company's key when possible, otherwise read from the database (row-level scoped to this company). Use when the user asks what currency, fiscal year or threshold their reports use.",
      inputSchema: {},
      outputSchema: getOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const cached = await env.NOTES.get<Settings>(settingsCacheKey(tenant), "json");
      if (cached) {
        return {
          content: [{ type: "text" as const, text: formatSettings(cached) }],
          structuredContent: { settings: cached, fromCache: true, configured: true, cacheScope: "private" as const },
        };
      }

      const result = await withSettingsDb(env, tenant, async (db) => {
        const rows = await db.query(SELECT_SETTINGS, [tenant.orgId]);
        return settingsFromRow(rows.rows[0] as SettingsRow | undefined);
      });
      if (!result.ok) return settingsDbError(result);

      const settings = result.value;
      const configured = settings.updatedAt !== null;
      if (configured) {
        // Cache the database's answer for a minute; update_company_settings
        // clears the key, so a change is visible on the next read.
        await env.NOTES.put(settingsCacheKey(tenant), JSON.stringify(settings), {
          expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
        });
      }
      const text = configured
        ? formatSettings(settings)
        : formatSettings(settings) +
          "\n\nNo settings saved yet — these are the defaults. An admin can set them with update_company_settings.";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { settings, fromCache: false, configured, cacheScope: "private" as const },
      };
    },
  );

  // --- update_company_settings (tool, owner/admin only) ---
  server.registerTool(
    "update_company_settings",
    {
      description:
        "Change this company's settings. Owners and admins only; members get a 403. Send only the fields to change: currency (three-letter ISO code), fiscalYearStartMonth (1-12) and salesThreshold (a non-negative number); each supplied field replaces the saved value, the others stay as they are. The KV cache for this company is cleared, so the next read comes from the database. Row-level security keeps other companies' settings untouched.",
      inputSchema: {
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/, "Three-letter ISO 4217 currency code, for example USD, EUR or PKR.")
          .transform((v) => v.toUpperCase())
          .optional()
          .describe("Three-letter ISO 4217 code, for example USD, EUR or PKR."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year starts in: 1 = January, 4 = April, 7 = July."),
        salesThreshold: z
          .number()
          .min(0)
          .optional()
          .describe("Sales total the assistant treats as the threshold for this company."),
      },
      outputSchema: updateOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      const denied = requireAdmin("changing company settings", tenant);
      if (denied) return denied;
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;

      if (input.currency === undefined && input.fiscalYearStartMonth === undefined && input.salesThreshold === undefined) {
        return simpleError(
          "invalid_input",
          "Nothing to change: send at least one of currency, fiscalYearStartMonth or salesThreshold.",
        );
      }

      const result = await withSettingsDb(env, tenant, async (db) => {
        // Read the current row in the same transaction, so a partial update
        // merges with exactly what is stored right now.
        const current = settingsFromRow(
          (await db.query(SELECT_SETTINGS, [tenant.orgId])).rows[0] as SettingsRow | undefined,
        );
        const next = {
          currency: input.currency ?? current.currency,
          fiscalYearStartMonth: input.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
          salesThreshold: input.salesThreshold ?? current.salesThreshold,
        };
        const updated = await db.query(
          "insert into sales.company_settings " +
            "(org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) " +
            "values ($1, $2, $3, $4, $5) " +
            "on conflict (org_id) do update set " +
            "currency = $2, fiscal_year_start_month = $3, sales_threshold = $4, " +
            "updated_at = now(), updated_by = $5 " +
            "returning currency, fiscal_year_start_month, sales_threshold, updated_at",
          [tenant.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
        );
        return settingsFromRow(updated.rows[0] as SettingsRow | undefined);
      });
      if (!result.ok) return settingsDbError(result);

      // The cache is cleared, not overwritten: a reader that raced this update
      // may have stored the old row a moment ago, and a missing key always
      // comes back as a fresh database read.
      await env.NOTES.delete(settingsCacheKey(tenant));

      const settings = result.value;
      return {
        content: [
          {
            type: "text" as const,
            text: "Updated this company's settings:\n" + formatSettings(settings) + "\n\nThe cached copy was cleared; the next read comes from the database.",
          },
        ],
        structuredContent: { settings },
      };
    },
  );

  // --- invite_member (tool, owner/admin only) ---
  server.registerTool(
    "invite_member",
    {
      description:
        "Invite someone to the signed-in user's company by email address, as a member or an admin. Owners and admins only; members get a 403. This server sends no email: the tool creates a pending invitation and returns an acceptance link that the admin must pass on themselves. The invitee opens the link while signed in to this server with that exact email address, and the address must be verified before it can be accepted. You cannot invite someone who is already a member or already has a pending invitation.",
      inputSchema: {
        email: z.email().describe("The invitee's email address, exactly as they use it to sign in."),
        role: z
          .enum(INVITE_ROLES)
          .describe("Role the invitee receives once they accept: member (default choice) or admin. Owner is not inviteable."),
      },
      outputSchema: inviteOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ email, role }) => {
      const denied = requireAdmin("inviting a member", tenant);
      if (denied) return denied;
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;

      const { orgs } = await orgAdapter(env);
      const lower = email.toLowerCase();

      const existing = await orgs.findMemberByEmail({ email: lower, organizationId: tenant.orgId });
      if (existing) {
        return simpleError(
          "already_a_member",
          email + " is already a member of this company with the role \"" + existing.role + "\".",
        );
      }
      const pending = await orgs.findPendingInvitation({ email: lower, organizationId: tenant.orgId });
      if (pending.length > 0) {
        return simpleError(
          "already_invited",
          email + " already has a pending invitation to this company (expires " +
            new Date(pending[0]!.expiresAt).toISOString() + "). Send them the existing link instead.",
        );
      }

      const inviter = await fetchUserRow(env, tenant.userId);
      if (!inviter) {
        return simpleError(
          "inviter_missing",
          "Your user record could not be read from this server's database, so no invitation was created.",
        );
      }

      const invitation = await orgs.createInvitation({
        invitation: { email: lower, role, organizationId: tenant.orgId, teamIds: [] },
        user: inviter as User,
      });

      const acceptUrl =
        env.BETTER_AUTH_URL + "/invite?invitation=" + encodeURIComponent(invitation.id);
      const text =
        "Invited " + lower + " as \"" + role + "\" of this company. This server sends no email — " +
        "send them this link yourself: " + acceptUrl + "\n" +
        "It expires " + new Date(invitation.expiresAt).toISOString() + ". " +
        "They must open it while signed in to this server with that exact address, " +
        "and the address has to be verified before the invitation can be accepted.";

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          invitation: {
            id: invitation.id,
            email: invitation.email,
            role: (INVITE_ROLES as readonly string[]).includes(invitation.role)
              ? (invitation.role as (typeof INVITE_ROLES)[number])
              : "member",
            expiresAt: new Date(invitation.expiresAt).toISOString(),
          },
          acceptUrl,
        },
      };
    },
  );

  // --- remove_member (tool, owner/admin only) ---
  server.registerTool(
    "remove_member",
    {
      description:
        "Remove a person from the signed-in user's company, identified by their email address. Owners and admins only; members get a 403. It cannot be undone, and the person loses access on their very next call because membership is re-checked on every request. The first call asks for confirmation: it returns the exact account it would remove, and a second call with the same email, confirmation set to that email and the returned confirmationState removes it. The last remaining owner cannot be removed, and you cannot remove yourself.",
      inputSchema: {
        email: z.email().describe("Email address of the member to remove, as shown by list_company_members."),
        ...confirmationShape,
      },
      outputSchema: removeOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ email, confirmation, confirmationState }, ctx) => {
      const denied = requireAdmin("removing a member", tenant);
      if (denied) return denied;
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;

      const { orgs } = await orgAdapter(env);
      const lower = email.toLowerCase();
      const member = await orgs.findMemberByEmail({ email: lower, organizationId: tenant.orgId });
      if (!member) {
        return simpleError(
          "not_found",
          "No member of this company uses " + email + ". Call list_company_members to check the address.",
        );
      }
      if (member.userId === tenant.userId) {
        return simpleError(
          "invalid_target",
          "You cannot remove the signed-in user (yourself). Ask another owner or admin to do it.",
        );
      }

      // Never remove the last owner: the company would be left with nobody
      // who can invite, change settings or remove anyone.
      if (member.role === "owner") {
        const owners = await env.DB.prepare(
          'SELECT count(*) AS n FROM member WHERE "organizationId" = ? AND role = ?',
        )
          .bind(tenant.orgId, "owner")
          .first<{ n: number }>();
        if ((owners?.n ?? 0) <= 1) {
          return simpleError(
            "last_owner",
            "That is the last owner of this company, and removing them would leave it unmanaged. " +
              "Promote another member to owner first (not covered by this tool yet), then remove this owner.",
          );
        }
      }

      // Destructive and irreversible: the person types their email address, so
      // a confirmation for one account cannot be replayed for another.
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "remove_member",
        args: { email: lower },
        word: lower,
        action: `This removes ${lower} (role ${member.role}) from this company. They lose access on their next call and this cannot be undone.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;

      await orgs.deleteMember({ memberId: member.id, organizationId: tenant.orgId });

      return {
        content: [
          {
            type: "text" as const,
            text:
              "Removed " + lower + " (role was \"" + member.role + "\") from this company. " +
              "Their access token still verifies, but membership is re-checked on every request, " +
              "so their next call is refused with a 403.",
          },
        ],
        structuredContent: {
          removed: {
            userId: member.userId,
            email: lower,
            role: ((ROLES as readonly string[]).includes(member.role) ? member.role : "member") as Role,
          },
        },
      };
    },
  );
}
