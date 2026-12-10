// src/order-tools.ts
//
// Two read-only tools for the company's orders:
//   list_orders        one page of orders, filtered by date, customer and
//                      product, newest first, with a cursor for the next page
//   get_sales_summary  revenue, units and order counts grouped by month,
//                      product or customer, with whole-company totals
//
// Both use the company from the verified token (TenantContext) and run
// through forTenant, which opens a transaction and sets the company for it.
// Responses are capped and summarized so a large company cannot overflow the
// model's context: a page is at most 25 orders, a summary at most 50 groups.

import { z } from "zod";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_URIS } from "./widgets";
import { writeLimitRefusal } from "./rate-limit";
import { emitOrderEvents } from "./events-store";
import { enqueueEvents } from "./events-publisher";
import type { McpServer } from "@modelcontextprotocol/server";
import { runQuery, scopeErrorText } from "./sales-tools";
import { forTenant, scopeFor, dbErrorFields } from "./db";
import { requireConfirmation, confirmationShape, confirmationOutputShape } from "./confirm";
import { untrusted } from "./untrusted";
import { createOrderInput, createOrderShape, placeOrder, type CreateOrderInput, type Issue } from "./order-create";
import {
  LIST_ORDERS_SQL,
  SUMMARY_TOTALS_SQL,
  decodeCursor,
  encodeCursor,
  isIsoDate,
  listOrdersParams,
  summaryParams,
  summarySql,
  type GroupBy,
  type OrderFilters,
} from "./order-queries";
import type { TenantContext } from "./tenant";

const LIST_PAGE_MAX = 25;
const SUMMARY_GROUPS_MAX = 50;

const dateField = z
  .string()
  .refine(isIsoDate, "Use a real calendar date written as YYYY-MM-DD.");

const nameField = (what: string) =>
  z.string().trim().min(1).max(100).describe(`Only ${what} whose name contains this text (case-insensitive).`);

// Date range must run forwards. Checked in the handler, shared by both tools.
function checkRange(fromDate?: string, toDate?: string): string | null {
  if (fromDate && toDate && fromDate > toDate) return "fromDate is after toDate. Swap them or widen the range.";
  return null;
}

// A refusal the model can act on: plain text listing every problem, with a fix for each.
function refusal(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true, structuredContent: undefined as never };
}

function refusalWithIssues(issues: Issue[]) {
  const lines = issues.map((i) => `- ${i.field}: ${i.problem} ${i.fix}`);
  return refusal(`Nothing was saved. Fix these ${issues.length} problem(s) and call create_order again:\n${lines.join("\n")}`);
}

function zodIssues(issues: { path: PropertyKey[]; message: string }[]): Issue[] {
  return issues.map((i) => ({
    field: i.path.length ? i.path.map(String).join(".") : "input",
    problem: i.message,
    fix: "Correct this field.",
  }));
}

const createOutput = z.object({
  id: z.string().optional(),
  orderNumber: z.string().optional(),
  orderDate: z.string().optional(),
  customer: z.string().optional(),
  city: z.string().optional(),
  lines: z
    .array(z.object({ productName: z.string(), quantity: z.number(), unitPrice: z.string(), lineTotal: z.string() }))
    .optional(),
  total: z.string().optional(),
  ...confirmationOutputShape,
});

const orderRowOutput = z.object({
  id: z.string(),
  orderNumber: z.string(),
  orderDate: z.string(),
  customer: z.string(),
  city: z.string(),
  itemCount: z.number(),
  total: z.string(),
});

const listOutput = z.object({
  orders: z.array(orderRowOutput),
  nextCursor: z.string().nullable(),
});

const summaryOutput = z.object({
  groupBy: z.enum(["month", "product", "customer"]),
  totals: z.object({ orders: z.number(), units: z.number(), revenue: z.string() }),
  groups: z.array(z.object({ key: z.string(), orders: z.number(), units: z.number(), revenue: z.string() })),
  groupCount: z.number(),
  truncated: z.boolean(),
});

// Shared by create_order and submit_draft, so both save orders the same way.
export async function runCreateOrder(
  env: { HYPERDRIVE?: { connectionString: string } },
  tenant: TenantContext,
  input: any, // the handler re-checks the shape with createOrderInput.safeParse
) {
  // The router picks this company's database; the tool never sees which.
  const routed = scopeFor(env, tenant);
  if (!routed.ok) {
    return refusal(scopeErrorText(routed.reason));
  }
  const today = new Date().toISOString().slice(0, 10);
  try {
    const result = await forTenant(routed.scope, async (db) => {
      // Shape checks are rerun here so the handler never trusts its own input.
      const parsed = createOrderInput.safeParse(input);
      if (!parsed.success) return { ok: false as const, issues: zodIssues(parsed.error.issues) };
      const placed = await placeOrder(db, tenant.orgId, parsed.data as CreateOrderInput, today);
      if (!placed.ok) return placed;
      // Same transaction as the order: the event exists if and only if the order does.
      const eventIds = await emitOrderEvents(db, tenant.orgId, placed.order);
      return { ...placed, eventIds };
    });
    if (!result.ok) return refusalWithIssues(result.issues);
    // After the commit only: a rolled-back order never reaches the queue.
    await enqueueEvents(env as never, { orgId: tenant.orgId, tier: tenant.tier, databaseBinding: tenant.databaseBinding ?? null }, result.eventIds);
    const o = result.order;
    const lineText = o.lines.map((l) => `- ${l.productName} × ${l.quantity} @ ${l.unitPrice} = ${l.lineTotal}`).join("\n");
    return {
      content: [
        {
          type: "text" as const,
          text: `Created order ${o.orderNumber} for ${o.customer} (${o.city}) on ${o.orderDate}. Total ${o.total}.\n${lineText}`,
        },
      ],
      structuredContent: o,
    };
  } catch (err) {
    if (dbErrorFields(err).code === "23505") {
      return refusal(`The order number "${input.orderNumber}" is already used in this company. Choose a different orderNumber and call again. Nothing was saved.`);
    }
    console.error(JSON.stringify({ event: "create_order_error", ...dbErrorFields(err) }));
    return refusal("The sales database could not be reached right now. Nothing was saved. Try again in a moment.");
  }
}

export function registerOrderTools(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string }; REQUEST_STATE_SECRET?: string },
  tenant: TenantContext,
): void {
  // --- list_orders ---
  registerAppTool(
    server,
    "list_orders",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
      description:
        "List this company's orders, newest first, one page at a time, and show them as an interactive table in the chat when the host supports it. Use this when the user asks to see, list, browse or find orders, for example: show me last week's orders, or orders for a customer. Filter by a date range (fromDate and toDate, YYYY-MM-DD), by customer name, or by product name. Each page has up to 25 orders. If nextCursor is returned, the table has a Load more button; when you answer in text, call again with that cursor and the same filters. For totals, averages or trends use get_sales_summary instead, which draws a chart. Rules: fromDate and toDate are YYYY-MM-DD; limit is 1 to 25 orders per page; amounts are in the currency the company stores, and are never converted.",
      /*OLD_LIST_DESCRIPTION*/
      inputSchema: {
        fromDate: dateField.optional().describe("First order date to include, YYYY-MM-DD."),
        toDate: dateField.optional().describe("Last order date to include, YYYY-MM-DD."),
        customer: nameField("customers").optional(),
        product: nameField("orders containing a product").optional(),
        cursor: z.string().max(300).optional().describe("nextCursor from the previous page. Leave empty for the first page."),
        limit: z.number().int().min(1).max(LIST_PAGE_MAX).optional().default(10).describe("Orders per page, 1 to 25. Defaults to 10."),
      },
      outputSchema: listOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ fromDate, toDate, customer, product, cursor, limit }) => {
      const rangeError = checkRange(fromDate, toDate);
      if (rangeError) return { content: [{ type: "text" as const, text: rangeError }], isError: true, structuredContent: { orders: [], nextCursor: null } };

      let decoded = null;
      if (cursor) {
        decoded = decodeCursor(cursor);
        if (!decoded) {
          return {
            content: [{ type: "text" as const, text: "That cursor is not valid. Start again without a cursor." }],
            isError: true,
            structuredContent: { orders: [], nextCursor: null },
          };
        }
      }

      const filters: OrderFilters = {
        fromDate: fromDate ?? null,
        toDate: toDate ?? null,
        customer: customer ?? null,
        product: product ?? null,
      };

      const result = await runQuery(env, tenant, async (db) => {
        const r = await db.query(LIST_ORDERS_SQL, listOrdersParams(tenant.orgId, filters, decoded, limit));
        return r.rows;
      });
      if (!result.ok) {
        return { content: [{ type: "text" as const, text: result.message }], isError: true, structuredContent: { orders: [], nextCursor: null } };
      }

      const rows = result.value;
      const page = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? encodeCursor({ date: String(last.order_date), id: String(last.id) }) : null;

      const orders = page.map((r) => ({
        id: String(r.id),
        orderNumber: String(r.order_number),
        orderDate: String(r.order_date),
        customer: String(r.customer),
        city: String(r.city),
        itemCount: Number(r.item_count),
        total: String(r.total),
      }));

      const lines = orders.map(
        (o) => `- ${o.orderNumber} · ${o.orderDate} · ${o.customer} (${o.city}) · ${o.itemCount} items · total ${o.total}`,
      );
      const body =
        orders.length === 0
          ? "No orders match these filters."
          : `${orders.length} order(s):\n${lines.join("\n")}` +
            (nextCursor ? `\n(More orders exist. Call again with cursor "${nextCursor}".)` : "\n(End of list.)");

      return {
        content: [{ type: "text" as const, text: untrusted("orders from the company's database", body) }],
        structuredContent: { orders, nextCursor },
      };
    },
  );

  // --- get_sales_summary ---
  registerAppTool(
    server,
    "get_sales_summary",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
      description:
        "Summarise this company's sales: revenue, units and order counts, grouped by month, product or customer, with whole-company totals, and draw a bar chart in the chat when the host supports it. Use this for questions about totals, rankings or trends, for example: how much did we sell each month this year, which product sells most, or who are our best customers. Use list_orders to look at individual orders instead. Rules: fromDate and toDate are YYYY-MM-DD; limit is 1 to 50 groups; amounts are in the currency the company stores, and are never converted. For a full monthly review, follow the monthly-sales-review skill.",
      inputSchema: {
        groupBy: z.enum(["month", "product", "customer"]).describe("How to group the sales: month (YYYY-MM), product name, or customer name."),
        fromDate: dateField.optional().describe("First order date to include, YYYY-MM-DD."),
        toDate: dateField.optional().describe("Last order date to include, YYYY-MM-DD."),
        product: nameField("sales of a product").optional(),
        customer: nameField("sales to a customer").optional(),
        limit: z.number().int().min(1).max(SUMMARY_GROUPS_MAX).optional().default(12).describe("Groups to return, 1 to 50. Defaults to 12."),
      },
      outputSchema: summaryOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ groupBy, fromDate, toDate, product, customer, limit }) => {
      const rangeError = checkRange(fromDate, toDate);
      if (rangeError) return { content: [{ type: "text" as const, text: rangeError }], isError: true, structuredContent: undefined as never };

      const filters: OrderFilters = {
        fromDate: fromDate ?? null,
        toDate: toDate ?? null,
        customer: customer ?? null,
        product: product ?? null,
      };
      const group: GroupBy = groupBy;

      const result = await runQuery(env, tenant, async (db) => {
        const groups = await db.query(summarySql(group), summaryParams(tenant.orgId, filters, limit));
        const totals = await db.query(SUMMARY_TOTALS_SQL, summaryParams(tenant.orgId, filters, null));
        return { groups: groups.rows, totals: totals.rows[0] };
      });
      if (!result.ok) {
        return { content: [{ type: "text" as const, text: result.message }], isError: true, structuredContent: undefined as never };
      }

      const { groups: groupRows, totals: totalRow } = result.value;
      const groups = groupRows.map((r) => ({
        key: String(r.key),
        orders: Number(r.orders),
        units: Number(r.units),
        revenue: String(r.revenue),
      }));
      const groupCount = groupRows.length > 0 ? Number(groupRows[0].group_count) : 0;
      const totals = {
        orders: Number(totalRow?.orders ?? 0),
        units: Number(totalRow?.units ?? 0),
        revenue: String(totalRow?.revenue ?? "0.00"),
      };
      const truncated = groupCount > groups.length;

      const header = `Sales by ${group}: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue} in total.`;
      const lines = groups.map((g) => `- ${g.key}: ${g.orders} orders, ${g.units} units, revenue ${g.revenue}`);
      const note = truncated
        ? `\n(${groupCount} groups in total; showing the top ${groups.length}. Narrow with fromDate, toDate, product or customer.)`
        : "";
      const text = groups.length === 0 ? `${header}\nNo sales match these filters.` : `${header}\n${lines.join("\n")}${note}`;

      return {
        content: [{ type: "text" as const, text: untrusted("sales summary from the company's database", text) }],
        structuredContent: { groupBy: group, totals, groups, groupCount, truncated },
      };
    },
  );

  // --- create_order (write, one transaction, strict input) ---
  server.registerTool(
    "create_order",
    {
      description:
        "Record one new order for this company. Give a unique orderNumber, the customer (customerEmail, or customerName when the name is unique), an optional orderDate (YYYY-MM-DD, default today, never in the future), and 1 to 20 items, each with an exact productName and a whole quantity. Prices are copied from each product's current price, and the total is computed for you. The order and its lines are saved together or not at all. This tool cannot create customers or products, change prices, or edit or delete orders. If it refuses, the message lists each problem and how to fix it; correct the input and call again. Because a saved order cannot be edited or deleted, the first call asks for confirmation: it returns the exact order it would create, and a second call with the same arguments and confirmation set to the orderNumber saves it. If the user would rather fill in the details in a form, use show_order_form instead.",
      inputSchema: { ...createOrderShape, ...confirmationShape },
      outputSchema: createOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      // Irreversible in practice: this server has no edit or delete for orders.
      // The typed word is the order number, so confirming one order cannot be
      // replayed to create another.
      const gate = await requireConfirmation({
        env: env,
        tenant,
        tool: "create_order",
        args: input,
        word: String(input.orderNumber),
        action:
          `This saves order ${String(input.orderNumber)} for ${String(input.customerEmail ?? input.customerName)} ` +
          `with ${Array.isArray(input.items) ? input.items.length : 0} line(s). A saved order cannot be edited or deleted.`,
        typed: input.confirmation,
        state: input.confirmationState,
        ctx,
      });
      if (gate) return gate;
      return runCreateOrder(env, tenant, input);
    },
  );
}
