// Billing rules, without Neon or Stripe. The store below follows the same rules the
// Neon store does (billing-store.ts), so these tests pin the behaviour the webhook must have.
import { describe, expect, it } from "vitest";
import { verifyStripeSignature, handleStripeEvent, stillEntitled, type BillingStore, type PlanChange, type StripeEvent, type ApplyResult } from "../src/billing-core";

async function sign(payload: string, secret: string, t: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SECRET = "whsec_test_only_0123456789";
const NOW = 1_800_000_000;

describe("Stripe signature", () => {
  it("accepts a correct signature within the tolerance", async () => {
    const body = JSON.stringify({ id: "evt_1" });
    const sig = await sign(body, SECRET, NOW);
    expect(await verifyStripeSignature(body, `t=${NOW},v1=${sig}`, SECRET, NOW)).toBe(true);
  });
  it("refuses a wrong secret, a changed body, a missing header and a stale timestamp", async () => {
    const body = JSON.stringify({ id: "evt_1" });
    const sig = await sign(body, SECRET, NOW);
    expect(await verifyStripeSignature(body, `t=${NOW},v1=${sig}`, "whsec_other", NOW)).toBe(false);
    expect(await verifyStripeSignature(body + " ", `t=${NOW},v1=${sig}`, SECRET, NOW)).toBe(false);
    expect(await verifyStripeSignature(body, null, SECRET, NOW)).toBe(false);
    expect(await verifyStripeSignature(body, `t=${NOW},v1=${sig}`, SECRET, NOW + 1000)).toBe(false);
  });
});

/** An in-memory store with the same rules as the Neon store: one plan row per company, and a set of processed events. */
function memoryStore(init: { sessions: Record<string, { orgId: string; plan: "pro" | "team" }>; subs?: Record<string, string> }) {
  const plans: Record<string, { plan: string; changedAt: number; sub: string | null }> = {};
  const events = new Set<string>();
  const store: BillingStore = {
    async companyForSession(id) {
      return init.sessions[id] ?? null;
    },
    async companyForSubscription(id) {
      return init.subs?.[id] ?? null;
    },
    async applyPlanChange(orgId, eventId, created, change: PlanChange): Promise<ApplyResult> {
      if (events.has(eventId)) return "duplicate";
      events.add(eventId);
      const last = plans[orgId]?.changedAt ?? 0;
      if (created < last) return "stale";
      plans[orgId] = { plan: change.plan, changedAt: created, sub: change.subscriptionId ?? plans[orgId]?.sub ?? null };
      return "applied";
    },
  };
  return { store, plans };
}

const paidSession = (id: string, sub: string | null = "sub_A"): StripeEvent => ({
  id: `evt_${id}`,
  type: "checkout.session.completed",
  created: NOW,
  data: { object: { id, payment_status: "paid", subscription: sub, metadata: {} } },
});

describe("webhook: who the change applies to", () => {
  it("a session recorded for company A cannot change company B, even when its metadata names B", async () => {
    const { store, plans } = memoryStore({ sessions: { cs_A: { orgId: "company-A", plan: "pro" } } });
    const event = paidSession("cs_A");
    (event.data.object as Record<string, unknown>).metadata = { orgId: "company-B", plan: "team" };
    const out = await handleStripeEvent(store, event);
    expect(out.result).toBe("applied");
    expect(plans["company-A"].plan).toBe("pro");
    expect(plans["company-B"]).toBeUndefined();
  });

  it("a session with no stored record changes nothing", async () => {
    const { store, plans } = memoryStore({ sessions: {} });
    const out = await handleStripeEvent(store, paidSession("cs_unknown"));
    expect(out.result).toBe("unknown_company");
    expect(Object.keys(plans)).toHaveLength(0);
  });

  it("an unpaid session does not change the plan", async () => {
    const { store, plans } = memoryStore({ sessions: { cs_A: { orgId: "company-A", plan: "pro" } } });
    const event = paidSession("cs_A");
    (event.data.object as Record<string, unknown>).payment_status = "unpaid";
    expect((await handleStripeEvent(store, event)).result).toBe("ignored_type");
    expect(plans["company-A"]).toBeUndefined();
  });
});

describe("webhook: each event once, and no going back", () => {
  it("the same event delivered twice changes the plan once", async () => {
    const { store, plans } = memoryStore({ sessions: { cs_A: { orgId: "company-A", plan: "pro" } } });
    const first = await handleStripeEvent(store, paidSession("cs_A"));
    const second = await handleStripeEvent(store, paidSession("cs_A"));
    expect(first.result).toBe("applied");
    expect(second.result).toBe("duplicate");
    expect(plans["company-A"].plan).toBe("pro");
  });

  it("an older event arriving after a newer one does not undo it", async () => {
    const { store, plans } = memoryStore({
      sessions: { cs_A: { orgId: "company-A", plan: "pro" } },
      subs: { sub_A: "company-A" },
    });
    // The newer event: the subscription was cancelled (plan free) at NOW + 100.
    const cancel: StripeEvent = { id: "evt_cancel", type: "customer.subscription.deleted", created: NOW + 100, data: { object: { id: "sub_A" } } };
    expect((await handleStripeEvent(store, cancel)).result).toBe("applied");
    // The older event: the upgrade to pro, created at NOW, arrives late.
    const upgrade = paidSession("cs_A");
    expect((await handleStripeEvent(store, upgrade)).result).toBe("stale");
    expect(plans["company-A"].plan).toBe("free");
  });

  it("a cancellation sets the company back to free", async () => {
    const { store, plans } = memoryStore({ sessions: { cs_A: { orgId: "company-A", plan: "pro" } }, subs: { sub_A: "company-A" } });
    await handleStripeEvent(store, paidSession("cs_A"));
    await handleStripeEvent(store, { id: "evt_del", type: "customer.subscription.deleted", created: NOW + 5, data: { object: { id: "sub_A" } } });
    expect(plans["company-A"].plan).toBe("free");
  });
});

describe("cancellation stops queued work", () => {
  it("a job queued on a paid plan continues only while that exact plan is in place", () => {
    expect(stillEntitled("team", "team")).toBe(true);
    expect(stillEntitled("team", "free")).toBe(false);
    expect(stillEntitled("team", "pro")).toBe(false);
    expect(stillEntitled("pro", "team")).toBe(false);
  });
});
