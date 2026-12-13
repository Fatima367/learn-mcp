// Plan costs, limits and messages (pure).
import { describe, expect, it } from "vitest";
import { costOf, costOfReport, needsConfirmation, quotaMessage, PLANS } from "../src/plans";

describe("plan costs", () => {
  it("a single lookup costs 1, and a year-long report costs far more", () => {
    expect(costOf("list_products", {})).toBe(1);
    expect(costOfReport(12)).toBe(120);
    expect(costOf("start_sales_report", { months: 12 })).toBe(120);
    expect(costOf("start_sales_report", { months: 1 })).toBe(10);
  });
  it("the plan page itself never costs anything, so a company can always check or upgrade", () => {
    expect(costOf("get_my_plan")).toBe(0);
    expect(costOf("upgrade_plan")).toBe(0);
  });
  it("a large call (25% or more of the monthly budget) needs confirmation", () => {
    expect(needsConfirmation("free", 120)).toBe(true);
    expect(needsConfirmation("free", 10)).toBe(false);
    expect(needsConfirmation("team", 120)).toBe(false);
  });
});

describe("quota messages", () => {
  it("says what happened, when it resets, and how to upgrade", () => {
    const m = quotaMessage("monthly_limit", "free", "2027-01-01", true);
    expect(m).toContain(`${PLANS.free.monthlyUnits}`);
    expect(m).toContain("2027-01-01");
    expect(m).toContain("upgrade");
  });
  it("the ChatGPT listing keeps the limit but never promotes an upgrade", () => {
    const m = quotaMessage("monthly_limit", "free", "2027-01-01", false);
    expect(m).toContain("2027-01-01");
    expect(m.toLowerCase()).not.toContain("upgrade");
  });
});
