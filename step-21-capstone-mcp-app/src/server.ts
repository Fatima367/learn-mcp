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
import { CompanyEvents } from "./company-events";
import { UsageCounter } from "./usage-counter";
import { UserState } from "./user-state";
import { registerCompanyTools } from "./company-tools";
import { registerStockTools } from "./stock-tools";
import { registerBillingTools } from "./billing-tools";
import { planGate } from "./billing-gate";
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
  /** "0" turns the plan gate off. Only the test config sets it; deployed configs set "1". */
  BILLING_ENFORCED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  LISTING_MODE?: string;
  /**
   * Durable Object bindings. Typed here so tools can reach them; the classes
   * (CompanyEvents, UserState, UsageCounter) must also be exported from the
   * entrypoint or `cf deploy` refuses the build.
   */
  COMPANY_EVENTS?: DurableObjectNamespace<CompanyEvents>;
  USER_STATE?: DurableObjectNamespace<UserState>;
  USAGE_COUNTER?: DurableObjectNamespace<UsageCounter>;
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
  // The plan gate is ON unless BILLING_ENFORCED is "0" (set only in the test config, where
  // there is no billing database). Production never sets it, so the gate is on there.
  const gate = env.BILLING_ENFORCED === "0"
    ? undefined
    : async (name: string, args: Record<string, unknown>) => {
        const g = await planGate(env, tenant, name, args);
        return g.ok ? { ok: true as const } : { ok: false as const, code: g.code, message: g.message };
      };
  installAudit(server, tenant, gate);

  // --- Company tools: list_my_companies, members, invite/remove ---
  registerCompanyTools(server, env, tenant);

  // --- Stockroom: products, stock, suppliers, purchase orders, search, import, review ---
  registerStockTools(server, env, tenant);

  // --- Plan and billing: get_my_plan, upgrade_plan (step 20, copied into the capstone) ---
  registerBillingTools(server, env, tenant);
  registerWidgetResources(server);
  registerSkillResources(server);

  return server;
}
