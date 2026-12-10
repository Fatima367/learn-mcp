-- 0015: sales reports (step 13). One row per report run, keyed by the Workflow
-- instance ID, so a run and its report are the same thing. The totals are stored
-- as JSON (integer cents inside), and the summary as text.
--
-- Same protection as the other sales tables: forced RLS, company in USING and
-- WITH CHECK. The owner is the user who started the run; the tools also filter
-- on it, so a user only sees their own runs.

create table sales.reports (
  org_id        text        not null,
  id            uuid        not null,
  owner_user_id text        not null,
  report_year   integer     not null check (report_year between 2000 and 2100),
  status        text        not null check (status in ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  stage         text        check (stage is null or char_length(stage) <= 80),
  summary       text        check (summary is null or char_length(summary) <= 1200),
  totals        jsonb,
  error         text        check (error is null or char_length(error) <= 400),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  primary key (org_id, id)
);

alter table sales.reports enable row level security;
alter table sales.reports force row level security;

create policy tenant_isolation on sales.reports for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales.reports from public;
grant select, insert, update on sales.reports to app_connector;
