-- 0003: billing (copied from step 20).
--
-- company_billing: the plan each company is on, and the Stripe event time of the last
--   plan change applied. A company with no row is on the free plan.
-- checkout_sessions: each Checkout session we created, with the company and the plan
--   it was for. The webhook finds the company from here, never from metadata.
-- stripe_events: each Stripe event ID processed once (a repeat is ignored).
--
-- Row-level security is forced on all three, with the company in USING and WITH CHECK,
-- like the Stockroom tables. Two extra policies let the webhook look up ONE row, by
-- the session ID or the subscription ID it sets for that single transaction. Nothing
-- else can read across companies, and the policies match only the value set.
--
-- Every statement is idempotent on purpose. A capstone branch is usually created from
-- the step 20 branch, which already ran step 20's 0018_billing.sql and 0019_billing_grants.sql,
-- so these tables already exist there. On a fresh branch they are created here. Either
-- way this file records itself and leaves one identical set of tables, policies and grants.

create schema if not exists sales;

create table if not exists sales.company_billing (
  org_id                    text        primary key,
  plan                      text        not null default 'free' check (plan in ('free', 'pro', 'team')),
  plan_changed_event_created bigint     not null default 0,
  stripe_subscription_id    text
);

create table if not exists sales.checkout_sessions (
  org_id                text        not null,
  session_id            text        primary key,
  plan                  text        not null check (plan in ('pro', 'team')),
  created_at            timestamptz not null default now()
);

create table if not exists sales.stripe_events (
  org_id       text        not null,
  event_id     text        primary key,
  received_at  timestamptz not null default now()
);

alter table sales.company_billing enable row level security;
alter table sales.company_billing force row level security;
drop policy if exists tenant_isolation on sales.company_billing;
create policy tenant_isolation on sales.company_billing for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table sales.checkout_sessions enable row level security;
alter table sales.checkout_sessions force row level security;
drop policy if exists tenant_isolation on sales.checkout_sessions;
create policy tenant_isolation on sales.checkout_sessions for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
drop policy if exists session_lookup on sales.checkout_sessions;
create policy session_lookup on sales.checkout_sessions for select
  using (session_id = current_setting('app.checkout_session', true));

alter table sales.stripe_events enable row level security;
alter table sales.stripe_events force row level security;
drop policy if exists tenant_isolation on sales.stripe_events;
create policy tenant_isolation on sales.stripe_events for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The subscription lookup reads company_billing, by the subscription ID set for one transaction.
drop policy if exists subscription_lookup on sales.company_billing;
create policy subscription_lookup on sales.company_billing for select
  using (stripe_subscription_id = current_setting('app.stripe_subscription', true));

revoke all on sales.company_billing, sales.checkout_sessions, sales.stripe_events from public;

-- The Worker reaches these tables as app_connector (Hyperdrive, no BYPASSRLS).
-- Guarded, because the role is created by hand in the Cloudflare/Neon setup and
-- does not exist in the PGlite tests (they create their own app_user role).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_connector') then
    execute 'grant usage on schema sales to app_connector';
    execute 'grant select, insert, update on sales.company_billing to app_connector';
    execute 'grant select, insert on sales.checkout_sessions to app_connector';
    execute 'grant select, insert on sales.stripe_events to app_connector';
    execute 'revoke truncate on all tables in schema sales from app_connector';
  end if;
end $$;
