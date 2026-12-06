// src/order-create.ts
//
// The create_order rules: strict input, the company's own customer and
// products, the current price copied onto each line, and one transaction for
// the order and its lines. Pure checks first, then database checks. Every
// problem found is reported at once, so the model can fix them in one retry.
//
// Nothing here trusts the model's numbers: prices come from products.list_price
// and the total is computed on the server. The company comes from the token.

import { z } from "zod";
import { isIsoDate } from "./order-queries";
import type { Queryable } from "./sales-queries";

export const CREATE_MIN_DATE = "2020-01-01"; // matches the orders.order_date CHECK
export const MAX_LINES = 20;
export const MAX_QUANTITY = 1000;

export const createOrderShape = {
  orderNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,40}$/, "Use 1 to 40 letters, digits or hyphens.")
    .describe("A new order number, unique within the company. Example: ORD-2026-0101."),
  customerEmail: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .optional()
    .describe("The customer's email. Give this or customerName, not both."),
  customerName: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("The customer's name, if it is unique in the company. Give this or customerEmail, not both."),
  orderDate: z
    .string()
    .optional()
    .describe("Order date, YYYY-MM-DD. Defaults to today. Never in the future."),
  items: z
    .array(
      z
        .object({
          productName: z.string().trim().min(1).max(100).describe("The product's exact name."),
          quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("Whole units, 1 to 1000."),
        })
        .strict(),
    )
    .min(1, "An order needs at least one item.")
    .max(MAX_LINES, `An order can have at most ${MAX_LINES} items.`)
    .describe("1 to 20 lines. Each product appears once; combine quantities."),
};

export const createOrderInput = z
  .object(createOrderShape)
  .strict()
  .superRefine((value, ctx) => {
    const hasEmail = value.customerEmail !== undefined;
    const hasName = value.customerName !== undefined;
    if (hasEmail === hasName) {
      ctx.addIssue({ code: "custom", path: ["customerEmail"], message: "Give exactly one of customerEmail or customerName." });
    }
    if (value.orderDate !== undefined && !isIsoDate(value.orderDate)) {
      ctx.addIssue({ code: "custom", path: ["orderDate"], message: "Use a real calendar date written as YYYY-MM-DD." });
    }
  });

export type CreateOrderInput = z.infer<typeof createOrderInput>;

export type OrderLineResult = { productName: string; quantity: number; unitPrice: string; lineTotal: string };
export type CreatedOrder = {
  id: string;
  orderNumber: string;
  orderDate: string;
  customer: string;
  city: string;
  lines: OrderLineResult[];
  total: string;
};

export type Issue = { field: string; problem: string; fix: string };

export type CreateResult = { ok: true; order: CreatedOrder } | { ok: false; issues: Issue[] };

// Price in cents from a numeric(10,2) string, without floating-point drift.
export function toCents(amount: string): number {
  const [whole, frac = ""] = amount.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

export function fromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

// Checks that need no database: the date window and duplicate product lines.
export function checkShape(input: CreateOrderInput, today: string): Issue[] {
  const issues: Issue[] = [];
  if (input.orderDate !== undefined) {
    if (input.orderDate < CREATE_MIN_DATE) {
      issues.push({ field: "orderDate", problem: `The date is before ${CREATE_MIN_DATE}.`, fix: "Use a date from 2020-01-01 to today." });
    }
    if (input.orderDate > today) {
      issues.push({ field: "orderDate", problem: "The date is in the future.", fix: `Use today (${today}) or an earlier date.` });
    }
  }
  const seen = new Map<string, number>();
  input.items.forEach((item, i) => {
    const key = item.productName.toLowerCase();
    if (seen.has(key)) {
      issues.push({
        field: `items[${i}].productName`,
        problem: `"${item.productName}" is already on line ${seen.get(key)! + 1}.`,
        fix: "Combine the quantities into one line.",
      });
    } else {
      seen.set(key, i);
    }
  });
  return issues;
}

// Looks up the customer and every product in this company, then inserts the
// order and its lines. The caller runs this inside one transaction, so a
// failure in any step leaves nothing behind.
export async function placeOrder(
  db: Queryable,
  orgId: string,
  input: CreateOrderInput,
  today: string,
): Promise<CreateResult> {
  const issues = checkShape(input, today);

  // Customer: by email if given, else by name. A name shared by two customers is refused.
  type Cust = { id: string; name: string; city: string };
  let customer: Cust | null = null;
  if (input.customerEmail !== undefined) {
    const r = await db.query(
      `select id::text as id, name, city from sales.customers where org_id = $1 and lower(email) = lower($2)`,
      [orgId, input.customerEmail],
    );
    if (r.rows.length === 1) customer = r.rows[0] as unknown as Cust;
    else issues.push({
      field: "customerEmail",
      problem: r.rows.length === 0 ? "No customer has this email." : "More than one customer has this email.",
      fix: "Check the email. New customers cannot be created with this tool.",
    });
  } else if (input.customerName !== undefined) {
    const r = await db.query(
      `select id::text as id, name, city from sales.customers where org_id = $1 and lower(name) = lower($2)`,
      [orgId, input.customerName],
    );
    if (r.rows.length === 1) customer = r.rows[0] as unknown as Cust;
    else issues.push({
      field: "customerName",
      problem: r.rows.length === 0 ? `No customer is named "${input.customerName}".` : `${r.rows.length} customers share the name "${input.customerName}".`,
      fix: r.rows.length === 0 ? "Check the spelling, or give customerEmail instead." : "Give customerEmail to pick the right customer.",
    });
  }

  // Products: each must exist, be unambiguous, and have a current price.
  const lines: { productId: string; productName: string; quantity: number; priceCents: number; unitPrice: string }[] = [];
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const r = await db.query(
      `select id::text as id, name, list_price::text as list_price from sales.products where org_id = $1 and lower(name) = lower($2)`,
      [orgId, item.productName],
    );
    const field = `items[${i}].productName`;
    if (r.rows.length === 0) {
      issues.push({ field, problem: `No product is named "${item.productName}".`, fix: "Use the product's exact name, for example from get_sales_summary grouped by product." });
    } else if (r.rows.length > 1) {
      issues.push({ field, problem: `More than one product is named "${item.productName}".`, fix: "Ask the owner to rename one of them." });
    } else {
      const row = r.rows[0] as { id: string; name: string; list_price: string | null };
      if (row.list_price === null) {
        issues.push({ field, problem: `"${row.name}" has no price yet.`, fix: "Choose another product, or ask the owner to set its price." });
      } else {
        lines.push({
          productId: row.id,
          productName: row.name,
          quantity: item.quantity,
          priceCents: toCents(row.list_price),
          unitPrice: row.list_price,
        });
      }
    }
  }

  if (issues.length > 0 || customer === null || lines.length !== input.items.length) {
    return { ok: false, issues };
  }

  const orderDate = input.orderDate ?? today;
  const inserted = await db.query(
    `insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
     values ($1, $2, $3::bigint, $4::date, $5)
     returning id::text as id`,
    [orgId, input.orderNumber, customer.id, orderDate, customer.city],
  );
  const orderId = String((inserted.rows[0] as { id: string }).id);

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    await db.query(
      `insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2::bigint, $3, $4::bigint, $5, $6::numeric)`,
      [orgId, orderId, n + 1, line.productId, line.quantity, line.unitPrice],
    );
  }

  let totalCents = 0;
  const outLines: OrderLineResult[] = lines.map((line) => {
    const lineCents = line.priceCents * line.quantity;
    totalCents += lineCents;
    return { productName: line.productName, quantity: line.quantity, unitPrice: line.unitPrice, lineTotal: fromCents(lineCents) };
  });

  return {
    ok: true,
    order: {
      id: orderId,
      orderNumber: input.orderNumber,
      orderDate,
      customer: customer.name,
      city: customer.city,
      lines: outLines,
      total: fromCents(totalCents),
    },
  };
}
