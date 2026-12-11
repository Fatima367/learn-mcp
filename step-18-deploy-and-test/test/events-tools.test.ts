import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

// No database: HYPERDRIVE is removed. Subscriptions live in the company object, so they work here;
// anything that reads the outbox reports "not configured" after the subscription check passes.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const uid = () => Math.random().toString(36).slice(2, 10);

async function call(t: TenantContext, name: string, args: object): Promise<any> {
  const res = await createTenantHandler(testEnv, t)(
    new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text).result;
}

const member = (orgId = `org-${uid()}`): TenantContext => ({ orgId, userId: uid(), role: "member", tier: "shared" });
const admin = (orgId = `org-${uid()}`): TenantContext => ({ orgId, userId: uid(), role: "admin", tier: "shared" });

describe("subscribe_events: webhook URLs are checked before anything is stored", () => {
  it("refuses a plain-http webhook and subscribes nothing", async () => {
    const t = member();
    const r = await call(t, "subscribe_events", { eventName: "order.created", delivery: "webhook", webhookUrl: "http://example.com/h" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("https");
    expect(r.content[0].text).toContain("Nothing was subscribed");
  });

  it("refuses a webhook pointing at a private address", async () => {
    const r = await call(member(), "subscribe_events", { eventName: "order.created", delivery: "webhook", webhookUrl: "https://192.168.0.10/h" });
    expect(r.isError).toBe(true);
  });

  it("refuses webhook delivery without a URL", async () => {
    const r = await call(member(), "subscribe_events", { eventName: "order.created", delivery: "webhook" });
    expect(r.isError).toBe(true);
  });

  it("a webhook subscription returns its signing secret once", async () => {
    const r = await call(member(), "subscribe_events", { eventName: "order.created", delivery: "webhook", webhookUrl: "https://example.com/hook" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/Signing secret \(shown once; save it\): \S{40,}/);
  });
});

describe("list_recent_events: the fallback needs a subscription, and only shows the caller's company", () => {
  it("refuses an event the caller did not subscribe to", async () => {
    const r = await call(member(), "list_recent_events", { eventName: "order.created" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not subscribed");
  });

  it("after subscribing, reads the company's events (none here, so the database check is reached)", async () => {
    const t = member();
    await call(t, "subscribe_events", { eventName: "order.created", delivery: "poll" });
    const r = await call(t, "list_recent_events", { eventName: "order.created" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not configured");
  });

  it("a user of another company with no subscription cannot read these events", async () => {
    const other = member();
    const r = await call(other, "list_recent_events", { eventName: "sales.threshold_reached" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not subscribed");
  });
});

describe("unsubscribe_events and set_sales_threshold", () => {
  it("unsubscribe asks first, then reports when there was nothing to remove", async () => {
    const t = member();
    const first = await call(t, "unsubscribe_events", { eventName: "order.created" });
    expect(first.structuredContent.confirmationRequired).toBe(true);
    const r = await call(t, "unsubscribe_events", {
      eventName: "order.created",
      confirmation: "order.created",
      confirmationState: first.structuredContent.confirmationState,
    });
    expect(r.content[0].text).toContain("not subscribed");
  });

  it("a member cannot set the monthly target (403)", async () => {
    const r = await call(member(), "set_sales_threshold", { monthlyAmount: "50000" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Forbidden (403)");
  });

  it("an admin's target is refused without a database, and nothing is changed", async () => {
    const r = await call(admin(), "set_sales_threshold", { monthlyAmount: "50000" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not configured");
  });

  it("refuses a malformed amount before anything runs", async () => {
    const r = await call(admin(), "set_sales_threshold", { monthlyAmount: "fifty thousand" });
    expect(r.isError).toBe(true);
  });
});
