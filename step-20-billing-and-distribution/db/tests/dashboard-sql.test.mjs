// The dashboard SQL, run for real in PGlite (Postgres in WebAssembly) against a
// reduced copy of the sales tables. It checks the numbers, the ordering, and that
// one company never sees another company's rows.
// Run with: npm run test:dashboard-sql
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { kpisFor, monthlyRevenue, topGroups, recentImports } from "../../src/dashboard-queries.ts";

const SCHEMA = `
  create schema sales;
  create table sales.customers (org_id text, id text, email text, primary key (org_id, id));
  create table sales.products (org_id text, id text, name text, primary key (org_id, id));
  create table sales.orders (org_id text, id text, order_number text, order_date date, customer_id text, primary key (org_id, id));
  create table sales.order_items (org_id text, order_id text, product_id text, quantity int, unit_price numeric(14,2));
  create table sales.order_imports (org_id text, id uuid, status text, total_rows int, created_at timestamptz, primary key (org_id, id));
`;

// Company A and company B both use the SAME product id "p1" and the same month, so any
// missing org_id filter would show up as a wrong total.
const SEED = `
  insert into sales.customers values ('A','a1','ana@a.example'),('A','a2','ben@a.example'),('B','b1','zed@b.example');
  insert into sales.products values ('A','p1','Flour'),('A','p2','Lemonade'),('B','p1','Flour B');
  insert into sales.orders values
    ('A','oa1','A-1','2026-01-10','a1'),('A','oa2','A-2','2026-01-20','a2'),('A','oa3','A-3','2026-02-05','a1'),
    ('B','ob1','B-1','2026-01-15','b1');
  insert into sales.order_items values
    ('A','oa1','p1',2,10),('A','oa1','p2',1,5),
    ('A','oa2','p1',1,10),
    ('A','oa3','p2',4,5),
    ('B','ob1','p1',100,10);
  insert into sales.order_imports values
    ('A','00000000-0000-4000-8000-00000000000a','queued',10,'2026-03-01T09:00:00Z'),
    ('B','00000000-0000-4000-8000-00000000000b','refused',5,'2026-03-05T09:00:00Z');
`;

const JAN = { from: "2026-01-01", to: "2026-02-01" };
const FEB = { from: "2026-02-01", to: "2026-03-01" };

async function setup() {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(SEED);
  return db;
}

test("KPIs for January count company A only", async () => {
  const db = await setup();
  const k = await kpisFor(db, "A", JAN);
  assert.equal(Number(k.revenue), 35); // 2x10 + 1x5 + 1x10
  assert.equal(k.orders, 2);
  assert.equal(k.units, 4);
  await db.close();
});

test("company B's January sales are not in company A's KPIs, and the reverse", async () => {
  const db = await setup();
  const a = await kpisFor(db, "A", JAN);
  const b = await kpisFor(db, "B", JAN);
  assert.equal(Number(a.revenue), 35, "A must not include B's 1000");
  assert.equal(Number(b.revenue), 1000);
  assert.equal(b.orders, 1);
  await db.close();
});

test("an empty month gives zeros, not an error", async () => {
  const db = await setup();
  const k = await kpisFor(db, "A", { from: "2030-01-01", to: "2030-02-01" });
  assert.equal(Number(k.revenue), 0);
  assert.equal(k.orders, 0);
  await db.close();
});

test("monthly revenue is oldest first and per company", async () => {
  const db = await setup();
  const rows = await monthlyRevenue(db, "A", { from: "2026-01-01", to: "2026-03-01" });
  assert.deepEqual(rows, [
    { month: "2026-01", revenue: 35 },
    { month: "2026-02", revenue: 20 },
  ]);
  await db.close();
});

test("top products are ranked by revenue, per company, and capped by the limit", async () => {
  const db = await setup();
  const rows = await topGroups(db, "A", JAN, "product", 10);
  assert.equal(rows[0].key, "Flour");
  assert.equal(Number(rows[0].revenue), 30);
  assert.equal(rows[0].orders, 2);
  assert.equal(rows[1].key, "Lemonade");
  assert.equal(Number(rows[1].revenue), 5);
  const one = await topGroups(db, "A", JAN, "product", 1);
  assert.equal(one.length, 1);
  await db.close();
});

test("top products never show company B's 'Flour B' for company A", async () => {
  const db = await setup();
  const rows = await topGroups(db, "A", { from: "2026-01-01", to: "2026-12-31" }, "product", 10);
  assert.ok(rows.every((r) => r.key !== "Flour B"));
  await db.close();
});

test("top customers are shown by email, per company", async () => {
  const db = await setup();
  const rows = await topGroups(db, "A", JAN, "customer", 10);
  assert.deepEqual(rows.map((r) => r.key), ["ana@a.example", "ben@a.example"]);
  assert.equal(Number(rows[0].revenue), 25);
  await db.close();
});

test("recent imports list only the company's own imports, newest first", async () => {
  const db = await setup();
  const a = await recentImports(db, "A", 5);
  assert.equal(a.length, 1);
  assert.equal(a[0].status, "queued");
  assert.equal(a[0].totalRows, 10);
  const b = await recentImports(db, "B", 5);
  assert.equal(b[0].status, "refused");
  await db.close();
});

test("the February window excludes January rows", async () => {
  const db = await setup();
  const k = await kpisFor(db, "A", FEB);
  assert.equal(Number(k.revenue), 20);
  assert.equal(k.orders, 1);
  await db.close();
});
