// src/dashboard-logic.ts
//
// Pure functions for the dashboard tools: named periods, the monthly trend window,
// the linear forecast, and the fixed list of dashboard panels. No database, no
// network, so every rule here is unit-tested directly.
//
// The model never sends a date range or SQL. It picks a named period from a fixed
// list, and the server turns that into dates using today's date (UTC).

export const PERIOD_NAMES = ["last_month", "last_quarter", "this_year", "last_30_days"] as const;
export type PeriodName = (typeof PERIOD_NAMES)[number];

/** A half-open date range: from is inclusive, to is exclusive. Both are YYYY-MM-DD. */
export type DateRange = { from: string; to: string };

export type PeriodRanges = { label: string; current: DateRange; previous: DateRange };

const DAY_MS = 86_400_000;

function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseDay(day: string): { y: number; m: number; d: number } {
  const [y, m, d] = day.split("-").map(Number);
  return { y, m: m - 1, d };
}

/** The named period as two ranges: the period itself, and the one just before it. */
export function periodRanges(name: PeriodName, today: string): PeriodRanges {
  const { y, m, d } = parseDay(today);
  const tomorrow = Date.UTC(y, m, d) + DAY_MS;
  switch (name) {
    case "last_month": {
      const thisMonth = Date.UTC(y, m, 1);
      const lastMonth = Date.UTC(y, m - 1, 1);
      const monthBefore = Date.UTC(y, m - 2, 1);
      return {
        label: `last month (${iso(lastMonth).slice(0, 7)})`,
        current: { from: iso(lastMonth), to: iso(thisMonth) },
        previous: { from: iso(monthBefore), to: iso(lastMonth) },
      };
    }
    case "last_quarter": {
      const qStartMonth = Math.floor(m / 3) * 3;
      const thisQ = Date.UTC(y, qStartMonth, 1);
      const lastQ = Date.UTC(y, qStartMonth - 3, 1);
      const qBefore = Date.UTC(y, qStartMonth - 6, 1);
      return {
        label: `last quarter (from ${iso(lastQ)})`,
        current: { from: iso(lastQ), to: iso(thisQ) },
        previous: { from: iso(qBefore), to: iso(lastQ) },
      };
    }
    case "this_year":
      return {
        label: `this year to ${today}`,
        current: { from: iso(Date.UTC(y, 0, 1)), to: iso(tomorrow) },
        previous: { from: iso(Date.UTC(y - 1, 0, 1)), to: iso(Date.UTC(y, 0, 1)) },
      };
    case "last_30_days":
      return {
        label: "last 30 days",
        current: { from: iso(Date.UTC(y, m, d) - 29 * DAY_MS), to: iso(tomorrow) },
        previous: { from: iso(Date.UTC(y, m, d) - 59 * DAY_MS), to: iso(Date.UTC(y, m, d) - 29 * DAY_MS) },
      };
  }
}

/** The last `months` complete calendar months before today's month (today's partial month is excluded). */
export function trendRange(today: string, months = 12): DateRange & { months: string[] } {
  const { y, m } = parseDay(today);
  const end = Date.UTC(y, m, 1);
  const start = Date.UTC(y, m - months, 1);
  const labels: string[] = [];
  for (let i = 0; i < months; i++) labels.push(iso(Date.UTC(y, m - months + i, 1)).slice(0, 7));
  return { from: iso(start), to: iso(end), months: labels };
}

export type ForecastPoint = { x: number; fitted: number; forecast: number; low: number; high: number };

/**
 * Ordinary least squares on (0..n-1, values), then a prediction band for each future month.
 * The band is a 95% prediction interval from the residual spread. It is a rough guide for a
 * straight-line trend, not a statistical forecast. Returns null for fewer than 3 points,
 * because a line through two points says nothing about the future.
 */
export function linearForecast(values: number[], horizon: number): {
  slope: number;
  intercept: number;
  points: ForecastPoint[];
} | null {
  const n = values.length;
  if (n < 3) return null;
  const xbar = (n - 1) / 2;
  const ybar = values.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (i - xbar) ** 2;
    sxy += (i - xbar) * (values[i] - ybar);
  }
  const slope = sxy / sxx;
  const intercept = ybar - slope * xbar;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += (values[i] - (intercept + slope * i)) ** 2;
  const s = Math.sqrt(sse / (n - 2));
  const round = (v: number) => Math.round(v * 100) / 100;
  const points: ForecastPoint[] = [];
  for (let i = 0; i < n + horizon; i++) {
    const fitted = intercept + slope * i;
    const spread = 1.96 * s * Math.sqrt(1 + 1 / n + (i - xbar) ** 2 / sxx);
    points.push({
      x: i,
      fitted: round(fitted),
      forecast: round(Math.max(0, fitted)),
      low: round(Math.max(0, fitted - spread)),
      high: round(Math.max(0, fitted + spread)),
    });
  }
  return { slope: round(slope), intercept: round(intercept), points };
}

/** Percentage change from previous to current. Null when there is nothing to compare with. */
export function percentChange(current: number, previous: number): number | null {
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/**
 * The fixed panels build_dashboard can show. The model picks from these ids only.
 * Each id names a server-side query; nothing else can reach the database.
 */
export const PANEL_IDS = [
  "kpis",
  "revenue_trend",
  "forecast",
  "top_products",
  "top_customers",
  "recent_imports",
] as const;
export type PanelId = (typeof PANEL_IDS)[number];

export const PANEL_TITLES: Record<PanelId, string> = {
  kpis: "Key numbers",
  revenue_trend: "Revenue, last 12 months",
  forecast: "Forecast, next 3 months",
  top_products: "Top products",
  top_customers: "Top customers",
  recent_imports: "Recent order imports",
};

export const MAX_PANELS = 6;

/** Returns the panels in the order asked, with duplicates removed, or an error message. */
export function checkPanels(requested: string[]): { ok: true; panels: PanelId[] } | { ok: false; message: string } {
  const unknown = requested.filter((p) => !(PANEL_IDS as readonly string[]).includes(p));
  if (unknown.length) return { ok: false, message: `Unknown panel: ${unknown.join(", ")}. Valid panels: ${PANEL_IDS.join(", ")}.` };
  const unique = [...new Set(requested)] as PanelId[];
  if (unique.length === 0) return { ok: false, message: "Ask for at least one panel." };
  if (unique.length > MAX_PANELS) return { ok: false, message: `At most ${MAX_PANELS} panels per dashboard.` };
  return { ok: true, panels: unique };
}
