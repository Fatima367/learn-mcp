// src/billing-store.ts: the Neon-backed BillingStore used by the Stripe webhook.
// Reads go through the narrow lookups in db.ts; the plan change goes through
// forTenant, so it runs under the company's own row-level security.

import { forTenant, lookupByBillingKey } from "./db";
import type { ApplyResult, BillingStore, PlanChange } from "./billing-core";

type Env = { HYPERDRIVE?: { connectionString: string } };

export function billingStore(env: Env): BillingStore {
  return {
    async companyForSession(sessionId) {
      const row = await lookupByBillingKey<{ org_id: string; plan: "pro" | "team" }>(
        env,
        "app.checkout_session",
        sessionId,
        "select org_id, plan from sales.checkout_sessions where session_id = $1",
      );
      return row ? { orgId: row.org_id, plan: row.plan } : null;
    },

    async companyForSubscription(subscriptionId) {
      const row = await lookupByBillingKey<{ org_id: string }>(
        env,
        "app.stripe_subscription",
        subscriptionId,
        "select org_id from sales.company_billing where stripe_subscription_id = $1",
      );
      return row?.org_id ?? null;
    },

    async applyPlanChange(orgId, eventId, createdSeconds, change: PlanChange): Promise<ApplyResult> {
      const connectionString = env.HYPERDRIVE?.connectionString;
      if (!connectionString) return "unknown_company";
      return forTenant({ orgId, connectionString }, async (client) => {
        // 1. Record the event ID. A repeat delivery inserts nothing.
        const inserted = await client.query(
          "insert into sales.stripe_events (org_id, event_id) values ($1, $2) on conflict (event_id) do nothing returning event_id",
          [orgId, eventId],
        );
        if (inserted.rows.length === 0) return "duplicate";

        // 2. Refuse an event older than the change already applied.
        const current = await client.query(
          "select plan_changed_event_created::bigint as at from sales.company_billing where org_id = $1",
          [orgId],
        );
        const last = current.rows[0] ? Number(current.rows[0].at) : 0;
        if (createdSeconds < last) return "stale";

        // 3. Set the plan, and remember when it was set.
        await client.query(
          `insert into sales.company_billing (org_id, plan, plan_changed_event_created, stripe_subscription_id)
           values ($1, $2, $3, $4)
           on conflict (org_id) do update set
             plan = excluded.plan,
             plan_changed_event_created = excluded.plan_changed_event_created,
             stripe_subscription_id = coalesce(excluded.stripe_subscription_id, sales.company_billing.stripe_subscription_id)`,
          [orgId, change.plan, createdSeconds, change.subscriptionId],
        );
        return "applied";
      });
    },
  };
}
