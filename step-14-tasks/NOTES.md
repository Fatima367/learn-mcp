# Step 14 — Long-Running Work with MCP Tasks

**Live `/mcp` URL:** `https://learn-mcp-step-14.fatimafs.workers.dev/mcp`

## What I built

- **The Tasks extension, advertised** (`src/server.ts`): the server declares `io.modelcontextprotocol/tasks` in its capabilities, so `server/discover` tells a client that this server can hand out tasks. A client opts in on each request by declaring the same extension in `_meta`.
- **`generate_sales_report`** (`src/report-tools.ts`): the task-based way to start a report. It starts the step-13 Workflow and returns either a task handle (client supports Tasks) or the plain run ID (client does not), so one tool works everywhere.
- **`start_sales_report`** (`src/report-tools.ts`): the step-13 tool, unchanged as the fallback for clients without Tasks. Both tools share one `startReport` helper, so a report is started the same way from either.
- **`tasks/get`, `tasks/update`, `tasks/cancel`** (`src/report-tasks.ts`): the three extension methods, registered by hand because the SDK has no Tasks runtime for the 2026-07-28 vocabulary.
- **The 18-month confirmation**: a report longer than a year counts its orders, moves the task to `input_required` with an elicitation form, and the Workflow waits up to 24 hours for the answer (`step.waitForEvent`). The answer is accepted only from the user who started the task, and only if that user is still a member of the company.
- **The `TaskStatus` widget** (`widgets/task-status/main.tsx`): a card that refreshes itself while the run works, then shows the finished report's totals.
- **Migration `0016_report_tasks.sql`**: `report_months`, `expected_orders`, and `cancelled` as a report status.
- **Tests**: `test/report-tasks.test.ts` (the rules, the ownership check, cancellation, the removed-member case) and `test/tasks-wire.test.ts` (what a 2026-07-28 client actually receives).

## Tasks in plain words

A **task** is a handle to work that outlives one tool call. Instead of holding a request open for minutes, the server answers at once with "here is a task ID, ask me again later".

- **Capability advertisement:** the server lists `io.modelcontextprotocol/tasks` in `server/discover`. That is how a client knows the option exists.
- **Per-request opt-in:** the client declares the extension in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` on the request. The server checks that declaration before it returns a task handle. A client that never declares it keeps getting ordinary tool results, which is why step 13's tools still work.
- **The task handle (`resultType: "task"`):** `taskId`, `status`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`. It is flat: the task fields sit on the tool result itself, not inside a `task` object. (The installed SDK's own `CreateTaskResultSchema` is the older, nested 2025 vocabulary, so this server builds the 2026 shape by hand.)
- **Polling:** the client calls `tasks/get` with the task ID. The answer is the task plus whatever its status needs: a progress message, `inputRequests`, `result`, or `error`.
- **`input_required`:** the task needs an answer from the user before it can go on. The request travels as `inputRequests`, here one `elicitation/create` in form mode.
- **`tasks/update`:** the client sends the answer back as `inputResponses`, keyed by the same name the request used.
- **`tasks/cancel`:** the client asks the server to stop. Cancelling is cooperative: the server stops its own work and records the result.
- **Statuses:** `working`, `input_required`, `completed`, `failed`, `cancelled`. This server never uses a separate "submitted" step: a report is `working` from the moment it is queued.

## How a task maps to the Workflow

| Task field or method | Where it comes from |
| --- | --- |
| `taskId` | the report's UUID, which is also the Workflow instance ID |
| `status` | the `sales.reports` row, plus the Workflow instance status for what the row cannot know (terminated, errored) |
| `statusMessage` | the row's `stage` ("read 1,500 orders so far"), or the approval reminder |
| `createdAt` / `lastUpdatedAt` | the row's `created_at` / `updated_at` |
| `ttlMs` | `null`: a report is not thrown away on a timer, it ends in a state |
| `pollIntervalMs` | 2,000 ms |
| `result` (when completed) | the saved report: summary text, totals and period in `structuredContent` |
| `inputRequests` (when `input_required`) | the confirmation elicitation, built from `report_year`, `report_months` and `expected_orders` |
| `tasks/cancel` | `instance.terminate()`, then the row is marked `cancelled` |

The row is the business truth, and the instance is the runtime truth. If retention has already dropped an old instance, `tasks/get` still answers from the row.

## The lifecycle in this server

| `sales.reports` state | Task status | What the user sees |
| --- | --- | --- |
| `running`, stage `queued` / `reading orders` / `computing totals` | `working` | the stage as progress |
| `running`, stage `waiting for confirmation` | `input_required` | the confirmation form, with the period and order count |
| `awaiting_approval` | `working` | "ready, an admin must approve it" |
| `published` | `completed` | summary and totals as the task result |
| `refused` / `expired` | `completed` | the business reason, not a protocol error |
| `failed`, or instance `errored` | `failed` | a JSON-RPC error with a readable message |
| `cancelled`, or instance `terminated` | `cancelled` | the reason, e.g. "the person who started this report is no longer a member" |

Two deliberate choices stand out:

- **Approval is not `input_required`.** Only an admin may approve, and the task belongs to the member who started it. If approval were the task's `input_required`, the starter would be asked for an answer they are not allowed to give. So a report waiting for approval stays `working`, with a message saying an admin must call `approve_report`.
- **`input_required` is the caller's own decision**, the "this report covers 18 months, run it?" confirmation, answered by the same user through `tasks/update`.

## The 18-month report, step by step

1. The user asks for a report longer than a year (for example `year: 2025, months: 18`).
2. `generate_sales_report` counts the orders in the range, stores the number as `expected_orders`, writes the row as `running` with stage `queued`, and starts the Workflow.
3. The Workflow's first step sets the stage to `waiting for confirmation`, then `step.waitForEvent("report-confirmed", 24 hours)`.
4. `tasks/get` now answers `input_required` with an `elicitation/create` form that states the period, the month count and the order count.
5. The client sends the answer with `tasks/update`. The handler loads the row with `org_id = $1 and id = $2 and owner_user_id = $3`, so a task from another company (or a colleague's task) is simply not found.
6. Before anything else, the handler re-reads the starter's membership from D1. If they were removed while the task waited, it terminates the Workflow and marks the report `cancelled`, with a clear reason.
7. If the user confirmed, the handler sends the Workflow the `report-confirmed` event and the run continues. If they declined, the run is cancelled. If nobody answers in 24 hours, the wait times out and the report ends `expired`.

The Workflow also checks the event payload: it must say `confirmed: true` and carry the starter's user ID. The tools already enforce this, but the event is data, and a wrong answer must never start the expensive read.

## Cancelling

`tasks/cancel` loads the row scoped to the caller's company and user. Then:

- a terminal report is left alone (the call succeeds and changes nothing);
- an open report has its Workflow instance terminated, then the row is marked `cancelled` with the reason.

If the instance had already stopped, termination is allowed to fail and the row is still marked cancelled: the run is over either way, and a stuck "running" row would be worse.

The cancel path never trusts the instance ID alone. A guessed ID, or a real ID from another company, gets the same answer as a task that does not exist.

## Why each piece is safe to repeat

- **Starting** inserts one row keyed by company and report ID, then creates the instance with the same ID. A duplicate start is a different report, not the same one twice.
- **Status reads** are `select`s behind row-level security.
- **The confirmation** is only applied when the row is still `running` with stage `waiting for confirmation`. A second `tasks/update` after the run moved on is refused with `not_waiting`, so a late answer cannot restart a cancelled or finished run.
- **Cancelling** only updates rows that are still open.
- **The Workflow** saves each step's result, as in step 13, so a retry never repeats a finished page or a finished confirmation wait.

## Who can see what

- The company and user come from the verified token, resolved once per request (step 7). No tool or extension method takes a company or user ID as input.
- A task ID is visible only to the user who started it, inside their company. `tasks/get`, `tasks/update` and `tasks/cancel` all load the row with `org_id` and `owner_user_id` in the `WHERE` clause.
- Another company's task ID, a colleague's task ID and a made-up ID all produce the same "no task with this ID was started by your account" answer (code `-32001`), so the reply never confirms that an ID exists elsewhere.
- The `TaskStatus` widget only ever calls `get_report_status`, which is scoped the same way.
- A user removed mid-run cannot confirm or cancel someone else's task, and their own waiting task is cancelled when they try to answer.

## Choices I made, and why

- **A task ID is the report ID is the Workflow instance ID.** One identifier everywhere means status checks, cancellation and the dashboard all point at the same run.
- **The wire shapes are hand-built from the extension's 2026-07-28 schema.** The SDK's Tasks types still describe the older nested task vocabulary, so using them would put the wrong bytes on the wire. A wire test asserts the real shapes.
- **`generate_sales_report` is a new tool, and `start_sales_report` is untouched.** The step-13 tool remains the documented fallback, and the task tool's description tells the model which to prefer.
- **One shared `startReport` helper.** The two entry points cannot drift apart in validation, rate limiting or database writes.
- **`months` starts in January of `year`.** It extends step 13's meaning of `year` instead of inventing a start date, and 18 months is the diagram's example. The maximum is 36, and the value is validated again inside the Workflow.
- **`ttlMs: null`.** A finished report is a business record, not a cache entry; it should not evaporate mid-review.
- **No `notifications/tasks`.** Push notifications are optional in the extension. The `TaskStatus` widget polls `get_report_status` every two seconds while the run is open and stops as soon as it ends, which works in every client without extra capability negotiation.
- **Cancellation terminates first, then records.** If the row were marked first and termination then failed, the Workflow could keep reading orders for a task the user believes is cancelled.
- **A confirmation answer is re-checked against D1.** A task can wait a day; membership can change in a day.

## Migrations and data

`0016_report_tasks.sql` adds, additively:

- `report_months` (1–36, default 12), so old rows read as one calendar year;
- `expected_orders`, the number the confirmation form shows;
- `cancelled` in the `sales_reports_status_check` constraint, which has to be dropped and re-added because it was inline in `0015`.

The table keeps forced row-level security and the connector's grants from step 13.

## Creating the Neon branch and resources

Step 14 gets its own branch and its own Cloudflare resources, following step 13's pattern. Branching from step 13 means migration `0016` never touches the database step 13 is graded against.

### The branch tree

```text
main
  └── step-11
        └── step-12
              └── step-13
                    └── step-14           (production — Hyperdrive connects here)
                          └── step-14-dev (migrations, role checks and the tests)
```

Neon Free allows 10 branches per project. Delete graded branches from earlier steps as you go, never `main`, never the branch the current step uses, and never a branch before its step is graded.

### Making them, in the Neon console

1. **Branches** → confirm `step-13` exists.
2. **New Branch**: name `step-14`, parent `step-13`.
3. **New Branch**: name `step-14-dev`, parent `step-14`.
4. Turn off branch expiration / auto-delete on both if Neon offers it.
5. Check the page against the tree above.

### Connection strings

With a branch selected, **Connect**, check that the **Branch** dropdown names the branch you mean, and copy the string. Two are needed: `step-14` for production Hyperdrive, `step-14-dev` for local development and tests. Keep both in a password manager, never in Git or chat. Change `sslmode=require` to `sslmode=verify-full`.

### What goes where

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-14`, from the **connector** direct (non-pooled) string | `step-14` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-14-dev` |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (connector role) | `step-14-dev` |
| The three `DATABASE_TEST_*` strings | `step-14-dev` |

The test strings are the same three roles as step 13: owner (seeds and catalog checks), connector (what the Worker uses), and a `BYPASSRLS` role for the row-level-security-off checks.

### Cloudflare resources

The D1 database, KV namespace and Workers AI binding are reused from step 13, because D1 holds auth data only and the notes namespace is the step-08 one. New for step 14:

- two queues, `learn-mcp-step-14-order-imports` and `…-dlq`, so this Worker does not fight step 13's consumer over the same queue;
- one Hyperdrive config, `learn-mcp-step-14`;
- one Workflow, `learn-mcp-step-14-sales-report`, created by deploying the binding.

## How to run it

### Detailed deployment steps

```powershell
cd step-14-tasks
npm install

# 1. Create this step's queues (queue names carry the step number)
npx wrangler queues create learn-mcp-step-14-order-imports
npx wrangler queues create learn-mcp-step-14-order-imports-dlq
npx wrangler queues list
#    Alternate (reuse existing): Use esisting step's (step-12's) queues instead (learn-mcp-step-12-order-imports, etc.)

# 2. Auth database: this step reuses step 12's D1 (id already in wrangler.jsonc).
#    If you start from an empty account, create one and paste its id:
npx wrangler d1 create learn-mcp-step-14-tasks
#    Then apply the auth schema (only when the database is new):
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-14-tasks --local
npx wrangler d1 migrations apply learn-mcp-step-14-tasks --remote
#    Alternate: migrate to existing step-12's database


# 3. Neon: create step-14 from step-13, then step-14-dev from step-14 (see above).

# 4. Hyperdrive in front of step-14, using the connector direct string
npx wrangler hyperdrive create learn-mcp-step-14 --connection-string='<direct connector string, step-14 branch>'
#    Paste the printed id into the HYPERDRIVE binding in wrangler.jsonc.

# 5. KV namespace: reuse step 13's NOTES id (already in wrangler.jsonc), or:
# npx wrangler kv namespace create NOTES

# 6. Local secrets: copy .dev.vars.example to .dev.vars and fill it in

#    CRITICAL: Since reusing step-12's D1 database, MUST use step-12's BETTER_AUTH_SECRET
#    Run in step-12 folder: npx wrangler secret list  (copy the secret)
#    Then here: npx wrangler secret put BETTER_AUTH_SECRET  (paste step-12's secret)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # BETTER_AUTH_SECRET

# 7. Migrate the dev branch as the owner, then the production branch as the owner
$env:DATABASE_URL = '<owner string, step-14-dev>'
npm run db:migrate
$env:DATABASE_URL = '<owner string, step-14>'
npm run db:migrate

# 8. Deploy, then set the production secret
npx wrangler login
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET   # the value in .dev.vars, matching this D1

# 9. Sign up through the client, then find your company id
npx wrangler d1 execute learn-mcp-step-12-queues --remote --command "select id, name from organization"

# 10. Copy the demo sales into your company
npm run db:seed -- <your-org-id>

# 11. Embedding token file (.env.embed), then load the policies
# WORKERS_AI_API_TOKEN=...
# CLOUDFLARE_ACCOUNT_ID=...
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods

# 12. Tests
npm test
npm run typecheck
npm run test:report-db
```

The order matters. Migrations must run before the connector password is used, because `0008` creates the role, and before the Hyperdrive config is created, because Cloudflare checks the connection. The deploy needs every resource ID in `wrangler.jsonc`. The queues must exist before the deploy, or the trigger update fails.

## What I verified, and what I have not

Verified here:

- Type check passes, and the Worker bundles with the Workflow and Tasks changes.
- 239 unit tests in 26 files pass, including:
  - `test/report-tasks.test.ts` (26 tests): the extension is advertised, a task-capable client gets a flat handle, a task from another company or a colleague is refused, the status mapping for every state, cancellation terminates the instance before recording, a finished report is left alone, the starter's membership is re-checked and a removed user cancels the task, and the elicitation form states the period and order count.
  - `test/tasks-wire.test.ts` (3 tests): real 2026-07-28 requests show `server/discover` advertising the extension, a tool answering with `resultType: "task"`, and a flat `tasks/get` result surviving encoding.
- Migration `0016_report_tasks.sql` applied to the step-14 production branch.
- The Worker deployed to `https://learn-mcp-step-14.fatimafs.workers.dev`.
- A task flow in a real client (start, watch, confirm).

Not verified yet:

- The 24-hour confirmation timeout and the 72-hour approval timeout in production.


## Client support

The Tasks extension is new, and client support is still rolling out. What this server guarantees either way:

- a client that declares the extension gets task handles and uses `tasks/get`;
- a client that does not keeps working through `start_sales_report` and `get_report_status`.



## Test plan for each client

### Claude

1. Connect `https://learn-mcp-step-14.fatimafs.workers.dev/mcp` in **Settings → Connectors**, sign in, and pick your company.
2. Ask: *"Start an 18-month sales report from 2025. Show me the task it runs, task ID, current status, progress, and the confirmation form. I want to review the expected order count before approving the report."* Expect either a task handle or the run ID, then progress. The `TaskStatus` card should appear for a one-year report.
3. Ask: *"Check on that report."* Expect `working` with the current stage, then `awaiting_approval` ("an admin must approve it").
4. Ask: *"Cancel that report."* Expect `cancelled`, and the dashboard showing the instance `terminated`.
5. Start another, then as an admin ask: *"Approve report `<id>`."* Ask for the status again: `published`, with the summary and totals in the card.

### ChatGPT

1. Add the same URL under **Settings → Plugins** (developer mode), sign in, pick the company.
2. Ask: *"Generate the 2025 sales report and keep checking until it is ready."* ChatGPT may not poll `tasks/get`; if it only shows the run ID, that is the fallback path working.
3. Ask: *"What is the status of report `<id>`?"* Expect the stage.
4. Ask: *"Cancel report `<id>`."* Then re-check: `cancelled`.
5. Ask for the published report after an admin approves it.

### MCP Inspector (the protocol view)

```powershell
npx @modelcontextprotocol/inspector
```

- URL: `https://learn-mcp-step-14.fatimafs.workers.dev/mcp`, transport Streamable HTTP, with your OAuth token.
- `server/discover` should list `io.modelcontextprotocol/tasks`.
- Call `generate_sales_report` with `_meta` set to
  `{"io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}}}`.
  Expect `resultType: "task"` and a `taskId`.
- Call `tasks/get` with that `taskId`. Expect `working` and a stage, then `input_required` for an 18-month report.
- Send `tasks/update` with
  `{"taskId":"<id>","inputResponses":{"confirm-report":{"action":"accept","content":{"confirm":true}}}}`.
- Call `tasks/cancel` on a running task; then `tasks/get` again and expect `cancelled`.

### The cross-tenant checks

1. As a user of company A, note a task ID. As a user of company B, call `tasks/get` with it: expect `-32001`, "No task with this ID was started by your account."
2. As a second user of company A, do the same: the same refusal.
3. Start an 18-month report, then remove the starter from the company in the database, then answer the confirmation: the task ends `cancelled` with the removed-member reason, and the Workflow instance is `terminated`.

## Prompts to try

1. Member: *"Start an 18-month sales report from 2025 and show me the task as it runs."* (expect the confirmation form)
2. Member: *"Yes, run it."* (the task continues; watch the stage change)
3. Member: *"Cancel that report."*
4. Member: *"Start a 2025 sales report."* then *"Check on it."* until it is awaiting approval.
5. Member: *"Approve it."* (refused: admins only)
6. Admin: *"Approve report `<id>`, then show me the finished report."*
7. Another member of the same company: *"Check on report `<id>`."* (refused: not your task)

## Watching runs in the dashboard

Cloudflare dashboard → Workers & Pages → `learn-mcp-step-14` → **Workflows** → `learn-mcp-step-14-sales-report`. Each instance shows its status (`running`, `waiting`, `complete`, `terminated`, `errored`), each step's result and retries, and the moment a cancel terminated it.

## Screenshots to add

- `claude.png`: the task card while the report is `working`, with a stage line.
- `chatgpt.png`: the task handle (`taskId` and status) from `generate_sales_report`.
- `claude-confirm.png`: the `input_required` confirmation form for an 18-month report, with the period and order count.

## Open items

- Prove the full task flow in both clients, and record which one declares the extension in `_meta`.
- Test the removed-member cancellation end to end in a deployed Worker.
- Consider `notifications/tasks` if a client starts accepting push updates; the wire test would need the notification shape.
- Store page-level progress (page 4 of 9) instead of only the order count read so far.
- Decide whether a cancelled report should keep its partial totals for a later retry.

---

Tagged `step-14-done` and pushed to my fork.
