// src/dashboard-tools.ts
//
// Four read-only tools for the intent-driven dashboard (step 20):
//   get_kpis          the key numbers for a named period, against the period before
//   forecast_sales    a straight-line forecast of the next months, from the last 12
//   compare_periods   one breakdown (products or customers) for two periods, side by side
//   build_dashboard   several panels at once, chosen from a fixed list
//
// The model never writes SQL and never sends a date range or company ID. It picks a
// named period and panel ids from fixed lists. Every query runs for the caller's
// company, under the same tenant scope as the other sales tools (runQuery).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { runQuery } from "./sales-tools";
import { WIDGET_URIS } from "./widgets";
import type { TenantContext } from "./tenant";
import {
  PERIOD_NAMES,
  PANEL_IDS,
  PANEL_TITLES,
  checkPanels,
  linearForecast,
  percentChange,
  periodRanges,
  trendRange,
  type PeriodName,
  type PanelId,
} from "./dashboard-logic";
import { kpisFor, monthlyRevenue, recentImports, topGroups, type KpiRow } from "./dashboard-queries";
import type { Queryable } from "./sales-queries";

const periodField = z
  .enum(PERIOD_NAMES)
  .default("last_month")
  .describe("Named period: last_month, last_quarter, this_year (January to today) or last_30_days. Compared with the period before it.");

const todayUtc = () => new Date().toISOString().slice(0, 10);

function kpiView(row: KpiRow) {
  const revenue = Number(row.revenue);
  return {
    revenue: row.revenue,
    orders: row.orders,
    units: row.units,
    averageOrderValue: row.orders ? (revenue / row.orders).toFixed(2) : "0.00",
  };
}

/** Builds the KPI numbers and the change against the previous period, for one named period. */
async function kpiBlock(db: Queryable, orgId: string, period: PeriodName, today: string) {
  const ranges = periodRanges(period, today);
  const [cur, prev] = await Promise.all([kpisFor(db, orgId, ranges.current), kpisFor(db, orgId, ranges.previous)]);
  const c = kpiView(cur);
  const p = kpiView(prev);
  return {
    period,
    label: ranges.label,
    current: c,
    previous: p,
    change: {
      revenue: percentChange(Number(cur.revenue), Number(prev.revenue)),
      orders: percentChange(cur.orders, prev.orders),
      units: percentChange(cur.units, prev.units),
      averageOrderValue: percentChange(Number(c.averageOrderValue), Number(p.averageOrderValue)),
    },
  };
}

/** The 12-month trend with a forecast, shaped as chart rows. Shared by forecast_sales and build_dashboard. */
async function forecastBlock(db: Queryable, orgId: string, today: string, horizon: number) {
  const window = trendRange(today, 12);
  const found = new Map((await monthlyRevenue(db, orgId, window)).map((r) => [r.month, r.revenue]));
  const values = window.months.map((m) => found.get(m) ?? 0);
  const fit = linearForecast(values, horizon);
  if (!fit) {
    return { history: window.months.map((m, i) => ({ label: m, value: values[i] })), forecast: [], note: "Not enough history for a forecast: at least 3 complete months are needed." };
  }
  const last = window.months[window.months.length - 1];
  const [ly, lm] = last.split("-").map(Number);
  const future: string[] = [];
  for (let i = 1; i <= horizon; i++) future.push(new Date(Date.UTC(ly, lm - 1 + i, 1)).toISOString().slice(0, 7));
  return {
    history: window.months.map((m, i) => ({ label: m, value: values[i], kind: "actual" as const })),
    forecast: future.map((m, i) => {
      const pt = fit.points[values.length + i];
      return { label: m, value: pt.forecast, low: pt.low, high: pt.high, kind: "forecast" as const };
    }),
    note: `Straight-line trend over the last ${values.length} complete months (about ${fit.slope} per month). A rough guide, not a guarantee. The band is a 95% prediction range.`,
  };
}

type Run<T> = { ok: true; value: T } | { ok: false; message: string };

export function registerDashboardTools(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string } },
  tenant: TenantContext,
): void {
  const run = <T>(job: (db: Queryable) => Promise<T>): Promise<Run<T>> => runQuery(env, tenant, job) as Promise<Run<T>>;
  const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

  // --- get_kpis ---
  registerAppTool(
    server,
    "get_kpis",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.kpis } },
      description:
        "Key numbers for one named period of this company's sales: revenue, orders, units and average order value, each with the percentage change from the period before. Use for 'how did we do', 'what were our sales last quarter', or 'are we up on last month'. Not for a breakdown by product or customer (use compare_periods or get_sales_summary), and not for several views at once (use build_dashboard). Opens the KPI cards.",
      inputSchema: { period: periodField },
      annotations: { readOnlyHint: true },
    },
    async (args: { period?: PeriodName }) => {
      const period = (args?.period ?? "last_month") as PeriodName;
      const result = await run((db) => kpiBlock(db, tenant.orgId, period, todayUtc()));
      if (!result.ok) return fail(result.message);
      const v = result.value;
      const text = `Key numbers for ${v.label}: revenue ${v.current.revenue} (${v.change.revenue ?? "n/a"}% against the period before), ${v.current.orders} orders, ${v.current.units} units, average order ${v.current.averageOrderValue}.`;
      return { content: [{ type: "text" as const, text }], structuredContent: v };
    },
  );

  // --- forecast_sales ---
  registerAppTool(
    server,
    "forecast_sales",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
      description:
        "Forecast this company's monthly revenue for the next 1 to 6 months, from the trend of the last 12 complete months, drawn as a chart with a range. Use for 'what will next quarter look like', 'show me the forecast', or 'where are sales heading'. It is a straight-line estimate and says so. Not for what has already happened (use get_kpis or get_sales_summary). Opens the dashboard with one forecast panel.",
      inputSchema: {
        horizonMonths: z.number().int().min(1).max(6).default(3).describe("How many months ahead to forecast, 1 to 6. Defaults to 3."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args: { horizonMonths?: number }) => {
      const horizon = args?.horizonMonths ?? 3;
      const result = await run((db) => forecastBlock(db, tenant.orgId, todayUtc(), horizon));
      if (!result.ok) return fail(result.message);
      const f = result.value;
      const panel = { id: "forecast", title: `Forecast, next ${horizon} months`, kind: "chart", rows: [...f.history, ...f.forecast], note: f.note };
      const structured = { title: "Revenue forecast", panels: [panel] };
      return { content: [{ type: "text" as const, text: f.note }], structuredContent: structured };
    },
  );

  // --- compare_periods ---
  registerAppTool(
    server,
    "compare_periods",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.dataTable } },
      description:
        "Compare products or customers between the current named period and the one before it: revenue in each, and the percentage change, biggest first. Use for 'which products grew fastest', 'which customers fell off', or 'what changed since last month'. Not for a single total (use get_kpis). Opens a comparison table.",
      inputSchema: {
        groupBy: z.enum(["product", "customer"]).describe("Compare products or customers."),
        period: periodField,
        limit: z.number().int().min(1).max(20).default(10).describe("How many rows to show, 1 to 20. Defaults to 10."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args: { groupBy: "product" | "customer"; period?: PeriodName; limit?: number }) => {
      const period = (args.period ?? "last_month") as PeriodName;
      const limit = args.limit ?? 10;
      const today = todayUtc();
      const ranges = periodRanges(period, today);
      const result = await run(async (db) => {
        const [cur, prev] = await Promise.all([
          topGroups(db, tenant.orgId, ranges.current, args.groupBy, limit),
          topGroups(db, tenant.orgId, ranges.previous, args.groupBy, 1000),
        ]);
        const before = new Map(prev.map((r) => [r.key, Number(r.revenue)]));
        return cur.map((r) => ({
          key: r.key,
          current: r.revenue,
          previous: String((before.get(r.key) ?? 0).toFixed(2)),
          change: percentChange(Number(r.revenue), before.get(r.key) ?? 0),
        }));
      });
      if (!result.ok) return fail(result.message);
      const structured = {
        title: `${args.groupBy === "product" ? "Products" : "Customers"}, ${ranges.label} against the period before`,
        columns: [
          { key: "key", label: args.groupBy === "product" ? "Product" : "Customer" },
          { key: "current", label: "Revenue", align: "num" },
          { key: "previous", label: "Before", align: "num" },
          { key: "change", label: "Change %", align: "num" },
        ],
        rows: result.value,
      };
      return { content: [{ type: "text" as const, text: `${result.value.length} ${args.groupBy}s compared for ${ranges.label}.` }], structuredContent: structured };
    },
  );

  // --- build_dashboard ---
  registerAppTool(
    server,
    "build_dashboard",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
      description:
        "Show several views of this company's sales at once, on one dashboard, for a named period. Choose from the fixed panels: kpis (key numbers), revenue_trend (last 12 months), forecast (next 3 months), top_products, top_customers, recent_imports. Use when the question needs more than one view, for example 'give me the picture for last quarter' or 'how are we doing and where is it heading'. For a single view use get_kpis, get_sales_summary, list_orders or forecast_sales instead. Opens the dashboard.",
      inputSchema: {
        panels: z
          .array(z.enum(PANEL_IDS))
          .min(1)
          .max(6)
          .describe("The panels to show, in order, from: " + PANEL_IDS.join(", ") + ". At most 6, no repeats."),
        period: periodField,
      },
      annotations: { readOnlyHint: true },
    },
    async (args: { panels: string[]; period?: PeriodName }) => {
      const checked = checkPanels(args.panels);
      if (!checked.ok) return fail(checked.message);
      const period = (args.period ?? "last_month") as PeriodName;
      const today = todayUtc();
      const ranges = periodRanges(period, today);
      const result = await run(async (db) => {
        const out: unknown[] = [];
        for (const id of checked.panels as PanelId[]) {
          const title = PANEL_TITLES[id];
          if (id === "kpis") {
            const k = await kpiBlock(db, tenant.orgId, period, today);
            out.push({ id, title, kind: "kpis", items: [
              { label: "Revenue", value: k.current.revenue, change: k.change.revenue },
              { label: "Orders", value: String(k.current.orders), change: k.change.orders },
              { label: "Units", value: String(k.current.units), change: k.change.units },
              { label: "Average order", value: k.current.averageOrderValue, change: k.change.averageOrderValue },
            ] });
          } else if (id === "revenue_trend") {
            const w = trendRange(today, 12);
            const found = new Map((await monthlyRevenue(db, tenant.orgId, w)).map((r) => [r.month, r.revenue]));
            out.push({ id, title, kind: "chart", rows: w.months.map((m) => ({ label: m, value: found.get(m) ?? 0, kind: "actual" })) });
          } else if (id === "forecast") {
            const f = await forecastBlock(db, tenant.orgId, today, 3);
            out.push({ id, title, kind: "chart", rows: [...f.history, ...f.forecast], note: f.note });
          } else if (id === "top_products" || id === "top_customers") {
            const by = id === "top_products" ? "product" : "customer";
            const rows = await topGroups(db, tenant.orgId, ranges.current, by, 10);
            out.push({ id, title, kind: "table", columns: [
              { key: "key", label: by === "product" ? "Product" : "Customer" },
              { key: "revenue", label: "Revenue", align: "num" },
              { key: "orders", label: "Orders", align: "num" },
            ], rows });
          } else if (id === "recent_imports") {
            const rows = await recentImports(db, tenant.orgId, 5);
            out.push({ id, title, kind: "table", columns: [
              { key: "createdAt", label: "Started" },
              { key: "status", label: "Status" },
              { key: "totalRows", label: "Rows", align: "num" },
            ], rows });
          }
        }
        return out;
      });
      if (!result.ok) return fail(result.message);
      const structured = { title: `Dashboard, ${ranges.label}`, panels: result.value };
      return { content: [{ type: "text" as const, text: `Dashboard with ${checked.panels.length} panel(s) for ${ranges.label}: ${checked.panels.join(", ")}.` }], structuredContent: structured };
    },
  );
}
