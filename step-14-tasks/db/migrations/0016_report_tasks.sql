-- 0016: tasks for sales reports (step 14).
--
-- A report can now cover more than one calendar year, so it records how many
-- months it spans and, for a report longer than a year, how many orders it
-- expects to read (the number the confirmation form shows). A report can also
-- end as 'cancelled', because a chat task can be cancelled.
--
-- Safe to run on a database that already has 0015: every statement is additive.

alter table sales.reports
  add column if not exists report_months integer not null default 12
    check (report_months between 1 and 36);

alter table sales.reports
  add column if not exists expected_orders bigint
    check (expected_orders is null or expected_orders >= 0);

alter table sales.reports drop constraint if exists sales_reports_status_check;

alter table sales.reports
  add constraint sales_reports_status_check
  check (status in ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
