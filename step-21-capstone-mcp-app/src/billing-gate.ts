// src/billing-gate.ts: the plan check. It runs at the START of every tool call (via the
// audit wrapper, before the tool body), and again at each step of a queued report or
// import (checkRunEntitlement), so a cancelled plan stops the work.
//
// Order for a tool call: 1. read the company's plan (Neon, under its own RLS),
// 2. refuse a single call bigger than the plan allows, 3. count the call in the company's
// Durable Object, which refuses it if the monthly or per-minute limit is reached.

import { forTenant } from "./db";
import type { TenantContext } from "./tenant";
import { usageObjectName } from "./tenant";
import { ALWAYS_ALLOWED, PLANS, costOf, isPlanId, needsConfirmation, quotaMessage, type PlanId } from "./plans";
import type { ConsumeResult } from "./usage-counter";

export type GateEnv = {
  BILLING_ENFORCED?: string;
  HYPERDRIVE?: { connectionString: string };
  USAGE_COUNTER?: { getByName(name: string): { consume(r: unknown): Promise<ConsumeResult> | ConsumeResult; usage(p: string): Promise<{ used: number }> | { used: number } } };
  LISTING_MODE?: string;
};

/** The ChatGPT listing never promotes upgrades (OpenAI guidelines, section 5.1). */
export function promote(env: GateEnv): boolean {
  return env.LISTING_MODE !== "chatgpt";
}

/** The current month as YYYY-MM, in UTC. */
export function monthKey(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** The first day of next month, the day the monthly allowance resets. */
export function resetDay(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

/** Thrown when the plan cannot be read. The gate treats this as a refusal (fail closed). */
export class PlanUnavailable extends Error {}

/**
 * The company's plan, from Neon. A company with no row is on the free plan.
 * With no database binding at all (local tests only), there is no plan table to read, so Free applies.
 * With a binding but a failed read, it throws PlanUnavailable: a company is never given
 * unlimited calls because the database was down.
 */
export async function readPlan(env: GateEnv, orgId: string): Promise<PlanId> {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) return "free";
  try {
    const row = await forTenant({ orgId, connectionString }, async (client) => {
      const r = await client.query("select plan from sales.company_billing where org_id = $1", [orgId]);
      return r.rows[0] as { plan: string } | undefined;
    });
    return row && isPlanId(row.plan) ? row.plan : "free";
  } catch {
    throw new PlanUnavailable("The plan could not be read.");
  }
}

export type GateResult =
  | { ok: true; plan: PlanId }
  | { ok: false; code: "single_too_large" | "monthly_limit" | "rate_limit" | "needs_confirmation" | "plan_unavailable"; message: string; plan: PlanId };

/** Check and count one tool call. Returns the refusal text the person sees, if refused. */
export async function planGate(
  env: GateEnv,
  tenant: TenantContext,
  tool: string,
  args: Record<string, unknown>,
  now = Date.now(),
): Promise<GateResult> {
  if (ALWAYS_ALLOWED.has(tool)) return { ok: true, plan: "free" };
  const cost = costOf(tool, args);
  let plan: PlanId;
  try {
    plan = await readPlan(env, tenant.orgId);
  } catch {
    return {
      ok: false,
      code: "plan_unavailable",
      plan: "free",
      message: "Your plan could not be checked right now, so this request was not run. Try again in a moment.",
    };
  }
  if (cost === 0) return { ok: true, plan };

  if (cost > PLANS[plan].maxSingleUnits) {
    return { ok: false, code: "single_too_large", plan, message: quotaMessage("single_too_large", plan, resetDay(now), promote(env)) };
  }
  if (needsConfirmation(plan, cost) && args.confirmed !== true) {
    return {
      ok: false,
      code: "needs_confirmation",
      plan,
      message: `This uses ${cost} of your ${PLANS[plan].monthlyUnits} monthly units (${Math.round((cost / PLANS[plan].monthlyUnits) * 100)}%). Confirm to continue.`,
    };
  }
  if (!env.USAGE_COUNTER) return { ok: true, plan };
  const counter = env.USAGE_COUNTER.getByName(usageObjectName(tenant.orgId));
  const result = await counter.consume({
    period: monthKey(now),
    cost,
    monthlyUnits: PLANS[plan].monthlyUnits,
    perMinute: PLANS[plan].perMinute,
    now,
  });
  if (!result.ok) {
    return { ok: false, code: result.code, plan, message: quotaMessage(result.code, plan, resetDay(now), promote(env)) };
  }
  return { ok: true, plan };
}

/**
 * Called by a queued report or import at each run-time step. It stops the job when the
 * company's plan is no longer the one the job was queued on (a cancellation or a change).
 */
export async function checkRunEntitlement(env: GateEnv, orgId: string, queuedOnPlan: string | undefined): Promise<{ ok: true } | { ok: false; reason: string }> {
  const current = await readPlan(env, orgId);
  if (!queuedOnPlan || !isPlanId(queuedOnPlan)) return { ok: false, reason: "The plan this job was queued on is unknown. It stops." };
  if (queuedOnPlan !== current || current === "free") {
    return { ok: false, reason: `The company is no longer on the ${PLANS[queuedOnPlan].label} plan (now ${current}). The job stopped before finishing.` };
  }
  return { ok: true };
}
