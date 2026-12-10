import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateName, userStateStub } from "../src/user-state-helper";
import { DRAFT_TTL_MS, RATE_LIMIT, type Draft } from "../src/user-state";
import type { TenantContext } from "../src/tenant";

// Each test uses fresh user IDs, so Durable Object state from one test never leaks into another.
const uid = () => Math.random().toString(36).slice(2, 10);
const tenant = (orgId: string, userId: string): TenantContext => ({ orgId, userId, role: "member", tier: "shared" });

describe("UserState naming: one object per user, per company", () => {
  it("names the object from the company and user IDs (step 7's helper)", () => {
    expect(userStateName(tenant("org-acme", "u-1"))).toBe("org:org-acme:user:u-1");
  });

  it("two companies with the same user ID never share an object", async () => {
    const sameUser = uid();
    const acme = userStateStub(env, tenant(`acme-${uid()}`, sameUser));
    const globex = userStateStub(env, tenant(`globex-${uid()}`, sameUser));
    expect(acme.id.toString()).not.toBe(globex.id.toString());

    const added = await acme.addLine({ productName: "Desk Lamp LED", quantity: 2 }, Date.now());
    expect(added.ok).toBe(true);
    expect(await globex.getDraft()).toBeNull();
    expect((await acme.getDraft())?.lines).toEqual([{ productName: "Desk Lamp LED", quantity: 2 }]);
  });

  it("the same company and user always reach the same object", async () => {
    const t = tenant(`org-${uid()}`, uid());
    const a = userStateStub(env, t);
    const b = userStateStub(env, t);
    expect(a.id.toString()).toBe(b.id.toString());
  });
});

describe("UserState rate limit: 20 write calls per user per minute", () => {
  it("lets exactly 20 through when 25 calls arrive at once, and refuses the rest with a retry time", async () => {
    const stub = userStateStub(env, tenant(`org-${uid()}`, uid()));
    const now = Date.now();
    // Truly simultaneous: all 25 calls are started before any is awaited.
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.checkWriteLimit(now)));
    const allowed = results.filter((r) => r.allowed).length;
    const refused = results.filter((r) => !r.allowed) as { allowed: false; retryAfterSeconds: number }[];
    expect(allowed).toBe(RATE_LIMIT.writes);
    expect(refused).toHaveLength(25 - RATE_LIMIT.writes);
    for (const r of refused) {
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("allows calls again once the oldest call has left the minute", async () => {
    const stub = userStateStub(env, tenant(`org-${uid()}`, uid()));
    const start = Date.now();
    for (let i = 0; i < RATE_LIMIT.writes; i++) await stub.checkWriteLimit(start);
    expect((await stub.checkWriteLimit(start)).allowed).toBe(false);
    expect((await stub.checkWriteLimit(start + RATE_LIMIT.windowMs)).allowed).toBe(true);
  });

  it("is per user: one user's calls do not use up another's allowance", async () => {
    const t1 = tenant(`org-${uid()}`, uid());
    const t2 = tenant(`org-${uid()}`, uid());
    const now = Date.now();
    const s1 = userStateStub(env, t1);
    for (let i = 0; i < RATE_LIMIT.writes; i++) await s1.checkWriteLimit(now);
    expect((await s1.checkWriteLimit(now)).allowed).toBe(false);
    expect((await userStateStub(env, t2).checkWriteLimit(now)).allowed).toBe(true);
  });
});

describe("UserState alarm: a draft untouched for 24 hours is cleared", () => {
  it("clears a stale draft when the alarm runs", async () => {
    const stub = userStateStub(env, tenant(`org-${uid()}`, uid()));
    await stub.addLine({ productName: "Stapler Heavy Duty", quantity: 1 }, Date.now());
    // Make the draft look 25 hours old, as if nobody has touched it since.
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 60_000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("keeps a fresh draft when the alarm runs early", async () => {
    const stub = userStateStub(env, tenant(`org-${uid()}`, uid()));
    await stub.addLine({ productName: "Wireless Mouse", quantity: 1 }, Date.now());
    await runDurableObjectAlarm(stub);
    expect((await stub.getDraft())?.lines).toHaveLength(1);
  });
});
