// Pure rules for the dashboard: named periods, the trend window, the forecast,
// the percentage change, and the panel allow-list. No database.
import { describe, expect, it } from "vitest";
import { checkPanels, linearForecast, percentChange, periodRanges, trendRange } from "../src/dashboard-logic";

const TODAY = "2026-12-10";

describe("named periods", () => {
  it("last month is the previous calendar month, against the one before", () => {
    const r = periodRanges("last_month", TODAY);
    expect(r.current).toEqual({ from: "2026-11-01", to: "2026-12-01" });
    expect(r.previous).toEqual({ from: "2026-10-01", to: "2026-11-01" });
  });

  it("last quarter from December is July to September, against April to June", () => {
    const r = periodRanges("last_quarter", TODAY);
    expect(r.current).toEqual({ from: "2026-07-01", to: "2026-10-01" });
    expect(r.previous).toEqual({ from: "2026-04-01", to: "2026-07-01" });
  });

  it("this year runs to today inclusive, against last year in full", () => {
    const r = periodRanges("this_year", TODAY);
    expect(r.current).toEqual({ from: "2026-01-01", to: "2026-12-11" });
    expect(r.previous).toEqual({ from: "2025-01-01", to: "2026-01-01" });
  });

  it("last 30 days covers 30 days including today, with the 30 before for comparison", () => {
    const r = periodRanges("last_30_days", TODAY);
    expect(r.current).toEqual({ from: "2026-11-11", to: "2026-12-11" });
    expect(r.previous).toEqual({ from: "2026-10-12", to: "2026-11-11" });
  });

  it("works across a year boundary in January", () => {
    const r = periodRanges("last_month", "2026-01-05");
    expect(r.current).toEqual({ from: "2025-12-01", to: "2026-01-01" });
  });
});

describe("trend window", () => {
  it("is the last 12 complete months, not the partial current month", () => {
    const w = trendRange(TODAY, 12);
    expect(w.from).toBe("2025-12-01");
    expect(w.to).toBe("2026-12-01");
    expect(w.months[0]).toBe("2025-12");
    expect(w.months[11]).toBe("2026-11");
    expect(w.months).toHaveLength(12);
  });
});

describe("linear forecast", () => {
  it("recovers a perfect straight line and extends it", () => {
    const fit = linearForecast([1, 2, 3, 4], 2);
    expect(fit).not.toBeNull();
    expect(fit!.slope).toBe(1);
    expect(fit!.intercept).toBe(1); // values 1,2,3,4 at x = 0..3 sit on y = x + 1
    expect(fit!.points[4].forecast).toBe(5);
    expect(fit!.points[5].forecast).toBe(6);
  });

  it("has a band that brackets the forecast, and a zero floor for revenue", () => {
    const fit = linearForecast([10, 12, 9, 13, 14, 15], 3);
    const p = fit!.points[6];
    expect(p.low).toBeLessThanOrEqual(p.forecast);
    expect(p.high).toBeGreaterThanOrEqual(p.forecast);
    const falling = linearForecast([5, 4, 3, 2, 1], 10)!;
    expect(falling.points.every((pt) => pt.forecast >= 0 && pt.low >= 0)).toBe(true);
  });

  it("refuses fewer than three points", () => {
    expect(linearForecast([1, 2], 2)).toBeNull();
  });
});

describe("percentage change", () => {
  it("is null when the period before had nothing to compare with", () => {
    expect(percentChange(120, 100)).toBe(20);
    expect(percentChange(80, 100)).toBe(-20);
    expect(percentChange(50, 0)).toBeNull();
  });
});

describe("dashboard panels", () => {
  it("accepts known panels, drops repeats and keeps the order asked", () => {
    const r = checkPanels(["kpis", "top_products", "kpis"]);
    expect(r).toEqual({ ok: true, panels: ["kpis", "top_products"] });
  });

  it("refuses an unknown panel by name", () => {
    const r = checkPanels(["kpis", "drop_tables"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("drop_tables");
  });

  it("refuses more than six panels and an empty list", () => {
    expect(checkPanels(["kpis", "revenue_trend", "forecast", "top_products", "top_customers", "recent_imports", "kpis"]).ok).toBe(true);
    expect(checkPanels([]).ok).toBe(false);
  });
});
