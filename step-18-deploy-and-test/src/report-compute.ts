// src/report-compute.ts
//
// The totals arithmetic for a sales report. No Cloudflare code, so it is tested
// on its own. Money is kept as integer cents everywhere and turned into a
// two-decimal string only for display, so no rounding drift builds up over a year.

export type Bucket = { orders: number; units: number; revenueCents: number };
export type Buckets = Record<string, Bucket>;

/** What one page of orders adds up to. This is the value a Workflow step saves. */
export type PageTotals = {
  byMonth: Buckets;
  byProduct: Buckets;
  byCustomer: Buckets;
  orders: number;
  lastOrderId: string | null;
  done: boolean;
};

export type Ranked = { key: string; orders: number; units: number; revenue: string };
export type Report = {
  year: number;
  /** How many calendar months the report covers, starting in January of `year` (12 unless asked for more). */
  months: number;
  /** The period in words, for display: "2025" or "2025-01 to 2026-06". */
  period: string;
  orders: number;
  units: number;
  revenue: string;
  byMonth: Ranked[];
  topProducts: Ranked[];
  topCustomers: Ranked[];
};

/**
 * The months a report covers, as a label and as a date range. A report always
 * starts on 1 January of `year` and runs for `months` months, so 12 is one
 * calendar year and 18 is a year and a half. Both ends of the range are
 * half-open: `from` is included, `to` is the first day after the report.
 */
export function periodRange(year: number, months: number): { from: string; to: string; period: string } {
  const from = `${year}-01-01`;
  const end = new Date(Date.UTC(year, months, 1)); // month index `months` = `months` months after January
  const to = end.toISOString().slice(0, 10);
  // The label names the months the report actually includes, so an 18-month
  // report from January 2025 reads "2025-01 to 2026-06", not "2026-07".
  const last = year * 12 + (months - 1);
  const lastMonth = `${Math.floor(last / 12)}-${String((last % 12) + 1).padStart(2, "0")}`;
  const period = months === 12 ? String(year) : `${from.slice(0, 7)} to ${lastMonth}`;
  return { from, to, period };
}

export const TOP_N = 50;

export function emptyPage(): PageTotals {
  return { byMonth: {}, byProduct: {}, byCustomer: {}, orders: 0, lastOrderId: null, done: false };
}

export function addTo(buckets: Buckets, key: string, orders: number, units: number, cents: number): void {
  const b = buckets[key] ?? { orders: 0, units: 0, revenueCents: 0 };
  b.orders += orders;
  b.units += units;
  b.revenueCents += cents;
  buckets[key] = b;
}

/** Cents to a display string with two decimals, for example 123456 becomes "1234.56". */
export function money(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function rank(buckets: Buckets, limit?: number): Ranked[] {
  const rows = Object.entries(buckets).map(([key, b]) => ({ key, orders: b.orders, units: b.units, revenue: money(b.revenueCents), cents: b.revenueCents }));
  rows.sort((a, b) => b.cents - a.cents || a.key.localeCompare(b.key));
  const top = limit === undefined ? rows : rows.slice(0, limit);
  return top.map(({ cents: _cents, ...r }) => r);
}

/** Adds the pages together. Pure and order-independent: the same pages always give the same report. */
export function mergePages(year: number, pages: PageTotals[], months: number = 12): Report {
  const byMonth: Buckets = {};
  const byProduct: Buckets = {};
  const byCustomer: Buckets = {};
  let orders = 0;
  for (const p of pages) {
    orders += p.orders;
    for (const [k, b] of Object.entries(p.byMonth)) addTo(byMonth, k, b.orders, b.units, b.revenueCents);
    for (const [k, b] of Object.entries(p.byProduct)) addTo(byProduct, k, b.orders, b.units, b.revenueCents);
    for (const [k, b] of Object.entries(p.byCustomer)) addTo(byCustomer, k, b.orders, b.units, b.revenueCents);
  }
  const all = Object.values(byMonth);
  const units = all.reduce((n, b) => n + b.units, 0);
  const cents = all.reduce((n, b) => n + b.revenueCents, 0);
  const monthRows = Object.keys(byMonth).sort().map((m) => ({ key: m, orders: byMonth[m].orders, units: byMonth[m].units, revenue: money(byMonth[m].revenueCents) }));
  return {
    year,
    months,
    period: periodRange(year, months).period,
    orders,
    units,
    revenue: money(cents),
    byMonth: monthRows,
    topProducts: rank(byProduct, TOP_N),
    topCustomers: rank(byCustomer, TOP_N),
  };
}

/** A short plain-text summary: the figures a reader needs first. */
export function summarize(report: Report): string {
  if (report.orders === 0) return `No orders in ${report.period}.`;
  const best = [...report.byMonth].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0];
  const topP = report.topProducts[0];
  const topC = report.topCustomers[0];
  return [
    `${report.period}: ${report.orders} orders, ${report.units} units, revenue ${report.revenue}.`,
    best ? `Best month: ${best.key} (${best.revenue}).` : "",
    topP ? `Top product: ${topP.key} (${topP.revenue}).` : "",
    topC ? `Top customer: ${topC.key} (${topC.revenue}).` : "",
  ].filter(Boolean).join(" ").slice(0, 1200);
}

/** The publish-time rule: the approver must still be an owner or admin, and the starter still a member. */
export function publishCheck(approverRole: string | null, starterRole: string | null): { ok: true } | { ok: false; reason: string } {
  if (approverRole !== "owner" && approverRole !== "admin") {
    return { ok: false, reason: "The person who approved this report is no longer an admin of the company. It was not published." };
  }
  if (starterRole === null) {
    return { ok: false, reason: "The person who started this report is no longer a member of the company. It was not published." };
  }
  return { ok: true };
}
