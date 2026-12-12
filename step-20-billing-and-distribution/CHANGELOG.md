# Changelog

## 0.20.0 — step 20: billing and distribution

- Three plans (Free, Pro, Team) with monthly units and a per-minute limit. A report costs 10 units per month it covers, so a year-long report is priced by the work it does.
- A plan check and usage count at the start of every tool call (`planGate`). A company that cannot be read fails closed.
- Usage is counted in one Durable Object per company (`org:<orgId>:usage`, named by `tenant.ts`). Counting is synchronous, so concurrent calls cannot pass the limit.
- `get_my_plan` (plan card, no checkout) and `upgrade_plan` (owner or admin only, Stripe Checkout outside the chat, URL-mode prompt with a link fallback).
- Stripe webhook (`/stripe/webhook`): verifies the signature, finds the company from the stored checkout session (never from metadata), processes each event once, and ignores events older than the last change.
- Narrow lookups for the webhook (`lookupByBillingKey`): they set one transaction value and read one row, under row-level security.
- Queued reports and imports record the plan they were queued on, and stop at their next run-time check if it changes.
- Confirmation before a large call (25% or more of the monthly allowance).
- ChatGPT listing mode (`LISTING_MODE=chatgpt`): no upgrade tool, no upgrade wording.
- Every tool has a title (filled in from its name when missing), checked by a test.
- Distribution pack (`DISTRIBUTION.md`): both checklists, privacy and terms drafts, reviewer accounts, screenshots, manual steps.

## 0.19.0 — step 20: generative UI dashboard

- New read-only tools: `get_kpis`, `forecast_sales`, `compare_periods` and `build_dashboard` (panels from a fixed list of six). Each has an explicit scope.
- Widget library (`widgets/shared/library.tsx`): KPI row and card, data table, bar chart (forecast bars striped), form field, panel. The orders table and sales chart now use it.
- New widgets: key numbers (`ui://sales/kpi-cards.html`), comparison table (`ui://sales/data-table.html`), dashboard (`ui://sales/dashboard.html`). The four existing widget URIs are unchanged.
- Skill `monthly-sales-review` 1.1.0: a section that maps each intent to tools and widgets (`INTENTS.md`).
- 20 dashboard eval prompts with an opt-in widget check (`npm run evals:dashboard`).
- SQL for the dashboard runs in PGlite in tests, including a check that one company never sees another's rows.
- Fixed a join-order bug in the customer comparison query, found by the SQL tests.

Versions follow semantic versioning: `MAJOR.MINOR.PATCH`. A release is the git tag `vX.Y.Z` on `main` and the matching version in `package.json`.

## 0.18.0 — step 20: deploy and test

- Three environments: `dev`, `staging` and `production`, each with its own D1, KV, Hyperdrive, Queues, Workflow and Durable Objects.
- `deploy:dev`, `deploy:staging` and `deploy:production` (production needs `ALLOW_PRODUCTION=1`, which CI sets only after approval). A bare `npm run deploy` now refuses on purpose.
- `guard-env.sh` blocks a deploy while `wrangler.jsonc` still has `REPLACE_` placeholders.
- `check-secrets.sh` scans tracked files for secret-like values, with a reviewed allowlist.
- CI: tests on every push. A merge to `main` migrates and deploys staging, runs the evals against staging, and blocks on a pass-rate drop (`eval-gate.mjs`). Production waits for a manual approval.
- Architecture rule R5 fixed: the company events object name is built by one helper (`companyEventsObjectName` in `tenant.ts`). Rule R8 dropped from the grep check; the runtime test covers tool inputs instead.
- Manual test plan for all 35 tools and 4 widgets in claude.ai, Claude Desktop and ChatGPT.
- Release checklist, rollback runbook and this changelog.

## 0.17.0 — step 17: testing, evals and observability

- Workers-runtime test suite (311 tests), two-user MCP integration tests, 30 eval prompts with two runners, structured audit logs with `requestId`, Workers Logs and traces, architecture check.

## 0.16.0 — step 16: security hardening

- Threat model, token checks, per-tool scopes, confirmations for destructive tools, output marked as untrusted.
