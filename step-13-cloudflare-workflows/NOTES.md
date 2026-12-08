# Step 13 — Durable Jobs with Cloudflare Workflows

**Live `/mcp` URL:** `https://learn-mcp-step-13.fatimafs.workers.dev/mcp`

## What I built

- **`SalesReportWorkflow`** (`src/report-workflow.ts`): a Cloudflare Workflow that builds a year's sales report in named steps, then waits for an admin's approval before publishing.
- **Three tools** (`src/report-tools.ts`):
  - `start_sales_report` (write, rate-limited): starts a run and returns its run ID at once.
  - `get_report_status` (read-only): the run's state, stage, any problem, and the summary once ready. Only the user who started the run can see it.
  - `approve_report` (write, admin only): sends the approval event to a run awaiting approval.
- **Migration `0015_sales_reports.sql`**: the `sales.reports` table, with forced row-level security. The run ID is the report ID.
- **Pure logic** (`src/report-compute.ts`): totals in integer cents, merged across pages, plus the publish-time rule.
- **Page reader** (`src/report-data.ts`): reads one page of 500 orders through the tenant router.
- **Persistence** (`src/report-core.ts`): status updates and the report save, each safe to repeat.

## Workflows in plain words

- **Durable execution:** a Workflow's progress is saved after each step. If the Worker restarts, the run resumes at the next unfinished step, and finished steps are not repeated.
- **Steps (`step.do`):** each named piece of work. Its result is saved, and a retry returns the saved result instead of running the work again.
- **Retries:** a step that throws is retried with a limit, a delay and a backoff. Pages use 5 retries with exponential delay and a 2-minute timeout. A step that exhausts its retries ends the run as errored.
- **`step.sleep`:** pauses the run for a set time. Nothing runs and nothing is billed while it sleeps.
- **`step.waitForEvent`:** pauses the run until an event arrives, or until the timeout passes. This run waits up to 72 hours for approval.

## The steps

| Step | What it saves | Why it is safe to retry |
| --- | --- | --- |
| `mark reading` | stage: reading orders | Sets the same stage again, guarded to `status = 'running'`. |
| `read orders page N` | one page's totals, and the last order ID | A read; the saved result is reused on retry, so a finished page is never re-read. |
| `compute totals` | the merged report | Pure arithmetic over saved pages; the same pages give the same report. |
| `save report` | totals, summary, status `awaiting_approval` | An upsert-style update keyed by company and run; a second save overwrites the same row. |
| `wait for approval` | nothing; the run sleeps | Waits for the event, or times out after 72 hours and ends as `expired`. |
| `publish` | status `published` or `refused`, with a reason | Re-checks the approver and the starter; the update only moves a report that is still open. |

Keyset paging (`id > last`, ordered by ID) means each page starts exactly where the previous one ended. A retried page reads the same rows.

## Why each step is idempotent

- **Reading** is a `select`. Running it again returns the same rows, and the step result is saved anyway.
- **Compute** has no side effects and depends only on its inputs.
- **Saving** is an upsert keyed by company and run, so two saves leave one row.
- **Publishing** updates only reports still `running` or `awaiting_approval`, so a published or refused report cannot be changed by a later delivery.

## Approval, and what happens while the run waits

After the save, the instance calls `step.waitForEvent("wait for approval", { type: "report-approved", timeout: "72 hours" })`. While it waits, the instance is suspended: it holds no compute, and the report sits in the database as `awaiting_approval`. `approve_report` sends the event with the approver's ID. If nobody approves within 72 hours, the wait fails and the run ends as `expired`.

When the event arrives, the `publish` step re-reads membership from D1:
- the approver must still be an owner or admin; otherwise the run ends as `refused`, with the reason;
- the starter must still be a member; otherwise the run ends as `refused`, with the reason.

## Who can see what

- Starting a report: any member. The report is owned by the person who started it.
- `get_report_status`: only the owner of the run. Another user in the same company gets "No report run with this ID was started by your account."
- `approve_report`: owners and admins of the company, at the time of the call and again at publish.
- The company comes from the verified token, never from input. The Workflow's params carry the tenant envelope from step 7.

## Choices I made, and why

- **One Workflow instance per report, with the report ID as the instance ID.** A run and its report can't drift apart, and status checks go straight to the right instance.
- **Pages of 500 orders, one step each.** A year of orders can be large. Each page's result is saved, so a failure costs one page, not the whole year.
- **Totals in integer cents.** Adding money as floats drifts over a year; cents don't.
- **Each order counts once per month and per customer, and once per product it contains.** Found by a test: counting once per page made the answer depend on page size.
- **The database route is taken from the params that were checked when the run started,** but who may do what is always re-read from D1 before a consequential step, the same rule as the queue consumer.
- **`NonRetryableError` for invalid params.** A run with bad params can't succeed, so retrying wastes effort.
- **72 hours for approval.** Long enough for a working week; the run ends as expired after that.

## Migrations and data

`0015_sales_reports.sql` creates `sales.reports` with status and length checks, forced row-level security, and grants for the connector (read, insert, update; no delete).

## Creating the Neon branch and resources

This step continues the pattern from steps 06–12: step 13 gets its own Neon branch and its own database resources, following step 12's branch tree. Branching from step 12 means step 13's migration (`0015`) never touches the database step 12 is graded against.

Neon Free allows 10 branches per project ([Neon plans](https://neon.com/docs/introduction/plans)). When you create `step-13`, delete graded branches from earlier steps so you stay under the limit (for example, once step 12's grade is in you may delete `step-05` to `step-08` if they are still around). Never delete `main` or a branch your current step is using, and never delete a branch before its step is graded.

### The branch tree

```text
main (default branch of the project step 11 created)
  └── step-11           (production — Hyperdrive connects here)
        └── step-12           (production — Hyperdrive connects here)
              └── step-13           (production — Hyperdrive connects here)
                    └── step-13-dev (migrations, role checks and the tests)
```

### Making them, in the Neon console

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-12` exists.
2. Click **New Branch**. Set **Branch name** to `step-13` and **Parent branch** to `step-12`, then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-13-dev` and **Parent branch** to `step-13`, then **Create Branch**. Migrations, the role checks and the tests all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Two are needed: `step-13` for production Hyperdrive, and `step-13-dev` for local development and testing. Both go into a password manager, not into Git and not into chat. Each one arrives with `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked.

### What goes where

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-13`, created from the **connector** direct (non-pooled) string | `step-13` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-13-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-13-dev` |
| The three `DATABASE_TEST_*` strings | `step-13-dev` |

The three test strings, all on `step-13-dev`:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the two test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

### Cloudflare resources

See **Detailed deployment steps** below for the full sequence with alternates. Workflows need no separate creation: deploying the binding (`SALES_REPORT`, class `SalesReportWorkflow`, name `learn-mcp-step-13-sales-report`) creates them.

## How to run it

See **Detailed deployment steps** below for the full sequence with alternates.

### Detailed deployment steps

```powershell
cd step-13-cloudflare-workflows
npm install

# 1. Create the two queues (REUSE EXISTING - use step-12's queues to avoid limits)
npx wrangler queues create learn-mcp-step-13-order-imports
npx wrangler queues create learn-mcp-step-13-order-imports-dlq
npx wrangler queues list
#    Alternate (reuse existing): Use step-12's queues instead (learn-mcp-step-12-order-imports, etc.)

# 2. Create the auth database and paste its id into wrangler.jsonc
#    ALTERNATE (REUSE EXISTING - RECOMMENDED): Use previous step's database id and name
#    - Run: npx wrangler d1 list  (to see existing databases)
#    - Then use step-12's database: learn-mcp-step-12-queues
#    - Paste its id into wrangler.jsonc as the auth database
#    - This avoids hitting the D1 database limit
#    - No new database needed - step 13 will use step-12's existing database
npx wrangler d1 create learn-mcp-step-13-cloudflare-workflows

# 3. Set BETTER_AUTH_URL and MCP_RESOURCE in wrangler.jsonc to your deployed URL.
#    .dev.vars overrides both with http://localhost:8787 for local dev.

# 4. Generate and apply the D1 schema (regenerate only if the config changes)
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-13-cloudflare-workflows --local    # local dev
npx wrangler d1 migrations apply learn-mcp-step-13-cloudflare-workflows --remote   # production
#    Alternate: migrate to existing step-12's database

# 5. Local secret (copy .dev.vars.example to .dev.vars and paste a random value)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 6. Create the Neon branch and resources
#    Branch step-13 from step-12, then step-13-dev as child (see above).
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-13 --connection-string='<direct connector string, step-13 branch>'
#    Alternate (kv - reuse existing): Use step-12's NOTES namespace id from wrangler.jsonc (avoid limit)
#    Alternate (hyperdrive - reuse existing): Use step-12's hyperdrive id (learn-mcp-step-12)

# 7. Deploy, then set the production secret

#    CRITICAL: Since reusing step-12's D1 database, MUST use step-12's BETTER_AUTH_SECRET
#    Run in step-12 folder: npx wrangler secret list  (copy the secret)
#    Then here: npx wrangler secret put BETTER_AUTH_SECRET  (paste step-12's secret)
npx wrangler login
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET

# 8. Dev branch: migrate as the owner
$env:DATABASE_URL = '<owner string, step-13-dev branch>'
npm run db:migrate

# 9. Production: migrate with the production owner string
$env:DATABASE_URL = '<owner string, step-13 production branch>'
npm run db:migrate

# 10. Sign up, then find your company id
npx wrangler d1 execute learn-mcp-step-13-cloudflare-workflows --remote --command "select id, name from organization"

# 11. Copy demo data into your company
npm run db:seed -- <your-org-id>

# 12. Create Workers AI token file (policy search still runs in this server)
#    Create .env.embed in the step folder:
#    WORKERS_AI_API_TOKEN=paste-the-token
#    CLOUDFLARE_ACCOUNT_ID=paste-your-account-id

# 13. Load the policies for both companies
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods
```

The order matters. The migrations must succeed before the connector password is set, because migration 0008 creates the role. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. The deploy needs the three resource IDs in `wrangler.jsonc`, or it fails. Workflows need no separate creation: deploying the binding creates them.

### Sign up, then find your company id

Connect the server in Claude (**Settings → Connectors**, using this step's `/mcp` URL), sign up, and create or join a company. (Command already listed in step 10 of the detailed deployment steps above.)

### Copy the sample sales into your company

Already run in step 11 of the detailed deployment steps above (`npm run db:seed -- <your-org-id>`).

### Create the embedding token file

Create a Workers AI-only token in Cloudflare. Then create `.env.embed` in the step folder:

```
WORKERS_AI_API_TOKEN=paste-the-token
CLOUDFLARE_ACCOUNT_ID=paste-your-account-id
```

### Load the policies for both companies

Already run in step 13 of the detailed deployment steps above (`npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods`).

### When `get_report_status` is empty

An empty result with no error means the query ran and row-level security returned zero rows for your company. It is not a connection problem — that would say "could not be reached". Check, in this order:

1. Which branch does Hyperdrive actually use?

```powershell
npx wrangler hyperdrive info learn-mcp-step-13
```

2. My company id, from D1

```powershell
npx wrangler d1 execute learn-mcp-step-13-cloudflare-workflows --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.reports group by org_id;
```

- Your org id is missing → the seed has not run for you on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string.
- No rows at all → migrations have not run on that branch. Migrate first, then seed.
- Your org id is there with rows → the mismatch is elsewhere: Hyperdrive on the wrong branch, or I signed in with a different account than the one I seeded.

## What I verified, and what I have not

Verified here:

- Type check passes. The Worker dry-run bundles with the Workflow binding.
- 210 unit tests pass (no network). They cover the totals arithmetic, the publish rule, the parameter checks, that tools refuse before a run is created, and the annotations.
- Four tests against a real Postgres (`npm run test:report-db`):
  - paging a year with pages of 3 gives the same totals as one SQL query over the whole year
  - pages of 2 and pages of 500 give identical reports (this found a per-page counting bug)
  - saving twice leaves one report row, with the status `awaiting_approval`
  - another company cannot read this company's report

Not verified:
- The timeout path (72 hours) in production.


## Client support

Claude (web and Desktop) and ChatGPT. Not tested yet: fill in after deploy.

## Prompts to try

Sign in as an admin, and as a member, of one company.

1. Member: "Start a sales report for 2025. Once it is ready, check its status and show me the report run ID, current status, and sales summary. Do not approve it"
2. Admin: "Check sales report YOUR_RUN_ID. If it is awaiting approval, approve it. Then check its status again and show me the final published status and sales summary."
3. Member: "Start a sales report for 2025." (note the run ID)
4. Member: "Check on report <id>." (repeat until it says awaiting approval)
5. Member: "Approve report <id>." (refused: only admins can approve)
6. Admin: "Check on report <id>, then approve it."
7. Admin: "Check on report <id>." (published, with the summary)
8. Another user of the same company: "Check on report <id>." (refused: not your run)

## Watching runs in the dashboard

Cloudflare dashboard → Workers & Pages → `learn-mcp-step-13` → **Workflows** (or Workflows in the sidebar, then `learn-mcp-step-13-sales-report`). Each run shows its instances, their status (running, waiting, complete, errored), and each step's result and retries. A run waiting for approval shows as waiting.

## Testing that a failed step is retried

1. Temporarily make the page step throw on its first attempt (for example, a check that fails once when a counter says so), deploy, and start a report.
2. In the dashboard, open the run. The failed step shows an attempt count above 1, and then succeeds.
3. Remove the temporary failure and deploy again.

The retry limit and delay are set in `PAGE_STEP` in `src/report-workflow.ts` (5 retries, 5-second delay, exponential backoff, 2-minute timeout per page).

## Screenshots to add

- `claude.png`: report waiting: the status while the run waits for approval.
- `chatgpt.png`: report started: the run ID from `start_sales_report`.
- `claude-approval-published.png`: the report after an admin approves it.
- `chatgpt-approval-published.png`: the same.

## Open items

- Run the full flow in a deployed Worker, including a real retry and a real 72-hour timeout (or a shorter test timeout).
- Decide whether a report can be re-generated for the same year, or whether a new run should replace an old one.
- Store the page-by-page progress so the status shows "page 4 of 9" rather than only the stage.
- Check the Workflow step-result size limit against a company with many products and customers, since the top-50 lists are stored in each report.

---

Tagged `step-13-done` and pushed to my fork.
