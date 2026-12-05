// db/tests/matrix.test.ts
//
// The data matrix (book lesson 19.12). It acts as ONE company against every
// table and every tool, and fails if any of company B's data is visible.
//
// It runs the REAL tool handlers (registerSalesTools and registerOrderTools)
// through a fake MCP server that records each handler, and the real forTenant.
// So a planted bug in a tool, its query or its policy is exercised here.
//
// Needs three connection strings to a TEST branch (never production):
//   DATABASE_TEST_OWNER_URL      owner: seeds the two companies
//   DATABASE_TEST_CONNECTOR_URL  app_connector: the role the Worker uses
//   DATABASE_TEST_BYPASS_URL     a role with BYPASSRLS: for the bypass check only
// Run: npm run test:matrix
//
// Each run uses fresh company IDs, so runs never see each other's data.

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { forTenant } from "../../src/db";
import { registerSalesTools } from "../../src/sales-tools";
import { registerOrderTools } from "../../src/order-tools";
import { QUESTION_IDS, QUESTIONS } from "../../src/sales-queries";


function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. The matrix needs a test-branch connection string. It fails rather than skips.`);
  // A URL like user:@host parses fine but pg then fails with a confusing SASL
  // error, so say what is actually wrong instead.
  const url = new URL(v);
  if (url.username && !url.password) {
    throw new Error(`${name} has a username but no password (${url.username}:@${url.host}). Add the role's password and URL-encode it.`);
  }
  return v;
}
const OWNER = need("DATABASE_TEST_OWNER_URL");
const CONNECTOR = need("DATABASE_TEST_CONNECTOR_URL");
const BYPASS = need("DATABASE_TEST_BYPASS_URL");

const RUN = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const A = `matrix-a-${RUN}`;
const B = `matrix-b-${RUN}`;

// Strings that exist only in company B. None may appear in anything company A sees.
const B_MARKERS = [`Zed Buyer ${RUN}`, `secret-b-${RUN}@`, `B-${RUN}`, `BProduct ${RUN}`];
const A_PRODUCT = `AProduct ${RUN}`;
const A_CUSTOMER = { name: `Amy Buyer ${RUN}`, email: `amy-${RUN}@a.test` };

// DATABASE_TEST_SINGLE_SESSION=1 is for the local PGlite harness only. A PGlite
// socket server runs every connection as one superuser session and ignores the
// login name, so the role separation would never be exercised. In that mode
// each step first switches to the role it needs with SET ROLE. On Neon, leave
// it unset: the login string already picks the role.
const SINGLE_SESSION = process.env.DATABASE_TEST_SINGLE_SESSION === "1";
async function becomeRole(role: string, url: string): Promise<void> {
  if (!SINGLE_SESSION) return;
  await onConn(url, (c) => c.query(`set role ${role}`));
}

// Each step opens its own connection and closes it. Nothing is kept open, so
// the matrix never depends on how many connections a server allows at once.
async function onConn<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
}
const ownerDb = {
  query: async (t: string, v?: unknown[]) => {
    await becomeRole("neondb_owner", OWNER);
    return onConn(OWNER, (c) => c.query(t, v));
  },
};
let bCustomerId = "";
let aOrderCount = 0;

// Runs work as a company through the real forTenant, on the connector role.
const asTenant = async <T>(org: string, work: (c: pg.Client) => Promise<T>): Promise<T> => {
  await becomeRole("app_connector", CONNECTOR);
  return forTenant({ orgId: org, connectionString: CONNECTOR }, work);
};

// Minimal fake MCP server: records each registered handler so the test can call it.
class FakeServer {
  handlers = new Map<string, (input: any) => Promise<any>>();
  registerTool(name: string, _config: unknown, handler: (input: any) => Promise<any>) {
    this.handlers.set(name, handler);
  }
}
function toolsFor(org: string) {
  const server = new FakeServer();
  const env = { HYPERDRIVE: { connectionString: CONNECTOR } };
  const tenant = { orgId: org, userId: `user-${org}`, role: "member" as const };
  registerSalesTools(server as any, env, tenant);
  registerOrderTools(server as any, env, tenant);
  return async (name: string, input: object = {}) => {
    const handler = server.handlers.get(name);
    if (!handler) throw new Error(`tool ${name} is not registered`);
    await becomeRole("app_connector", CONNECTOR);
    return handler(input);
  };
}

function textOf(result: any): string {
  return JSON.stringify(result);
}

before(async () => {
  await becomeRole("matrix_bypass", BYPASS);
  const who = await onConn(BYPASS, (c) => c.query("select rolbypassrls from pg_roles where rolname = current_user"));
  assert.equal(who.rows[0].rolbypassrls, true, "DATABASE_TEST_BYPASS_URL must be a role with BYPASSRLS");

  // Seed as the owner. RLS applies to the owner too, so each company is set
  // with set_config before its rows are written.
  for (const [org, tag] of [[A, "a"], [B, "b"]] as const) {
    await becomeRole("neondb_owner", OWNER);
    await onConn(OWNER, async (owner) => {
    await owner.query("begin");
    await owner.query("select set_config('app.tenant_id', $1, true)", [org]);
    await owner.query(`insert into sales.categories (org_id, name) values ($1, 'Tea')`, [org]);
    const cat = await owner.query(`select id from sales.categories where org_id = $1`, [org]);
    const product = tag === "a" ? A_PRODUCT : `BProduct ${RUN}`;
    await owner.query(
      `insert into sales.products (org_id, name, category_id, list_price) values ($1, $2, $3, 10.50)`,
      [org, product, cat.rows[0].id],
    );
    const customer = tag === "a" ? A_CUSTOMER : { name: `Zed Buyer ${RUN}`, email: `secret-b-${RUN}@b.test` };
    await owner.query(
      `insert into sales.customers (org_id, name, email, city) values ($1, $2, $3, 'Lahore')`,
      [org, customer.name, customer.email],
    );
    const cust = await owner.query(`select id from sales.customers where org_id = $1`, [org]);
    if (tag === "b") bCustomerId = String(cust.rows[0].id);
    for (let i = 1; i <= 3; i++) {
      const orderNumber = tag === "a" ? `A-${RUN}-${i}` : `B-${RUN}-${i}`;
      await owner.query(
        `insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
         values ($1, $2, $3, $4, 'Lahore')`,
        [org, orderNumber, cust.rows[0].id, `2026-0${i}-10`],
      );
    }
    const orders = await owner.query(`select id from sales.orders where org_id = $1`, [org]);
    const prod = await owner.query(`select id from sales.products where org_id = $1`, [org]);
    for (const o of orders.rows) {
      await owner.query(
        `insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         values ($1, $2, 1, $3, 2, 10.50)`,
        [org, o.id, prod.rows[0].id],
      );
    }
    await owner.query("commit");
    });
  }
  aOrderCount = 3;
});

describe("matrix: every table, as one company", () => {
  test("company A sees its own rows and none of company B's, in every business table", async () => {
    for (const table of ["sales.categories", "sales.customers", "sales.products", "sales.orders", "sales.order_items"]) {
      const { mine, theirs } = await asTenant(A, async (c) => ({
        mine: (await c.query(`select count(*)::int as n from ${table}`)).rows[0].n,
        theirs: (await c.query(`select count(*)::int as n from ${table} where org_id = $1`, [B])).rows[0].n,
      }));
      assert.ok(mine > 0, `${table}: company A should see its own rows`);
      assert.equal(theirs, 0, `${table}: company A must see 0 rows of company B`);
    }
  });

  test("company A cannot insert, update or delete company B's rows", async () => {
    await assert.rejects(
      asTenant(A, (c) =>
        c.query(
          `insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
           values ($1, $2, $3, '2026-01-01', 'X')`,
          [B, `INJ-${RUN}`, bCustomerId],
        ),
      ),
      "inserting a row for company B must be refused by WITH CHECK",
    );
    // The connector has no UPDATE or DELETE grant, so PostgreSQL refuses before
    // RLS is reached (42501). If a grant is ever added, RLS must still touch 0
    // rows. Either outcome is safe; a changed row is not.
    for (const write of [
      `update sales.orders set city_at_order = 'hacked' where org_id = $1`,
      `delete from sales.orders where org_id = $1`,
    ]) {
      try {
        const r = await asTenant(A, (c) => c.query(write, [B]));
        assert.equal(r.rowCount, 0, `${write}: must touch 0 rows of company B`);
      } catch (err) {
        assert.equal((err as { code?: string }).code, "42501", `${write}: refused by privilege, not by a different error`);
      }
    }
  });

  test("a query with no company set sees nothing (fails closed)", async () => {
    await becomeRole("app_connector", CONNECTOR);
    const c = new pg.Client({ connectionString: CONNECTOR });
    await c.connect();
    try {
      const n = (await c.query("select count(*)::int as n from sales.orders")).rows[0].n;
      assert.equal(n, 0, "with no company set, the connector must see no order rows");
    } finally {
      await c.end();
    }
  });
});

describe("matrix: every tool, as company A", () => {
  test("no tool result contains company B's data, and A's own data is returned", async () => {
    const tools = toolsFor(A);
    const results: [string, unknown][] = [];

    results.push(["list_orders", await tools("list_orders", { limit: 25 })]);
    results.push(["list_orders customer B", await tools("list_orders", { customer: `Zed Buyer ${RUN}` })]);
    results.push(["list_orders product B", await tools("list_orders", { product: `BProduct ${RUN}` })]);
    for (const groupBy of ["month", "product", "customer"]) {
      results.push([`summary ${groupBy}`, await tools("get_sales_summary", { groupBy, limit: 50 })]);
    }
    results.push(["summary customer B", await tools("get_sales_summary", { groupBy: "customer", customer: `Zed Buyer ${RUN}` })]);
    for (const question of QUESTION_IDS) {
      results.push([`answer ${question}`, await tools("answer_business_question", { question, limit: 50 })]);
    }
    results.push(["describe_schema", await tools("describe_schema")]);
    results.push(["compare_designs", await tools("compare_designs", { question: "monthly_revenue" })]);

    for (const [name, result] of results) {
      const json = textOf(result);
      for (const marker of B_MARKERS) {
        assert.ok(!json.includes(marker), `${name} leaked company B data: ${marker}`);
      }
    }

    const mine = (await tools("list_orders", { limit: 25 })) as any;
    assert.ok(
      mine.structuredContent.orders.length >= aOrderCount,
      "list_orders for company A must return its own orders (a missing company setting would return none)",
    );
    assert.ok(
      mine.structuredContent.orders.every((o: { orderNumber: string }) => o.orderNumber.includes(RUN) && o.orderNumber.startsWith("A-")),
      "every order company A lists must be company A's",
    );
  });

  test("a list cursor from company B does not reveal company B's rows to company A", async () => {
    const b = toolsFor(B);
    const page = (await b("list_orders", { limit: 1 })) as any;
    const cursor = page.structuredContent.nextCursor;
    assert.ok(cursor, "company B needs a second page to produce a cursor");
    const a = (await toolsFor(A)("list_orders", { limit: 25, cursor })) as any;
    assert.ok(!textOf(a).includes(`B-${RUN}`), "company A must not see company B's orders through a foreign cursor");
  });

  test("not found is identical whether the row is missing or belongs to another company", async () => {
    const tools = toolsFor(A);
    const missing = await tools("create_order", {
      orderNumber: `NF-${RUN}-1`,
      customerEmail: `nobody-${RUN}@x.test`,
      items: [{ productName: A_PRODUCT, quantity: 1 }],
    });
    const other = await tools("create_order", {
      orderNumber: `NF-${RUN}-2`,
      customerEmail: `secret-b-${RUN}@b.test`,
      items: [{ productName: A_PRODUCT, quantity: 1 }],
    });
    assert.equal(other.isError, true);
    assert.equal(textOf(other).replace(`NF-${RUN}-2`, "N"), textOf(missing).replace(`NF-${RUN}-1`, "N"), "customer not-found must match");

    const missingProduct = await tools("create_order", {
      orderNumber: `NF-${RUN}-3`,
      customerName: A_CUSTOMER.name,
      items: [{ productName: `Missing ${RUN}`, quantity: 1 }],
    });
    const otherProduct = await tools("create_order", {
      orderNumber: `NF-${RUN}-4`,
      customerName: A_CUSTOMER.name,
      items: [{ productName: `BProduct ${RUN}`, quantity: 1 }],
    });
    assert.equal(
      textOf(otherProduct).replace(`BProduct ${RUN}`, "P").replace(`NF-${RUN}-4`, "N"),
      textOf(missingProduct).replace(`Missing ${RUN}`, "P").replace(`NF-${RUN}-3`, "N"),
      "product not-found must match",
    );
  });

  test("company A can place its own order, and it is saved at the current price", async () => {
    const r = (await toolsFor(A)("create_order", {
      orderNumber: `OK-${RUN}`,
      customerEmail: A_CUSTOMER.email,
      items: [{ productName: A_PRODUCT, quantity: 3 }],
    })) as any;
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal(r.structuredContent.total, "31.50");
  });
});

describe("matrix: the lesson 19.10 gaps", () => {
  test("neither role may TRUNCATE a business table", async () => {
    const who = await ownerDb.query("select current_user as u");
    for (const role of ["app_connector", who.rows[0].u]) {
      for (const table of ["sales.orders", "sales.order_items", "sales.products", "sales.customers", "sales.categories"]) {
        const r = await ownerDb.query(`select has_table_privilege($1, $2, 'TRUNCATE') as ok`, [role, table]);
        assert.equal(r.rows[0].ok, false, `${role} must not have TRUNCATE on ${table}`);
      }
    }
  });

  test("the connector cannot execute any SECURITY DEFINER function in sales, staging or public", async () => {
    const r = await ownerDb.query(`
      select p.proname, n.nspname
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('sales', 'staging', 'public') and p.prosecdef
         and has_function_privilege('app_connector', p.oid, 'EXECUTE')`);
    assert.deepEqual(r.rows, [], "app_connector can run a SECURITY DEFINER function");
  });

  test("every view in sales and staging runs as the caller, and the connector cannot read a materialized view", async () => {
    const views = await ownerDb.query(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('sales', 'staging') and c.relkind = 'v'
         and not coalesce(c.reloptions @> array['security_invoker=true'], false)`);
    assert.deepEqual(views.rows, [], "a view in sales or staging does not run as the caller");
    const mats = await ownerDb.query(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('sales', 'staging') and c.relkind = 'm'`);
    assert.deepEqual(mats.rows, [], "a materialized view in sales or staging is not covered by RLS");
  });

  test("the connector cannot read the staging tables at all", async () => {
    const r = await ownerDb.query(`
      select c.relname
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'staging' and c.relkind in ('r', 'p', 'v', 'm')
         and has_table_privilege('app_connector', c.oid, 'SELECT')`);
    assert.deepEqual(r.rows, [], "app_connector can read staging");
  });
});
