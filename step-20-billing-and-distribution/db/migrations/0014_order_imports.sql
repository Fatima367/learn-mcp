-- 0014: bulk order imports (step 12). One row per import, and one row per CSV
-- line once it has been handled, so every line is recorded exactly once.
--
-- Idempotence lives in the primary key: (org_id, import_id, row_no). A retried
-- queue message checks for its row first and skips rows already recorded, so a
-- retry can never create a second order for the same line.
--
-- Same protection as the other sales tables: forced row-level security with the
-- company in USING and WITH CHECK. The connector may read, insert and update
-- the import status, and may not delete.

create table sales.order_imports (
  org_id         text        not null,
  id             uuid        not null,
  started_by     text        not null,
  status         text        not null check (status in ('queued', 'refused')),
  refusal_reason text        check (refusal_reason is null or char_length(refusal_reason) <= 400),
  total_rows     integer     not null check (total_rows > 0 and total_rows <= 500),
  created_at     timestamptz not null default now(),
  primary key (org_id, id)
);

create table sales.order_import_rows (
  org_id       text    not null,
  import_id    uuid    not null,
  row_no       integer not null check (row_no > 0),
  status       text    not null check (status in ('ok', 'failed')),
  reason       text    check (reason is null or char_length(reason) <= 400),
  order_number text,
  primary key (org_id, import_id, row_no),
  foreign key (org_id, import_id) references sales.order_imports (org_id, id)
);

alter table sales.order_imports enable row level security;
alter table sales.order_imports force row level security;
alter table sales.order_import_rows enable row level security;
alter table sales.order_import_rows force row level security;

create policy tenant_isolation on sales.order_imports for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.order_import_rows for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales.order_imports from public;
revoke all on sales.order_import_rows from public;
grant select, insert, update on sales.order_imports to app_connector;
grant select, insert on sales.order_import_rows to app_connector;
