// src/auth.ts
//
// Better Auth configuration for this Worker. Built per request from the
// Worker's env, so the D1 binding (env.DB) is available. Nothing is kept
// between requests.
//
// What each part does:
//   database           Stores users, sessions, OAuth clients, tokens, and
//                      organizations in the D1 database bound as DB.
//   emailAndPassword   Email + password sign-in. No third-party keys needed.
//   disabledPaths      Turns off the JWT plugin's own /token route so the
//                      MCP plugin's /oauth2/token is the only token endpoint.
//   jwt                Supplies the signing keys and the /jwks endpoint that
//                      the resource server uses to verify access tokens.
//                      disableSettingJwtHeader stops session JWTs from being
//                      sent in a header, so they can't be mistaken for
//                      access tokens.
//   mcp                Makes this Worker an OAuth provider for MCP clients:
//                      authorization, token, and UserInfo endpoints, plus the
//                      RFC 9728 protected-resource metadata. `resource` is the
//                      audience every access token must carry.
//                      customAccessTokenClaims puts the caller's company in the
//                      token as `orgId`, so tools never take a company argument.
//   cimd               Client ID Metadata Documents: MCP hosts (ChatGPT,
//                      Claude) use an https URL as their client_id, and we
//                      fetch that document. This advertises
//                      client_id_metadata_document_supported in discovery.
//   organization       Companies with owner/manager/staff roles (custom access
//                      control). The creator of a company gets the "owner" role.
//   databaseHooks      On a user's first sign-up, create their personal
//                      company.

import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth/types";
import { jwt, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc } from "better-auth/plugins/organization/access";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { primaryOrganizationId } from "./tenant";

export type AuthEnv = {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  MCP_RESOURCE: string;
};

// The product's three roles, defined for Better Auth's organization plugin.
// The MCP tools check these role names themselves (src/guards.ts); the plugin
// needs them so its own organization endpoints and invitations accept the same
// vocabulary. Owner and manager get the plugin's admin permissions; staff get
// the member permissions (read-only organization access).
const organizationStatement = { ...defaultStatements } as const;
const organizationAc = createAccessControl(organizationStatement);
const ownerRole = organizationAc.newRole({ ...adminAc.statements });
const managerRole = organizationAc.newRole({ ...adminAc.statements });
const staffRole = organizationAc.newRole({ ...memberAc.statements });

// Hosts whose Client ID Metadata Documents we will fetch.
// Workers can't pin DNS the way the Node transport does, so instead of
// resolving and checking addresses ourselves we allow only known MCP hosts.
// TODO: confirm Claude's exact CIMD host before relying on this list.
const CIMD_HOSTS = new Set(["chatgpt.com", "claude.ai"]);

// The single check used both to accept a client_id URL and to fetch it, so the
// two can never drift apart. Rejects anything that is not a plain HTTPS URL on
// an allowlisted host: no credentials, no odd port, no fragment.
function isAllowedCimdUrl(clientIdUrl: string): boolean {
  try {
    const url = new URL(clientIdUrl);
    return (
      url.protocol === "https:" &&
      CIMD_HOSTS.has(url.hostname) &&
      url.username === "" &&
      url.password === "" &&
      (url.port === "" || url.port === "443") &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

const workersCimdFetch: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (!isAllowedCimdUrl(url.toString())) {
    throw new Error(`Refusing to fetch client metadata from ${url.hostname}`);
  }
  // Never follow redirects: a redirect could send the fetch somewhere else.
  return fetch(url, { ...init, redirect: "manual" });
};

export function createAuth(env: AuthEnv, databaseOverride?: BetterAuthOptions["database"]) {
  // Fail loudly and early rather than letting Better Auth start with a missing
  // or weak secret. This also stops anyone "fixing" a deploy error by putting a
  // secret in wrangler.jsonc, where it would be committed.
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. " +
        "Set it with `npx wrangler secret put BETTER_AUTH_SECRET` (and in .dev.vars locally).",
    );
  }

  const database: BetterAuthOptions["database"] =
    databaseOverride ??
    {
      db: new Kysely<any>({
        dialect: new D1Dialect({ database: env.DB }),
      }),
      type: "sqlite",
    };

  const auth = betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database,
    emailAndPassword: { enabled: true },
    disabledPaths: ["/token"],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: env.MCP_RESOURCE,
        // Step 16: the permission vocabulary this server enforces per tool
        // (src/security.ts). Advertising them here means a client that asks for
        // scopes can request exactly these; a token without one gets a 403 that
        // names the missing scope. The OIDC scopes stay so sign-in still works.
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "company:read",
          "company:manage",
          "stock:read",
          "stock:write",
          "suppliers:read",
          "suppliers:write",
          "orders:read",
          "orders:write",
          "documents:read",
          "imports:write",
        ],
        // Stamp the caller's company into the access token. Tools then never
        // take a company ID as an argument, and a token can only ever act for
        // the company it was issued for. The role is NOT put in the token: it
        // is re-read from the membership table on every request.
        customAccessTokenClaims: async ({ user }) => {
          if (!user?.id) return {};
          const orgId = await primaryOrganizationId(env, user.id);
          return orgId ? { orgId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource: workersCimdFetch,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: isAllowedCimdUrl,
      }),
      organization({
        creatorRole: "owner",
        allowUserToCreateOrganization: false,
        ac: organizationAc,
        roles: { owner: ownerRole, manager: managerRole, staff: staffRole },
        // Invitations are accepted on this server's signed-in /invite page.
        // Require the account's email to be VERIFIED before Better Auth will
        // accept one. This matters doubly here: the server sends no email, so
        // the invitation link is handed over by hand — and the limit (signed
        // in + verified address that matches the invitation) is what stops the
        // link alone from granting membership. Written down in TENANCY.md.
        requireEmailVerificationOnInvitation: true,
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // Every user gets one personal company, created on sign-up.
            // The slug must be unique, so it is built from the user ID.
            await auth.api.createOrganization({
              body: {
                name: `${user.name || "Personal"} (personal)`,
                slug: `personal-${user.id}`.toLowerCase(),
                userId: user.id,
              },
            });
          },
        },
      },
    },
  });

  return auth;
}
