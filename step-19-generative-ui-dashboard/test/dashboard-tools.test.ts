// The four dashboard tools as the MCP surface sees them: they are listed, each opens
// the right widget, each has an explicit scope, each refuses bad input, and each
// refuses cleanly when there is no database.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";
import { TOOL_SCOPES } from "../src/security";
import { WIDGET_URIS } from "../src/widgets";

const tenant: TenantContext = { orgId: "org-dash-tools", userId: "dash-user", role: "member", tier: "shared" };
let nextId = 1;

// The test Worker's HYPERDRIVE binding points at a local Postgres that is not
// running in CI, so every dashboard tool must report "not configured" and never
// open a connection. Remove the binding so scopeFor fails fast instead of
// hanging on a connection attempt.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;

async function rpc(method: string, params?: object): Promise<any> {
  const res = await createTenantHandler(testEnv, tenant)(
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

const NEW_TOOLS = ["get_kpis", "forecast_sales", "compare_periods", "build_dashboard"];

describe("dashboard tools on the MCP surface", () => {
  it("lists the four new tools", async () => {
    const names = (await rpc("tools/list", {})).result.tools.map((t: any) => t.name);
    for (const n of NEW_TOOLS) expect(names).toContain(n);
  });

  it("every registered tool has an explicit scope (a tool missing from the table is not scope-gated)", async () => {
    const names: string[] = (await rpc("tools/list", {})).result.tools.map((t: any) => t.name);
    const missing = names.filter((n) => !(n in TOOL_SCOPES));
    expect(missing).toEqual([]);
  });

  it("each new tool opens the widget its job needs", async () => {
    const tools = (await rpc("tools/list", {})).result.tools;
    const meta = (name: string) => tools.find((t: any) => t.name === name)?._meta?.ui?.resourceUri;
    expect(meta("get_kpis")).toBe(WIDGET_URIS.kpis);
    expect(meta("compare_periods")).toBe(WIDGET_URIS.dataTable);
    expect(meta("forecast_sales")).toBe(WIDGET_URIS.dashboard);
    expect(meta("build_dashboard")).toBe(WIDGET_URIS.dashboard);
  });

  it("all four are read-only, and none takes a company or user ID", async () => {
    const tools = (await rpc("tools/list", {})).result.tools.filter((t: any) => NEW_TOOLS.includes(t.name));
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      const props = Object.keys(t.inputSchema?.properties ?? {});
      for (const bad of ["orgId", "userId", "org_id", "sql", "query"]) expect(props, `${t.name} must not take ${bad}`).not.toContain(bad);
    }
  });

  it("build_dashboard refuses a panel that is not on the fixed list", async () => {
    const r = await rpc("tools/call", { name: "build_dashboard", arguments: { panels: ["drop_tables"] } });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });

  it("build_dashboard refuses more than six panels", async () => {
    const seven = ["kpis", "revenue_trend", "forecast", "top_products", "top_customers", "recent_imports", "kpis"];
    const r = await rpc("tools/call", { name: "build_dashboard", arguments: { panels: seven } });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });

  it("get_kpis refuses a period that is not named", async () => {
    const r = await rpc("tools/call", { name: "get_kpis", arguments: { period: "2026-11" } });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });

  it("without a database, every dashboard tool says so and returns no data", async () => {
    const calls = [
      { name: "get_kpis", arguments: {} },
      { name: "forecast_sales", arguments: {} },
      { name: "compare_periods", arguments: { groupBy: "product" } },
      { name: "build_dashboard", arguments: { panels: ["kpis"] } },
    ];
    for (const c of calls) {
      const r = await rpc("tools/call", { name: c.name, arguments: c.arguments });
      expect(r.result?.isError, c.name).toBe(true);
      expect(r.result?.structuredContent, c.name).toBeUndefined();
    }
  });
});
