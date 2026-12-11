// db/tests/events.test.ts
// Real Postgres, through the connector role with forced RLS. Proves:
//   1. A rolled-back transaction leaves no outbox event (the outbox is atomic with the change).
//   2. The same event key is stored once (a repeated emit does nothing).
//   3. A webhook delivery is claimed once (a duplicate queue message is ignored).
//   4. The threshold fires once per month, however many orders cross it.
//   5. Another company cannot see this company's events.
// Run with: npm run test:events-db   (needs DATABASE_URL and POLICY_CONNECTOR_URL)

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { forTenant, type TenantScope } from "../../src/db";
import { emitEvent, emitOrderEvents, claimDelivery } from "../../src/events-store";

const ownerUrl = process.env.DATABASE_URL;
const connectorUrl = process.env.POLICY_CONNECTOR_URL;
if (!ownerUrl || !connectorUrl) throw new Error("Set DATABASE_URL and POLICY_CONNECTOR_URL in .dev.vars.");

const ORG = "demo-stockroom";
const OTHER = `org-other-${Math.random().toString(36).slice(2, 8)}`;
const run = Math.random().toString(36).slice(2, 7).toUpperCase();
const connector = (orgId: string): TenantScope => ({ orgId, connectionString: connectorUrl });
const owner = (orgId: string): TenantScope => ({ orgId, connectionString: ownerUrl });
const count = async (scope: TenantScope, sql: string, params: unknown[]) =>
  forTenant(scope, async (db) => Number((await db.query(sql, params)).rows[0].n));

after(async () => {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query("set local row_security = off");
    await c.query("begin");
    await c.query("delete from sales.event_deliveries where org_id = $1 and user_id like 'test-%'", [ORG]);
    await c.query("delete from sales.outbox where org_id = $1 and event_key like $2", [ORG, `%${run}%`]);
    await c.query("delete from sales.outbox where org_id = $1 and event_key = 'threshold:2025-02' and payload->>'totalRevenue' is not null", [ORG]);
    await c.query("delete from sales.monthly_thresholds where org_id = $1", [ORG]);
    await c.query("commit");
  } finally {
    await c.end();
  }
});

describe("outbox is atomic with the change that caused it", () => {
  it("an event written before a failure is rolled back with it", async () => {
    await assert.rejects(
      forTenant(connector(ORG), async (db) => {
        await emitEvent(db, ORG, "order.created", `test-rollback-${run}`, { orderNumber: "x", orderDate: "2025-01-01", customer: "x", total: "1.00", lineCount: 1 });
        throw new Error("the order failed after the event was written");
      }),
    );
    const n = await count(connector(ORG), "select count(*)::int as n from sales.outbox where event_key = $1", [`test-rollback-${run}`]);
    assert.equal(n, 0);
  });
});

describe("a key is stored once", () => {
  it("a second emit with the same key does nothing", async () => {
    const key = `test-dupe-${run}`;
    const data = { orderNumber: "d", orderDate: "2025-01-01", customer: "d", total: "1.00", lineCount: 1 };
    const first = await forTenant(connector(ORG), (db) => emitEvent(db, ORG, "order.created", key, data));
    const second = await forTenant(connector(ORG), (db) => emitEvent(db, ORG, "order.created", key, data));
    assert.notEqual(first, null);
    assert.equal(second, null);
  });
});

describe("a webhook is claimed once", () => {
  it("the second claim for the same event and user is refused", async () => {
    const id = await forTenant(connector(ORG), (db) =>
      emitEvent(db, ORG, "order.created", `test-claim-${run}`, { orderNumber: "c", orderDate: "2025-01-01", customer: "c", total: "1.00", lineCount: 1 }),
    );
    assert.notEqual(id, null);
    const first = await forTenant(connector(ORG), (db) => claimDelivery(db, ORG, id as number, "test-user-1"));
    const second = await forTenant(connector(ORG), (db) => claimDelivery(db, ORG, id as number, "test-user-1"));
    assert.equal(first, true);
    assert.equal(second, false);
  });
});

describe("the threshold fires once per month", () => {
  it("two orders in a month that is past the target produce one threshold event", async () => {
    // Target: $1.00 (100 cents). Use owner for setup (has full grants); the threshold check
    // in emitOrderEvents runs under the connector role via RLS, so the real code path is tested.
    await forTenant(owner(ORG), (db) =>
      db.query("insert into sales.monthly_thresholds (org_id, amount_cents) values ($1, 100) on conflict (org_id) do update set amount_cents = 100", [ORG]),
    );

    // A customer and product owned by this company (RLS applies to owner too).
    const cust = await forTenant(owner(ORG), async (db) => {
      const r = await db.query(
        `insert into sales.customers (org_id, name, email, city) values ($1, 'Threshold Customer', 'threshold@cust.test', 'Karachi')
         on conflict (org_id, email) do nothing returning id`,
        [ORG],
      );
      if (r.rows.length > 0) return String(r.rows[0].id);
      const found = await db.query(`select id from sales.customers where org_id = $1 and email = 'threshold@cust.test'`, [ORG]);
      return String(found.rows[0].id);
    });
    const prod = await forTenant(owner(ORG), async (db) => {
      const r = await db.query(
        `insert into sales.products (org_id, name, category_id, list_price)
         values ($1, 'Threshold Product', (select id from sales.categories where org_id = $1 limit 1), 60.00)
         on conflict (org_id, name) do nothing returning id`,
        [ORG],
      );
      if (r.rows.length > 0) return String(r.rows[0].id);
      const found = await db.query(`select id from sales.products where org_id = $1 and name = 'Threshold Product'`, [ORG]);
      return String(found.rows[0].id);
    });

    // Two real orders on 2025-02-10, each 2 units x $60 = $120; total $240 > $1 target.
    for (const n of ["1", "2"]) {
      await forTenant(owner(ORG), async (db) => {
        await db.query("begin");
        try {
          const order = await db.query(
            `insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
             values ($1, $2, $3::bigint, '2025-02-10', 'Karachi') returning id`,
            [ORG, `EVT-T-${run}-${n}`, cust],
          );
          await db.query(
            `insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
             values ($1, $2::bigint, 1, $3::bigint, 2, '60.00')`,
            [ORG, order.rows[0].id, prod],
          );
          await db.query("commit");
        } catch (e) {
          await db.query("rollback").catch(() => {});
          throw e;
        }
      });
    }

    const first = await forTenant(connector(ORG), (db) => emitOrderEvents(db, ORG, {
      id: `evt-ord-1-${run}`, orderNumber: `EVT-T-${run}-1`, orderDate: "2025-02-10",
      customer: "Threshold Customer", city: "Karachi",
      lines: [{ productName: "Threshold Product", quantity: 2, unitPrice: "60.00", lineTotal: "120.00" }],
      total: "120.00",
    }));
    const second = await forTenant(connector(ORG), (db) => emitOrderEvents(db, ORG, {
      id: `evt-ord-2-${run}`, orderNumber: `EVT-T-${run}-2`, orderDate: "2025-02-10",
      customer: "Threshold Customer", city: "Karachi",
      lines: [{ productName: "Threshold Product", quantity: 2, unitPrice: "60.00", lineTotal: "120.00" }],
      total: "120.00",
    }));
    const thresholdCount = await count(connector(ORG),
      "select count(*)::int as n from sales.outbox where event_name = 'sales.threshold_reached' and event_key = 'threshold:2025-02'", []);
    assert.equal(thresholdCount, 1, "exactly one threshold event for February");
    assert.ok(first.length >= 1, "the first order emitted its order event");
    assert.equal(second.length, 1, "the second order emitted only its own order event, not another threshold");
  });
});

describe("another company cannot see these events", () => {
  it("the other company's view of this company's outbox is empty", async () => {
    const seen = await count(connector(OTHER), "select count(*)::int as n from sales.outbox where org_id = $1", [ORG]);
    assert.equal(seen, 0);
  });
});
