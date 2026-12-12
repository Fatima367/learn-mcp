# Testing: what the server needs, and the plan

This is the inventory of what the step 20 server does, and how each part is
tested. Counts come from the live `tools/list` and the source, not from memory.

## What needs testing

| Area | What it is | Tested by |
|---|---|---|
| **Tools (35)** | notes (4), company and members (6), policy search (3), playbook (1), events (4), sales questions and designs (3), orders and charts (4: `list_orders`, `get_sales_summary`, `show_order_form`, `create_order`), order import (2), draft (4), reports (4) | Unit and Workers-runtime tests (`test/*-tools.test.ts`), MCP integration (`test/mcp-two-users.test.ts`), evals |
| **Resource (1)** | `note` | `test/server.test.ts` |
| **Prompt (1)** | `summarize_notes` | `test/server.test.ts` |
| **Widgets (4)** | `order-form`, `orders-table`, `sales-chart`, `task-status` | `test/widgets.test.ts`, manual pass in each client |
| **Durable Objects (2)** | `UserState` (draft and rate limit, one per user), `CompanyEvents` (subscriptions, one per company) | `test/user-state.test.ts`, `test/company-events.test.ts`, `db/tests/events.test.ts` |
| **Queues (2 + DLQ)** | `learn-mcp-step-20-events` (webhooks), `learn-mcp-step-20-order-imports` (bulk import) and its dead-letter queue | `test/events-core.test.ts`, `test/order-import.test.ts`, `db/tests/order-import.test.ts` |
| **Cron (1)** | Every minute, re-queues unpublished events so a lost send is not a lost event | `test/events-core.test.ts` |
| **Workflow (1)** | `SalesReportWorkflow`: builds a report, waits for approval, re-checks the approver before publishing | `test/report-compute.test.ts`, `test/report-tasks.test.ts`, `db/tests/sales-report.test.ts` |
| **Tasks (3 methods)** | `tasks/get`, `tasks/update`, `tasks/cancel` | `test/tasks-wire.test.ts`, `test/report-tasks.test.ts` |
| **Events** | Webhook subscriptions and delivery | `test/events-tools.test.ts` |
| **Auth** | 401 without a token, discovery metadata, per-tool scopes | `test/auth.test.ts`, `test/security.test.ts` |
| **Isolation** | One user cannot see or change another's data; one company cannot see another's | `test/tenant*.test.ts`, `test/tenancy-cross-tenant.test.ts`, `test/mcp-two-users.test.ts` |

## The test plan

Seven layers, from fastest to slowest. Each one catches something the others miss.

1. **Unit tests** (pure logic: `report-compute`, `confirm`, `untrusted`,
   `policy-split`, the key helpers). Fast and precise. They catch a wrong rule,
   such as a publish check that lets a demoted approver through. They miss any
   wiring: a correct function that is never called passes here.

2. **Workers-runtime integration tests** (the existing ~32 files, run through
   `@cloudflare/vitest-plugin` with the real bindings). They catch what only the
   runtime shows: Durable Object storage, KV keys, queue batching, SQL under
   row-level security. They miss what the model does with the tools.

3. **MCP integration tests** (`test/mcp-two-users.test.ts`). They send JSON-RPC
   to the same MCP server the Worker uses, as two users of one company. They
   catch isolation failures at the tool surface, and a tool that takes a
   tenant ID as input. They do not check the token itself. That is
   `test/auth.test.ts`, which calls the full Worker.

   *Known gap:* no test yet sends a **verified bearer token** for two users
   through the full Worker. That needs a token minted with the step 16 signing
   key. It is the strongest isolation proof and is an open item below.

4. **Evals** (`evals/`, `npm run evals`). Thirty realistic prompts from a sales
   manager and staff, each with an expected tool, arguments and widget. The
   choice-only part reads the staging `tools/list`, asks the model which tool it
   would call, and checks the choice without running anything. The connector
   part runs five read-only prompts through the MCP connector. They catch a
   description that makes the model pick the wrong tool, which no other test
   sees. They miss whether the answer is correct, and they cannot see widgets.

5. **Manual pass** (claude.ai, Claude Desktop, ChatGPT). Catches what only a
   human can see: whether a widget renders, and client-specific behaviour.
   Recorded per client as pass or fail. Not repeatable, so it runs before a release.

6. **Architecture check** (`scripts/check-architecture.sh`). Catches structural
   drift, such as a tool importing the database driver. It misses runtime
   behaviour entirely. See ARCHITECTURE.md for the rules and their status.

7. **Logs and traces** (OBSERVABILITY.md). Catch what the tests cannot: how the
   server behaves with real users. They run after deploy, not before.

## Status

| Item | Status |
|---|---|
| Vitest with `@cloudflare/vitest-plugin` | Already in step 16, carried into step 20. Passing. |
| Two-user MCP integration tests | Added: 5 tests, passing. |
| Evals (30 prompts, two runners) | Written. **Not yet run:** needs your Anthropic key and the staging URL and token. |
| Manual pass, three clients | **Not run:** needs you, in each client. |
| Architecture check | Written and run. **Fails on 3 rules; needs your decisions** (see ARCHITECTURE.md). |
| CI on every push | Written (`.github/workflows/step-20-ci.yml` at the repo root). Will be red until the architecture decisions are made. |
| Deploy and live traces | **Not done:** needs a Cloudflare deploy you approve, and your accounts. |

## Open items (need a decision)

1. **Verified-token, two-user test.** Mint two real tokens with the step 16
   signing key and run them through `SELF.fetch("/mcp")`. Yes or no?
2. **Custom spans.** Thread `ExecutionContext` into `withDb`, the queue handler
   and the workflow steps, so DB, queue and workflow calls each get a span. This
   touches several files. Yes or no?
3. **Evals and the manual pass** need your Anthropic key and the staging server.
4. **Architecture rules R4b, R5 and R8** (ARCHITECTURE.md, "Decisions needed").
