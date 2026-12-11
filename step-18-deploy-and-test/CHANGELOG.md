# Changelog

Versions follow semantic versioning: `MAJOR.MINOR.PATCH`. A release is the git tag `vX.Y.Z` on `main` and the matching version in `package.json`.

## 0.18.0 — step 18: deploy and test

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
