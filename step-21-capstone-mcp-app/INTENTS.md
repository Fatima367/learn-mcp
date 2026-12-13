# Intents: from a plain-language question to the right views

Each row is one kind of question a manager or staff member asks. The model reads the
skill (`monthly-sales-review` 1.1.0, section 7) and chooses the tools below. Each
tool opens one widget (or none). Only `build_dashboard` and `forecast_sales` open the
composed dashboard, which holds one or more panels.

| # | Intent | Tools | Skill | Widgets | Evidence |
|---|---|---|---|---|---|
| 1 | "How did we do last month?" | `get_kpis` | monthly-sales-review §7 | Key numbers | `db/tests/dashboard-sql.test.mjs` (revenue, orders, units for one month); eval prompts 1 to 4 |
| 2 | "What will next quarter look like?" | `forecast_sales` | §7 | Dashboard (forecast chart, striped estimate bars) | `dashboard-logic.test.ts` (fit, band, zero floor); eval prompts 5 and 6 |
| 3 | "Who are my top customers this year?" | `get_sales_summary` (groupBy customer) | §2 | Sales chart | Existing step 9 tests; eval prompt 11 |
| 4 | "Show Cedar Ridge's October orders" | `list_orders` | §3 | Orders table (library DataTable) | Existing step 8 tests; eval prompt 12 |
| 5 | "Start a new order" | `show_order_form`, `view_draft` | none | Order form | Existing step 11 tests; eval prompt 13 |
| 6 | "What's pending: drafts and imports?" | `view_draft`, `build_dashboard` (recent_imports) | none | Dashboard (imports table) | `db/tests/dashboard-sql.test.mjs` (imports per company); eval prompt 14 |
| 7 | "Build March's report" | `start_sales_report`, `get_report_status` | none | Report task card (after the status call) | Existing step 13 tests; eval prompt 15 |
| 8 | "Which products grew fastest?" | `compare_periods` (groupBy product) | §7 | Comparison table (library DataTable) | `db/tests/dashboard-sql.test.mjs` (ranking, the limit); eval prompts 7 and 8 |
| 9 | "What does our returns policy say?" | `search_sales_policy` | none | None, on purpose: a text answer | Eval prompt 16 (widget must be none) |
| 10 | "Are we on target this quarter?" | `get_kpis` (last_quarter), `get_company_settings` | §4 (playbook target) | Key numbers | Eval prompt 17 |

## The composed views

`build_dashboard` takes up to six panels from a fixed list and shows them in order:

| Panel id | What it shows | Query |
|---|---|---|
| `kpis` | Revenue, orders, units, average order, with change | `kpisFor` (current and previous period) |
| `revenue_trend` | Revenue per month, last 12 complete months | `monthlyRevenue` |
| `forecast` | History and a 3-month straight-line forecast with a band | `monthlyRevenue` + `linearForecast` |
| `top_products` | Top 10 products by revenue | `topGroups` (product) |
| `top_customers` | Top 10 customers by spend | `topGroups` (customer) |
| `recent_imports` | Last 5 bulk imports and their status | `recentImports` |

The model chooses panel ids from this list only. Anything else is refused by name.

## What the model may not do

- Send SQL, a table name, a company ID or a user ID. None of the four tools has such a field, and a test checks this on the live tool list.
- Send a date range. It sends a named period (`last_month`, `last_quarter`, `this_year`, `last_30_days`), and the server works out the dates from today.
- Present a forecast as an actual figure. The forecast panel is labelled and drawn striped.

## Known limits

- The flat spreadsheet (`staging.flat_sales`) has no company column, so the new tools read only the scoped `sales.*` tables.
- A forecast from 12 months of straight-line trend is a rough guide. It does not know about seasonality, price changes or new customers.
- Every query is a fixed text. Changing a question means changing `dashboard-queries.ts`, a reviewed change, not a prompt.
