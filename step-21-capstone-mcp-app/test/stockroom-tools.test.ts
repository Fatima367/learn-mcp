// The Stockroom tools as the MCP surface sees them: listed, titled, annotated, scoped,
// role-gated, linked to the right screens, and refusing cleanly without a database.
// Business data itself is tested in db/tests/stockroom-sql.test.mjs (real SQL, real RLS).

import { testEnv } from "./env";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";
import { TOOL_SCOPES } from "../src/security";
import { WIDGET_URIS } from "../src/widgets";

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const MCP_URL = "https://example.com/mcp";

const OWNER: TenantContext = { orgId: "org-stock-owner", userId: "user-owner", role: "owner" };
const MANAGER: TenantContext = { orgId: "org-stock-manager", userId: "user-manager", role: "manager" };
const STAFF: TenantContext = { orgId: "org-stock-staff", userId: "user-staff", role: "staff" };

async function callMcp(tenant: TenantContext, params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, tenant)(
    new Request(MCP_URL, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const call = (tenant: TenantContext, name: string, args: object) =>
  callMcp(tenant, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

const textOf = (r: any) => (r.result?.content ?? []).map((c: any) => c.text).join(" ");

const STOCK_TOOLS = [
  "list_products", "get_product", "create_product", "update_reorder_rule", "get_stock_levels",
  "record_stock_movement", "get_stock_kpis", "list_suppliers", "get_supplier", "create_purchase_order",
  "add_purchase_order_line", "list_purchase_orders", "get_purchase_order", "submit_purchase_order",
  "approve_purchase_order", "cancel_purchase_order", "search_documents", "add_document",
  "import_stock_csv", "get_weekly_review",
];

async function toolList(): Promise<any[]> {
  return (await callMcp(OWNER, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).result.tools;
}

describe("the Stockroom tool list", () => {
  it("offers every Stockroom tool, and the company tools beside them", async () => {
    const names = (await toolList()).map((t) => t.name);
    for (const n of STOCK_TOOLS) expect(names, n).toContain(n);
    for (const n of ["list_my_companies", "invite_member", "remove_member"]) expect(names).toContain(n);
  });

  it("every tool has a title and says whether it reads, writes or destroys", async () => {
    for (const t of await toolList()) {
      expect(typeof t.title, `${t.name} needs a title`).toBe("string");
      const a = t.annotations ?? {};
      expect(a.readOnlyHint === true || a.readOnlyHint === false || a.destructiveHint === true, `${t.name} needs an annotation`).toBe(true);
    }
  });

  it("only cancel_purchase_order is destructive", async () => {
    const destructive = (await toolList()).filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name);
    expect(destructive).toContain("cancel_purchase_order");
    expect(destructive.filter((n) => n !== "cancel_purchase_order" && n !== "remove_member")).toEqual([]);
  });

  it("no tool takes a company or a user ID from the model", async () => {
    const forbidden = ["orgId", "org_id", "userId", "user_id", "companyId", "tenantId"];
    for (const t of await toolList()) {
      const props = Object.keys(t.inputSchema?.properties ?? {});
      for (const bad of forbidden) expect(props, `${t.name} must not take ${bad}`).not.toContain(bad);
    }
  });

  it("every Stockroom tool has an explicit scope (a tool missing from the table is not scope-gated)", async () => {
    const names = (await toolList()).map((t) => t.name);
    expect(names.filter((n) => !(n in TOOL_SCOPES))).toEqual([]);
  });
});

describe("the screens", () => {
  it("each screen is opened by the tool whose job it shows", async () => {
    const tools = await toolList();
    const meta = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;
    expect(meta("get_stock_levels")).toBe(WIDGET_URIS.stockTable);
    expect(meta("update_reorder_rule")).toBe(WIDGET_URIS.reorderForm);
    expect(meta("get_purchase_order")).toBe(WIDGET_URIS.poCard);
    expect(meta("get_stock_kpis")).toBe(WIDGET_URIS.kpiDashboard);
  });

  it("the screens are served as ui:// resources", async () => {
    const r = await callMcp(OWNER, { jsonrpc: "2.0", id: 1, method: "resources/list", params: {} });
    const uris = (r.result?.resources ?? []).map((x: any) => x.uri);
    for (const uri of Object.values(WIDGET_URIS)) expect(uris).toContain(uri);
  });

  it("the descriptions tell the model which screen to use, and when not to", async () => {
    const tools = await toolList();
    const low = tools.find((t) => t.name === "get_stock_levels").description;
    const kpi = tools.find((t) => t.name === "get_stock_kpis").description;
    expect(low).toMatch(/Use for/);
    expect(low).toMatch(/get_stock_kpis/);
    expect(kpi).toMatch(/get_stock_levels/);
  });
});

describe("roles", () => {
  const manager_only = [
    ["create_product", { sku: "X-1", name: "Test" }],
    ["update_reorder_rule", { productId: "11111111-0000-4000-8000-000000001001", reorderPoint: 1, reorderQty: 1 }],
    ["approve_purchase_order", { purchaseOrderId: "11111111-0000-4000-8000-000000003002" }],
    ["cancel_purchase_order", { purchaseOrderId: "11111111-0000-4000-8000-000000003002" }],
    ["import_stock_csv", { csv: "sku,location,counted,count_date\nHS-100,Main stockroom,1,2026-12-01" }],
    ["add_document", { title: "Terms", kind: "supplier_terms", text: "Net 30." }],
  ] as const;

  for (const [name, args] of manager_only) {
    it(`a staff member is refused ${name} with the 403 message, before any data is read`, async () => {
      const r = await call(STAFF, name, args);
      expect(r.result?.isError, name).toBe(true);
      expect(textOf(r), name).toContain("Forbidden (403)");
      expect(textOf(r)).toContain("owner or manager");
    });
  }

  it("a manager passes the role check, and is then told the database is not connected here", async () => {
    const r = await call(MANAGER, "approve_purchase_order", { purchaseOrderId: "11111111-0000-4000-8000-000000003002" });
    expect(textOf(r)).not.toContain("Forbidden");
    expect(textOf(r)).toMatch(/not connected|could not be reached/);
  });

  it("an owner passes the role check too", async () => {
    const r = await call(OWNER, "create_product", { sku: "X-2", name: "Test" });
    expect(textOf(r)).not.toContain("Forbidden");
  });

  it("staff may record stock and draft orders (their work), so the role check does not stop them", async () => {
    const r = await call(STAFF, "record_stock_movement", {
      productId: "11111111-0000-4000-8000-000000001001", qtyChange: -1, reason: "sale", idempotencyKey: "t-1",
    });
    expect(textOf(r)).not.toContain("Forbidden");
  });

  it("an oversized CSV is refused by the schema before it is parsed", async () => {
    const huge = "sku,location,counted,count_date\n" + "HS-100,Main stockroom,1,2026-12-01\n".repeat(3000);
    const r = await call(MANAGER, "import_stock_csv", { csv: huge });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
    expect(textOf(r)).not.toContain("applied");
  });

  it("cancelling a purchase order asks for the typed word first, and changes nothing without it", async () => {
    const r = await call(MANAGER, "cancel_purchase_order", { purchaseOrderId: "11111111-0000-4000-8000-000000003002" });
    expect(textOf(r)).not.toBe("Cancelled.");
    expect(textOf(r)).toContain("CANCEL");
  });

  it("a bad argument is refused by the schema before the tool runs", async () => {
    const r = await call(STAFF, "record_stock_movement", { productId: "not-a-uuid", qtyChange: 0, reason: "sale", idempotencyKey: "" });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });
});

describe("without a database", () => {
  it("a read tool says the business data is not reachable, and invents nothing", async () => {
    const r = await call(STAFF, "list_products", {});
    expect(r.result?.isError).toBe(true);
    expect(textOf(r)).toMatch(/not connected|could not be reached/);
    expect(r.result?.structuredContent).toBeUndefined();
  });

  it("search says the same, after embedding (the test embedder needs no network)", async () => {
    const r = await call(STAFF, "search_documents", { question: "What is the minimum order for gloves?" });
    expect(textOf(r)).toMatch(/not connected|could not be reached/);
  });
});
