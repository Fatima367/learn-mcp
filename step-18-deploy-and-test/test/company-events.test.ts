import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { companyEventsStub } from "../src/company-events";
import { type TenantContext } from "../src/tenant";

const uid = () => Math.random().toString(36).slice(2, 10);

function ctx(orgId: string): TenantContext {
  return { orgId, userId: "test-user", role: "member", tier: "shared", databaseBinding: null };
}

describe("subscriptions: one object per company, so one company never sees another's", () => {
  it("a subscriber in company A is not a subscriber in company B", async () => {
    const a = `org-a-${uid()}`;
    const b = `org-b-${uid()}`;
    await companyEventsStub(env, ctx(a)).subscribe({ userId: "u1", eventName: "order.created", delivery: "poll", url: null, secret: null });
    expect(await companyEventsStub(env, ctx(a)).subscribersFor("order.created")).toHaveLength(1);
    expect(await companyEventsStub(env, ctx(b)).subscribersFor("order.created")).toHaveLength(0);
  });

  it("subscribing again replaces the user's earlier subscription to the same event", async () => {
    const org = `org-${uid()}`;
    const stub = companyEventsStub(env, ctx(org));
    await stub.subscribe({ userId: "u1", eventName: "order.created", delivery: "poll", url: null, secret: null });
    await stub.subscribe({ userId: "u1", eventName: "order.created", delivery: "webhook", url: "https://example.com/h", secret: "x" });
    const subs = await stub.subscribersFor("order.created");
    expect(subs).toHaveLength(1);
    expect(subs[0].delivery).toBe("webhook");
  });

  it("fan-out returns only subscribers of the named event", async () => {
    const org = `org-${uid()}`;
    const stub = companyEventsStub(env, ctx(org));
    await stub.subscribe({ userId: "u1", eventName: "order.created", delivery: "poll", url: null, secret: null });
    await stub.subscribe({ userId: "u2", eventName: "sales.threshold_reached", delivery: "poll", url: null, secret: null });
    expect((await stub.subscribersFor("order.created")).map((s) => s.userId)).toEqual(["u1"]);
    expect((await stub.subscribersFor("sales.threshold_reached")).map((s) => s.userId)).toEqual(["u2"]);
  });

  it("unsubscribe removes only that user's subscription", async () => {
    const org = `org-${uid()}`;
    const stub = companyEventsStub(env, ctx(org));
    await stub.subscribe({ userId: "u1", eventName: "order.created", delivery: "poll", url: null, secret: null });
    await stub.subscribe({ userId: "u2", eventName: "order.created", delivery: "poll", url: null, secret: null });
    expect(await stub.unsubscribe("u1", "order.created")).toBe(true);
    expect((await stub.subscribersFor("order.created")).map((s) => s.userId)).toEqual(["u2"]);
  });
});
