// db/tests/connector-role.test.mjs
//
// Checks the role the Worker connects as. It reads pg_roles through the OWNER
// connection (DATABASE_URL), because only the owner can see the attributes of
// every role. The test FAILS, never skips, if the connection string is missing:
// a silent skip would let an unsafe role ship.
//
// Run: npm run test:role

import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("DATABASE_URL is not set. Put the OWNER connection string in .dev.vars.");
}

const client = new pg.Client({ connectionString: url });
await client.connect();
const { rows } = await client.query(`
  select rolname,
         rolbypassrls,
         rolsuper,
         rolcreaterole,
         rolcreatedb,
         rolreplication,
         pg_has_role(rolname, 'neon_superuser', 'member') as in_neon_superuser
    from pg_roles
   where rolname = 'app_connector'
`);
await client.end();

test("app_connector exists", () => {
  assert.equal(rows.length, 1, "app_connector role is missing: run migration 0008 first");
});

const role = rows[0];

test("app_connector has NO BYPASSRLS (rolbypassrls must be false)", () => {
  assert.equal(
    role.rolbypassrls,
    false,
    "app_connector has BYPASSRLS, so every RLS policy is skipped for it. Recreate it with SQL, not in the Neon console.",
  );
});

test("app_connector is not a superuser and not in neon_superuser", () => {
  assert.equal(role.rolsuper, false, "app_connector is a superuser");
  assert.equal(role.in_neon_superuser, false, "app_connector is a member of neon_superuser (it inherits BYPASSRLS)");
});

test("app_connector cannot create roles, databases or replication slots", () => {
  assert.equal(role.rolcreaterole, false, "app_connector can create roles");
  assert.equal(role.rolcreatedb, false, "app_connector can create databases");
  assert.equal(role.rolreplication, false, "app_connector has REPLICATION");
});
