// src/mcp.ts
//
// Builds the MCP request handler for one caller. Kept separate from
// src/index.ts so tests can call it with a TenantContext they control,
// without minting a real access token.
//
// The tenant comes from src/tenant.ts in production (verified token claims
// plus a fresh membership lookup). Nothing in a tool call can change it.
//
// Step 16 adds `authInfo`: the verified token's scopes, client id and expiry,
// passed through to the SDK so per-tool scope checks can run (src/security.ts).
// It is optional so unit tests can call a tool without minting a token; the
// production path in src/index.ts always supplies it. The raw token is never
// passed: requireMcpAuth gives us claims, and AuthInfo only needs the scopes.

import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createServer, type Env } from "./server";
import type { TenantContext } from "./tenant";

export function createTenantHandler(env: Env, tenant: TenantContext, authInfo?: AuthInfo) {
  const handler = createMcpHandler(() => createServer(env, tenant, authInfo));
  return (request: Request) =>
    authInfo === undefined ? handler.fetch(request) : handler.fetch(request, { authInfo });
}
