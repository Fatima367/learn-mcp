// db/tests/query-bypass.test.ts
//
// The check of the queries themselves (the one the data matrix cannot make).
//
// Row-level security hides another company's rows even when a query forgets
// its org_id filter. So the matrix, which runs as a company behind RLS, still
// passes. This file removes RLS on purpose: it runs every business query as a
// role with BYPASSRLS, with company A in $1, and compares the result with what
// the connector returns for company A. A query that filters on the company
// returns the same rows both ways. A query that forgets the filter returns
// company B's rows to the bypass role, and the results differ.
//
// Needs the same three test-branch connection strings as the matrix.
// Run: npm run test:queries
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { forTenant } from "../../src/db";
import { QUESTION_IDS, QUESTIONS } from "../../src/sales-queries";
import {
  LIST_ORDERS_SQL,
  SUMMARY_TOTALS_SQL,
  listOrdersParams,
  summaryParams,
  summarySql,
  type OrderFilters,
} from "../../src/order-queries";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. Needs a test-branch connection string. It fails rather than skips.`);
  return v;
}
const OWNER = need("DATABASE_TEST_OWNER_URL");
const CONNECTOR = need("DATABASE_TEST_CONNECTOR_URL");
const BYPASS = need("DATABASE_TEST_BYPASS_URL");
const SINGLE_SESSION = process.env.DATABASE_TEST_SINGLE_SESSION === "1";

// Same meaning as in matrix.test.ts: the local PGlite harness switches roles with SET ROLE.
async function becomeRole(role: string, url: string): Promise<void> {
  if (!SINGLE_SESSION) return;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`set role ${role}`);
  } finally {
    await c.end();
  }
}

// The company whose rows are compared. Its ID must be one that has data in the
// test branch. The matrix seeds a fresh pair; set QUERY_CHECK_ORG to any company
// with rows, and leave it unset to read the most recent company the matrix made.
const NO_FILTERS: OrderFilters = { fromDate: null, toDate: null, customer: null, product: null };

let ORG = process.env.QUERY_CHECK_ORG ?? "";
const bypass = async <T>(sql: string, params: unknown[]): Promise<T[]> => {
  await becomeRole("matrix_bypass", BYPASS);
  const c = new pg.Client({ connectionString: BYPASS });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
};
const asCompany = async <T>(sql: string, params: unknown[]): Promise<T[]> => {
  await becomeRole("app_connector", CONNECTOR);
  return forTenant({ orgId: ORG, connectionString: CONNECTOR }, async (c) => (await c.query(sql, params)).rows as T[]);
};

before(async () => {
  if (!ORG) {
    // The bypass role can see every company, so it finds the matrix's latest one.
    const rows = await bypass<{ org_id: string }>(
      "select org_id from sales.orders where org_id like 'matrix-a-%' order by id desc limit 1",
      [],
    );
    ORG = rows[0]?.org_id ?? "";
  }
  assert.ok(ORG, "no company with orders was found; run the data matrix first or set QUERY_CHECK_ORG");
});

describe("query check: business queries filter on the company", () => {
  // Row-level security is bypassed here on purpose. Each business query runs as
  // a BYPASSRLS role with company A's value in $1. If the query filters on
  // org_id, the result equals the connector's result. If it does not, company
  // B's rows show up and the results differ.
  const queries: { name: string; sql: string; params: unknown[] }[] = [
    { name: "list_orders", sql: LIST_ORDERS_SQL, params: listOrdersParams(ORG, NO_FILTERS, null, 100) },
    { name: "summary totals", sql: SUMMARY_TOTALS_SQL, params: summaryParams(ORG, NO_FILTERS, null) },
    ...(["month", "product", "customer"] as const).map((g) => ({
      name: `summary ${g}`,
      sql: summarySql(g),
      params: summaryParams(ORG, NO_FILTERS, 100),
    })),
    ...QUESTION_IDS.map((id) => ({ name: `question ${id}`, sql: QUESTIONS[id].normalized, params: [ORG] })),
  ];

  for (const q of queries) {
    test(`${q.name} filters on the company`, async () => {
      const asRls = await asCompany<Record<string, unknown>>(q.sql, q.params);
      const asBypass = await bypass<Record<string, unknown>>(q.sql, q.params);
      const norm = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort().join("\n");
      assert.equal(norm(asBypass), norm(asRls), `${q.name}: with RLS bypassed, company B's rows appear`);
    });
  }
});

