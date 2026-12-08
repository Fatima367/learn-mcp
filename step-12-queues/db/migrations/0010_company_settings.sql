-- 0010: per-company settings (step 07, prompt 5).
--
-- One row per company: currency, the month its fiscal year starts, and the
-- sales threshold the assistant watches. It is business configuration, so it
-- lives in Neon with every other business table — NOT in D1 (auth data) and
-- NOT in KV (only ever a cache of what is stored here).
--
-- Row-level security behaves exactly as on sales.*: the worker sets the
-- company once per transaction through forTenant(), and both USING and
-- WITH CHECK compare org_id against it, so a company can neither read nor
-- write another company's settings — even if a query forgot its WHERE clause.
-- With no company set, current_setting(..., true) is null and no row matches.
--
-- No foreign key to D1's organization table: D1 and Neon are two different
-- databases and cannot reference each other. org_id is matched by value.

create table sales.company_settings (
  org_id                   text primary key,
  currency                 text not null default 'USD'
                             check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month  smallint not null default 1
                             check (fiscal_year_start_month between 1 and 12),
  sales_threshold          numeric(14,2) not null default 10000
                             check (sales_threshold >= 0),
  -- Who last changed the row (a user ID from D1; no cross-database FK).
  updated_by               text,
  updated_at               timestamptz not null default now()
);

alter table sales.company_settings enable row level security;
alter table sales.company_settings force row level security;

create policy tenant_isolation on sales.company_settings for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector role may read and upsert this company's own settings. It is
-- never granted DELETE (the table has one row per company; removing settings
-- means going back to the defaults, not dropping the row).
grant select, insert, update on sales.company_settings to app_connector;
