-- 0008: least-privilege connector role and row-level security (step 6).
--
-- One rule for every role, the owner included: a row is visible or writable
-- only when its org_id equals the company set for this transaction with
--   select set_config('app.tenant_id', <company>, true)
-- With no company set, current_setting(..., true) is null, so no row matches
-- and the query sees nothing (fails closed).
--
-- Roles:
--   owner (runs migrations and seeds): subject to the same policy, because
--     FORCE applies it to the table owner. Migrations and seeds therefore set
--     the company before writing a company's rows. The owner string is never
--     given to the Worker.
--   app_connector (the Worker, through Hyperdrive): reads and writes business
--     rows, cannot change the schema, cannot truncate, no BYPASSRLS.
--
-- The connector role is created here, in SQL, on purpose. Roles made in the
-- Neon console, CLI or API join neon_superuser, which carries BYPASSRLS, so
-- every policy would be skipped. This file never sets a password.

create role app_connector login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_connector' and rolbypassrls) then
    raise exception 'app_connector must not have BYPASSRLS.';
  end if;
  if pg_has_role('app_connector', 'neon_superuser', 'member') then
    raise exception 'app_connector must not be a member of neon_superuser.';
  end if;
end $$;

-- Nothing for PUBLIC: no role gets schema rights by default.
revoke all on schema sales from public;
revoke all on schema staging from public;
revoke all on all tables in schema sales from public;
revoke all on all tables in schema staging from public;
revoke all on all functions in schema sales from public;

-- The connector sees only the normalized sales schema. The staging tables have
-- no org_id column, so the connector gets no access to them at all.
revoke all on schema staging from app_connector;

grant usage on schema sales to app_connector;
grant select on sales.categories, sales.customers, sales.products,
                sales.orders, sales.order_items to app_connector;
-- Insert only for now: create_order writes new rows. No update or delete.
grant insert on sales.orders, sales.order_items, sales.customers, sales.products to app_connector;

-- Force RLS on every business table, so the policy also applies to the owner.
alter table sales.categories   enable row level security;
alter table sales.categories   force row level security;
alter table sales.customers    enable row level security;
alter table sales.customers    force row level security;
alter table sales.products     enable row level security;
alter table sales.products     force row level security;
alter table sales.orders       enable row level security;
alter table sales.orders       force row level security;
alter table sales.order_items  enable row level security;
alter table sales.order_items  force row level security;

-- One policy for all roles (no TO clause means PUBLIC). USING hides other
-- companies' rows from reads, updates and deletes. WITH CHECK refuses to write
-- a row for another company. Without WITH CHECK, PostgreSQL would check new
-- rows with USING, so the explicit clause is required.
create policy tenant_isolation on sales.categories for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.customers for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.products for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.orders for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.order_items for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE is not covered by row-level security, so neither role may have it.
revoke truncate on all tables in schema sales from app_connector;
revoke truncate on all tables in schema staging from app_connector;
do $$
begin
  execute format('revoke truncate on all tables in schema sales from %I', current_user);
  execute format('revoke truncate on all tables in schema staging from %I', current_user);
end $$;

-- Guards for lesson 19.10. The migration fails rather than ship one of these:
--   * a view in sales that does not run as the caller (security_invoker)
--     would read with the owner's rights,
--   * a materialized view is not covered by row-level security at all,
--   * a SECURITY DEFINER function runs with the owner's rights.
do $$
begin
  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('sales', 'staging') and c.relkind = 'm'
  ) then
    raise exception 'Materialized views in sales or staging are not covered by RLS. Remove them.';
  end if;
  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('sales', 'staging') and c.relkind = 'v'
       and not coalesce(c.reloptions @> array['security_invoker=true'], false)
  ) then
    raise exception 'Views in sales or staging must be created WITH (security_invoker = true).';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('sales', 'staging') and p.prosecdef
  ) then
    raise exception 'SECURITY DEFINER functions in sales or staging are not allowed.';
  end if;
end $$;

revoke execute on all functions in schema sales from app_connector;
