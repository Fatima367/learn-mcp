// src/report-data.ts
//
// Reads one page of a period's orders. The period is a half-open date range
// (`from` included, `to` excluded), so one calendar year and an 18-month
// range both work. Runs inside the tenant router (forTenant), so row-level
// security limits every row to the company. Pages are keyset pages: each one
// starts after the last order ID of the page before, so a retried page reads
// exactly the same rows.

import type { Queryable } from "./sales-queries";
import { emptyPage, addTo, type PageTotals } from "./report-compute";

export const PAGE_SIZE = 500;

export async function readOrderPage(db: Queryable, from: string, to: string, afterId: string, limit: number = PAGE_SIZE): Promise<PageTotals> {
  const orders = await db.query(
    `select o.id::text as id, to_char(o.order_date, 'YYYY-MM') as month, c.name as customer
       from sales.orders o
       join sales.customers c on c.org_id = o.org_id and c.id = o.customer_id
      where o.order_date >= $1::date and o.order_date < $2::date and o.id > $3::bigint
      order by o.id
      limit $4`,
    [from, to, afterId, limit],
  );
  const page = emptyPage();
  if (orders.rows.length === 0) {
    page.done = true;
    return page;
  }
  const byId = new Map<string, { month: string; customer: string }>();
  for (const r of orders.rows) byId.set(String(r.id), { month: String(r.month), customer: String(r.customer) });

  const lines = await db.query(
    `select oi.order_id::text as order_id, p.name as product, oi.quantity,
            round(oi.quantity * oi.unit_price * 100)::bigint as cents
       from sales.order_items oi
       join sales.products p on p.org_id = oi.org_id and p.id = oi.product_id
      where oi.order_id = any($1::bigint[])`,
    [[...byId.keys()]],
  );

  // Every order counts once in its month and its customer. Each order is on exactly
  // one page, so these counts add up correctly across pages.
  for (const r of orders.rows) {
    const o = byId.get(String(r.id))!;
    page.orders += 1;
    addTo(page.byMonth, o.month, 1, 0, 0);
    addTo(page.byCustomer, o.customer, 1, 0, 0);
  }
  // An order counts once per product it contains (a product on two lines of one order still counts once).
  const countedProduct = new Set<string>();
  for (const l of lines.rows) {
    const o = byId.get(String(l.order_id));
    if (!o) continue;
    const units = Number(l.quantity);
    const cents = Number(l.cents);
    addTo(page.byMonth, o.month, 0, units, cents);
    addTo(page.byCustomer, o.customer, 0, units, cents);
    addTo(page.byProduct, String(l.product), 0, units, cents);
    const key = `${String(l.order_id)}|${String(l.product)}`;
    if (!countedProduct.has(key)) { countedProduct.add(key); addTo(page.byProduct, String(l.product), 1, 0, 0); }
  }
  page.lastOrderId = String(orders.rows[orders.rows.length - 1].id);
  page.done = orders.rows.length < limit;
  return page;
}
