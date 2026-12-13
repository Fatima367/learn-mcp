// The billing tables and their row-level security, run in PGlite as an ORDINARY role
// (a superuser would skip row-level security, so the test would prove nothing).
// It checks: a company sees only its own plan; the webhook's narrow lookups return only
// the one row they name; with no lookup value set, the webhook sees nothing; and a repeat
// event is recorded once.
// Run with: npm run test:billing-sql
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION = readFileSync(new URL("../migrations/0003_billing.sql", import.meta.url), "utf8");

async function setup() {
  const db = new PGlite();
  await db.exec("create schema sales;");
  await db.exec(MIGRATION);
  await db.exec(`
    create role app_user login;
    grant usage on schema sales to app_user;
    grant select, insert, update, delete on all tables in schema sales to app_user;
    insert into sales.company_billing (org_id, plan, plan_changed_event_created, stripe_subscription_id) values
      ('A', 'pro', 100, 'sub_A'), ('B', 'team', 100, 'sub_B');
    insert into sales.checkout_sessions (org_id, session_id, plan) values
      ('A', 'cs_A', 'pro'), ('B', 'cs_B', 'team');
  `);
  return db;
}

/** Run one statement as the app role, with optional settings for this transaction. */
async function asAppUser(db, settings, sql, params = []) {
  await db.exec("begin; set local role app_user;");
  try {
    for (const [name, value] of Object.entries(settings)) {
      await db.query("select set_config($1, $2, true)", [name, value]);
    }
    const r = await db.query(sql, params);
    await db.exec("commit;");
    return r.rows;
  } catch (err) {
    await db.exec("rollback;").catch(() => undefined);
    throw err;
  }
}

test("a company sees only its own plan", async () => {
  const db = await setup();
  const rows = await asAppUser(db, { "app.tenant_id": "A" }, "select org_id, plan from sales.company_billing order by org_id");
  assert.deepEqual(rows, [{ org_id: "A", plan: "pro" }]);
  await db.close();
});

test("with no company set, a plan is invisible", async () => {
  const db = await setup();
  const rows = await asAppUser(db, {}, "select org_id from sales.company_billing");
  assert.equal(rows.length, 0);
  await db.close();
});

test("the webhook's session lookup returns only the one session it names", async () => {
  const db = await setup();
  const rows = await asAppUser(db, { "app.checkout_session": "cs_A" }, "select org_id, plan from sales.checkout_sessions where session_id = $1", ["cs_A"]);
  assert.deepEqual(rows, [{ org_id: "A", plan: "pro" }]);
  // Asking for B's session with A's lookup value set returns nothing: B's record stays hidden.
  const other = await asAppUser(db, { "app.checkout_session": "cs_A" }, "select org_id from sales.checkout_sessions where session_id = $1", ["cs_B"]);
  assert.equal(other.length, 0);
  await db.close();
});

test("with no session value set, the webhook cannot read any session record", async () => {
  const db = await setup();
  const rows = await asAppUser(db, {}, "select org_id from sales.checkout_sessions");
  assert.equal(rows.length, 0);
  await db.close();
});

test("the subscription lookup returns only the company for that subscription", async () => {
  const db = await setup();
  const rows = await asAppUser(db, { "app.stripe_subscription": "sub_B" }, "select org_id from sales.company_billing where stripe_subscription_id = $1", ["sub_B"]);
  assert.deepEqual(rows, [{ org_id: "B" }]);
  await db.close();
});

test("a repeated Stripe event is recorded once", async () => {
  const db = await setup();
  const first = await asAppUser(db, { "app.tenant_id": "A" }, "insert into sales.stripe_events (org_id, event_id) values ($1, $2) on conflict (event_id) do nothing returning event_id", ["A", "evt_1"]);
  const second = await asAppUser(db, { "app.tenant_id": "A" }, "insert into sales.stripe_events (org_id, event_id) values ($1, $2) on conflict (event_id) do nothing returning event_id", ["A", "evt_1"]);
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
  await db.close();
});

test("a company cannot change another company's plan, or insert a row for it", async () => {
  const db = await setup();
  // An UPDATE that matches only another company's row changes nothing (no error, no row seen).
  await asAppUser(db, { "app.tenant_id": "A" }, "update sales.company_billing set plan = 'free' where org_id = 'B'");
  const check = await asAppUser(db, { "app.tenant_id": "B" }, "select plan from sales.company_billing");
  assert.equal(check[0].plan, "team");
  // An INSERT that names another company is refused by the policy's check clause.
  await assert.rejects(
    () => asAppUser(db, { "app.tenant_id": "A" }, "insert into sales.company_billing (org_id, plan) values ('B', 'free')"),
    /row-level security/i,
  );
  await db.close();
});
