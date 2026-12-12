// The billing tools and the plan gate, over MCP, through the same path the Worker uses.
// No Neon or Stripe here: without a database the plan reads as Free, and the
// usage counter (a real Durable Object) decides the limits.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";
import { usageObjectName } from "../src/tenant";
import { ALWAYS_ALLOWED, PLANS } from "../src/plans";
import { upgradeRefusal } from "../src/billing-tools";
import { WIDGET_URIS } from "../src/widgets";
import { WIDGET_HTML } from "../src/widgets-generated";
import { planGate } from "../src/billing-gate";

let nextId = 1;
async function rpc(tenant: TenantContext, method: string, params?: object): Promise<any> {
  const res = await createTenantHandler(env, tenant)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5).trim() : text);
}
const refused = (r: any) => r.error !== undefined || r.result?.isError === true;
const textOf = (r: any) => (r.result?.content ?? []).map((c: any) => c.text).join(" ");

describe("upgrade: who may ask", () => {
  it("a member who is not an owner or admin is refused", async () => {
    const member: TenantContext = { orgId: "company-plan-member", userId: "mia", role: "member", tier: "shared" };
    const r = await rpc(member, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(refused(r)).toBe(true);
    expect(textOf(r)).toContain("Only an owner or admin");
  });

  it("the role rule allows owners and admins and refuses everyone else", () => {
    expect(upgradeRefusal("owner")).toBeNull();
    expect(upgradeRefusal("admin")).toBeNull();
    expect(upgradeRefusal("member")).not.toBeNull();
  });

  it("an owner with no Stripe configuration gets a clear message, not a silent failure", async () => {
    const owner: TenantContext = { orgId: "company-plan-owner", userId: "owen", role: "owner", tier: "shared" };
    const r = await rpc(owner, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(refused(r)).toBe(true);
    expect(textOf(r).length).toBeGreaterThan(0);
  });
});

describe("the plan check on every tool call", () => {
  it("with the database unreachable, get_my_plan says so instead of showing a made-up plan", async () => {
    const t: TenantContext = { orgId: "company-plan-view", userId: "vee", role: "member", tier: "shared" };
    const r = await rpc(t, "tools/call", { name: "get_my_plan", arguments: {} });
    expect(refused(r)).toBe(true);
    expect(textOf(r)).toContain("could not be read");
  });

  it("a company at its monthly limit is refused with a clear, recoverable message", async () => {
    // The gate is called directly with no database binding, so the plan is Free and the counter decides.
    const counter = env.USAGE_COUNTER.getByName(usageObjectName("company-plan-limit"));
    const month = new Date().toISOString().slice(0, 7);
    // One call per past minute, so the per-minute limit never applies while filling the month.
    for (let i = 0; i < PLANS.free.monthlyUnits; i++) {
      await counter.consume({ period: month, cost: 1, monthlyUnits: PLANS.free.monthlyUnits, perMinute: 100000, now: Date.now() - (i + 1) * 60_000 });
    }
    const t: TenantContext = { orgId: "company-plan-limit", userId: "lia", role: "member", tier: "shared" };
    const g = await planGate({ USAGE_COUNTER: env.USAGE_COUNTER } as never, t, "list_notes", {});
    expect(g.ok).toBe(false);
    if (!g.ok) {
      expect(g.code).toBe("monthly_limit");
      expect(g.message).toContain("used up");
      expect(g.message).toContain("resets on");
    }
  });

  it("at the limit, get_my_plan and upgrade_plan are still allowed through the gate", async () => {
    expect(ALWAYS_ALLOWED.has("get_my_plan")).toBe(true);
    expect(ALWAYS_ALLOWED.has("upgrade_plan")).toBe(true);
    const t: TenantContext = { orgId: "company-plan-limit", userId: "lia", role: "member", tier: "shared" };
    const g = await planGate({ USAGE_COUNTER: env.USAGE_COUNTER } as never, t, "get_my_plan", {});
    expect(g.ok).toBe(true);
  });

  it("a plan that cannot be read fails closed: the call is refused, not run", async () => {
    // A billing database that cannot be reached: the gate must refuse, never let the call through.
    const broken = { HYPERDRIVE: { connectionString: "postgres://nobody:none@127.0.0.1:1/none" }, USAGE_COUNTER: env.USAGE_COUNTER } as never;
    const t: TenantContext = { orgId: "company-plan-closed", userId: "cy", role: "member", tier: "shared" };
    const g = await planGate(broken, t, "list_notes", {});
    expect(g.ok).toBe(false);
    if (!g.ok) {
      expect(g.code).toBe("plan_unavailable");
      expect(g.message).toContain("could not be checked");
    }
  });

  it("the plan card's own HTML has no checkout, Stripe or payment wording", () => {
    const html = WIDGET_HTML.plan.toLowerCase();
    // "upgrade" is not checked: it appears only inside React's own internal strings.
    expect(html).not.toContain("checkout");
    expect(html).not.toContain("stripe");
    expect(html).not.toContain("payment");
  });

  it("the plan card is the widget for get_my_plan", async () => {
    const t: TenantContext = { orgId: "company-plan-ui", userId: "uma", role: "member", tier: "shared" };
    const tools = (await rpc(t, "tools/list", {})).result.tools;
    const plan = tools.find((x: any) => x.name === "get_my_plan");
    expect(plan._meta.ui.resourceUri).toBe(WIDGET_URIS.plan);
  });
});
