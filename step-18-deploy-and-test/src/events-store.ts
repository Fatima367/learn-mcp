// src/events-store.ts
//
// Writes and reads the outbox. emitOrderEvents runs INSIDE the order's own
// transaction (create_order's forTenant callback), so the event exists if and only
// if the order does. Publishing happens afterwards, from the queue.

import type { Queryable } from "./sales-queries";
import type { CreatedOrder } from "./order-create";
import { eventEnvelope, type OrderCreatedData, type ThresholdData, type EventName, type EventData } from "./events-core";

/** Inserts an event unless one with the same key exists. Returns its ID, or null when it already existed. */
export async function emitEvent(
  db: Queryable,
  orgId: string,
  name: EventName,
  key: string,
  data: EventData,
): Promise<number | null> {
  const r = await db.query(
    `insert into sales.outbox (org_id, event_name, event_key, payload)
     values ($1, $2, $3, $4::jsonb)
     on conflict (org_id, event_key) do nothing
     returning id`,
    [orgId, name, key, JSON.stringify(data)],
  );
  return r.rows.length === 0 ? null : Number(r.rows[0].id);
}

/**
 * Called inside create_order's transaction, after the order is written. Emits
 * order.created, and sales.threshold_reached if this order took the month past the
 * company's target. The threshold check reads the same transaction, so it sees
 * this order's revenue. The unique key means the threshold fires once per month.
 */
export async function emitOrderEvents(db: Queryable, orgId: string, order: CreatedOrder): Promise<number[]> {
  const ids: number[] = [];
  const created = await emitEvent(db, orgId, "order.created", `order:${order.orderNumber}`, {
    orderNumber: order.orderNumber,
    orderDate: order.orderDate,
    customer: order.customer,
    total: order.total,
    lineCount: order.lines.length,
  } satisfies OrderCreatedData);
  if (created !== null) ids.push(created);

  const t = await db.query("select amount_cents from sales.monthly_thresholds where org_id = $1", [orgId]);
  if (t.rows.length === 0) return ids;
  const month = order.orderDate.slice(0, 7);
  const sum = await db.query(
    `select coalesce(sum(round(oi.quantity * oi.unit_price * 100)), 0)::bigint as cents
       from sales.orders o
       join sales.order_items oi on oi.org_id = o.org_id and oi.order_id = o.id
      where o.org_id = $1 and to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month],
  );
  const total = Number(sum.rows[0].cents);
  const threshold = Number(t.rows[0].amount_cents);
  if (total >= threshold) {
    const crossed = await emitEvent(db, orgId, "sales.threshold_reached", `threshold:${month}`, {
      month,
      totalRevenue: fromCentsStr(total),
      threshold: fromCentsStr(threshold),
    } satisfies ThresholdData);
    if (crossed !== null) ids.push(crossed);
  }
  return ids;
}

function fromCentsStr(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** Claims a delivery before sending. Returns false if this event was already claimed for this user. */
export async function claimDelivery(db: Queryable, orgId: string, outboxId: number, userId: string): Promise<boolean> {
  const r = await db.query(
    `insert into sales.event_deliveries (org_id, outbox_id, user_id, status)
     values ($1, $2, $3, 'claimed') on conflict do nothing returning 1`,
    [orgId, outboxId, userId],
  );
  return r.rows.length > 0;
}

export async function releaseDelivery(db: Queryable, orgId: string, outboxId: number, userId: string): Promise<void> {
  await db.query("delete from sales.event_deliveries where org_id = $1 and outbox_id = $2 and user_id = $3 and status = 'claimed'", [orgId, outboxId, userId]);
}

export async function markSent(db: Queryable, orgId: string, outboxId: number, userId: string): Promise<void> {
  await db.query("update sales.event_deliveries set status = 'sent' where org_id = $1 and outbox_id = $2 and user_id = $3", [orgId, outboxId, userId]);
}

export async function loadEvent(db: Queryable, orgId: string, outboxId: number) {
  const r = await db.query(
    "select id, event_name, payload, published_at, created_at from sales.outbox where org_id = $1 and id = $2",
    [orgId, outboxId],
  );
  return r.rows[0] ?? null;
}

export async function markPublished(db: Queryable, orgId: string, outboxId: number): Promise<void> {
  await db.query("update sales.outbox set published_at = now() where org_id = $1 and id = $2 and published_at is null", [orgId, outboxId]);
}

/** Events not yet published and older than a few seconds (so a message in flight is not re-sent at once). */
export async function pendingEvents(db: Queryable, limit = 50): Promise<number[]> {
  const r = await db.query(
    "select id from sales.outbox where published_at is null and attempts < 10 and created_at < now() - interval '5 seconds' order by id limit $1",
    [limit],
  );
  return r.rows.map((x) => Number(x.id));
}

export { eventEnvelope };

/** Counts a failed send. After 10 attempts the event is closed (logged), so a broken webhook cannot retry forever. */
export async function recordAttempt(db: Queryable, orgId: string, outboxId: number): Promise<number> {
  const r = await db.query(
    "update sales.outbox set attempts = attempts + 1 where org_id = $1 and id = $2 returning attempts",
    [orgId, outboxId],
  );
  return r.rows.length ? Number(r.rows[0].attempts) : 0;
}
