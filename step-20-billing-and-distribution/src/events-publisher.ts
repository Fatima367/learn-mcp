// src/events-publisher.ts
//
// Publishes events from the outbox. Three entry points:
//   enqueueEvents   after create_order commits: sends the new outbox IDs to the queue
//   sweepPending    every minute (cron): re-sends events still unpublished, so an event
//                   whose send failed after the commit is never lost
//   handleEvents    the queue consumer: claims each webhook delivery, sends it, and
//                   marks the event published
//
// Delivery is at least once. A duplicate queue message finds its delivery already
// claimed, so the webhook is not sent twice. A failed send releases its claim and
// retries; after 10 failed attempts the event is closed and logged.

import { forTenant, scopeFor } from "./db";
import { companyEventsStub, type Subscription } from "./company-events";
import { validateWebhookUrl, signBody } from "./events-core";
import { claimDelivery, releaseDelivery, markSent, loadEvent, markPublished, pendingEvents, recordAttempt } from "./events-store";
import type { TenantContext } from "./tenant";

export const EVENTS_QUEUE = "learn-mcp-step-20-events";

export type EventMessage = { orgId: string; outboxId: number; tier: "shared" | "enterprise"; databaseBinding: string | null };

type Env = {
  HYPERDRIVE?: { connectionString: string };
  DB: D1Database;
  EVENTS?: { sendBatch(messages: { body: unknown }[]): Promise<void> };
  COMPANY_EVENTS: DurableObjectNamespace<import("./company-events").CompanyEvents>;
};

function routeCtx(orgId: string, tier: "shared" | "enterprise", databaseBinding: string | null): TenantContext {
  return { orgId, userId: "events-publisher", role: "member", tier, databaseBinding } as TenantContext;
}

/** Called after a successful create_order commit. A failed send is logged; the sweep sends it later. */
export async function enqueueEvents(
  env: { EVENTS?: { sendBatch(messages: { body: unknown }[]): Promise<void> } },
  route: { orgId: string; tier: "shared" | "enterprise"; databaseBinding: string | null },
  outboxIds: number[],
): Promise<void> {
  if (outboxIds.length === 0 || !env.EVENTS) return;
  try {
    await env.EVENTS.sendBatch(outboxIds.map((outboxId) => ({ body: { ...route, outboxId } satisfies EventMessage })));
  } catch (err) {
    console.error(JSON.stringify({ event: "events_enqueue_failed", name: err instanceof Error ? err.name : "unknown" }));
  }
}

/** Cron: finds every company (from the catalogue), reads its unpublished events under its own row-level security, and re-queues them. */
export async function sweepPending(env: Env): Promise<number> {
  if (!env.EVENTS) return 0;
  const companies = await env.DB.prepare(
    'SELECT o.id AS orgId, t.tier AS tier, t.database_binding AS databaseBinding FROM "organization" o LEFT JOIN tenants t ON t.org_id = o.id',
  ).all<{ orgId: string; tier: string | null; databaseBinding: string | null }>();
  let queued = 0;
  for (const c of companies.results ?? []) {
    const tier = c.tier === "enterprise" ? "enterprise" : "shared";
    const routed = scopeFor(env as never, routeCtx(c.orgId, tier, c.databaseBinding));
    if (!routed.ok) continue;
    const ids = await forTenant(routed.scope, (db) => pendingEvents(db, 50));
    await enqueueEvents(env, { orgId: c.orgId, tier, databaseBinding: c.databaseBinding }, ids);
    queued += ids.length;
  }
  // No person is behind a cron run, so it acts as the service, not as a user.
  // Record that, so the audit trail never implies a person did this work.
  console.log(
    JSON.stringify({
      event: "events_sweep",
      identity: "service:cron",
      companies: companies.results?.length ?? 0,
      queued,
    }),
  );
  return queued;
}

/** POSTs one signed webhook. Redirects are refused (not followed), so the URL checked is the one called. */
export async function postWebhook(url: string, secret: string, eventId: string, body: string): Promise<void> {
  const check = validateWebhookUrl(url);
  if (!check.ok) throw new Error("refused: unsafe webhook URL");
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signBody(secret, ts, body);
  const res = await fetch(check.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      "x-learn-mcp-event-id": eventId,
      "x-learn-mcp-signature": `t=${ts},v1=${sig}`,
    },
    body,
  });
  if (res.status < 200 || res.status > 299) throw new Error(`webhook answered ${res.status}`);
}

/** Delivers one outbox event to its webhook subscribers, then marks it published. */
export async function deliverEvent(env: Env, msg: EventMessage): Promise<void> {
  const routed = scopeFor(env as never, routeCtx(msg.orgId, msg.tier, msg.databaseBinding));
  if (!routed.ok) throw new Error("no route for company");
  const row = (await forTenant(routed.scope, (db) => loadEvent(db, msg.orgId, msg.outboxId))) as {
    event_name: string;
    payload: unknown;
    published_at: unknown;
    created_at: string | Date;
  } | null;
  if (!row || row.published_at) return;

  const subs: Subscription[] = await companyEventsStub(env, routeCtx(msg.orgId, msg.tier, msg.databaseBinding)).subscribersFor(String(row.event_name));
  const body = (userId: string) => JSON.stringify({
    id: `evt_${msg.outboxId}`,
    type: row.event_name,
    occurredAt: new Date(row.created_at).toISOString(),
    tenant: { orgId: msg.orgId },
    recipient: { userId },
    data: row.payload,
  });

  for (const sub of subs) {
    if (sub.delivery !== "webhook" || !sub.url || !sub.secret) continue;
    const claimed = await forTenant(routed.scope, (db) => claimDelivery(db, msg.orgId, msg.outboxId, sub.userId));
    if (!claimed) continue; // already sent (duplicate message)
    try {
      await postWebhook(sub.url, sub.secret, `evt_${msg.outboxId}`, body(sub.userId));
      await forTenant(routed.scope, (db) => markSent(db, msg.orgId, msg.outboxId, sub.userId));
    } catch (err) {
      await forTenant(routed.scope, (db) => releaseDelivery(db, msg.orgId, msg.outboxId, sub.userId));
      throw err;
    }
  }
  await forTenant(routed.scope, (db) => markPublished(db, msg.orgId, msg.outboxId));
}

function parseMessage(body: unknown): EventMessage | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.orgId !== "string" || !Number.isInteger(b.outboxId) || (b.outboxId as number) < 1) return null;
  if (b.tier !== "shared" && b.tier !== "enterprise") return null;
  if (b.databaseBinding !== null && typeof b.databaseBinding !== "string") return null;
  return { orgId: b.orgId, outboxId: b.outboxId as number, tier: b.tier, databaseBinding: b.databaseBinding as string | null };
}

export async function handleEvents(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const msg = parseMessage(message.body);
    if (!msg) { message.ack(); continue; }
    try {
      await deliverEvent(env, msg);
      message.ack();
    } catch (err) {
      const routed = scopeFor(env as never, routeCtx(msg.orgId, msg.tier, msg.databaseBinding));
      let attempts = 0;
      if (routed.ok) attempts = await forTenant(routed.scope, (db) => recordAttempt(db, msg.orgId, msg.outboxId));
      if (attempts >= 10) {
        console.error(JSON.stringify({ event: "events_closed_after_attempts", outboxId: msg.outboxId }));
        if (routed.ok) await forTenant(routed.scope, (db) => markPublished(db, msg.orgId, msg.outboxId));
        message.ack();
      } else {
        console.error(JSON.stringify({ event: "events_delivery_retry", name: err instanceof Error ? err.name : "unknown", attempts }));
        message.retry({ delaySeconds: 30 });
      }
    }
  }
}
