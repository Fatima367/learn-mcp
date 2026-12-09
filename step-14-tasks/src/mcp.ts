// src/mcp.ts
//
// Builds the MCP request handler for one caller. Kept separate from
// src/index.ts so tests can call it with a TenantContext they control,
// without minting a real access token.
//
// The tenant comes from src/tenant.ts in production (verified token claims
// plus a fresh membership lookup). Nothing in a tool call can change it.

import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer, type Env } from "./server";
import type { TenantContext } from "./tenant";

export function createTenantHandler(env: Env, tenant: TenantContext) {
  const handler = createMcpHandler(() => createServer(env, tenant));
  return (request: Request) => handler.fetch(request);
}
