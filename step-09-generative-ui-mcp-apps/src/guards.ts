// src/guards.ts
//
// The one 403 every admin-only tool returns. Keeping it in one place means a
// member always sees the same, clear refusal: which action was refused, which
// role it needs, and what their role in THIS company currently is (the role
// read from the membership table on this very request — a demotion or removal
// shows up here on the next call).

import { isCompanyAdmin, type TenantContext } from "./tenant";

export type ForbiddenResult = {
  content: [{ type: "text"; text: string }];
  isError: true;
  structuredContent: { error: "forbidden"; requiredRole: string; role: string };
};

export function forbidden(action: string, requiredRole: string, tenant: TenantContext): ForbiddenResult {
  return {
    content: [
      {
        type: "text",
        text:
          "Forbidden (403): " +
          action +
          " requires the " + requiredRole + " role. " +
          'Your role in this company is "' + tenant.role + '". ' +
          "Ask a company owner or admin if you need this information.",
      },
    ],
    isError: true,
    structuredContent: { error: "forbidden", requiredRole, role: tenant.role },
  };
}

/**
 * Returns the 403 when the caller is not an owner or admin of their company,
 * and null when they are — so a tool handler starts with:
 *
 *   const denied = requireAdmin("changing company settings", tenant);
 *   if (denied) return denied;
 *
 * The role comes from the tenant context, which was re-read from the database
 * for this request; nothing here trusts a token's claims or a tool argument.
 */
export function requireAdmin(action: string, tenant: TenantContext): ForbiddenResult | null {
  return isCompanyAdmin(tenant) ? null : forbidden(action, "owner or admin", tenant);
}
