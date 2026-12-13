// src/plans.ts: the plans, what each tool costs in plan units, and the monthly and
// per-minute limits. Pure, no database, unit-tested. The server checks these on
// every tool call (billing-gate.ts). The model never sets a cost or a limit.
//
// Plan B (chosen): calls are priced by the work they do. A single lookup costs 1
// unit; a year-long report costs far more, so it uses more of the monthly budget.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type PlanLimits = { label: string; monthlyUnits: number; perMinute: number; maxSingleUnits: number };

/** Placeholder numbers. Set them after checking your free-tier limits (see DISTRIBUTION.md). */
export const PLANS: Record<PlanId, PlanLimits> = {
  free: { label: "Free", monthlyUnits: 200, perMinute: 10, maxSingleUnits: 50 },
  pro: { label: "Pro", monthlyUnits: 5000, perMinute: 60, maxSingleUnits: 500 },
  team: { label: "Team", monthlyUnits: 25000, perMinute: 200, maxSingleUnits: 2000 },
};

/** Units a call uses. Anything not listed costs 1. */
const FIXED_COST: Record<string, number> = {
  get_my_plan: 0,
  upgrade_plan: 0,
  bulk_import_orders: 20,
  build_dashboard: 5,
  forecast_sales: 3,
  start_sales_report: 0, // priced by costOfReport below
  generate_sales_report: 0, // priced by costOfReport below
};

/** A report costs 10 units per calendar month it covers, so a year-long report costs 120. */
export function costOfReport(months: number): number {
  return 10 * Math.max(1, Math.min(36, Math.trunc(months)));
}

export function costOf(tool: string, args: Record<string, unknown> = {}): number {
  if (tool === "start_sales_report" || tool === "generate_sales_report") {
    const months = typeof args.months === "number" ? args.months : 12;
    return costOfReport(months);
  }
  return FIXED_COST[tool] ?? 1;
}

/** Tools that must keep working when a company is over its limit, so it can still upgrade and see its plan. */
export const ALWAYS_ALLOWED = new Set(["get_my_plan", "upgrade_plan"]);

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/** A large call needs the person's confirmation: 25% or more of the monthly budget. */
export function needsConfirmation(plan: PlanId, cost: number): boolean {
  return cost > 0 && cost >= PLANS[plan].monthlyUnits * 0.25;
}

export function nextPlanFor(current: PlanId): PlanId | null {
  if (current === "free") return "pro";
  if (current === "pro") return "team";
  return null;
}

export type QuotaDecision =
  | { ok: true }
  | { ok: false; code: "single_too_large" | "monthly_limit" | "rate_limit"; message: string };

/** The message a person sees. It says what happened, what they can do now, and when the limit resets. */
export type QuotaCode = "single_too_large" | "monthly_limit" | "rate_limit";

/**
 * `promote` is false in the ChatGPT listing: that listing keeps the limits but never
 * mentions an upgrade or a checkout (OpenAI's guidelines, section 5.1).
 */
export function quotaMessage(code: QuotaCode, plan: PlanId, resetsOn: string, promote = true): string {
  const p = PLANS[plan];
  const next = nextPlanFor(plan);
  const upgrade = promote && next ? ` You can upgrade to ${PLANS[next].label} in your account settings.` : "";
  switch (code) {
    case "monthly_limit":
      return `This month's ${p.label} allowance of ${p.monthlyUnits} units is used up. It resets on ${resetsOn}. Shorter requests still work after the reset.${upgrade}`;
    case "rate_limit":
      return `You have sent many requests in the last minute on the ${p.label} plan. Wait a minute and try again.`;
    case "single_too_large":
      return `This request uses more than the ${p.label} plan allows for one run (${p.maxSingleUnits} units). Ask for a shorter period.${upgrade}`;
  }
}
