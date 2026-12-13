// The clean step 3 server: the company tools are registered, and the sales
// tools, resources and prompts from step 20 are gone. Later steps add the
// Stockroom Inventory tools, widgets and skills to this same server.

import { testEnv } from "./env";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

const MCP_URL = "https://example.com/mcp";

// The caller these tests act as. In production the same values come from the
// verified access token plus a fresh membership lookup (src/tenant.ts).
const TENANT: TenantContext = { orgId: "org-tests", userId: "user-tests", role: "owner" };

// Streamable HTTP may answer with plain JSON or as a single SSE "data:" event.
async function callMcp(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, TENANT)(
    new Request(MCP_URL, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(params),
    }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const TOOLS_CALL = (name: string, args: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("tools", () => {
  it("registers the company tools and exactly the Stockroom tools, and nothing else", async () => {
    const listed = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = listed.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "add_document", "add_purchase_order_line", "approve_purchase_order", "cancel_purchase_order",
      "create_product", "create_purchase_order", "get_my_plan", "get_product", "get_purchase_order", "get_stock_kpis",
      "get_stock_levels", "get_supplier", "get_weekly_review", "import_stock_csv", "invite_member",
      "list_company_members", "list_my_companies", "list_products", "list_purchase_orders",
      "list_suppliers", "record_stock_movement", "remove_member", "search_documents",
      "submit_purchase_order", "update_reorder_rule", "upgrade_plan",
    ]);
  });

  it("list_my_companies returns an empty list for a user with no memberships", async () => {
    const payload = await callMcp(TOOLS_CALL("list_my_companies", {}));
    expect(payload.error).toBeUndefined();
    expect(payload.result.structuredContent.companies).toEqual([]);
    expect(payload.result.structuredContent.currentOrgId).toBe(TENANT.orgId);
  });

  it("every tool has a title for the client tool picker", async () => {
    const listed = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    for (const tool of listed.result.tools as Array<{ name: string; title?: string }>) {
      expect(tool.title, tool.name).toBeTruthy();
    }
  });
});

describe("nothing from the sales base remains", () => {
  // A server with no resources (or prompts) declares no such capability, so the
  // SDK answers with a JSON-RPC error rather than an empty list. Either shape
  // proves that none are registered.
  it("lists exactly the four Stockroom screens, the plan card and the weekly review skill, and nothing else", async () => {
    const listed = await callMcp({ jsonrpc: "2.0", id: 2, method: "resources/list" });
    const uris = (listed.result?.resources ?? []).map((r: { uri: string }) => r.uri).sort();
    expect(uris).toEqual([
      "skill://stockroom/weekly-reorder-review",
      "ui://stockroom/kpi-dashboard.html",
      "ui://stockroom/plan.html",
      "ui://stockroom/po-card.html",
      "ui://stockroom/reorder-form.html",
      "ui://stockroom/stock-table.html",
    ]);
  });

  it("lists no prompts", async () => {
    const listed = await callMcp({ jsonrpc: "2.0", id: 3, method: "prompts/list" });
    expect(listed.result?.prompts ?? []).toEqual([]);
    if (listed.error) expect(listed.error.code).toBeDefined();
  });
});
