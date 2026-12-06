-- Step 07, prompt 4: the tenant router needs to know WHICH database an
-- enterprise company's data lives in.
--
-- database_binding is the name of this Worker's Hyperdrive binding for that
-- company (e.g. 'HYPERDRIVE_ACME'). It is a name, never a connection string:
-- secrets stay in wrangler.jsonc ids plus wrangler secret / .dev.vars, never
-- in a table. Shared-tier companies keep NULL and use the shared config.
--
-- The check constraint makes the pairing fail closed at the database level:
-- a row cannot claim to be enterprise without naming its binding, so the
-- router can never find an enterprise company with nowhere to connect.
--
-- SQLite (which D1 is) cannot ALTER TABLE ... ADD CONSTRAINT, so this rebuilds
-- the table — the documented SQLite way to change a table's constraints. The
-- copy keeps any rows that already exist; in a fresh database there are none.

alter table "tenants" rename to "tenants_before_0003";

create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "database_binding" text,
  check ("tier" <> 'enterprise' or "database_binding" is not null)
);

insert into "tenants" ("org_id", "tier")
  select "org_id", "tier" from "tenants_before_0003";

drop table "tenants_before_0003";
