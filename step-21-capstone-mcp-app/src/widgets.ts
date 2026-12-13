// src/widgets.ts: serves the four Stockroom screens as MCP resources (ui:// scheme).
// The HTML is built ahead of time by scripts/build-widgets.mjs into widgets-generated.ts,
// so the Worker never reads files at runtime. A tool points at a screen through
// _meta.ui.resourceUri; the host shows it in a sandboxed iframe with the tool's result.

import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets-generated";

export const WIDGET_URIS = {
  stockTable: "ui://stockroom/stock-table.html",
  reorderForm: "ui://stockroom/reorder-form.html",
  poCard: "ui://stockroom/po-card.html",
  kpiDashboard: "ui://stockroom/kpi-dashboard.html",
  plan: "ui://stockroom/plan.html",
} as const;

type WidgetKey = keyof typeof WIDGET_URIS;

const TITLES: Record<WidgetKey, string> = {
  stockTable: "Stock table",
  reorderForm: "Reorder form",
  poCard: "Purchase order",
  kpiDashboard: "Stock key numbers",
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
