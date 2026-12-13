// src/server.ts
//
// Builds a fresh MCP server for every request. Nothing about a request is
// kept in module scope, so each copy of the Worker can answer any request.
//
// Who is calling: every tool works inside a TenantContext (user + company +
// role) resolved from the verified token and passed into this server once per
// request. The user ID and company are never tool arguments, so one caller
// cannot ask for another caller's data.
//
// At this point the server offers the company and membership tools only. The
// Stockroom Inventory tools (products, stock, suppliers, purchase orders) are
// added in step 4, and the widgets in step 5.

// Must be first: forces zod to initialise before the MCP SDK reads it.
import "./zod-init";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import type { AuthEnv } from "./auth";
import { installAudit, installScopeGuards } from "./security";
import { registerCompanyTools } from "./company-tools";
import { registerStockTools } from "./stock-tools";
import { registerWidgetResources } from "./widgets";
import { registerSkillResources } from "./skills";
import type { TenantContext } from "./tenant";

// Every binding a request needs: D1 for auth data, Hyperdrive for Neon, and
// the Better Auth values the company tools build their organization adapter from.
export type Env = {
  // Hyperdrive in front of Neon, as the connector role (no BYPASSRLS).
  HYPERDRIVE?: { connectionString: string };
  /**
   * HMAC key for the sealed confirmation state (step 16). Set as a Worker secret
   * in production and in .dev.vars locally; never in wrangler.jsonc.
   */
  REQUEST_STATE_SECRET?: string;
} & AuthEnv;

// Called on EVERY request. Keep nothing at module level.
export function createServer(env: Env, tenant: TenantContext, authInfo?: AuthInfo): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: "0.1.0",
  });

  // Step 16: per-tool scopes and one audit line per tool call, installed before
  // any tool is registered so no registration can miss them (src/security.ts).
  installScopeGuards(server, authInfo);
  installAudit(server, tenant);

  // --- Company tools: list_my_companies, members, invite/remove ---
  registerCompanyTools(server, env, tenant);

  // --- Stockroom: products, stock, suppliers, purchase orders, search, import, review ---
  registerStockTools(server, env, tenant);
  registerWidgetResources(server);
  registerSkillResources(server);

  return server;
}
