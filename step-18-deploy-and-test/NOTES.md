# Step 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

**Live `/mcp` URL:** `https://learn-mcp-step-18.fatimafs.workers.dev/mcp`


## What I built

- **Three environments** in `wrangler.jsonc`: `dev`, `staging` and `production` (production is also the top-level config). Each environment has its own D1 auth database, Neon branch, KV namespace, Hyperdrive config, Queues (events, order imports and the dead-letter queue), the `UserState` and `CompanyEvents` Durable Objects, the `SalesReportWorkflow`, and the AI binding.
- **Deploy and migrate scripts** per environment: `deploy:dev`, `deploy:staging`, `deploy:production`, `migrate:dev`, `migrate:staging`, `migrate:production`. A bare `npm run deploy` refuses on purpose.
- **Guards:** `guard-env.sh` blocks a deploy while the config still has `REPLACE_` placeholders, and blocks production unless `ALLOW_PRODUCTION=1` is set (only the CI job sets it).
- **Secret scan:** `check-secrets.sh` fails if a tracked file holds a secret-like value. It has a reviewed allowlist, and a self-test proved it still catches a realistic leaked key.
- **CI** (`.github/workflows/ci.yml`): every push runs the secret scan, the architecture check and the tests. A merge to `main` migrates and deploys staging, runs the evals against staging, and blocks the release if the pass rate drops (`eval-gate.mjs`). Production waits for a manual approval in the `production` environment.
- **Manual test plan** (`MANUAL-TEST-PLAN.md`): all 35 tools and 4 widgets, in claude.ai, Claude Desktop and ChatGPT, plus isolation checks.
- **Release checklist** (`RELEASE.md`), **changelog** (`CHANGELOG.md`) and **practice rollback** runbook (`PRACTICE-ROLLBACK.md`).
- **Architecture:** rule R5 fixed by moving the company events name into one helper in `tenant.ts`. Rule R8 dropped from the grep, because the runtime test covers real tool inputs.

## Deploy and test in plain words

- **Environments:** Isolated configs and databases per stage, so a staging mistake cannot reach production users.
- **CI/CD:** Tests run automatically on every push, and deploys happen only when they pass. Staging deploys on every merge to `main`; production waits for a required reviewer.
- **Rollback:** Returning production to the previous version in one step, with a rollout in 10%, then 50%, then 100%.
- **Cross-client testing:** Same server, different hosts. Verify behavior in each, because each client renders widgets differently.

## The pipeline in words

| When | What runs | What it means |
| --- | --- | --- |
| every push | secret scan, architecture check, tests | A secret or a broken rule stops the push. |
| merge to `main` | migrate + deploy staging, then evals, then the gate | Staging gets the change, but the release is blocked if the eval pass rate drops. |
| after manual approval | migrate + deploy production | The human gate; production waits for the required reviewer. |

The eval job currently has `continue-on-error: true` (there is no Anthropic key on the free GitHub account yet). Add the key to the workflow's secrets and the job will gate for real. The gate itself still fails closed: a missing result or a missing baseline blocks production, on purpose.

## The guard and the secret scan

- `guard-env.sh` checks that the environment name is valid and that `wrangler.jsonc` still has no `REPLACE_` placeholders for that environment.
- `check-secrets.sh` scans tracked files for secret-like values, using a reviewed allowlist. It blocks commits with leaked keys and has a self-test that proved it still catches realistic leaked keys.

## The eval gate

`eval-gate.mjs` reads `evals/baseline.json` and `evals/results/latest-choice.json`. It FAILS (blocks production) when:

- there is no result file (the eval did not run),
- the baseline is not set yet (fail closed: production is blocked until a human sets it),
- the pass rate is more than 5 percentage points below the baseline.

The floor is `baseline.pass_rate - MAX_DROP`, where `MAX_DROP` defaults to 0.05.

## Creating the environments and resources

- **Branch tree:** `main` → `step-17` → `step-18` (production) → `step-18-dev` (local dev) → `step-18-staging` (staging). Data never crosses between environments.
- **Connection strings:** Each environment gets its own Hyperdrive config pointing at its Neon branch. The `DATABASE_URL` environment variable is set per session, not in files.
- **Cloudflare resources per environment:** queues `learn-mcp-step-18-*-events`, `*-order-imports` and `*-order-imports-dlq`; KV namespace `NOTES`; D1 `learn-mcp-step-18-*-auth`; Hyperdrive `learn-mcp-step-18-*-staging` and `learn-mcp-step-18-*-production`.

## How to run it

**Local checks (no accounts needed):**

```powershell
cd step-18-deploy-and-test
npm ci
npm test                    # 311 tests should pass
npm run check:architecture  # must pass
npm run check:secrets       # must pass
```

**Set up one environment at a time (staging first, production last):**

1. Log in: `npx wrangler login`
2. Create the environment's queues, KV namespace and D1 database (paste the printed ids into the `env.<name>` block of `wrangler.jsonc`).
3. Create the Neon branches (console) and the Hyperdrive config using the connector string.
4. Apply the auth migrations: `npx wrangler d1 migrations apply learn-mcp-step-18-staging-auth --remote --env staging`.
5. Make the local secrets: run the random-bytes command twice, copy `.dev.vars.example` to `.dev.vars`, paste the values as `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET`, fill in the other names with the environment's values.
6. Migrate: `$env:DATABASE_URL = '<owner string, step-18-staging>'` then `npm run migrate:staging`.
7. Deploy: `npm run deploy:staging`.
8. Set the environment's secrets on Cloudflare: `npx wrangler secret put BETTER_AUTH_SECRET --env staging`, `npx wrangler secret put REQUEST_STATE_SECRET --env staging`, and `npx wrangler secret put STAGING_MCP_TOKEN --env staging` (get the token after signing in to staging `/mcp`).
9. Test the staging server with the MCP Inspector (optional): `npx @modelcontextprotocol/inspector`, pointing at the staging `/mcp` URL.
10. Add `ANTHROPIC_API_KEY`, `STAGING_MCP_URL` and `STAGING_MCP_TOKEN` to `.dev.vars`, run `npm run evals`, copy `pass_rate` from `evals/results/latest-choice.json` into `evals/baseline.json`, then run `npm run gate:evals`.

Production is the same, with `--env production` and the production resource names; do not run `deploy:production` by hand. `ALLOW_PRODUCTION=1` is set only inside the CI job after approval.

**GitHub setup (once):**

You need two different tokens before you can set up CI:

| Token | Where it comes from | Used by |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare Dashboard → My Profile → API Tokens → Create Token (Workers Scripts + D1 edit, plus your account) | GitHub Actions to deploy the Worker |
| `STAGING_MCP_TOKEN` | Your deployed staging `/mcp` server, after you sign in through an MCP client (not from Cloudflare) | Eval script and MCP testing |

### Get `CLOUDFLARE_API_TOKEN`

1. Log in to Cloudflare.
2. **My Profile → API Tokens → Create Token → Create Custom Token.**
3. Name: `step-18-github-deploy`.
4. Permissions: `Account → Workers Scripts | Edit`, `Account → D1 | Edit`, `Account → Workers KV Storage | Edit`, `Account → Queues | Edit` (if you manage queues).
5. Add your Cloudflare account under **Account Resources**.
6. **Create Token** → copy it immediately and save it securely.

### Get `CLOUDFLARE_ACCOUNT_ID`

1. Cloudflare dashboard → select your account → **Workers & Pages**.
2. Copy the **Account ID** from the overview or account details.

### Get `STAGING_MCP_TOKEN` (after staging is deployed)

This token is different from `CLOUDFLARE_API_TOKEN` and from `BETTER_AUTH_SECRET` / `REQUEST_STATE_SECRET`. You cannot get it from the Cloudflare dashboard — it comes from your own staging server.

1. Deploy staging first: `npm run deploy:staging`.
2. Your staging MCP URL looks like: `https://learn-mcp-step-18-staging.fatimafs.workers.dev/mcp`.
3. Connect an MCP client (claude.ai **Settings → Connectors**, Claude Desktop **Settings → Connectors**, or ChatGPT custom MCP server) to that URL.
4. Sign in with a staging test user and complete the OAuth authorization flow.
5. The access token is stored in Better Auth's `session` table in your staging D1 auth database. Query it:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-18-staging-auth --remote --command \
   "SELECT token, userId, expiresAt FROM session ORDER BY expiresAt DESC LIMIT 1;"
   ```

   Copy the `token` value — that is your `STAGING_MCP_TOKEN`.

6. Set it on Cloudflare and in GitHub:

   ```powershell
   npx wrangler secret put STAGING_MCP_TOKEN --env staging
   ```

   In GitHub: **Settings → Secrets and variables → Actions → New repository secret** → name `STAGING_MCP_TOKEN`, paste the token value.

### All GitHub secrets to add

Go to your repo **Settings → Secrets and variables → Actions**, and add:

| Secret name | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token from step 1 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID from step 2 |
| `STAGING_DATABASE_URL` | Neon owner string for `step-18-staging` |
| `PRODUCTION_DATABASE_URL` | Neon owner string for `step-18` |
| `STAGING_MCP_URL` | Staging `/mcp` URL after first deploy |
| `STAGING_MCP_TOKEN` | Staging OAuth access token from step 3 |
| `ANTHROPIC_API_KEY` | Optional — only for evals; without it the eval job is skipped |

Also add **environment-level** secrets in **Settings → Environments → staging** (and `production`) if your deployment uses environment-specific values.

### Locally

Add to `.dev.vars` (never commit):

```
ANTHROPIC_API_KEY=your_anthropic_key
STAGING_MCP_URL=https://your-worker.workers.dev/mcp
STAGING_MCP_TOKEN=your_staging_oauth_token
```

**.dev.vars is git-ignored — never commit it.**

3. Commit and push in GitHub Desktop. The merge runs the migration and staging deploy, then the evals, then the gate. Production then waits for your approval.

## Test on the clients

Run the manual test plan: connect the staging URL in claude.ai (Settings → Connectors), Claude Desktop (Settings → Connectors) and ChatGPT (custom MCP server). Sign in as test users, and work through `MANUAL-TEST-PLAN.md`, marking PASS or FAIL for each tool, widget and isolation check.

### Prompts to try

1. Member: *"What are our total sales by month this year?"* (expect the summary and the chart widget)
2. Member: *"Import this CSV: …"* (expect the import ID, then `get_import_status`)
3. Member: *"Create an order for …"* (expect the order; write tools are destructive in this step, so use test data only)
4. Admin: *"Set the monthly sales target to …"* (expect the target change)
5. Another member's company user: *"List my recent events"* (expect the other company's data to be absent)

## What I verified, and what I have not

Verified locally:

- `npm test` passes: 33 test files, 311 tests.
- `npm run check:architecture` passes.
- `npm run check:secrets` passes.
- The guard script refuses a deploy with `REPLACE_` placeholders, and refuses production without `ALLOW_PRODUCTION=1`.
- Production deploy.

Not verified yet:

- Evals and the manual pass (need an Anthropic key and the staging server).
- Custom domain, practice rollback.
- Custom spans around database, queue and workflow calls are not added yet (see `OBSERVABILITY.md`).

## Screenshots

- `claude.png`
- `claude-config`
- `chatgpt.png`

## Open items

- **Custom domain** not chosen yet.
- **Eval baseline** not set. Production stays blocked until it is.
- **Practice rollback** not yet run (`PRACTICE-ROLLBACK.md`).
- **Custom spans** around database, queue and workflow calls not added.
- **Production log sampling** is 100%, which suits a course server, but lower it before real traffic.

## Notes on the code

- `wrangler.jsonc` repeats every binding in each `env` block, because wrangler does not inherit them. A missed binding shows up in a dry run, so run `npx wrangler deploy --dry-run --env <name>` after each config change.
- The eval gate fails closed: a missing result or a missing baseline blocks the release. That is deliberate.
- `ALLOW_PRODUCTION` is set only inside the CI job, after approval. Never set it on your machine.

---

Tagged `step-18-done` and pushed to my fork.