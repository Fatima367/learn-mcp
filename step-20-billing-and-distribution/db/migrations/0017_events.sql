-- 0017: events (step 15).
--
-- outbox: one row per event, written in the SAME transaction as the change that
--   caused it (the transactional outbox pattern). A rolled-back order leaves no
--   row. event_key makes each event happen once: an order is announced once, and a
--   threshold is crossed once per month, because a second insert with the same key
--   does nothing.
-- event_deliveries: one row per (event, recipient) claimed before a webhook is sent,
--   so a duplicate queue message does not send the webhook twice.
-- monthly_thresholds: the per-company monthly revenue target that triggers
--   sales.threshold_reached.
--
-- Same protection as the other sales tables: forced row-level security with the
-- company in USING and WITH CHECK.

create table sales.outbox (
  org_id      text        not null,
  id          bigint      generated always as identity,
  event_name  text        not null check (event_name in ('order.created', 'sales.threshold_reached')),
  event_key   text        not null check (char_length(event_key) <= 120),
  payload     jsonb       not null,
  created_at  timestamptz not null default now(),
  published_at timestamptz,
  attempts    integer     not null default 0 check (attempts >= 0),
  primary key (org_id, id),
  unique (org_id, event_key)
);

create table sales.event_deliveries (
  org_id      text        not null,
  outbox_id   bigint      not null,
  user_id     text        not null,
  status      text        not null check (status in ('claimed', 'sent')),
  claimed_at  timestamptz not null default now(),
  primary key (org_id, outbox_id, user_id),
  foreign key (org_id, outbox_id) references sales.outbox (org_id, id)
);

create table sales.monthly_thresholds (
  org_id       text   primary key,
  amount_cents bigint not null check (amount_cents > 0)
);

alter table sales.outbox enable row level security;
alter table sales.outbox force row level security;
alter table sales.event_deliveries enable row level security;
alter table sales.event_deliveries force row level security;
alter table sales.monthly_thresholds enable row level security;
alter table sales.monthly_thresholds force row level security;

create policy tenant_isolation on sales.outbox for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.event_deliveries for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.monthly_thresholds for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales.outbox from public;
revoke all on sales.event_deliveries from public;
revoke all on sales.monthly_thresholds from public;
grant select, insert, update on sales.outbox to app_connector;
grant select, insert, update, delete on sales.event_deliveries to app_connector;
grant select, insert, update on sales.monthly_thresholds to app_connector;
