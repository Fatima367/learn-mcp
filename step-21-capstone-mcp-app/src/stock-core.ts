// src/stock-core.ts
//
// The Stockroom business rules, as plain functions over a database client.
// Every function takes the company ID (orgId) and passes it into its writes; row-level
// security (src/db.ts sets app.tenant_id) decides what the query can see. A row that
// belongs to another company looks "not found", never "forbidden", so the caller
// learns nothing about it.
//
// These functions are called by the tools (src/stock-tools.ts) through forTenant, and by
// the SQL tests in db/tests, which run the same code in PGlite as an ordinary role.

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** A refusal the person can read. Its text never contains SQL or another company's data. */
export class DomainError extends Error {}

export type Money = string; // numeric values come back from Postgres as strings

const PRODUCT_SELECT = `
  select p.id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty,
         coalesce(s.on_hand, 0)::int as on_hand,
         (coalesce(s.on_hand, 0) <= p.reorder_point) as low,
         sup.name as supplier
  from products p
  left join stock_on_hand s on s.product_id = p.id and s.org_id = p.org_id
  left join suppliers sup on sup.id = p.supplier_id and sup.org_id = p.org_id`;

export type ProductRow = {
  id: string; sku: string; name: string; unit: string; unitCost: Money;
  reorderPoint: number; reorderQty: number; onHand: number; low: boolean; supplier: string | null;
};

function productOut(r: any): ProductRow {
  return {
    id: String(r.id), sku: r.sku, name: r.name, unit: r.unit, unitCost: String(r.unit_cost),
    reorderPoint: Number(r.reorder_point), reorderQty: Number(r.reorder_qty),
    onHand: Number(r.on_hand), low: Boolean(r.low), supplier: r.supplier ?? null,
  };
}

export async function listProducts(
  db: Queryable,
  opts: { lowOnly?: boolean; search?: string; limit?: number } = {},
): Promise<ProductRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const search = opts.search?.trim() ? `%${opts.search.trim()}%` : null;
  const r = await db.query(
    `${PRODUCT_SELECT}
     where ($1::boolean is false or coalesce(s.on_hand, 0) <= p.reorder_point)
       and ($2::text is null or p.sku ilike $2 or p.name ilike $2)
     order by p.sku
     limit $3`,
    [Boolean(opts.lowOnly), search, limit],
  );
  return r.rows.map(productOut);
}

export async function getProduct(db: Queryable, id: string): Promise<ProductRow | null> {
  const r = await db.query(`${PRODUCT_SELECT} where p.id = $1`, [id]);
  return r.rows[0] ? productOut(r.rows[0]) : null;
}

export async function createProduct(
  db: Queryable,
  orgId: string,
  input: { sku: string; name: string; unit?: string; unitCost?: number; supplierId?: string | null; reorderPoint?: number; reorderQty?: number },
): Promise<string> {
  if (input.supplierId) {
    const s = await db.query("select 1 from suppliers where id = $1", [input.supplierId]);
    if (s.rows.length === 0) throw new DomainError("That supplier was not found in this company.");
  }
  try {
    const r = await db.query(
      `insert into products (org_id, sku, name, unit, unit_cost, supplier_id, reorder_point, reorder_qty)
       values ($1, $2, $3, coalesce($4, 'each'), coalesce($5, 0), $6, coalesce($7, 0), coalesce($8, 0))
       returning id`,
      [orgId, input.sku.trim(), input.name.trim(), input.unit ?? null, input.unitCost ?? null,
       input.supplierId ?? null, input.reorderPoint ?? null, input.reorderQty ?? null],
    );
    return String(r.rows[0].id);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new DomainError("A product with that SKU already exists in this company.");
    throw err;
  }
}

export async function updateReorderRule(
  db: Queryable,
  productId: string,
  reorderPoint: number,
  reorderQty: number,
): Promise<ProductRow> {
  const r = await db.query(
    "update products set reorder_point = $2, reorder_qty = $3 where id = $1 returning id",
    [productId, reorderPoint, reorderQty],
  );
  if (r.rows.length === 0) throw new DomainError("That product was not found in this company.");
  const updated = await getProduct(db, productId);
  return updated!;
}

export async function listSuppliers(db: Queryable, search?: string): Promise<{ id: string; name: string; leadTimeDays: number }[]> {
  const q = search?.trim() ? `%${search.trim()}%` : null;
  const r = await db.query(
    "select id, name, lead_time_days from suppliers where ($1::text is null or name ilike $1) order by name limit 100",
    [q],
  );
  return r.rows.map((x) => ({ id: String(x.id), name: x.name, leadTimeDays: Number(x.lead_time_days) }));
}

export async function getSupplier(db: Queryable, id: string) {
  const r = await db.query("select id, name, email, lead_time_days, terms from suppliers where id = $1", [id]);
  const s = r.rows[0];
  if (!s) return null;
  return { id: String(s.id), name: s.name, email: s.email ?? null, leadTimeDays: Number(s.lead_time_days), terms: s.terms as string };
}

export async function recordMovement(
  db: Queryable,
  orgId: string,
  input: { productId: string; locationName: string; qtyChange: number; reason: "receipt" | "sale" | "adjustment" | "transfer" | "count"; idempotencyKey: string },
  actorId: string,
): Promise<{ status: "recorded" | "already_recorded"; onHand: number }> {
  const product = await getProduct(db, input.productId);
  if (!product) throw new DomainError("That product was not found in this company.");
  const loc = await db.query("select id from locations where name = $1", [input.locationName]);
  if (loc.rows.length === 0) throw new DomainError(`There is no location called "${input.locationName}" in this company.`);
  if (input.qtyChange === 0) throw new DomainError("A stock movement must change the quantity.");
  if (product.onHand + input.qtyChange < 0) {
    throw new DomainError(`This would take ${product.sku} below zero (on hand ${product.onHand}). Record the correct quantity.`);
  }
  const ins = await db.query(
    `insert into stock_movements (org_id, product_id, location_id, qty_change, reason, idempotency_key, actor_id)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (org_id, idempotency_key) do nothing
     returning id`,
    [orgId, input.productId, loc.rows[0].id, input.qtyChange, input.reason, input.idempotencyKey, actorId],
  );
  const after = await getProduct(db, input.productId);
  return { status: ins.rows.length ? "recorded" : "already_recorded", onHand: after!.onHand };
}

export async function getStockKpis(db: Queryable) {
  const r = await db.query(`
    select
      (select count(*)::int from products) as product_count,
      (select coalesce(sum(s.on_hand * p.unit_cost), 0)::numeric(14,2)
         from stock_on_hand s join products p on p.id = s.product_id and p.org_id = s.org_id) as stock_value,
      (select count(*)::int from (
         select p.id from products p left join stock_on_hand s on s.product_id = p.id and s.org_id = p.org_id
         where coalesce(s.on_hand, 0) <= p.reorder_point) x) as low_stock_count,
      (select count(*)::int from purchase_orders where status in ('draft','submitted','approved')) as open_orders,
      (select count(*)::int from purchase_orders where status = 'submitted') as awaiting_approval,
      (select coalesce(sum(l.qty * l.unit_cost), 0)::numeric(14,2)
         from purchase_order_lines l join purchase_orders o on o.id = l.po_id and o.org_id = l.org_id
         where o.status in ('draft','submitted','approved')) as open_order_value`);
  const k = r.rows[0];
  return {
    productCount: Number(k.product_count),
    stockValue: String(k.stock_value),
    lowStockCount: Number(k.low_stock_count),
    openOrders: Number(k.open_orders),
    awaitingApproval: Number(k.awaiting_approval),
    openOrderValue: String(k.open_order_value),
  };
}

// ---------------------------------------------------------------- purchase orders

export async function createPurchaseOrder(db: Queryable, orgId: string, supplierId: string, actorId: string): Promise<string> {
  const s = await db.query("select 1 from suppliers where id = $1", [supplierId]);
  if (s.rows.length === 0) throw new DomainError("That supplier was not found in this company.");
  const r = await db.query(
    "insert into purchase_orders (org_id, supplier_id, created_by) values ($1, $2, $3) returning id",
    [orgId, supplierId, actorId],
  );
  return String(r.rows[0].id);
}

async function poStatus(db: Queryable, poId: string): Promise<string> {
  const r = await db.query("select status from purchase_orders where id = $1", [poId]);
  if (r.rows.length === 0) throw new DomainError("That purchase order was not found in this company.");
  return r.rows[0].status as string;
}

export async function addPurchaseOrderLine(
  db: Queryable,
  orgId: string,
  poId: string,
  input: { productId: string; qty: number; unitCost?: number },
): Promise<void> {
  const status = await poStatus(db, poId);
  if (status !== "draft") throw new DomainError(`Lines can only change on a draft order. This order is ${status}.`);
  const product = await getProduct(db, input.productId);
  if (!product) throw new DomainError("That product was not found in this company.");
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw new DomainError("The quantity must be a whole number above zero.");
  await db.query(
    `insert into purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
     values ($1, $2, $3, $4, coalesce($5::numeric, $6::numeric))
     on conflict (org_id, po_id, product_id) do update set qty = excluded.qty, unit_cost = excluded.unit_cost`,
    [orgId, poId, input.productId, input.qty, input.unitCost ?? null, product.unitCost],
  );
}

export type PurchaseOrderRow = {
  id: string; status: string; supplier: string; createdBy: string; approvedBy: string | null;
  total: string; lines: { sku: string; name: string; qty: number; unitCost: string; lineTotal: string }[];
};

export async function getPurchaseOrder(db: Queryable, id: string): Promise<PurchaseOrderRow | null> {
  const h = await db.query(
    `select o.id, o.status, s.name as supplier, o.created_by, o.approved_by
     from purchase_orders o join suppliers s on s.id = o.supplier_id and s.org_id = o.org_id
     where o.id = $1`,
    [id],
  );
  if (h.rows.length === 0) return null;
  const lines = await db.query(
    `select p.sku, p.name, l.qty, l.unit_cost, (l.qty * l.unit_cost)::numeric(14,2) as line_total
     from purchase_order_lines l join products p on p.id = l.product_id and p.org_id = l.org_id
     where l.po_id = $1 order by p.sku`,
    [id],
  );
  const total = lines.rows.reduce((sum, l) => sum + Number(l.line_total), 0);
  return {
    id: String(h.rows[0].id),
    status: h.rows[0].status,
    supplier: h.rows[0].supplier,
    createdBy: h.rows[0].created_by,
    approvedBy: h.rows[0].approved_by ?? null,
    total: total.toFixed(2),
    lines: lines.rows.map((l) => ({
      sku: l.sku, name: l.name, qty: Number(l.qty), unitCost: String(l.unit_cost), lineTotal: String(l.line_total),
    })),
  };
}

export async function listPurchaseOrders(db: Queryable, status?: string) {
  const r = await db.query(
    `select o.id, o.status, s.name as supplier, o.created_at
     from purchase_orders o join suppliers s on s.id = o.supplier_id and s.org_id = o.org_id
     where ($1::text is null or o.status = $1)
     order by o.created_at desc limit 100`,
    [status ?? null],
  );
  return r.rows.map((x) => ({ id: String(x.id), status: x.status, supplier: x.supplier, createdAt: new Date(x.created_at).toISOString() }));
}

export async function submitPurchaseOrder(db: Queryable, id: string): Promise<void> {
  const status = await poStatus(db, id);
  if (status !== "draft") throw new DomainError(`Only a draft can be submitted. This order is ${status}.`);
  const lines = await db.query("select count(*)::int as n from purchase_order_lines where po_id = $1", [id]);
  if (lines.rows[0].n === 0) throw new DomainError("Add at least one line before submitting.");
  await db.query("update purchase_orders set status = 'submitted' where id = $1", [id]);
}

export async function approvePurchaseOrder(db: Queryable, id: string, approverId: string): Promise<void> {
  const r = await db.query("select status, created_by from purchase_orders where id = $1", [id]);
  if (r.rows.length === 0) throw new DomainError("That purchase order was not found in this company.");
  if (r.rows[0].status !== "submitted") throw new DomainError(`Only a submitted order can be approved. This order is ${r.rows[0].status}.`);
  if (r.rows[0].created_by === approverId) {
    throw new DomainError("The person who created an order cannot approve it. Ask another manager.");
  }
  await db.query(
    "update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, approverId],
  );
}

export async function cancelPurchaseOrder(db: Queryable, id: string): Promise<void> {
  const status = await poStatus(db, id);
  if (!["draft", "submitted", "approved"].includes(status)) {
    throw new DomainError(`This order is ${status} and cannot be cancelled.`);
  }
  await db.query("update purchase_orders set status = 'cancelled' where id = $1", [id]);
}

// ---------------------------------------------------------------- weekly review

/** The low-stock lines the weekly review proposes, from the company's own reorder rules. */
export async function lowStockProposals(db: Queryable) {
  const low = await listProducts(db, { lowOnly: true, limit: 200 });
  return low.map((p) => {
    const need = p.reorderQty > 0 ? p.reorderQty : Math.max(p.reorderPoint - p.onHand, 0);
    return { sku: p.sku, name: p.name, onHand: p.onHand, reorderPoint: p.reorderPoint, proposedQty: need, supplier: p.supplier };
  });
}
