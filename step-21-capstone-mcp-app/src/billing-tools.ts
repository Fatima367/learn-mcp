// src/billing-tools.ts: get_my_plan (plan and usage, no checkout) and upgrade_plan
// (opens Stripe Checkout outside the chat). Only an owner or manager can upgrade.
// The plan changes only when Stripe's webhook says so (billing-core.ts), never here.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { forTenant } from "./db";
import { WIDGET_URIS } from "./widgets";
import type { TenantContext } from "./tenant";
import { usageObjectName } from "./tenant";
import { PLANS, nextPlanFor, type PlanId } from "./plans";
import { monthKey, readPlan, resetDay, promote, type GateEnv } from "./billing-gate";

export type BillingEnv = GateEnv & {
  STRIPE_SECRET_KEY?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  BETTER_AUTH_URL?: string;
};

/** Stripe's Checkout Session for one plan. The price comes from server config, never from the client. */
export async function createCheckoutSession(env: BillingEnv, plan: "pro" | "team", orgId: string): Promise<{ id: string; url: string }> {
  const price = plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  if (!env.STRIPE_SECRET_KEY || !price) throw new Error("Stripe is not configured for this environment.");
  const back = `${env.BETTER_AUTH_URL ?? ""}/billing/done`;
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: back,
    cancel_url: back,
    // Recorded for people reading the Stripe dashboard. The webhook does NOT read it.
    "metadata[plan]": plan,
    "metadata[label_only]": "not used for the company lookup",
  });
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`Stripe refused the checkout request (HTTP ${res.status}).`);
  const json = (await res.json()) as { id: string; url: string };
  return { id: json.id, url: json.url };
}

/** The refusal for a staff member asking to upgrade. Checked before anything else. */
export function upgradeRefusal(role: string): string | null {
  return role === "owner" || role === "manager" ? null : "Only an owner or manager of this company can change its plan. Ask one of them to upgrade.";
}

export function registerBillingTools(server: McpServer, env: BillingEnv, tenant: TenantContext): void {
  const connectionString = env.HYPERDRIVE?.connectionString;

  registerAppTool(
    server,
    "get_my_plan",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.plan } },
      description:
        "Show this company's plan, how many plan units it has used this month, what is left, and when the allowance resets. Use for 'what plan are we on', 'how much have we used', or 'when does our limit reset'. Does not change the plan and has no checkout. Opens a small plan card.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      let plan: PlanId;
      try {
        plan = await readPlan(env, tenant.orgId);
      } catch {
        return { content: [{ type: "text" as const, text: "Your plan could not be read right now. Try again in a moment." }], isError: true };
      }
      const counter = env.USAGE_COUNTER?.getByName(usageObjectName(tenant.orgId));
      const now = Date.now();
      const usage = counter ? await counter.usage(monthKey(now)) : { used: 0 };
      const limits = PLANS[plan];
      const structured = {
        plan,
        label: limits.label,
        monthlyUnits: limits.monthlyUnits,
        used: usage.used,
        remaining: Math.max(0, limits.monthlyUnits - usage.used),
        perMinute: limits.perMinute,
        resetsOn: resetDay(now),
      };
      const next = nextPlanFor(plan);
      const hint = next && promote(env) ? ` To go up a plan, ask me to upgrade.` : "";
      const text = `${limits.label} plan: ${structured.used} of ${limits.monthlyUnits} units used this month, ${structured.remaining} left. Resets on ${structured.resetsOn}.${hint}`;
      return { content: [{ type: "text" as const, text }], structuredContent: structured };
    },
  );

  // The upgrade tool is not registered in the ChatGPT listing at all.
  if (promote(env)) {
    // A plain tool, not an app tool: it opens a page outside the chat, not a widget.
    server.registerTool(
      "upgrade_plan",
      {
        description:
          "Start an upgrade of this company's plan. Opens Stripe's Checkout page outside the chat, where the person pays. Only an owner or manager can do this. The plan changes only after Stripe confirms the payment, which can take a few seconds. Use when the person asks to upgrade, or after a limit message says so.",
        inputSchema: { plan: z.enum(["pro", "team"]).describe("The plan to move to: pro or team.") },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async (args: { plan: "pro" | "team" }) => {
        const refusal = upgradeRefusal(tenant.role);
        if (refusal) return { content: [{ type: "text" as const, text: refusal }], isError: true };
        if (!connectionString) return { content: [{ type: "text" as const, text: "Upgrades are not available right now. Try again later." }], isError: true };
        let session: { id: string; url: string };
        try {
          session = await createCheckoutSession(env, args.plan, tenant.orgId);
        } catch (err) {
          const message = err instanceof Error ? err.message : "The checkout could not be started.";
          return { content: [{ type: "text" as const, text: `${message} Try again later.` }], isError: true };
        }
        // Remember which company this session belongs to. The webhook finds the company from this row.
        await forTenant({ orgId: tenant.orgId, connectionString }, (client) =>
          client.query(
            "insert into sales.checkout_sessions (org_id, session_id, plan) values ($1, $2, $3) on conflict (session_id) do nothing",
            [tenant.orgId, session.id, args.plan],
          ),
        );
        const label = PLANS[args.plan].label;
        // Prefer the client's own URL-mode prompt (the person opens the page from the chat).
        // If the client does not support elicitation, the link in the reply is the fallback.
        const low = (server as unknown as { server?: { elicitInput?: (p: unknown) => Promise<unknown> } }).server;
        if (low?.elicitInput) {
          try {
            await low.elicitInput({
              mode: "url",
              message: `Open the page to pay for the ${label} plan. Your plan changes when the payment is confirmed.`,
              url: session.url,
              elicitationId: crypto.randomUUID(),
            });
          } catch {
            // The client does not support it. The link below still works.
          }
        }
        return {
          content: [{ type: "text" as const, text: `Open this page to pay for the ${label} plan (it opens outside this chat): ${session.url}. Your plan changes when Stripe confirms the payment.` }],
          structuredContent: { plan: args.plan, url: session.url },
        };
      },
    );
  }
}
