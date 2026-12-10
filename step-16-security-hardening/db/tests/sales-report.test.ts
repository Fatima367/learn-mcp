// db/tests/sales-report.test.ts
//
// Real Postgres, through the connector role with forced RLS. Proves:
//   1. Paging the year gives exactly the same totals as one SQL query for the whole year.
//   2. Saving a report twice keeps one row (the step can be retried safely).
//   3. Another company cannot read this company's report.
// Run with: npm run test:report-db   (needs DATABASE_URL and POLICY_CONNECTOR_URL)

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { forTenant, type TenantScope } from "../../src/db";
import { readOrderPage } from "../../src/report-data";
import { mergePages, money, summarize } from "../../src/report-compute";
import { saveReport } from "../../src/report-core";

const ownerUrl = process.env.DATABASE_URL;
const connectorUrl = process.env.POLICY_CONNECTOR_URL;
if (!ownerUrl || !connectorUrl) throw new Error("Set DATABASE_URL and POLICY_CONNECTOR_URL in .dev.vars.");

const ORG = "demo-stockroom";
const OTHER = `org-other-${Math.random().toString(36).slice(2, 8)}`;
const YEAR = 2025; // the demo data covers 2025 only; a 2026 check would compare two zeros
const reportId = randomUUID();
const connector = (orgId: string): TenantScope => ({ orgId, connectionString: connectorUrl });
const owner = (orgId: string): TenantScope => ({ orgId, connectionString: ownerUrl });

async function wholeYearFromSql(): Promise<{ orders: number; units: number; cents: number }> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("set local row_security = off");
    const r = await client.query(
      `select count(distinct o.id)::int as orders, coalesce(sum(oi.quantity),0)::int as units,
              coalesce(sum(round(oi.quantity * oi.unit_price * 100)),0)::bigint as cents
         from sales.orders o join sales.order_items oi on oi.org_id = o.org_id and oi.order_id = o.id
        where o.org_id = $1 and extract(year from o.order_date) = $2`,
      [ORG, YEAR],
    );
    return { orders: Number(r.rows[0].orders), units: Number(r.rows[0].units), cents: Number(r.rows[0].cents) };
  } finally {
    await client.end();
  }
}

async function readAllPages(limit: number) {
  const pages = [];
  let afterId = "0";
  for (let i = 0; i < 1000; i++) {
    const page = await forTenant(connector(ORG), (db) => readOrderPage(db, `${YEAR}-01-01`, `${YEAR + 1}-01-01`, afterId, limit));
    pages.push(page);
    if (page.done || page.lastOrderId === null) break;
    afterId = page.lastOrderId;
  }
  return pages;
}

describe("sales report: paging gives the same totals as one query for the year", () => {
  it("pages of 3 orders add up to the same totals as SQL over the whole year", async () => {
    const sql = await wholeYearFromSql();
    const report = mergePages(YEAR, await readAllPages(3));
    assert.equal(report.orders, sql.orders);
    assert.equal(report.units, sql.units);
    assert.equal(report.revenue, money(sql.cents));
  });

  it("a different page size gives the same report (the order of pages does not matter)", async () => {
    const small = mergePages(YEAR, await readAllPages(2));
    const large = mergePages(YEAR, await readAllPages(500));
    assert.deepEqual(small, large);
    assert.ok(summarize(large).startsWith(`${YEAR}:`));
  });
});

describe("sales report: saving twice keeps one row, and nobody else can read it", () => {
  before(async () => {
    await forTenant(connector(ORG), (db) =>
      db.query(
        "insert into sales.reports (org_id, id, owner_user_id, report_year, status, stage) values ($1, $2, 'test-owner', $3, 'running', 'reading orders')",
        [ORG, reportId, YEAR],
      ),
    );
  });
  after(async () => {
    await forTenant(owner(ORG), (db) => db.query("delete from sales.reports where org_id = $1 and id = $2", [ORG, reportId]));
  });

  it("the save step, run twice, leaves one report row with the totals", async () => {
    const report = mergePages(YEAR, await readAllPages(500));
    await saveReport(connector(ORG), ORG, reportId, report, summarize(report));
    await saveReport(connector(ORG), ORG, reportId, report, summarize(report));
    const count = await forTenant(connector(ORG), async (db) => {
      const r = await db.query("select count(*)::int as n, max(status) as status from sales.reports where org_id = $1 and id = $2", [ORG, reportId]);
      return r.rows[0];
    });
    assert.equal(Number(count.n), 1);
    assert.equal(count.status, "awaiting_approval");
  });

  it("another company cannot read this report", async () => {
    const seen = await forTenant(connector(OTHER), async (db) => {
      const r = await db.query("select count(*)::int as n from sales.reports where id = $1", [reportId]);
      return Number(r.rows[0].n);
    });
    assert.equal(seen, 0);
  });
});
