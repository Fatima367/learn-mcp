// src/widgets.ts
//
// Serves the three widgets as MCP resources with the ui:// scheme. The HTML is
// built ahead of time by scripts/build-widgets.mjs into src/widgets-generated.ts,
// so the Worker never reads files at runtime and every widget is one
// self-contained page (its JavaScript and CSS are inlined).
//
// A tool points at a resource through _meta.ui.resourceUri. When the host runs
// that tool, it fetches the resource, shows it in a sandboxed iframe, and sends
// the tool's result into the iframe. The widget can then call tools back through
// the host (app.callServerTool). See NOTES.md for the full flow.

import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets-generated";

export const WIDGET_URIS = {
  ordersTable: "ui://sales/orders-table.html",
  salesChart: "ui://sales/sales-chart.html",
  orderForm: "ui://sales/order-form.html",
  taskStatus: "ui://sales/task-status.html",
  kpis: "ui://sales/kpi-cards.html",
  dataTable: "ui://sales/data-table.html",
  dashboard: "ui://sales/dashboard.html",
  plan: "ui://sales/plan.html",
} as const;

type WidgetKey = keyof typeof WIDGET_URIS;

const TITLES: Record<WidgetKey, string> = {
  ordersTable: "Orders table",
  salesChart: "Sales chart",
  orderForm: "Order form",
  taskStatus: "Report task",
  kpis: "Key numbers",
  dataTable: "Comparison table",
  dashboard: "Dashboard",
  plan: "Plan",
};

export function registerWidgetResources(server: McpServer): void {
  for (const key of Object.keys(WIDGET_URIS) as WidgetKey[]) {
    const uri = WIDGET_URIS[key];
    registerAppResource(server, TITLES[key], uri, {}, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[key] }],
    }));
  }
}
