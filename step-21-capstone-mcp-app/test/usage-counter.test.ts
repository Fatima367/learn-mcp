// The usage counter (a Durable Object): the count is exact under concurrent calls.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const base = { period: "2026-12", cost: 1, monthlyUnits: 10, perMinute: 1000, now: 1_800_000_000_000 };

describe("usage counter", () => {
  it("twenty calls at once cannot go past a limit of ten", async () => {
    const stub = env.USAGE_COUNTER.getByName("org:usage-concurrent:usage");
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.consume(base)));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.filter((r) => !r.ok && r.code === "monthly_limit")).toHaveLength(10);
    const usage = await stub.usage(base.period);
    expect(usage.used).toBe(10);
  });

  it("a per-minute limit refuses the call after the limit within the same minute", async () => {
    const stub = env.USAGE_COUNTER.getByName("org:usage-minute:usage");
    const args = { ...base, monthlyUnits: 1000, perMinute: 2 };
    expect((await stub.consume(args)).ok).toBe(true);
    expect((await stub.consume(args)).ok).toBe(true);
    const third = await stub.consume(args);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.code).toBe("rate_limit");
  });

  it("the allowance starts again in a new month", async () => {
    const stub = env.USAGE_COUNTER.getByName("org:usage-rollover:usage");
    for (let i = 0; i < 10; i++) await stub.consume(base);
    expect((await stub.consume(base)).ok).toBe(false);
    const nextMonth = await stub.consume({ ...base, period: "2027-01" });
    expect(nextMonth.ok).toBe(true);
    if (nextMonth.ok) expect(nextMonth.used).toBe(1);
  });

  it("a refused call is not counted", async () => {
    const stub = env.USAGE_COUNTER.getByName("org:usage-refused:usage");
    for (let i = 0; i < 10; i++) await stub.consume(base);
    await stub.consume(base);
    expect((await stub.usage(base.period)).used).toBe(10);
  });
});
