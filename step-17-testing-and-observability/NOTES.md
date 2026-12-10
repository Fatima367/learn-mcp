# Step 17 — Testing, Evals and Observability

**Live `/mcp` URL:** `https://learn-mcp-step-17.fatimafs.workers.dev/mcp`


## What I built

- **Tests in the Workers runtime** (`vitest.config.mts`, `@cloudflare/vitest-plugin`): the suite runs against the real bindings — Durable Objects, KV, queues and Neon through Hyperdrive all under test. 31 test files, all passing.
- **Two-user MCP integration tests** (`test/mcp-two-users.test.ts`): two users of one company talk to the server over MCP JSON-RPC. They prove each user sees only their own notes, cannot read or delete another's note by guessing its ID, and that no tool takes a company or user ID as input.
- **Evals** (`evals/`, `npm run evals`): 30 realistic prompts from a sales manager and staff, each with the expected tool, arguments and widget. Part 1 checks the model's tool choice without running anything. Part 2 runs five read-only prompts through the MCP connector. Widgets are checked in the manual pass.
- **Structured logs and traces** (`src/security.ts`, `wrangler.jsonc`): one JSON audit line per tool call with a `requestId`. Workers Logs and traces are turned on. See `OBSERVABILITY.md`.
- **Architecture check** (`scripts/check-architecture.sh`, `npm run check:architecture`): eight proposed rules, each searched in the source. See `ARCHITECTURE.md` for the rules and which ones still need decisions.
- **CI on every push** (`.github/workflows/step-17-ci.yml`, at the repo root).

## What changed from step 16

| Area | Step 16 | Step 17 |
| --- | --- | --- |
| Tests | 306 tests, 32 files | 311 tests in 31 files; two-user MCP integration added |
| Evals | none | `evals/` with 30 prompts, two runners |
| Observability | audit line per tool call | Workers Logs and traces on, `requestId` on every line |
| Architecture drift | not checked | `scripts/check-architecture.sh` with eight rules |
| CI | none | runs tests on every push |

## Tests

`npm test` → **31 test files, all passing**. They run in the Workers runtime with throwaway bindings, so they need no Cloudflare login and no Anthropic key.

New or extended in this step:

- `test/mcp-two-users.test.ts` — isolation over MCP JSON-RPC as two users of one company; no tool takes a tenant ID as input; guess-an-ID attacks get `not_found`.
- `test/query-scope.test.ts` — every business query text carries `org_id = $1`.
- `test/tenant-router.test.ts`, `test/tenant-context.test.ts`, `test/tenant.test.ts` — tenant resolution, removal, demotion, shared vs dedicated database routing.
- Existing suites carried forward and kept passing: confirm, security, injection, order-import, draft, company, events, reports, tasks, widgets, skills, sso, server, order tools, sales tools, policy tools, user-state, company-events, embedding, policy-memory, safe-logging.

The real-Postgres checks are optional and need a Neon branch:

```powershell
npm run test:role
npm run test:matrix
npm run test:queries
npm run test:import-db
npm run test:report-db
npm run test:events-db
```

## Evals

`npm run evals` runs both parts:

```powershell
npm run evals:choice   # part 1: which tool does the model choose? (no tools run)
npm run evals:connector # part 2: five read-only prompts through the MCP connector
npm run evals           # both
```

Set `ANTHROPIC_API_KEY`, `STAGING_MCP_URL` and `STAGING_MCP_TOKEN` in `.dev.vars` (local only, never committed). Each run costs a little. Results land in `evals/results/latest-choice.md` and `evals/results/latest-connector.md`.

- Part 1 reads the staging server's `tools/list`, sends each prompt to the Claude API with those tools, and checks which tool and arguments the model chooses — it runs nothing.
- Part 2 attaches the staging server through the MCP connector and really runs the tools; write tools are excluded. Widgets are not checked here — they are checked in the manual pass.

## Observability

One JSON line per tool call, written by `auditToolCall` in `src/security.ts`:

```json
{"event":"audit_tool_call","at":"2026-12-10T08:44:00.922Z","requestId":"3f2b…","orgId":"org-a","userId":"ana-user","tool":"create_note","outcome":"ok","durationMs":12}
```

`outcome` is `ok`, `refused` (the tool said no) or `error` (it threw). Never logged: arguments, note bodies, tokens, secrets, or database error messages.

Open the Cloudflare dashboard, go to **Workers & Pages**, pick `learn-mcp-step-17`, then **Observability**:

- **Logs.** Search `event = audit_tool_call` to see every tool call; filter by `outcome = error` or by `userId` to follow one person.
- **Traces.** Each request is a trace; use `requestId` from a log line to find its trace.
- **Metrics.** Requests, errors and CPU time per hour. A jump in errors is the first sign of a bad deploy.

`wrangler.jsonc` turns Workers Logs and traces on with sampling at 100% (`persist: true`). Lower `head_sampling_rate` before running a real client.

## Architecture check

`npm run check:architecture` searches the source for eight rules (R1–R8). It fails when a folder is missing or a search errors; see `ARCHITECTURE.md` for what it cannot catch.

## How to run it

See **Detailed deployment steps** below for the full sequence.

## Deployment steps

Order matters: queues and resources before deploy, migrations before the first call, secrets before the first destructive tool.

```powershell
# 1. Local checks
npm install
npm run typecheck     # build:widgets && wrangler types && tsc
npm test              # build:widgets && vitest run
npm run check:architecture

# 2. Neon (console): create branch step-17 from step-16, then step-17-dev from step-17.
#    Copy the owner and connector strings for both branches.

# 3. Cloudflare resources
npx wrangler login
npx wrangler queues create learn-mcp-step-17-events
npx wrangler queues create learn-mcp-step-17-order-imports
npx wrangler queues create learn-mcp-step-17-order-imports-dlq
npx wrangler kv namespace create NOTES          # paste the id into wrangler.jsonc
#    Alternate (kv - reuse existing): use step's NOTES namespace id from wrangler.jsonc (avoid limit)
npx wrangler hyperdrive create learn-mcp-step-17 --connection-string='<direct connector string, step-17 branch>'   # paste the id
npx wrangler d1 create learn-mcp-step-17-auth   # paste the id into wrangler.jsonc
#    Alternate (REUSE EXISTING - RECOMMENDED): use earlier step's D1 database id and name
#    (run `npx wrangler d1 list` to see them), which avoids the D1 database limit.

# 4. Auth database
npx wrangler d1 migrations apply learn-mcp-step-17-auth --local
npx wrangler d1 migrations apply learn-mcp-step-17-auth --remote

# 5. Local secrets: copy .dev.vars.example to .dev.vars and fill it in.
#    CRITICAL: If you reuse an earlier step's D1 database, use the same BETTER_AUTH_SECRET
#    value you set in that step (from your password manager).
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 6. Migrate the dev branch as the owner, then the production branch.
$env:DATABASE_URL = '<owner string, step-17-dev>'
npm run db:migrate
$env:DATABASE_URL = '<owner string, step-17>'
npm run db:migrate

# 7. Deploy, then set both production secrets.
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put REQUEST_STATE_SECRET

# 8. Sign up, find the company id, seed it, embed its policies.
npx wrangler d1 execute learn-mcp-step-17-auth --remote --command "select id, name from organization"
npm run db:seed -- <org-id>
npm run embed -- <org-id>=<company-name>
```

Then run the evals and the manual checks below.

## Connect a client

Add the URL as a custom connector in claude.ai or Claude Desktop (Settings → Connectors), and as a custom MCP server in ChatGPT. Sign in as one user, then as another, and check that each sees only their own notes.

## Screenshots

- `claude.png` — the sales chart widget rendering in Claude for a sales question.
- `chatgpt.png` — the same in chatgpt.
- `claude2.png` — a read-only sales question answered in ChatGPT with the order table widget rendering.


## What I verified, and what I have not

Verified locally:

- `npm run typecheck` passes.
- `npm test` passes: 31 test files, all passing.
- The two-user isolation test passes; no tool takes a tenant ID as input.
- `npm run check:architecture` runs; R4b, R5 and R8 need decisions.
- A live deploy and the Cloudflare dashboard traces for a real tool call.

Not verified yet:

- Evals and the manual pass need an Anthropic key and the staging server.
- A verified-token, two-user test through the full Worker (see open items).

## Client test plan

### Claude

1. Connect `https://learn-mcp-step-17.fatimafs.workers.dev/mcp`, sign in, pick the company.
2. Ask a sales question, for example "What were our total sales by month this year?" Expect `get_sales_summary` and the `sales-chart` widget.
3. Ask for orders of a customer. Expect `list_orders` and the `orders-table` widget.
4. Sign in as the second user; each user sees only their own data.

### ChatGPT

1. Add the same URL under **Settings → Plugins** (developer mode), sign in.
2. Repeat a read-only request and confirm the widget renders.
3. Try a tool the token did not approve: expect a 403 that names the missing scope.

### MCP Inspector

- Call a read-only tool: confirm the result and the `requestId` in the logs.
- Call a destructive tool once: expect `input_required` (or the two-call fallback), then confirm with the sealed state.

## Open items

- **Evals and the manual pass** have not been run; they need an Anthropic key and the staging server.
- **Verified-token isolation test:** a test sending real bearer tokens for two users through `SELF.fetch("/mcp")` is still to do.
- **Custom spans** around the database, queue and workflow calls are not added yet; see `OBSERVABILITY.md`.

---

Tagged `step-17-done` and pushed to my fork.
