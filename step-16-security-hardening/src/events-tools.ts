// src/events-tools.ts
//
//   subscribe_events     (write) subscribe to order.created or sales.threshold_reached (poll or webhook)
//   unsubscribe_events   (write) remove the caller's subscription
//   list_recent_events   (read-only) the fallback for clients that don't use Events: recent events, poll-style
//   set_sales_threshold  (write, admin) the monthly revenue target that triggers sales.threshold_reached

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor } from "./db";
import { scopeErrorText } from "./sales-tools";
import { requireAdmin } from "./guards";
import { writeLimitRefusal } from "./rate-limit";
import { companyEventsStub } from "./company-events";
import { requireConfirmation, confirmationShape } from "./confirm";
import { untrusted } from "./untrusted";
import { EVENT_NAMES, validateWebhookUrl, newSecret, summarizeEvent, type EventData } from "./events-core";
import { toCents } from "./order-create";
import type { TenantContext } from "./tenant";
import type { CompanyEvents } from "./company-events";

type Env = {
  HYPERDRIVE?: { connectionString: string };
  DB: D1Database;
  USER_STATE?: unknown;
  COMPANY_EVENTS: DurableObjectNamespace<CompanyEvents>;
  REQUEST_STATE_SECRET?: string;
};

const refusal = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
const reply = (text: string, structuredContent?: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text }],
  ...(structuredContent ? { structuredContent } : {}),
});
const eventName = z.enum(EVENT_NAMES).describe("order.created or sales.threshold_reached.");

export function registerEventTools(server: McpServer, env: Env, tenant: TenantContext): void {
  server.registerTool(
    "subscribe_events",
    {
      description:
        "Subscribe to a company event. order.created fires when an order is saved; sales.threshold_reached fires once a month when that month's revenue first passes the company's target. delivery 'poll': then call list_recent_events to read them. delivery 'webhook': give an https webhook URL (public host, no redirects). The server signs each delivery with a secret that is shown once here: save it. Subscribing again replaces the old subscription. Rate limit: 20 write calls per user per minute.",
      inputSchema: {
        eventName,
        delivery: z.enum(["poll", "webhook"]),
        webhookUrl: z.string().max(500).optional().describe("Required for webhook delivery: an https URL on a public host."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ eventName, delivery, webhookUrl }) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      let url: string | null = null;
      let secret: string | null = null;
      if (delivery === "webhook") {
        if (!webhookUrl) return refusal("Webhook delivery needs a webhookUrl. Nothing was subscribed.");
        const checked = validateWebhookUrl(webhookUrl);
        if (!checked.ok) return refusal(`${checked.reason} Nothing was subscribed.`);
        url = checked.url.toString();
        secret = newSecret();
      } else if (webhookUrl) {
        return refusal("A webhookUrl is only used with webhook delivery. Nothing was subscribed.");
      }
      await companyEventsStub(env, tenant.orgId).subscribe({ userId: tenant.userId, eventName, delivery, url, secret });
      const text = secret
        ? `Subscribed to ${eventName} by webhook. Signing secret (shown once; save it): ${secret}`
        : `Subscribed to ${eventName} by polling. Read events with list_recent_events.`;
      return reply(text, { eventName, delivery });
    },
  );

  server.registerTool(
    "unsubscribe_events",
    {
      description: "Remove this user's subscription to one event. Other users' subscriptions are not affected. Removing a webhook subscription deletes its signing secret, so the first call asks for confirmation and a second call with confirmation set to the event name and the returned confirmationState removes it. Rate limit: 20 write calls per user per minute.",
      inputSchema: { eventName, ...confirmationShape },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ eventName, confirmation, confirmationState }, ctx) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "unsubscribe_events",
        args: { eventName },
        word: eventName,
        action: `This removes your subscription to ${eventName}. A webhook signing secret cannot be recovered afterwards.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;
      const removed = await companyEventsStub(env, tenant.orgId).unsubscribe(tenant.userId, eventName);
      return reply(removed ? `Unsubscribed from ${eventName}.` : `You were not subscribed to ${eventName}.`);
    },
  );

  server.registerTool(
    "list_recent_events",
    {
      description:
        "List this company's most recent events of one kind, newest first. This is the fallback for clients that don't use the Events extension: call it to see what happened. Requires your own subscription to that event (subscribe_events first). Read-only. Each line has the event ID, when it happened, and a short summary. Limit 1 to 50, default 10.",
      inputSchema: {
        eventName,
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ eventName, limit }) => {
      const subs = await companyEventsStub(env, tenant.orgId).subscriptionsOf(tenant.userId);
      if (!subs.some((s) => s.eventName === eventName)) {
        return refusal(`You are not subscribed to ${eventName}. Subscribe first with subscribe_events.`);
      }
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      try {
        const rows = await forTenant(routed.scope, async (db) => {
          const r = await db.query(
            "select id, event_name, payload, created_at from sales.outbox where org_id = $1 and event_name = $2 order by id desc limit $3",
            [tenant.orgId, eventName, limit ?? 10],
          );
          return r.rows;
        });
        const events = rows.map((r) => ({
          id: `evt_${r.id}`,
          occurredAt: new Date(r.created_at).toISOString(),
          summary: summarizeEvent(String(r.event_name), r.payload as EventData),
        }));
        if (events.length === 0) return reply(`No ${eventName} events yet.`, { events: [] });
        const text = untrusted(
          "company events, built from order data",
          events.map((e) => `${e.id} · ${e.occurredAt} · ${e.summary}`).join("\n"),
        );
        return reply(text, { events });
      } catch (err) {
        console.error(JSON.stringify({ event: "list_events_error", name: err instanceof Error ? err.name : "unknown" }));
        return refusal("The events could not be read right now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "set_sales_threshold",
    {
      description:
        "Set this company's monthly revenue target (monthlyAmount, in the company's currency, up to two decimals). When a month's revenue first reaches it, the sales.threshold_reached event fires once for that month. Admins and owners only. Changing the target does not re-fire months already past it.",
      inputSchema: {
        monthlyAmount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a plain amount such as 50000 or 50000.00."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ monthlyAmount }) => {
      const denied = requireAdmin("setting a sales target", tenant);
      if (denied) return denied;
      const routed = scopeFor(env as never, tenant);
      if (!routed.ok) return refusal(scopeErrorText(routed.reason));
      const cents = toCents(monthlyAmount);
      if (cents <= 0) return refusal("The target must be more than zero.");
      await forTenant(routed.scope, (db) =>
        db.query(
          `insert into sales.monthly_thresholds (org_id, amount_cents) values ($1, $2)
           on conflict (org_id) do update set amount_cents = excluded.amount_cents`,
          [tenant.orgId, cents],
        ),
      );
      return reply(`Monthly target set to ${monthlyAmount}.`, { amountCents: cents });
    },
  );
}
