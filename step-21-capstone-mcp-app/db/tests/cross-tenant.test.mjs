// db/tests/cross-tenant.test.mjs
//
// The cross-tenant suite for Stockroom Inventory. It proves that company A
// cannot see, read or write company B's rows, at both layers:
//   1. the PostgreSQL RLS layer (business tables, FORCE RLS), and
//   2. the real tool handlers (the same registerStockTools / registerCompanyTools
//      that serve /mcp, called through the same src/db.ts forTenant).
//
// The tool layer is tested against a real Postgres branch, because the tool
// handlers need a real connection string for forTenant. With only PGlite, the
// business rules are still exercised by db/tests/stockroom-sql.test.mjs, and
// this file checks the RLS layer and the key helpers.
//
// Real-DB mode (needs the test-branch connection strings, never production):
//   DATABASE_TEST_OWNER_URL       owner: seeds the two companies
//   DATABASE_TEST_CONNECTOR_URL   app_connector: the role the Worker uses
//   DATABASE_TEST_BYPASS_URL      a role with BYPASSRLS: proves RLS is what hides rows
//
// Run: node --import tsx --test db/tests/cross-tenant.test.mjs
//      npm run test:cross-tenant   (same thing, with the env vars)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { forTenant } from "../../src/db";
import { registerStockTools } from "../../src/stock-tools";
import { registerCompanyTools } from "../../src/company-tools";
import { tenantKey } from "../../src/tenant";

const RUN = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const A = `matrix-a-${RUN}`;
const B = `matrix-b-${RUN}`;

// Strings that exist only in company B. None may appear in anything company A sees.
const B_MARKERS = [
  `BProduct ${RUN}`,
  `BSupplier ${RUN}`,
  `secret-b-${RUN}@b.test`,
];
const A_SKU = `SKU-A-${RUN}`;
const B_SKU = `SKU-B-${RUN}`;

const useRealDb = Boolean(process.env.DATABASE_TEST_OWNER_URL);
const OWNER = process.env.DATABASE_TEST_OWNER_URL ?? "";
const CONNECTOR = process.env.DATABASE_TEST_CONNECTOR_URL ?? "";
const BYPASS = process.env.DATABASE_TEST_BYPASS_URL ?? "";

let pglite;

const onConn = async (url, fn) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
};

// The Worker's own path: forTenant opens its own connection on the connector
// string, sets the company, and runs the query.
const pgAsTenant = async (org, fn) => {
  if (useRealDb) {
    return forTenant({ orgId: org, connectionString: CONNECTOR }, async (c) => fn(c));
  }
  await pglite.exec("begin");
  try {
    await pglite.exec("set local role app_user");
    await pglite.query("select set_config('app.tenant_id', $1, true)", [org]);
    const r = await fn(pglite);
    await pglite.exec("commit");
    return r;
  } catch (err) {
    await pglite.exec("rollback").catch(() => undefined);
    throw err;
  }
};

class FakeServer {
  handlers = new Map();
  registerTool(name, _config, handler) {
    this.handlers.set(name, handler);
  }
}

function toolsFor(org) {
  const server = new FakeServer();
  const env = { HYPERDRIVE: { connectionString: CONNECTOR }, EMBEDDER: "test" };
  const tenant = { orgId: org, userId: `user-${org}`, role: "member" };
  registerStockTools(server, env, tenant);
  registerCompanyTools(server, env, tenant);
  return async (name, input = {}) => {
    const handler = server.handlers.get(name);
    if (!handler) throw new Error(`tool ${name} is not registered`);
    return handler(input);
  };
}

const text = (result) => JSON.stringify(result);

async function seedOneCompany(org) {
  const inserts = [
    `insert into suppliers (org_id, id, name, lead_time_days, terms) values ('${org}', '22222222-0000-4000-8000-000000000001', 'ASupplier ${RUN}', 5, 'Net 30.')`,
    `insert into locations (org_id, id, name) values ('${org}', '22222222-0000-4000-8000-000000000002', 'Main stockroom')`,
    `insert into products (org_id, id, sku, name, unit_cost, reorder_point, reorder_qty) values ('${org}', '22222222-0000-4000-8000-000000001001', '${A_SKU}', 'AProduct ${RUN}', 10.00, 5, 10)`,
    `insert into stock_movements (org_id, id, product_id, location_id, qty_change, reason, idempotency_key, actor_id) values ('${org}', '22222222-0000-4000-8000-000000002001', '22222222-0000-4000-8000-000000001001', '22222222-0000-4000-8000-000000000002', 50, 'receipt', 'seed:${org}', 'user-${org}')`,
    `insert into purchase_orders (org_id, id, supplier_id, status, created_by) values ('${org}', '22222222-0000-4000-8000-000000003001', '22222222-0000-4000-8000-000000000001', 'submitted', 'user-${org}')`,
    `insert into purchase_order_lines (org_id, id, po_id, product_id, qty, unit_cost) values ('${org}', '22222222-0000-4000-8000-000000004001', '22222222-0000-4000-8000-000000003001', '22222222-0000-4000-8000-000000001001', 2, 10.00)`,
    `insert into documents (org_id, id, title, kind) values ('${org}', '22222222-0000-4000-8000-000000002011', 'A-Doc ${RUN}', 'supplier_terms')`,
    `insert into import_jobs (org_id, id, kind, status, rows_total, rows_ok, rows_failed, created_by) values ('${org}', '22222222-0000-4000-8000-000000004011', 'stock_count', 'done', 1, 1, 0, 'user-${org}')`,
  ];
  for (const sql of inserts) await pgAsTenant(org, (c) => c.query(sql));
}

async function seedOneCompanyB(org) {
  const inserts = [
    `insert into suppliers (org_id, id, name, lead_time_days, terms) values ('${org}', '22222222-0000-4000-8000-000000000101', 'BSupplier ${RUN}', 9, 'Net 60.')`,
    `insert into locations (org_id, id, name) values ('${org}', '22222222-0000-4000-8000-000000000102', 'Second aisle')`,
    `insert into products (org_id, id, sku, name, unit_cost, reorder_point, reorder_qty) values ('${org}', '22222222-0000-4000-8000-000000001011', '${B_SKU}', 'BProduct ${RUN}', 99.00, 3, 7)`,
    `insert into stock_movements (org_id, id, product_id, location_id, qty_change, reason, idempotency_key, actor_id) values ('${org}', '22222222-0000-4000-8000-000000002011', '22222222-0000-4000-8000-000000001011', '22222222-0000-4000-8000-000000000102', 7, 'receipt', 'seed:${org}', 'user-${org}')`,
    `insert into purchase_orders (org_id, id, supplier_id, status, created_by) values ('${org}', '22222222-0000-4000-8000-000000003011', '22222222-0000-4000-8000-000000000101', 'approved', 'user-${org}')`,
    `insert into purchase_order_lines (org_id, id, po_id, product_id, qty, unit_cost) values ('${org}', '22222222-0000-4000-8000-000000004011', '22222222-0000-4000-8000-000000003011', '22222222-0000-4000-8000-000000001011', 5, 99.00)`,
    `insert into documents (org_id, id, title, kind) values ('${org}', '22222222-0000-4000-8000-000000002021', 'B-Doc ${RUN}', 'return_policy')`,
  ];
  for (const sql of inserts) await pgAsTenant(org, (c) => c.query(sql));
}

before(async () => {
  if (useRealDb) {
    const who = await onConn(BYPASS, async (c) => c.query("select rolbypassrls from pg_roles where rolname = current_user"));
    assert.equal(who.rows[0]?.rolbypassrls, true, "DATABASE_TEST_BYPASS_URL must be a role with BYPASSRLS");
    // Seed as the owner. RLS is forced, so each company is set per transaction.
    for (const org of [A, B]) {
      await onConn(OWNER, async (c) => {
        await c.query("begin");
        await c.query("select set_config('app.tenant_id', $1, true)", [org]);
        await seedOneCompany(org);
        if (org === B) await seedOneCompanyB(org);
        await c.query("commit");
      });
    }
  } else {
    pglite = new PGlite();
    await pglite.exec("create role app_user login;");
    await pglite.exec(readFileSync(new URL("../migrations/0001_stockroom.sql", import.meta.url), "utf8"));
    await pglite.exec("grant usage on schema public to app_user;");
    await pglite.exec("grant select, insert, update, delete on all tables in schema public to app_user;");
    await seedOneCompany(A);
    await seedOneCompanyB(B);
  }
});

after(async () => {
  if (pglite) await pglite.close();
});

const BUSINESS_TABLES = [
  "suppliers",
  "locations",
  "products",
  "stock_movements",
  "purchase_orders",
  "purchase_order_lines",
  "documents",
  "import_jobs",
];

for (const table of BUSINESS_TABLES) {
  test(`${table}: company A sees its own rows and none of company B's`, async () => {
    const [mine, theirs] = await Promise.all([
      pgAsTenant(A, (c) => c.query(`select count(*)::int as n from ${table}`)),
      pgAsTenant(A, (c) => c.query(`select count(*)::int as n from ${table} where org_id = $1`, [B])),
    ]);
    assert.ok(mine.rows[0].n > 0, `${table}: company A should see its own rows`);
    assert.equal(theirs.rows[0].n, 0, `${table}: company A must see 0 rows of company B`);
  });
}

test("every business table has RLS forced on, so this suite exercises RLS and not just a WHERE clause", async () => {
  if (!useRealDb) {
    const r = await pglite.query("select tablename from pg_policies where schemaname = 'public'");
    for (const t of BUSINESS_TABLES) {
      assert.ok(r.rows.some((x) => x.tablename === t), `${t} has no tenant policy`);
    }
    return;
  }
  const r = await onConn(OWNER, async (c) =>
    c.query(
      "select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c " +
        "join pg_namespace n on n.oid = c.relnamespace " +
        "where n.nspname = 'public' and c.relkind = 'r' and c.relname = any($1)",
      [BUSINESS_TABLES],
    ),
  );
  for (const t of BUSINESS_TABLES) {
    const row = r.rows.find((x) => x.relname === t);
    assert.ok(row, `${table} does not exist`);
    assert.equal(row.relrowsecurity, true, `${table} must have RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${table} must have RLS FORCED`);
  }
});

if (useRealDb) {
  test("no Stockroom tool result contains company B's data", async () => {
    const a = toolsFor(A);
    const results = [];
    results.push(["list_products", await a("list_products", { limit: 200 })]);
    results.push(["list_suppliers", await a("list_suppliers", {})]);
    results.push(["list_purchase_orders", await a("list_purchase_orders", {})]);
    results.push(["get_stock_kpis", await a("get_stock_kpis", {})]);
    results.push(["get_stock_levels", await a("get_stock_levels", {})]);
    results.push(["get_weekly_review", await a("get_weekly_review", {})]);
    results.push(["list_my_companies", await a("list_my_companies", {})]);
    results.push(["get_purchase_order B", await a("get_purchase_order", { purchaseOrderId: "22222222-0000-4000-8000-000000003011" })]);
    results.push(["get_product B", await a("get_product", { productId: "22222222-0000-4000-8000-000000001011" })]);
    results.push(["get_supplier B", await a("get_supplier", { supplierId: "22222222-0000-4000-8000-000000000101" })]);

    for (const [name, result] of results) {
      const json = text(result);
      for (const marker of B_MARKERS) {
        assert.ok(!json.includes(marker), `${name} leaked company B data: ${marker}`);
      }
    }

    // A's own data does come back: a missing company setting must not silently return empty.
    const products = (await a("list_products", { limit: 200 })).structuredContent?.products ?? [];
    assert.ok(products.some((p) => p.sku === A_SKU), "company A must see its own products");
    const kpis = (await a("get_stock_kpis", {})).structuredContent ?? {};
    assert.ok(Number(kpis.productCount) > 0, "company A must see its own product count");
  });

  test("company A cannot modify company B's records, and the refusal is indistinguishable from a missing row", async () => {
    const a = toolsFor(A);
    const other = await a("get_product", { productId: "22222222-0000-4000-8000-000000001011" }); // B's product
    assert.equal(other.result?.isError, true, "A's view of B's product must be an error");
    const reallyMissing = await a("get_product", { productId: "22222222-0000-4000-8000-000000009999" });
    assert.equal(reallyMissing.result?.isError, true, "a missing product is an error too");
    assert.equal(text(other), text(reallyMissing), "the messages must be identical, so a guess reveals nothing");

    const attempts = [
      () =>
        a("record_stock_movement", {
          productId: "22222222-0000-4000-8000-000000001011",
          qtyChange: 1,
          reason: "receipt",
          idempotencyKey: `cross-${RUN}`,
        }),
      () =>
        a("update_reorder_rule", {
          productId: "22222222-0000-4000-8000-000000001011",
          reorderPoint: 999,
          reorderQty: 999,
        }),
    ];
    for (const run of attempts) {
      const r = await run();
      assert.equal(r.result?.isError, true, "a write to another company must fail");
      assert.ok(/not found in this company/i.test(text(r)), `unexpected message: ${text(r)}`);
    }
  });

  test("company A's own stock movements and purchase orders are still writable", async () => {
    const a = toolsFor(A);
    const moved = await a("record_stock_movement", {
      productId: "22222222-0000-4000-8000-000000001001",
      qtyChange: 1,
      reason: "receipt",
      idempotencyKey: `own-${RUN}`,
    });
    assert.equal(moved.result?.isError, undefined, text(moved));
    const po = await a("create_purchase_order", { supplierId: "22222222-0000-4000-8000-000000000001" });
    assert.equal(po.result?.isError, undefined, text(po));
  });

  test("the connector cannot TRUNCATE, does not BYPASSRLS, and a query with no company set sees nothing", async () => {
    const r = await onConn(OWNER, async (c) => {
      const trunc = await c.query(
        "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
          "where n.nspname = 'public' and has_table_privilege('app_connector', c.oid, 'TRUNCATE')",
      );
      const bypassrls = await c.query("select rolbypassrls from pg_roles where rolname = 'app_connector'");
      return { trunc: trunc.rows, bypassrls: bypassrls.rows[0]?.rolbypassrls };
    });
    assert.equal(r.trunc.length, 0, "app_connector must not have TRUNCATE on any business table");
    assert.equal(r.bypassrls, false, "app_connector must not BYPASSRLS");

    const c = await onConn(CONNECTOR, async (client) => client);
    try {
      const n = (await c.query("select count(*)::int as n from products")).rows[0].n;
      assert.equal(n, 0, "with no company set, the connector must see no product rows");
    } finally {
      await c.end().catch(() => undefined);
    }
  });
} else {
  test("tool-level and role tests need the real-DB connection strings", (t) => {
    t.skip("set DATABASE_TEST_OWNER_URL, DATABASE_TEST_CONNECTOR_URL and DATABASE_TEST_BYPASS_URL to run against real Postgres");
  });
}

test("a KV key for company B cannot be built from company A's context", () => {
  const aKey = tenantKey({ orgId: A, userId: "u", role: "staff" }, "user", "u", "note", "n1");
  assert.equal(aKey, `org:${A}:user:u:note:n1`);
  assert.ok(!aKey.includes(B), "A's key must not contain B's ID");
});
