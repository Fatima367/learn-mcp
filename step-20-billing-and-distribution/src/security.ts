// src/security.ts
//
// Step 16's two request-wide guards, applied once to the server each request:
//
//   installScopeGuards  per-tool OAuth scopes. Every tool maps to one scope in
//                       TOOL_SCOPES; the SDK's own `requireScopes` turns a
//                       token that lacks it into an RFC 6750 403 challenge that
//                       names the missing scope. Resources map to a scope in
//                       RESOURCE_SCOPES.
//   installAudit        one structured log line per tool call: who, which tool,
//                       when, how it ended, how long it took. Never the arguments and
//                       never a token, so an audit line cannot leak business data
//                       or a credential (see SECURITY.md, risk R8).
//
// Both are deliberately in one file, because a new tool must be added to the
// scope table at the same moment it is registered; a tool missing from the table
// is visible here, in review, rather than quietly unscoped.

import {
  CLIENT_CAPABILITIES_META_KEY,
  requireScopes,
  type AuthInfo,
  type JSONRPCRequest,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant";

// --- Scopes ------------------------------------------------------------------
//
// Scopes are the token's own permissions, separate from the role the membership
// table gives the caller. A token can carry notes:write and still be refused by
// requireAdmin; the two checks answer different questions:
//   scope: may this connection do this kind of thing at all? (granted at consent)
//   role:  may this person do it in this company right now? (read per request)
export const SCOPES = [
  "notes:read",
  "notes:write",
  "company:read",
  "company:admin",
  "sales:read",
  "sales:write",
  "reports:read",
  "reports:write",
  "events:read",
  "events:write",
] as const;

export type Scope = (typeof SCOPES)[number];

/** One scope per tool. A tool absent from this table has no scope — see below. */
export const TOOL_SCOPES: Record<string, Scope> = {
  // Notes (steps 2-4), per user
  list_notes: "notes:read",
  get_note: "notes:read",
  create_note: "notes:write",
  delete_note: "notes:write",

  // Company roster and settings (step 7)
  list_my_companies: "company:read",
  get_company_settings: "company:read",
  list_company_members: "company:read",
  update_company_settings: "company:admin",
  invite_member: "company:admin",
  remove_member: "company:admin",
  update_company_playbook: "company:admin",

  // Sales data and catalog (steps 5-10)
  describe_schema: "sales:read",
  answer_business_question: "sales:read",
  compare_designs: "sales:read",
  list_orders: "sales:read",
  get_sales_summary: "sales:read",
  get_kpis: "sales:read",
  forecast_sales: "sales:read",
  compare_periods: "sales:read",
  build_dashboard: "sales:read",
  get_my_plan: "sales:read",
  upgrade_plan: "sales:read",
  get_import_status: "sales:read",
  view_draft: "sales:read",
  search_sales_policy: "sales:read",
  find_products: "sales:read",
  create_order: "sales:write",
  bulk_import_orders: "sales:write",
  add_to_draft: "sales:write",
  clear_draft: "sales:write",
  submit_draft: "sales:write",
  show_order_form: "sales:write",
  add_policy_document: "sales:write",

  // Reports and tasks (steps 13-14)
  get_report_status: "reports:read",
  generate_sales_report: "reports:write",
  start_sales_report: "reports:write",
  approve_report: "reports:write",

  // Events (step 15)
  list_recent_events: "events:read",
  subscribe_events: "events:write",
  unsubscribe_events: "events:write",
  set_sales_threshold: "events:write",
};

/** Resources by URI prefix. Widgets are static HTML and carry no data, so no scope. */
const RESOURCE_SCOPES: { prefix: string; scope: Scope }[] = [
  { prefix: "note://", scope: "notes:read" },
  { prefix: "skill://", scope: "sales:read" },
];

export function requiredScopeFor(request: JSONRPCRequest): Scope | undefined {
  const params = request.params as Record<string, unknown> | undefined;
  if (request.method === "tools/call") {
    const name = params?.name;
    return typeof name === "string" ? TOOL_SCOPES[name] : undefined;
  }
  if (request.method === "resources/read") {
    const uri = params?.uri;
    if (typeof uri !== "string") return undefined;
    return RESOURCE_SCOPES.find((entry) => uri.startsWith(entry.prefix))?.scope;
  }
  return undefined;
}

/**
 * Installs the per-tool scope gate. The SDK calls this resolver before a tool,
 * resource or prompt handler runs; it compares the scopes carried by the
 * verified token with the ones this particular call needs.
 *
 * A resolver installed here is only reached when the transport passes authInfo.
 * src/index.ts always builds it from the verified token claims, so a live
 * request is always checked. Unit tests may call the handler without authInfo,
 * in which case the SDK leaves the call to its authentication gate (as its own
 * `requireScopes` documents) — that keeps the tool-logic tests independent of
 * token minting.
 */
export function installScopeGuards(server: McpServer, authInfo: AuthInfo | undefined): void {
  server.resolveScopeChallenge = (context) => {
    if (context.authInfo === undefined) return undefined;
    const scope = requiredScopeFor(context.request);
    if (scope === undefined) return undefined;
    return requireScopes(scope)(context);
  };
}

/** True when the caller's token was granted this scope. */
export function hasScope(authInfo: AuthInfo | undefined, scope: Scope): boolean {
  return authInfo !== undefined && authInfo.scopes.includes(scope);
}

/**
 * The 403 a handler returns for an extension method (tasks/*) that the SDK's
 * tool-level scope resolver does not see. It names the missing scope, as the
 * RFC 6750 challenge does, so the client can request it.
 */
export function scopeRefusal(scope: Scope): {
  content: [{ type: "text"; text: string }];
  isError: true;
  structuredContent: { error: "insufficient_scope"; requiredScope: Scope };
} {
  return {
    content: [
      {
        type: "text",
        text:
          "Forbidden (403): this connection's token does not include the \"" +
          scope +
          "\" scope. Reconnect the app and approve that permission, then try again.",
      },
    ],
    isError: true,
    structuredContent: { error: "insufficient_scope", requiredScope: scope },
  };
}

// --- Token claims ------------------------------------------------------------

/** Reads the `scope` claim (space-separated, RFC 6749) into a list. */
export function scopesFromClaims(claims: { scope?: unknown }): string[] {
  if (typeof claims.scope !== "string") return [];
  return claims.scope.split(" ").map((s) => s.trim()).filter(Boolean);
}

/**
 * Builds the SDK's AuthInfo from verified claims. The raw access token is never
 * available here (requireMcpAuth hands us claims, not the token), and it is
 * never needed: the SDK uses AuthInfo for scopes, client id and expiry only. So
 * the token field carries an opaque marker, not a credential.
 */
export function authInfoFromClaims(claims: Record<string, unknown>, resource: string): AuthInfo {
  const clientId =
    typeof claims.client_id === "string"
      ? claims.client_id
      : typeof claims.azp === "string"
        ? claims.azp
        : "unknown-client";
  const expiresAt = typeof claims.exp === "number" ? claims.exp : undefined;
  return {
    token: "verified-token-not-retained",
    clientId,
    scopes: scopesFromClaims(claims as { scope?: unknown }),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    resource: new URL(resource),
  };
}

// --- Audit log ---------------------------------------------------------------

export type AuditOutcome = "ok" | "refused" | "error";

/**
 * Writes one audit line. Fields are fixed and small: time, company, user, tool,
 * outcome and duration. Arguments are deliberately absent (they carry names and
 * amounts, which are personal data), and so is every token. In production these
 * lines go to Cloudflare Workers Logs, which is where the step 20 dashboards and
 * alerts read them.
 */
export function auditToolCall(
  tenant: TenantContext,
  tool: string,
  outcome: AuditOutcome,
  durationMs: number,
  extra?: { code?: string; requestId?: string },
): void {
  console.log(
    JSON.stringify({
      event: "audit_tool_call",
      // One id per tool call, so the audit line can be matched to the trace and
      // to any other log line from the same call. Random, so it carries no data.
      ...(extra?.requestId ? { requestId: extra.requestId } : {}),
      // When it happened. The log store adds its own receive time, but an
      // explicit field makes the record self-contained wherever it is copied.
      at: new Date().toISOString(),
      orgId: tenant.orgId,
      userId: tenant.userId,
      tool,
      outcome,
      durationMs,
      ...(extra?.code ? { code: extra.code, errorType: extra.code } : {}),
    }),
  );
}

type AnyToolCallback = (...args: unknown[]) => Promise<unknown>;

/**
 * Wraps every tool callback registered on this server with one audit line.
 *
 * The wrapper is installed by replacing the instance's registerTool, which is
 * the single point every tool in this repo goes through (registerAppTool calls
 * it too). A typed wrapper cannot express the SDK's overloads, so the instance
 * is viewed through a narrow shape; the SDK still validates every registration
 * and every call.
 */
export type PlanGate = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{ ok: true } | { ok: false; code: string; message: string }>;

export function installAudit(server: McpServer, tenant: TenantContext, gate?: PlanGate): void {
  const instance = server as unknown as {
    registerTool: (name: string, config: unknown, callback: AnyToolCallback) => unknown;
  };
  const original = instance.registerTool.bind(server);
  instance.registerTool = (name: string, config: unknown, callback: AnyToolCallback) => {
    // Every tool needs a title for the Claude directory (review criteria). A tool that does not
    // set one gets a readable title from its name, so no registration can forget it.
    const withTitle = (config && typeof config === "object" ? config : {}) as Record<string, unknown>;
    if (typeof withTitle.title !== "string") {
      withTitle.title = name.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    }
    config = withTitle;
    const audited: AnyToolCallback = async (...args: unknown[]) => {
      const started = Date.now();
      const requestId = crypto.randomUUID();
      // The plan check runs first, before the tool body. A refused call does no tool work.
      if (gate) {
        const raw = (args[0] ?? {}) as Record<string, unknown>;
        const g = await gate(name, raw);
        if (!g.ok) {
          auditToolCall(tenant, name, "refused", Date.now() - started, { code: g.code, requestId });
          return { content: [{ type: "text" as const, text: g.message }], isError: true };
        }
      }
      try {
        const result = (await callback(...args)) as { isError?: boolean } | undefined;
        auditToolCall(tenant, name, result?.isError ? "refused" : "ok", Date.now() - started, { requestId });
        return result;
      } catch (error) {
        auditToolCall(tenant, name, "error", Date.now() - started, {
          code: error instanceof Error ? error.name : "unknown",
          requestId,
        });
        throw error;
      }
    };
    return original(name, config, audited);
  };
}

// --- Client capabilities -----------------------------------------------------

/** Whether the request's client declared support for form-mode elicitation. */
export function clientSupportsElicitation(meta: Record<string, unknown> | undefined): boolean {
  const capabilities = meta?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: unknown }
    | undefined;
  return capabilities !== undefined && capabilities !== null && "elicitation" in capabilities;
}
