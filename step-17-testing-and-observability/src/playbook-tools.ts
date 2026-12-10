// src/playbook-tools.ts
//
// update_company_playbook (admin only) saves the company's playbook settings.
// The values are stored as plain text with hard limits, and the company-playbook
// skill shows them to the model quoted as data (see src/skill-sources.ts).
// Procedure for using the playbook lives in that skill, not here.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireAdmin } from "./guards";
import { writeLimitRefusal } from "./rate-limit";
import { forTenant, scopeFor } from "./db";
import { runQuery, scopeErrorText } from "./sales-tools";
import type { TenantContext } from "./tenant";

export const PLAYBOOK_LIMITS = { salesTarget: 300, productTerms: 800, signoffSteps: 600 } as const;

// Control characters have no place in a setting. Code fences would break out of the quoted block.
function clean(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/```/g, "'''").trim();
}

export function registerPlaybookTools(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string }; USER_STATE?: DurableObjectNamespace<import("./user-state").UserState> },
  tenant: TenantContext,
): void {
  server.registerTool(
    "update_company_playbook",
    {
      description:
        `Save this company's playbook settings: salesTarget (at most ${PLAYBOOK_LIMITS.salesTarget} characters), productTerms (at most ${PLAYBOOK_LIMITS.productTerms}) and signoffSteps (at most ${PLAYBOOK_LIMITS.signoffSteps}). Admins and owners only. Pass only the fields to change; a field you leave out keeps its saved value. Each save raises the playbook version, and the company-playbook skill changes, so clients will ask the user to approve it again. Confirm the new text with the user before saving.`,
      inputSchema: {
        salesTarget: z.string().max(PLAYBOOK_LIMITS.salesTarget, `At most ${PLAYBOOK_LIMITS.salesTarget} characters.`).optional(),
        productTerms: z.string().max(PLAYBOOK_LIMITS.productTerms, `At most ${PLAYBOOK_LIMITS.productTerms} characters.`).optional(),
        signoffSteps: z.string().max(PLAYBOOK_LIMITS.signoffSteps, `At most ${PLAYBOOK_LIMITS.signoffSteps} characters.`).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const denied = requireAdmin("updating the company playbook", tenant);
      if (denied) return denied;

      const salesTarget = input.salesTarget === undefined ? null : clean(input.salesTarget);
      const productTerms = input.productTerms === undefined ? null : clean(input.productTerms);
      const signoffSteps = input.signoffSteps === undefined ? null : clean(input.signoffSteps);
      if (salesTarget === null && productTerms === null && signoffSteps === null) {
        return { content: [{ type: "text" as const, text: "Give at least one field to save." }], isError: true };
      }

      const routed = scopeFor(env, tenant);
      if (!routed.ok) {
        return { content: [{ type: "text" as const, text: scopeErrorText(routed.reason) }], isError: true };
      }
      try {
        const saved = await forTenant(routed.scope, async (db) => {
          // A null argument keeps the saved value (coalesce), so partial updates are safe.
          const r = await db.query(
            `insert into sales.company_playbook (org_id, version, sales_target, product_terms, signoff_steps)
             values ($1, 1, $2, $3, $4)
             on conflict (org_id) do update set
               version = sales.company_playbook.version + 1,
               sales_target = coalesce($2, sales.company_playbook.sales_target),
               product_terms = coalesce($3, sales.company_playbook.product_terms),
               signoff_steps = coalesce($4, sales.company_playbook.signoff_steps),
               updated_at = now()
             returning version`,
            [tenant.orgId, salesTarget, productTerms, signoffSteps],
          );
          return Number(r.rows[0].version);
        });
        const text = `Saved the company playbook as version ${saved}. The company-playbook skill has changed, so clients will ask the user to approve it again.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { version: saved } };
      } catch (err) {
        console.error(JSON.stringify({ event: "playbook_write_error", name: err instanceof Error ? err.name : "unknown" }));
        return { content: [{ type: "text" as const, text: "The playbook could not be saved. Nothing was changed. Try again." }], isError: true };
      }
    },
  );
}
