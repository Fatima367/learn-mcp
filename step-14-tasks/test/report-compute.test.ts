import { describe, expect, it } from "vitest";
import { emptyPage, money, mergePages, publishCheck, summarize, addTo, type PageTotals } from "../src/report-compute";
import { parseReportParams } from "../src/report-workflow";

function page(over: Partial<PageTotals>): PageTotals {
  return { ...emptyPage(), ...over, done: over.done ?? true };
}

describe("totals: integer cents, merged across pages", () => {
  it("money turns cents into two decimals without float drift", () => {
    expect(money(123456)).toBe("1234.56");
    expect(money(5)).toBe("0.05");
    expect(money(0)).toBe("0.00");
  });

  it("merges pages: sums per month, product and customer, and sorts by revenue", () => {
    const a = page({ orders: 2, byMonth: { "2025-01": { orders: 2, units: 5, revenueCents: 10000 } }, byProduct: { Lamp: { orders: 2, units: 3, revenueCents: 6000 }, Pen: { orders: 1, units: 2, revenueCents: 4000 } }, byCustomer: { Ali: { orders: 2, units: 5, revenueCents: 10000 } } });
    const b = page({ orders: 1, byMonth: { "2025-02": { orders: 1, units: 1, revenueCents: 2550 } }, byProduct: { Lamp: { orders: 1, units: 1, revenueCents: 2550 } }, byCustomer: { Bilal: { orders: 1, units: 1, revenueCents: 2550 } } });
    const r = mergePages(2025, [a, b]);
    expect(r.orders).toBe(3);
    expect(r.units).toBe(6);
    expect(r.revenue).toBe("125.50");
    expect(r.byMonth.map((m) => m.key)).toEqual(["2025-01", "2025-02"]);
    expect(r.topProducts[0]).toMatchObject({ key: "Lamp", revenue: "85.50" });
    expect(r.topCustomers[0].key).toBe("Ali");
  });

  it("the same pages always give the same report, whatever order they arrive in", () => {
    const a = page({ orders: 1, byMonth: { "2025-03": { orders: 1, units: 1, revenueCents: 100 } } });
    const b = page({ orders: 1, byMonth: { "2025-04": { orders: 1, units: 2, revenueCents: 200 } } });
    expect(mergePages(2025, [a, b])).toEqual(mergePages(2025, [b, a]));
  });

  it("an empty year gives a clear summary", () => {
    expect(summarize(mergePages(2019, []))).toBe("No orders in 2019.");
  });

  it("summarize names the best month, top product and top customer", () => {
    const r = mergePages(2025, [page({ orders: 1, byMonth: { "2025-06": { orders: 1, units: 4, revenueCents: 9000 } }, byProduct: { Lamp: { orders: 1, units: 4, revenueCents: 9000 } }, byCustomer: { Ali: { orders: 1, units: 4, revenueCents: 9000 } } })]);
    const s = summarize(r);
    expect(s).toContain("2025: 1 orders, 4 units, revenue 90.00.");
    expect(s).toContain("Best month: 2025-06 (90.00).");
    expect(s).toContain("Top product: Lamp (90.00).");
  });

  it("addTo accumulates into one bucket", () => {
    const b: Record<string, { orders: number; units: number; revenueCents: number }> = {};
    addTo(b, "x", 1, 2, 300);
    addTo(b, "x", 0, 1, 100);
    expect(b.x).toEqual({ orders: 1, units: 3, revenueCents: 400 });
  });
});

describe("publish check: the approver must still be an admin, and the starter a member", () => {
  it("publishes when both still have the right", () => {
    expect(publishCheck("admin", "member")).toEqual({ ok: true });
    expect(publishCheck("owner", "admin")).toEqual({ ok: true });
  });
  it("refuses when the approver is no longer an admin", () => {
    const r = publishCheck("member", "member");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("no longer an admin");
  });
  it("refuses when the approver has left the company", () => {
    expect(publishCheck(null, "member").ok).toBe(false);
  });
  it("refuses when the starter has left the company", () => {
    const r = publishCheck("admin", null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("no longer a member");
  });
});

describe("workflow params: checked before a run does anything", () => {
  const good = { tenant: { orgId: "o", userId: "u", requestId: "r" }, reportId: "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", year: 2025, tier: "shared", databaseBinding: null };
  it("accepts good params", () => expect(parseReportParams(good)).not.toBeNull());
  it("refuses a bad year, a bad run ID, and a missing envelope", () => {
    expect(parseReportParams({ ...good, year: 1800 })).toBeNull();
    expect(parseReportParams({ ...good, reportId: "nope" })).toBeNull();
    expect(parseReportParams({ ...good, tenant: { orgId: "o" } })).toBeNull();
  });
});
