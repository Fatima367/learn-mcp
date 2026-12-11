# Step 19 — Generative UI: an Intent-Driven Sales Dashboard

**Live URLs**
- Production: `https://learn-mcp-step-19.fatimafs.workers.dev/mcp`


## What I built

- **A plain-language dashboard.** The manager or staff member asks a question in ordinary words. The model reads the `monthly-sales-review` skill (version 1.1.0), picks the tools for that question, and the matching widgets open with live numbers from Neon. The mapping of ten intents is in `INTENTS.md`.
- **Four new read-only tools:**
  - `get_kpis`: revenue, orders, units and average order, with the change from the period before.
  - `forecast_sales`: a straight-line forecast of the next 1 to 6 months, with a 95% band, drawn with striped bars.
  - `compare_periods`: products or customers, this period against the one before, biggest change first.
  - `build_dashboard`: up to six panels, chosen from a fixed list of six.
- **A widget library** (`widgets/shared/library.tsx`) with one set of props: KPI row and card, data table, bar chart, form field and panel. The orders table and the sales chart are built on it. The new widgets are key numbers, comparison table and dashboard. The four existing widget URIs are unchanged.
- **Tenant safety on every query.** The model sends a named period and a list of panel ids, never SQL, dates or a company ID. Every query filters on the caller's company. A test runs the queries in a real Postgres engine (PGlite) with two companies that share the same product ID and month, and checks that neither sees the other's numbers.
- **Evals.** Twenty prompts with the expected tool and widget (`evals/prompts-dashboard.json`, run with `npm run evals:dashboard`). The choice runner now checks the widget as well as the tool, for these prompts only, so the step 18 baseline is unchanged.

## Run locally

```powershell
npm ci
npm run build:widgets        # rebuild the widget bundles after any widget change
npm test                     # Workers-runtime suite
npm run test:dashboard-sql   # the dashboard SQL, against PGlite
npm run check:architecture
npm run check:secrets
```

Copy `.dev.vars.example` to `.dev.vars` and fill it in. It is gitignored.

## The intents, and the views each one opens

| Question | Tool | Opens |
|---|---|---|
| How did we do last month? | `get_kpis` | Key numbers |
| What will next quarter look like? | `forecast_sales` | Dashboard, forecast |
| Who are my top customers this year? | `get_sales_summary` | Sales chart |
| Show Cedar Ridge's October orders | `list_orders` | Orders table |
| Start a new order | `show_order_form` | Order form |
| What's pending: drafts and imports? | `build_dashboard` | Dashboard, imports |
| Build March's report | `start_sales_report`, `get_report_status` | Report card |
| Which products grew fastest? | `compare_periods` | Comparison table |
| What does our returns policy say? | `search_sales_policy` | Text only, no widget |
| Are we on target this quarter? | `get_kpis`, `get_company_settings` | Key numbers |

The full table, with the tests behind each row, is in `INTENTS.md`.

## Set up, in order

These commands need your accounts. Run them in PowerShell from the step folder.

```powershell
# 1. Log in to Cloudflare
npx wrangler login

# 2. Neon (console): create branches step-19-dev and step-19-staging from step-18,
#    and step-19 from step-18. Copy the owner and connector strings for each.

# 3. Queues, KV and auth database for ONE environment at a time (repeat for dev, staging, production)
npx wrangler queues create learn-mcp-step-19-staging-events
npx wrangler queues create learn-mcp-step-19-staging-order-imports
npx wrangler queues create learn-mcp-step-19-staging-order-imports-dlq
npx wrangler kv namespace create NOTES --env staging        # paste the id into env.staging
npx wrangler d1 create learn-mcp-step-19-staging-auth       # paste the id into env.staging
npx wrangler hyperdrive create learn-mcp-step-19-staging --connection-string='<connector string, step-19-staging>'   # paste the id

# 4. Auth migrations
npx wrangler d1 migrations apply learn-mcp-step-19-staging-auth --remote --env staging

# 5. Schema, then deploy staging
$env:DATABASE_URL = '<owner string, step-19-staging>'
npm run migrate:staging
npm run deploy:staging
npx wrangler secret put BETTER_AUTH_SECRET --env staging
npx wrangler secret put REQUEST_STATE_SECRET --env staging

# 6. Check the dashboard evals against staging (needs the staging URL and token in .dev.vars)
npm run evals:dashboard
```

Production follows the same steps with `--env production` and the production resources, and it runs through CI after manual approval (see step 18).

## Test on the three clients

Follow `evals/results/manual-dashboard.md` for the 20 prompts, and the dashboard checks in `MANUAL-TEST-PLAN.md`. Connect the staging URL in claude.ai (Settings → Connectors), Claude Desktop (Settings → Connectors) and ChatGPT (a custom MCP server). Sign in as a manager and as a staff member, and as a user of a second company. Record PASS or FAIL per prompt.

## Generative UI or a fixed UI? What I found

This is the honest part. The tests show what the server does. Whether the model picks the right tool and widget in each client is what the manual run and the evals measure, so the live evidence is still to come. Where I have written down an expectation, I say so.

**Where generative UI should work well**

- **Questions that need more than one view.** "Give me the full picture for last quarter" is answered by one `build_dashboard` call with the panels the model picks. A fixed page would have to hard-code that combination, and the next question would need a new page.
- **Questions across tools.** "What's pending: drafts and imports?" joins a draft (a Durable Object) with the import queue's history. A fixed screen would need a new view for each join.
- **Saying nothing.** The policy question has no widget on purpose. A fixed UI would always show something.
- **Adjusting to the question.** The same tools answer "last 30 days" and "this year" because the period is an argument, not a screen.

**Where a fixed UI would be better**

- **The daily numbers.** Key numbers for last month should look the same every morning, with the same order, so people learn to read them. A model that chooses the layout each time may show them differently. This is a case for a fixed page.
- **Forms.** The order form must behave the same every time, with the same fields, validation and confirmations. Here the widget is fixed on purpose (`show_order_form`), and the model only chooses when to open it.
- **Speed.** A model call adds a round trip before any number appears. A fixed page loads straight away.
- **Choosing between close tools.** `get_sales_summary`, `get_kpis` and `build_dashboard` all answer "how did we do". The description and the skill separate them, and the evals measure how often the model picks each. I expect some confusion here, and the evals are the test for it.
- **Forecasts.** A forecast is an estimate. A fixed page can show the label, the band and the method every time. A model may describe it loosely, so the widget and the skill both insist on the label.

## What I verified, and what I have not

Verified locally:

- `npm test` passes: 36 test files.
- `npm run test:dashboard-sql` passes (PGlite cross-tenant SQL checks).
- `npm run check:architecture` passes.
- `npm run check:secrets` passes.
- Widget library builds and bundles into `src/widgets-generated.ts`.
- Production deploy

Not verified yet:

- Live dashboard evals and manual pass in claude.ai, Claude Desktop and ChatGPT (need the staging server and an Anthropic key).
- Dashboard evals not yet in the release gate (`evals/baseline-dashboard.json` not set).
- Custom domain, practice rollback.

### Prompts to try

1. Manager: *"How did we do last month?"* (expect key numbers widget)
2. Manager: *"What will next quarter look like?"* (expect forecast widget with striped band)
3. Staff: *"Show Cedar Ridge's October orders"* (expect orders table with Load more)
4. Staff: *"Start a new order"* (expect order form widget)
5. Manager: *"What's pending: drafts and imports?"* (expect dashboard with imports panel)
6. Another company's user: *"How did we do last month?"* (expect their company's numbers only)


## Screenshots

- `claude.png`, `claude-config` and `chatgpt.png` (required, from the manual pass).

## Open items

- **Live evidence.** The 20-prompt run in claude.ai and ChatGPT is not done (`evals/results/manual-dashboard.md`).
- **Dashboard evals not in the release gate.** The gate reads the step 18 result file. Set `evals/baseline-dashboard.json` and extend the gate once you have a good run.
- **Staging data.** The flat spreadsheet still has no company column (see step 9). The new tools use only the scoped tables, but the old demo tools still read it.
- **Forecast quality.** A straight line over 12 months is a rough guide. It will be wrong when prices or seasons change.
- **Widgets not yet on the library:** the order form and the report card still have their own markup. They use the library's Shell and Notice, but not its form field or panel.

## Notes on the code

- Named periods, the trend window, the forecast and the panel allow-list are plain functions in `dashboard-logic.ts`, tested without a database.
- The SQL is in `dashboard-queries.ts`. Every query takes the company as `$1`. The extra join for customers goes after the orders join, because it refers to the order. The SQL tests caught the first version, which had it in the wrong place.
- Every new tool has an explicit scope in `TOOL_SCOPES`. A tool missing from that table is not scope-gated, so `dashboard-tools.test.ts` checks that every registered tool has an entry.
- `forecast_sales` and `build_dashboard` open the same dashboard widget. The server sends a list of panels, and the widget draws each by its kind (`kpis`, `chart` or `table`).
