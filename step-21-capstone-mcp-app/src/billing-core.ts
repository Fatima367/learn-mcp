// src/billing-core.ts: the Stripe webhook rules, written against a small store
// interface, so the rules are tested without Neon or Stripe.
//
// The rules, in order:
//   1. The signature must verify (HMAC-SHA256 over "timestamp.payload", with a
//      5-minute tolerance). A bad or old signature is refused before anything else.
//   2. The company comes from the STORED checkout session (or stored subscription),
//      never from metadata or anything the client sent. Metadata is not read at all.
//   3. Each Stripe event ID is processed once.
//   4. An event older than the plan change already applied is ignored.

export type StripeEvent = {
  id: string;
  type: string;
  created: number; // unix seconds
  data: { object: Record<string, unknown> };
};

/** Verify a Stripe-Signature header (t=...,v1=...) against the raw body. */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  const sigs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || sigs.length === 0) return false;
  const ts = Number(t);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => constantTimeEqual(s, expected));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type PlanChange = { plan: "free" | "pro" | "team"; subscriptionId: string | null };

export type ApplyResult = "applied" | "duplicate" | "stale" | "unknown_company";

/** What the webhook needs from storage. The Neon version is in billing-store.ts. */
export interface BillingStore {
  /** The company and the plan for a checkout session we stored when we created it. */
  companyForSession(sessionId: string): Promise<{ orgId: string; plan: "pro" | "team" } | null>;
  /** The company for a stored subscription ID. */
  companyForSubscription(subscriptionId: string): Promise<string | null>;
  /**
   * In one transaction: record the event ID (returns "duplicate" if already there),
   * refuse an event older than the last applied change ("stale"), else set the plan.
   */
  applyPlanChange(orgId: string, eventId: string, createdSeconds: number, change: PlanChange): Promise<ApplyResult>;
}

export type WebhookOutcome = { handled: boolean; result: ApplyResult | "ignored_type" | "unknown_company" };

/** Turn one verified Stripe event into a plan change, using only stored records. */
export async function handleStripeEvent(store: BillingStore, event: StripeEvent): Promise<WebhookOutcome> {
  if (event.type === "checkout.session.completed") {
    const obj = event.data.object as { id?: string; payment_status?: string; subscription?: string | null };
    if (!obj.id) return { handled: false, result: "unknown_company" };
    // Only a paid session changes the plan. Stripe marks test-mode card payments as paid.
    if (obj.payment_status !== "paid") return { handled: false, result: "ignored_type" };
    const stored = await store.companyForSession(obj.id);
    if (!stored) return { handled: false, result: "unknown_company" };
    const result = await store.applyPlanChange(stored.orgId, event.id, event.created, {
      plan: stored.plan,
      subscriptionId: typeof obj.subscription === "string" ? obj.subscription : null,
    });
    return { handled: true, result };
  }
  if (event.type === "customer.subscription.deleted") {
    const obj = event.data.object as { id?: string };
    if (!obj.id) return { handled: false, result: "unknown_company" };
    const orgId = await store.companyForSubscription(obj.id);
    if (!orgId) return { handled: false, result: "unknown_company" };
    const result = await store.applyPlanChange(orgId, event.id, event.created, { plan: "free", subscriptionId: obj.id });
    return { handled: true, result };
  }
  return { handled: false, result: "ignored_type" };
}

/**
 * Whether a running job may continue: it continues only while the plan is the one it
 * was queued on. Any change (a cancellation to free, or a switch) stops it at its next check.
 */
export function stillEntitled(queuedOnPlan: string, currentPlan: string): boolean {
  return queuedOnPlan === currentPlan && currentPlan !== "free";
}
