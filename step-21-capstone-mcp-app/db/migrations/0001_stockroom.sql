-- 0001: Stockroom Inventory business data (Neon Postgres). Step 21.
--
-- Every table carries org_id. Row-level security is FORCED on each, with the company
-- in USING and WITH CHECK, read from app.tenant_id, which src/db.ts sets per transaction.
-- A query that names another company's ID matches no rows, so it looks "not found".
--
-- 3NF: stock on hand is never stored. It is the sum of stock_movements, exposed as the
-- view stock_on_hand (security_invoker, so the caller's row-level security applies).

create table suppliers (
  org_id          text        not null,
  id              uuid        not null default gen_random_uuid(),
  name            text        not null check (length(name) between 1 and 200),
  email           text,
  lead_time_days  int         not null default 7 check (lead_time_days between 0 and 365),
  terms           text        not null default '' check (length(terms) <= 4000),
  primary key (org_id, id),
  unique (org_id, name)
);

create table locations (
  org_id  text not null,
  id      uuid not null default gen_random_uuid(),
  name    text not null check (length(name) between 1 and 120),
  primary key (org_id, id),
  unique (org_id, name)
);

create table products (
  org_id         text          not null,
  id             uuid          not null default gen_random_uuid(),
  sku            text          not null check (length(sku) between 1 and 64),
  name           text          not null check (length(name) between 1 and 200),
  unit           text          not null default 'each' check (length(unit) between 1 and 20),
  supplier_id    uuid,
  unit_cost      numeric(12,2) not null default 0 check (unit_cost >= 0),
  reorder_point  int           not null default 0 check (reorder_point >= 0),
  reorder_qty    int           not null default 0 check (reorder_qty >= 0),
  primary key (org_id, id),
  unique (org_id, sku),
  foreign key (org_id, supplier_id) references suppliers (org_id, id)
);

create table stock_movements (
  org_id           text        not null,
  id               uuid        not null default gen_random_uuid(),
  product_id       uuid        not null,
  location_id      uuid        not null,
  qty_change       int         not null check (qty_change <> 0),
  reason           text        not null check (reason in ('receipt', 'sale', 'adjustment', 'transfer', 'count')),
  idempotency_key  text        not null check (length(idempotency_key) between 1 and 200),
  actor_id         text        not null,
  created_at       timestamptz not null default now(),
  primary key (org_id, id),
  unique (org_id, idempotency_key),
  foreign key (org_id, product_id) references products (org_id, id),
  foreign key (org_id, location_id) references locations (org_id, id)
);

create table purchase_orders (
  org_id        text        not null,
  id            uuid        not null default gen_random_uuid(),
  supplier_id   uuid        not null,
  status        text        not null default 'draft'
                check (status in ('draft', 'submitted', 'approved', 'cancelled', 'received')),
  created_by    text        not null,
  approved_by   text,
  created_at    timestamptz not null default now(),
  approved_at   timestamptz,
  primary key (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  check (approved_by is null or approved_by <> created_by)
);

create table purchase_order_lines (
  org_id      text          not null,
  id          uuid          not null default gen_random_uuid(),
  po_id       uuid          not null,
  product_id  uuid          not null,
  qty         int           not null check (qty > 0),
  unit_cost   numeric(12,2) not null check (unit_cost >= 0),
  primary key (org_id, id),
  unique (org_id, po_id, product_id),
  foreign key (org_id, po_id) references purchase_orders (org_id, id) on delete cascade,
  foreign key (org_id, product_id) references products (org_id, id)
);

create table documents (
  org_id       text        not null,
  id           uuid        not null default gen_random_uuid(),
  title        text        not null check (length(title) between 1 and 200),
  kind         text        not null check (kind in ('supplier_terms', 'return_policy', 'product_sheet')),
  supplier_id  uuid,
  created_at   timestamptz not null default now(),
  primary key (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id)
);

create table import_jobs (
  org_id       text        not null,
  id           uuid        not null default gen_random_uuid(),
  kind         text        not null check (kind in ('stock_count')),
  status       text        not null check (status in ('done', 'partial')),
  rows_total   int         not null check (rows_total >= 0),
  rows_ok      int         not null check (rows_ok >= 0),
  rows_failed  int         not null check (rows_failed >= 0),
  failures     jsonb       not null default '[]'::jsonb,
  created_by   text        not null,
  created_at   timestamptz not null default now(),
  primary key (org_id, id)
);

-- Stock on hand, computed from the movements, never stored.
create view stock_on_hand with (security_invoker = true) as
  select org_id, product_id, sum(qty_change)::int as on_hand
  from stock_movements
  group by org_id, product_id;

-- Row-level security on every table, forced (the owner is subject to it too).
do $$
declare t text;
begin
  foreach t in array array['suppliers', 'locations', 'products', 'stock_movements',
                           'purchase_orders', 'purchase_order_lines', 'documents', 'import_jobs']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I for all '
      'using (org_id = current_setting(''app.tenant_id'', true)) '
      'with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

create index products_supplier_idx on products (org_id, supplier_id);
create index movements_product_idx on stock_movements (org_id, product_id);
create index po_supplier_idx on purchase_orders (org_id, supplier_id);
create index po_lines_po_idx on purchase_order_lines (org_id, po_id);

revoke all on suppliers, locations, products, stock_movements, purchase_orders,
  purchase_order_lines, documents, import_jobs from public;
