// src/company-tools.ts
//
// The company's own tools:
//   list_my_companies        which companies the signed-in user belongs to
//                            (any role) — and how to work in another one
//   list_company_members     the roster (owner or manager)
//   invite_member            pending invitation for an email (owner only)
//   remove_member            remove a member by email (owner only)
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
//      write the same tables the plugin would. The invitee later accepts on the
//      signed-in /invite page, where the plugin's session and email checks
//      apply for real.

import "./zod-init";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthEnv } from "./auth";
import type { User } from "better-auth/types";
import { requireManager, requireOwner } from "./guards";
import { requireConfirmation, confirmationShape, confirmationOutputShape } from "./confirm";
import { orgAdapter } from "./org-adapter";
import { ROLES, type Role, type TenantContext } from "./tenant";

export type CompanyEnv = AuthEnv & {
  REQUEST_STATE_SECRET?: string;
};

const INVITE_ROLES = ["manager", "staff"] as const;

const companiesOutput = z.object({
  companies: z.array(
    z.object({
      orgId: z.string(),
      name: z.string(),
      role: z.enum(ROLES),
      current: z.boolean().describe("True for the company this session's token speaks for."),
    }),
  ),
  currentOrgId: z.string(),
  // The list depends on who is asking; only their own memberships, only private.
  cacheScope: z.literal("private"),
});

const membersOutput = z.object({
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(ROLES),
    }),
  ),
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
async function fetchUserRow(env: CompanyEnv, userId: string): Promise<Partial<User> | null> {
  const row = await env.DB.prepare(
    'SELECT id, name, email, "emailVerified", image, "createdAt", "updatedAt" FROM "user" WHERE id = ?',
  )
    .bind(userId)
    .first<{
      id: string;
      name: string;
      email: string;
      emailVerified: number;
      image: string | null;
      createdAt: string;
      updatedAt: string;
    }>();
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

function asRole(value: string): Role {
  return (ROLES as readonly string[]).includes(value) ? (value as Role) : "staff";
}

export function registerCompanyTools(server: McpServer, env: CompanyEnv, tenant: TenantContext): void {
  // --- list_my_companies (tool, read-only, any role) ---
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role, marking the company this session is working in. Use this when the user asks which companies they have access to, or wants to work in a different company. Important: a connection speaks for exactly ONE company — its token was issued for that company and no tool can change it — so tell the user to reconnect the app and pick the other company when they sign in.",
      inputSchema: {},
      outputSchema: companiesOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await env.DB.prepare(
        'SELECT m."organizationId" AS "orgId", o.name AS name, m.role AS role ' +
          'FROM member m JOIN "organization" o ON o.id = m."organizationId" ' +
          'WHERE m."userId" = ? ORDER BY m."createdAt" ASC',
      )
        .bind(tenant.userId)
        .all<{ orgId: string; name: string; role: string }>();

      const companies = (result.results ?? []).map((row) => ({
        orgId: row.orgId,
        name: row.name,
        role: asRole(row.role),
        current: row.orgId === tenant.orgId,
      }));

      const text = companies.length
        ? companies
            .map(
              (c) =>
                "- " +
                c.name +
                " (" + c.role + ")" +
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

  // --- list_company_members (tool, read-only, owner or manager) ---
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their roles. Owners and managers may call this; staff get a 403. Use it when the user asks who else has access, for example: who else is on my team, or which managers do we have.",
      inputSchema: {},
      outputSchema: membersOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const denied = requireManager("listing company members", tenant);
      if (denied) return denied;

      const result = await env.DB.prepare(
        'SELECT m."userId" AS userId, m.role AS role, u.name AS name, u.email AS email ' +
          'FROM member m LEFT JOIN "user" u ON u.id = m."userId" ' +
          'WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC',
      )
        .bind(tenant.orgId)
        .all<{ userId: string; role: string; name: string | null; email: string | null }>();

      const members = (result.results ?? []).map((row) => ({
        userId: row.userId,
        name: row.name ?? "(unknown)",
        email: row.email ?? "(unknown)",
        role: asRole(row.role),
      }));

      const text = members.length
        ? members.map((m) => "- " + m.name + " <" + m.email + "> - " + m.role).join("\n")
        : "This company has no members yet.";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members },
      };
    },
  );

  // --- invite_member (tool, owner only) ---
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to the signed-in user's company by email address, as a manager or staff member. The owner may call this; managers and staff get a 403. This server sends no email: the tool creates a pending invitation and returns an acceptance link that the owner must pass on themselves. The invitee opens the link while signed in to this server with that exact email address, and the address must be verified before it can be accepted. You cannot invite someone who is already a member or already has a pending invitation.",
      inputSchema: {
        email: z.email().describe("The invitee's email address, exactly as they use it to sign in."),
        role: z
          .enum(INVITE_ROLES)
          .describe("Role the invitee receives once they accept: manager or staff. Owner is not inviteable."),
      },
      outputSchema: inviteOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ email, role }) => {
      const denied = requireOwner("inviting a member", tenant);
      if (denied) return denied;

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
              : "staff",
            expiresAt: new Date(invitation.expiresAt).toISOString(),
          },
          acceptUrl,
        },
      };
    },
  );

  // --- remove_member (tool, owner only) ---
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the signed-in user's company, identified by their email address. The owner may call this; managers and staff get a 403. It cannot be undone, and the person loses access on their very next call because membership is re-checked on every request. The first call asks for confirmation: it returns the exact account it would remove, and a second call with the same email, confirmation set to that email and the returned confirmationState removes it. The last remaining owner cannot be removed, and you cannot remove yourself.",
      inputSchema: {
        email: z.email().describe("Email address of the member to remove, as shown by list_company_members."),
        ...confirmationShape,
      },
      outputSchema: removeOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ email, confirmation, confirmationState }, ctx) => {
      const denied = requireOwner("removing a member", tenant);
      if (denied) return denied;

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
          "You cannot remove the signed-in user (yourself). Ask another owner to do it.",
        );
      }

      // Never remove the last owner: the company would be left with nobody
      // who can invite members or remove anyone.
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
            role: asRole(member.role),
          },
        },
      };
    },
  );
}
