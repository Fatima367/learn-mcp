// The Stripe webhook route. Verify the signature first. Only then read the event,
// and handle it with the stored records (billing-core.ts). Stripe retries a delivery
// that does not get a 2xx, so a handled, ignored or duplicate event answers 200.
import { verifyStripeSignature, handleStripeEvent, type StripeEvent } from "./billing-core";
import { billingStore } from "./billing-store";

export async function handleStripeWebhook(request: Request, env: { STRIPE_WEBHOOK_SECRET?: string; HYPERDRIVE?: { connectionString: string } }): Promise<Response> {
  const raw = await request.text();
  const ok = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET ?? "", Math.floor(Date.now() / 1000));
  if (!ok) return new Response("bad signature", { status: 400 });

  let event: StripeEvent;
  try {
    event = JSON.parse(raw) as StripeEvent;
  } catch {
    return new Response("bad payload", { status: 400 });
  }
  const outcome = await handleStripeEvent(billingStore(env), event);
  console.log(JSON.stringify({ event: "stripe_webhook", type: event.type, eventId: event.id, result: outcome.result }));
  return new Response(JSON.stringify({ received: true, result: outcome.result }), { headers: { "Content-Type": "application/json" } });
}
