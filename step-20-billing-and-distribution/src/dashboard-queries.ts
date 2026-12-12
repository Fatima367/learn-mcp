// src/dashboard-queries.ts
//
// The fixed SQL for the dashboard tools. Every query takes the company ID as $1 and
// filters on it, so a company can only read its own rows. None of these read the
// flat demo table (staging.flat_sales), because that table has no company column.
// The model never supplies SQL: each function here is called by a tool with values
// it validated (dates from dashboard-logic.ts, a limit, a group name).

import type { Queryable } from "./sales-queries";
import type { DateRange } from "./dashboard-logic";

// Items joined to their orders, filtered on the company and the date range.
// `extraJoin` may refer to o (the order), so it is placed after the orders join.
function itemsInRange(extraJoin = ""): string {
  return `
  from sales.order_items oi
  join sales.orders o on o.org_id = oi.org_id and o.id = oi.order_id
  ${extraJoin}
  where oi.org_id = $1 and o.order_date >= $2::date and o.order_date < $3::date`;
}
const ITEMS_IN_RANGE = itemsInRange();

export type KpiRow = { revenue: string; orders: number; units: number };

/** Revenue, order count and units for one range. */
export async function kpisFor(db: Queryable, orgId: string, range: DateRange): Promise<KpiRow> {
  const r = await db.query(
    `select coalesce(sum(oi.unit_price * oi.quantity), 0)::numeric(14,2) as revenue,
            count(distinct o.order_number)::int as orders,
            coalesce(sum(oi.quantity), 0)::int as units
     ${ITEMS_IN_RANGE}`,
    [orgId, range.from, range.to],
  );
  const row = r.rows[0] ?? { revenue: "0", orders: 0, units: 0 };
  return { revenue: String(row.revenue), orders: Number(row.orders), units: Number(row.units) };
}

/** Revenue per calendar month in the range, oldest first. */
export async function monthlyRevenue(db: Queryable, orgId: string, range: DateRange): Promise<{ month: string; revenue: number }[]> {
  const r = await db.query(
    `select to_char(o.order_date, 'YYYY-MM') as month,
            sum(oi.unit_price * oi.quantity)::numeric(14,2) as revenue
     ${ITEMS_IN_RANGE}
     group by 1 order by 1`,
    [orgId, range.from, range.to],
  );
  return r.rows.map((row) => ({ month: String(row.month), revenue: Number(row.revenue) }));
}

export type GroupBy = "product" | "customer";

/** Revenue per product or per customer in the range, highest first, capped at `limit`. */
export async function topGroups(
  db: Queryable,
  orgId: string,
  range: DateRange,
  by: GroupBy,
  limit: number,
): Promise<{ key: string; revenue: string; orders: number }[]> {
  // The grouping expression comes from this fixed map, never from the caller.
  const keyExpr = by === "product" ? "p.name" : "c.email";
  const joins =
    by === "product"
      ? "join sales.products p on p.org_id = oi.org_id and p.id = oi.product_id"
      : "join sales.customers c on c.org_id = o.org_id and c.id = o.customer_id";
  const r = await db.query(
    `select ${keyExpr} as key,
            sum(oi.unit_price * oi.quantity)::numeric(14,2) as revenue,
            count(distinct o.order_number)::int as orders
     ${itemsInRange(joins)}
     group by 1 order by 2 desc, 1 limit $4`,
    [orgId, range.from, range.to, limit],
  );
  return r.rows.map((row) => ({ key: String(row.key), revenue: String(row.revenue), orders: Number(row.orders) }));
}

export type ImportRow = { id: string; status: string; totalRows: number; createdAt: string };

/** The most recent bulk imports for the company. */
export async function recentImports(db: Queryable, orgId: string, limit: number): Promise<ImportRow[]> {
  const r = await db.query(
    `select id::text as id, status, total_rows::int as total_rows, created_at
     from sales.order_imports where org_id = $1
     order by created_at desc limit $2`,
    [orgId, limit],
  );
  return r.rows.map((row) => ({
    id: String(row.id),
    status: String(row.status),
    totalRows: Number(row.total_rows),
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  }));
}
