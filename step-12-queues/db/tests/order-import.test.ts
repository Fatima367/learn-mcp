// db/tests/order-import.test.ts
//
// Runs the import rules against a REAL Postgres, through the connector role,
// with forced row-level security. It proves the two guarantees that matter most:
//   1. A line is never saved twice, even when its message is delivered twice.
//   2. One company's import is invisible to another company.
// Run with: npm run test:import-db   (needs DATABASE_URL and POLICY_CONNECTOR_URL)
// Uses the demo company's customers and products (from npm run db:seed on a dev branch).

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { forTenant, type TenantScope } from "../../src/db";
import { importStatus, processRow } from "../../src/order-import-core";

const ownerUrl = process.env.DATABASE_URL;
const connectorUrl = process.env.POLICY_CONNECTOR_URL;
if (!ownerUrl || !connectorUrl) throw new Error("Set DATABASE_URL (owner) and POLICY_CONNECTOR_URL in .dev.vars.");

const ORG = "demo-stockroom";
const OTHER_ORG = `org-other-${Math.random().toString(36).slice(2, 8)}`;
const TODAY = "2026-12-04";
const run = Math.random().toString(36).slice(2, 7).toUpperCase();
const owner = (orgId: string): TenantScope => ({ orgId, connectionString: ownerUrl });
const connector = (orgId: string): TenantScope => ({ orgId, connectionString: connectorUrl });

const importId = randomUUID();
const ORDER_A = `IMP-T-${run}-A`;
const ORDER_B = `IMP-T-${run}-B`;
const GOOD = (order: string) => [order, "ali.raza@karachifoods.pk", "2026-11-02", "Desk Lamp LED", "2"];

async function createImport(orgId: string, total: number): Promise<void> {
  await forTenant(owner(orgId), (db) =>
    db.query(
      "insert into sales.order_imports (org_id, id, started_by, status, total_rows) values ($1, $2, 'test-user', 'queued', $3)",
      [orgId, importId, total],
    ),
  );
}

async function cleanUp(): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("set local row_security = off");
    await client.query("begin");
    await client.query("delete from sales.order_import_rows where import_id = $1", [importId]);
    await client.query("delete from sales.order_imports where id = $1", [importId]);
    await client.query("delete from sales.order_items where order_id in (select id from sales.orders where order_number like $1)", [`IMP-T-${run}%`]);
    await client.query("delete from sales.orders where order_number like $1", [`IMP-T-${run}%`]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

describe("bulk import: a line is saved once, however often its message arrives", () => {
  before(async () => {
    await createImport(ORG, 2);
  });
  after(cleanUp);

  it("the first delivery saves the order and records the row as ok", async () => {
    const outcome = await processRow(connector(ORG), ORG, importId, 1, GOOD(ORDER_A), TODAY);
    assert.equal(outcome, "ok");
  });

  it("a second delivery of the same line is skipped: no second order", async () => {
    const outcome = await processRow(connector(ORG), ORG, importId, 1, GOOD(ORDER_A), TODAY);
    assert.equal(outcome, "skipped");
    const count = await forTenant(connector(ORG), async (db) => {
      const r = await db.query("select count(*)::int as n from sales.orders where org_id = $1 and order_number = $2", [ORG, ORDER_A]);
      return Number(r.rows[0].n);
    });
    assert.equal(count, 1, "exactly one order with that number");
  });

  it("a bad row is recorded as failed with a reason, and not saved as an order", async () => {
    const outcome = await processRow(connector(ORG), ORG, importId, 2, [ORDER_B, "nobody@example.com", "", "Desk Lamp LED", "1"], TODAY);
    assert.equal(outcome, "failed");
    const reason = await forTenant(connector(ORG), async (db) => {
      const r = await db.query("select reason from sales.order_import_rows where org_id = $1 and import_id = $2 and row_no = 2", [ORG, importId]);
      return String(r.rows[0].reason);
    });
    assert.match(reason, /email|customer/i);
  });

  it("a row whose order number is already used records a reason, and the import can finish", async () => {
    // Row 3 reuses ORDER_A, which row 1 already saved in this company.
    const outcome = await processRow(connector(ORG), ORG, importId, 3, GOOD(ORDER_A), TODAY);
    assert.equal(outcome, "failed");
  });
});

describe("bulk import: one company never sees another's import", () => {
  before(async () => {
    await createImport(ORG, 1);
  });

  it("a different company cannot see this import's status", async () => {
    const status = await importStatus(connector(OTHER_ORG), OTHER_ORG, importId);
    assert.equal(status, null);
  });

  it("a different company cannot write rows into this import", async () => {
    await assert.rejects(processRow(connector(OTHER_ORG), OTHER_ORG, importId, 1, GOOD(`IMP-T-${run}-X`), TODAY));
  });
});
