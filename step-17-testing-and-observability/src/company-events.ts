// src/company-events.ts
//
// CompanyEvents: one Durable Object per company, named with the company ID.
// It holds every member's subscriptions, so the publisher can find every
// subscriber of an event in one call (the fan-out). Each subscription is keyed by
// event name and user, so a user has at most one subscription per event, and
// subscribing again replaces it.
//
// Why here and not in each user's UserState: sales.threshold_reached is a company-wide
// event, so one place must list every subscriber. The trade-off is that this object
// holds all of a company's subscriptions, so every read must be scoped to the
// company it was named for (the name comes only from the verified company ID).

import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export type Delivery = "poll" | "webhook";
export type Subscription = { userId: string; eventName: string; delivery: Delivery; url: string | null; secret: string | null };

export class CompanyEvents extends DurableObject<Cloudflare.Env> {
  async subscribe(sub: Subscription): Promise<void> {
    await this.ctx.storage.put(`sub:${sub.eventName}:${sub.userId}`, sub);
  }

  async unsubscribe(userId: string, eventName: string): Promise<boolean> {
    return this.ctx.storage.delete(`sub:${eventName}:${userId}`);
  }

  async subscribersFor(eventName: string): Promise<Subscription[]> {
    const all = await this.ctx.storage.list<Subscription>({ prefix: `sub:${eventName}:` });
    return [...all.values()];
  }

  async subscriptionsOf(userId: string): Promise<Subscription[]> {
    const all = await this.ctx.storage.list<Subscription>({ prefix: "sub:" });
    return [...all.values()].filter((s) => s.userId === userId);
  }
}

/** The company's events object. The name comes only from the verified company ID. */
export function companyEventsStub(env: { COMPANY_EVENTS: DurableObjectNamespace<CompanyEvents> }, tenant: TenantContext) {
  return env.COMPANY_EVENTS.getByName(tenantObjectName(tenant, "events"));
}
