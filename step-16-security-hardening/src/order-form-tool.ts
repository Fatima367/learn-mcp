// src/order-form-tool.ts
//
// show_order_form opens the OrderForm widget. It returns the company's customers
// and products so the form can offer them in dropdowns, plus today's date. The
// form itself does the writing: on submit it calls create_order through the
// host (see widgets/order-form/main.tsx). This tool only reads.

import { z } from "zod";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { runQuery } from "./sales-tools";
import { WIDGET_URIS } from "./widgets";
import type { TenantContext } from "./tenant";

const LIST_LIMIT = 200; // keeps the payload far below the host's size cap

const formOutput = z.object({
  today: z.string(),
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(z.object({ name: z.string(), listPrice: z.string().nullable() })),
});

export function registerOrderFormTool(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string } },
  tenant: TenantContext,
): void {
  registerAppTool(
    server,
    "show_order_form",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
      description:
        "Open an interactive order form in the chat, filled with this company's customers and products. Use this when the user wants to create or enter a new order but has not given every detail (customer, items, quantities) in their message. The form calls create_order when the user submits it. If the message already has every detail, call create_order directly instead. This tool only opens the form and does not save anything.",
      inputSchema: z.object({}),
      outputSchema: formOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await runQuery(env, tenant, async (db) => {
        const customers = await db.query(
          `select name, email, city from sales.customers order by name limit ${LIST_LIMIT}`,
        );
        const products = await db.query(
          `select name, list_price from sales.products order by name limit ${LIST_LIMIT}`,
        );
        return {
          customers: customers.rows.map((r) => ({ name: String(r.name), email: String(r.email), city: String(r.city) })),
          products: products.rows.map((r) => ({
            name: String(r.name),
            listPrice: r.list_price === null || r.list_price === undefined ? null : String(r.list_price),
          })),
        };
      });
      if (!result.ok) {
        return { content: [{ type: "text" as const, text: result.message }], isError: true };
      }
      const value = { today: new Date().toISOString().slice(0, 10), ...result.value };
      return {
        content: [
          {
            type: "text" as const,
            text: `Order form opened with ${value.customers.length} customers and ${value.products.length} products.`,
          },
        ],
        structuredContent: value,
      };
    },
  );
}
