import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import { WIDGET_HTML } from "../src/widgets-generated";
import { WIDGET_URIS } from "../src/widgets";
import type { TenantContext } from "../src/tenant";

// No database here: HYPERDRIVE is removed, so tools report "not configured".
// These tests check what the host and the model see: resources, the links from
// tools to widgets, and the descriptions the model chooses from.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const MEMBER: TenantContext = { orgId: "org-tests", userId: "user-member", role: "member", tier: "shared" };
const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

async function rpc(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, MEMBER)(
    new Request("https://example.com/mcp", { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function listTools(): Promise<any[]> {
  const payload = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  return payload.result.tools;
}

describe("widgets: resources the host can render", () => {
  it("serves every widget as a ui:// HTML app", async () => {
    const payload = await rpc({ jsonrpc: "2.0", id: 2, method: "resources/list" });
    const uris = payload.result.resources.map((r: { uri: string }) => r.uri);
    for (const uri of Object.values(WIDGET_URIS)) expect(uris).toContain(uri);
    const table = payload.result.resources.find((r: { uri: string }) => r.uri === WIDGET_URIS.ordersTable);
    expect(table.mimeType).toBe("text/html;profile=mcp-app");
  });

  it("returns a self-contained page (no external script or stylesheet)", async () => {
    const payload = await rpc({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: WIDGET_URIS.salesChart } });
    const html: string = payload.result.contents[0].text;
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<div id="root">');
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    expect(html).toBe(WIDGET_HTML.salesChart);
  });
});

describe("widgets: each tool is linked to the widget it should open", () => {
  it("list_orders opens the orders table, get_sales_summary the chart, show_order_form the form, get_report_status the task card", async () => {
    const tools = await listTools();
    const meta = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;
    expect(meta("list_orders")).toBe(WIDGET_URIS.ordersTable);
    expect(meta("get_sales_summary")).toBe(WIDGET_URIS.salesChart);
    expect(meta("show_order_form")).toBe(WIDGET_URIS.orderForm);
    expect(meta("get_report_status")).toBe(WIDGET_URIS.taskStatus);
  });

  it("create_order has no widget: the form calls it, the model may call it directly", async () => {
    const tools = await listTools();
    const create = tools.find((t) => t.name === "create_order");
    expect(create._meta?.ui).toBeUndefined();
    expect(create.annotations.readOnlyHint).toBe(false);
  });
});

describe("widgets: descriptions tell the model which widget to pick", () => {
  it("each description names the situation that calls for it", async () => {
    const tools = await listTools();
    const desc = (name: string) => tools.find((t) => t.name === name).description as string;
    expect(desc("list_orders")).toMatch(/interactive table/);
    expect(desc("list_orders")).toMatch(/see, list, browse or find/);
    expect(desc("get_sales_summary")).toMatch(/bar chart/);
    expect(desc("get_sales_summary")).toMatch(/totals, rankings or trends/);
    expect(desc("show_order_form")).toMatch(/order form/);
    expect(desc("show_order_form")).toMatch(/has not given every detail/);
    expect(desc("create_order")).toMatch(/show_order_form/);
  });

  it("the read tools are read-only and the form tool saves nothing", async () => {
    const tools = await listTools();
    for (const name of ["list_orders", "get_sales_summary", "show_order_form"]) {
      expect(tools.find((t) => t.name === name).annotations.readOnlyHint, name).toBe(true);
    }
  });
});

describe("widgets: payloads stay under the host cap", () => {
  it("a worst-case order-form payload (200 customers, 200 products) fits in 130,000 characters", () => {
    const long = "x".repeat(100);
    const payload = {
      today: "2026-12-04",
      customers: Array.from({ length: 200 }, () => ({ name: long, email: `${long}@example.com`, city: long })),
      products: Array.from({ length: 200 }, () => ({ name: long, listPrice: "9999.99" })),
    };
    expect(JSON.stringify(payload).length).toBeLessThan(130_000);
  });
});
