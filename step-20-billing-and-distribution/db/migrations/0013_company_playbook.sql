-- 0013: company playbook settings (step 10). One row per company: a sales
-- target, product terms and sign-off steps, as plain text with hard length
-- limits. The server renders them into the company-playbook skill as quoted
-- data. They are never executed or treated as instructions.
--
-- Same protection as every sales table: forced row-level security, with the
-- company in USING and WITH CHECK. The connector can read and write it, and
-- cannot delete it.

create table sales.company_playbook (
  org_id        text primary key,
  version       integer not null default 1 check (version > 0),
  sales_target  text check (sales_target is null or char_length(sales_target) <= 300),
  product_terms text check (product_terms is null or char_length(product_terms) <= 800),
  signoff_steps text check (signoff_steps is null or char_length(signoff_steps) <= 600),
  updated_at    timestamptz not null default now()
);

alter table sales.company_playbook enable row level security;
alter table sales.company_playbook force row level security;

create policy tenant_isolation on sales.company_playbook for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales.company_playbook from public;
grant select, insert, update on sales.company_playbook to app_connector;
