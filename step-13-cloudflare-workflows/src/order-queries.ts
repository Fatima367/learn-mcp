// src/order-queries.ts
//
// SQL for list_orders (one page of orders, newest first) and get_sales_summary
// (totals grouped by month, product or customer). Pure functions: no database
// access here, so the input rules can be unit-tested without Neon.
//
// Rules this file enforces:
//   * Every query takes the company as $1 and filters every join on it.
//     Row-level security is the second guard, not the first.
//   * Filters are passed as parameters. Only fixed SQL fragments are ever
//     joined into a query string: the group-by choice is a lookup table, never
//     text from the model.
//   * Customer and product filters are case-insensitive "contains" matches.
//     The % and _ wildcards typed by the rep are escaped, so they match literally.
//   * Pages use keyset (cursor) pagination on (order_date, id), not OFFSET, so
//     a page stays stable when new orders arrive and large lists stay fast.
//   * The cursor is opaque to the model. It is base64url JSON, validated on
//     the way in, and it never carries a company or user ID.

import { NORM_FROM } from "./sales-queries";

export type OrderFilters = {
  fromDate: string | null;
  toDate: string | null;
  customer: string | null;
  product: string | null;
};

export type OrderCursor = { date: string; id: string };

export type GroupBy = "month" | "product" | "customer";

// True only for a real calendar date written as YYYY-MM-DD.
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Escape LIKE wildcards so a rep's "100%" matches the text literally.
export function containsPattern(text: string): string {
  const escaped = text.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

export function encodeCursor(cursor: OrderCursor): string {
  return Buffer.from(JSON.stringify({ d: cursor.date, i: cursor.id }), "utf8").toString("base64url");
}

// Returns null for anything that is not a cursor this server issued.
export function decodeCursor(raw: string): OrderCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { d?: unknown; i?: unknown };
    if (typeof parsed.d !== "string" || typeof parsed.i !== "string") return null;
    if (!isIsoDate(parsed.d) || !/^\d{1,18}$/.test(parsed.i)) return null;
    return { date: parsed.d, id: parsed.i };
  } catch {
    return null;
  }
}

// One page of orders. $1 company, $2 from, $3 to, $4 customer, $5 product,
// $6 cursor date, $7 cursor order id, $8 limit + 1 (the extra row tells us a
// next page exists). Items are rolled up, so the list stays small.
export const LIST_ORDERS_SQL = `
select o.id::text as id,
       o.order_number,
       o.order_date::text as order_date,
       c.name as customer,
       o.city_at_order as city,
       t.item_count,
       t.total::text as total
  from sales.orders o
  join sales.customers c on c.org_id = o.org_id and c.id = o.customer_id
  join lateral (
    select count(*)::int as item_count,
           coalesce(sum(oi.unit_price * oi.quantity), 0)::numeric(14,2) as total
      from sales.order_items oi
     where oi.org_id = o.org_id and oi.order_id = o.id
  ) t on true
 where o.org_id = $1
   and ($2::date is null or o.order_date >= $2::date)
   and ($3::date is null or o.order_date <= $3::date)
   and ($4::text is null or c.name ilike $4::text)
   and ($5::text is null or exists (
         select 1
           from sales.order_items oi2
           join sales.products p on p.org_id = oi2.org_id and p.id = oi2.product_id
          where oi2.org_id = o.org_id and oi2.order_id = o.id
            and p.name ilike $5::text))
   and ($6::date is null or (o.order_date, o.id) < ($6::date, $7::bigint))
 order by o.order_date desc, o.id desc
 limit $8::int`;

export function listOrdersParams(
  orgId: string,
  filters: OrderFilters,
  cursor: OrderCursor | null,
  limit: number,
): unknown[] {
  return [
    orgId,
    filters.fromDate,
    filters.toDate,
    filters.customer ? containsPattern(filters.customer) : null,
    filters.product ? containsPattern(filters.product) : null,
    cursor ? cursor.date : null,
    cursor ? cursor.id : null,
    limit + 1,
  ];
}

// Group-by choices. The key is fixed SQL; the model can only pick a name.
const GROUP_KEY: Record<GroupBy, string> = {
  month: `to_char(o.order_date, 'YYYY-MM')`,
  product: `p.name`,
  customer: `c.name`,
};

// Shared filters for the summary, appended to NORM_FROM (which ends in a where
// clause). $2 from, $3 to, $4 product, $5 customer.
const SUMMARY_FILTERS = `
   and ($2::date is null or o.order_date >= $2::date)
   and ($3::date is null or o.order_date <= $3::date)
   and ($4::text is null or p.name ilike $4::text)
   and ($5::text is null or c.name ilike $5::text)`;

export function summarySql(groupBy: GroupBy): string {
  return `
select ${GROUP_KEY[groupBy]} as key,
       count(distinct o.id)::int as orders,
       sum(oi.quantity)::int as units,
       sum(oi.unit_price * oi.quantity)::numeric(14,2)::text as revenue,
       count(*) over ()::int as group_count
  ${NORM_FROM}${SUMMARY_FILTERS}
 group by 1
 order by sum(oi.unit_price * oi.quantity) desc, 1
 limit $6::int`;
}

// Whole-company totals under the same filters, so the model can say what share
// the top rows are. Takes the first five parameters only.
export const SUMMARY_TOTALS_SQL = `
select count(distinct o.id)::int as orders,
       coalesce(sum(oi.quantity), 0)::int as units,
       coalesce(sum(oi.unit_price * oi.quantity), 0)::numeric(14,2)::text as revenue
  ${NORM_FROM}${SUMMARY_FILTERS}`;

export function summaryParams(orgId: string, filters: OrderFilters, limit: number | null): unknown[] {
  const base = [
    orgId,
    filters.fromDate,
    filters.toDate,
    filters.product ? containsPattern(filters.product) : null,
    filters.customer ? containsPattern(filters.customer) : null,
  ];
  return limit === null ? base : [...base, limit];
}
