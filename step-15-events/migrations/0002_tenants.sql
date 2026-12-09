-- Step 07, prompt 3: which isolation tier each company is on.
--
-- This lives in D1 beside the membership tables, not in Neon, because the tier
-- must be known BEFORE a Neon connection exists to choose: it is what decides
-- whether the next query goes through the shared Hyperdrive config or through
-- the company's own config (prompt 4's tenant router). It is tenancy
-- configuration about a company, not business rows; sales rows stay in Neon.
--
-- Every company is shared-tier unless a row says otherwise, so old companies
-- keep working with no backfill: resolveTenant() reads this with a LEFT JOIN
-- and defaults a missing row to 'shared'.
--
-- Prompt 4 extends this table with the enterprise database binding name.

create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise'))
);
