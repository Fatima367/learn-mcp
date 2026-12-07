// src/org-adapter.ts
//
// The organization plugin offers two ways to change members and invitations:
//
//   1. Its HTTP endpoints (/api/auth/organization/invite-member, ...accept-invitation,
//      ...remove-member). These verify a SIGNED-IN BROWSER SESSION cookie — they
//      are built for a website's own UI. An MCP connector arrives with an OAuth
//      access token instead of that cookie, so these endpoints refuse it.
//
//   2. Its database adapter: plain, session-free reads and writes to the same
//      tables (member, invitation, organization) with the plugin's own field
//      mapping and ID generation.
//
// So the MCP tools (invite_member, remove_member) use the adapter and check the
// caller's admin role THEMSELVES (src/guards.ts), with the company taken only
// from the tenant context. The one place a browser session does exist — the
// signed-in /invite page — uses the plugin's own endpoints, where the
// plugin's session, email-match and expiry checks apply for real.

import { getOrgAdapter } from "better-auth/plugins/organization";
import { createAuth, type AuthEnv } from "./auth";

export type Auth = ReturnType<typeof createAuth>;

/** The plugin's adapter, bound to this server's Better Auth context. */
export async function orgAdapterFor(auth: Auth): Promise<ReturnType<typeof getOrgAdapter>> {
  // A built instance's $context is generic over ITS concrete options, while
  // getOrgAdapter takes the base AuthContext shape. They are the same object
  // at runtime and the adapter only reads the shared parts; TypeScript's
  // variance on plugin tuples blocks a direct cast, so route it through
  // unknown rather than pulling Better Auth's internal types into this repo.
  const context = (await auth.$context) as unknown as Parameters<typeof getOrgAdapter>[0];
  return getOrgAdapter(context);
}

/** Builds a Better Auth instance from the env and hands back its adapter. */
export async function orgAdapter(env: AuthEnv): Promise<{
  auth: Auth;
  orgs: Awaited<ReturnType<typeof orgAdapterFor>>;
}> {
  const auth = createAuth(env);
  return { auth, orgs: await orgAdapterFor(auth) };
}
