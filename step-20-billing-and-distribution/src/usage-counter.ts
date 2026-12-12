// src/usage-counter.ts: one Durable Object per company, named org:<orgId> (the name
// is built only by tenant.ts). It counts the company's plan units for the month and
// its calls per minute.
//
// Why a Durable Object: it handles one request at a time, and consume() below has no
// await inside it (it uses the synchronous storage API). So twenty calls that arrive
// together are counted one after another, and only as many as the limit allows get through.

import { DurableObject } from "cloudflare:workers";

export type ConsumeRequest = { period: string; cost: number; monthlyUnits: number; perMinute: number; now: number };
export type ConsumeResult =
  | { ok: true; used: number; remaining: number }
  | { ok: false; code: "monthly_limit" | "rate_limit"; used: number; remaining: number };

export class UsageCounter extends DurableObject<Cloudflare.Env> {
  /** Count one call. Synchronous on purpose: no other request can run between the read and the write. */
  consume(req: ConsumeRequest): ConsumeResult {
    const kv = this.ctx.storage.kv;
    const storedPeriod = kv.get("period");
    let used = storedPeriod === req.period ? Number(kv.get("used") ?? 0) : 0;

    const minute = Math.floor(req.now / 60_000);
    const sameMinute = Number(kv.get("minute") ?? -1) === minute;
    const minuteCount = sameMinute ? Number(kv.get("minuteCount") ?? 0) : 0;

    if (minuteCount + 1 > req.perMinute) {
      return { ok: false, code: "rate_limit", used, remaining: Math.max(0, req.monthlyUnits - used) };
    }
    if (used + req.cost > req.monthlyUnits) {
      return { ok: false, code: "monthly_limit", used, remaining: Math.max(0, req.monthlyUnits - used) };
    }
    used += req.cost;
    kv.put("period", req.period);
    kv.put("used", used);
    kv.put("minute", minute);
    kv.put("minuteCount", minuteCount + 1);
    return { ok: true, used, remaining: req.monthlyUnits - used };
  }

  /** Units used this period, for get_my_plan. Read-only. */
  usage(period: string): { used: number } {
    const kv = this.ctx.storage.kv;
    return { used: kv.get("period") === period ? Number(kv.get("used") ?? 0) : 0 };
  }
}
