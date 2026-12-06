# Step 09 — Generative UI with MCP Apps

**Live server:** `https://learn-mcp-step-09.fatimafs.workers.dev/mcp`


## What I built

- Three React widgets, each one self-contained HTML page served as a `ui://` resource:
  - **OrdersTable** (`ui://sales/orders-table.html`): opened by `list_orders`. Shows the orders in a table, with Load more.
  - **SalesChart** (`ui://sales/sales-chart.html`): opened by `get_sales_summary`. Shows the totals and horizontal revenue bars, grouped by month, product or customer.
  - **OrderForm** (`ui://sales/order-form.html`): opened by the new tool `show_order_form`. Lets the user enter a new order. On submit it calls `create_order` through the host.
- `show_order_form`, a read-only tool that returns the company's customers and products for the form's dropdowns.
- Widget metadata on the tools (`_meta.ui.resourceUri`), added with `registerAppTool` from `@modelcontextprotocol/ext-apps/server`.
- Clearer tool descriptions, so the model picks the table, chart or form from what the user asks.
- A build step (`scripts/build-widgets.mjs`) that bundles the widgets and writes `src/widgets-generated.ts`. `npm run deploy`, `npm run dev`, `npm test` and `npm run typecheck` all run it first.

## How it works

1. The user asks, for example, "show me last week's orders".
2. The model reads the tool descriptions and calls `list_orders`. The tool runs as before, and its result carries `_meta.ui.resourceUri`.
3. The host fetches `ui://sales/orders-table.html` (a resource the Worker serves), shows it in a sandboxed iframe, and sends the tool's result into it (`ontoolresult`). The widget reads `structuredContent`, not the text.
4. Clicking Load more: the widget calls `app.callServerTool({ name: "list_orders", arguments: {...filters, cursor} })`. The host runs the tool on the server and returns the result to the widget, which appends the rows. The widget never touches the database.
5. The order form works the same way in reverse: Submit calls `app.callServerTool({ name: "create_order", ... })`. The server checks the order again. A refusal lists every problem, and the form shows them.
6. The text content of every tool still describes its result. A host without widget support shows that text instead, so nothing is lost.

## Choices I made, and why

- **Standard APIs only.** `@modelcontextprotocol/ext-apps` 2.0.4 (pinned), its `react` hooks (`useApp`, `useHostStyles`, `useDocumentTheme`) and its server helpers. Nothing Claude-only or ChatGPT-only, so the same widgets run in both.
- **Self-contained pages.** The sandbox's Content Security Policy blocks CDN scripts, so React and the SDK are bundled into each page. Each widget is about 860 KB of HTML, mostly the SDK's validation code. The gzipped upload is 1.7 MiB, under the free plan's 3 MiB limit.
- **Build ahead, not at runtime.** Workers cannot read files at runtime, so the build writes the HTML into a TypeScript module.
- **One widget per tool.** The table lists, the chart summarises, the form writes. Each has one clear result shape.
- **Read tools return data, and the widget displays it.** The chart and table need no user action to show their result.
- **The form is the confirmation.** `create_order` is a write. The user pressing Save is the explicit confirmation the skill asks for, so the form does not add a second prompt. Hosts may still ask the user to approve the call.
- **Payload.** `list_orders` pages at 25 rows at most. `show_order_form` returns at most 200 customers and 200 products, which the test keeps under 130,000 characters, below the host cap.
- **Theme.** Colours come from the host's tokens (`applyHostStyleVariables` through `useHostStyles`), with fallbacks. Dark mode is a class on `<html>` driven by `useDocumentTheme`. Backgrounds are transparent so the widget sits on the host's card.
- **Routing by description.** Each tool's description names the situations it fits (see the table below), because the model sees only descriptions when it chooses a tool.

## Which widget the model picks

| The user asks for | Tool chosen | Widget |
|---|---|---|
| to see, list or find orders | `list_orders` | Orders table |
| totals, rankings or trends | `get_sales_summary` | Sales chart |
| to enter or create an order without giving every detail | `show_order_form` | Order form |
| an order with every detail in the message | `create_order` | none (text reply) |
| one number, such as "how many orders last month" | either, depending on the wording | chart or text |

## Build setup

- `widgets/shared/` (the hook, styles and shared components), one folder per widget with `main.tsx`, and `widgets/tsconfig.json` (type-checked on its own).
- `scripts/build-widgets.mjs`: esbuild, one IIFE bundle per widget, minified, `NODE_ENV=production`, inlined into the page with the `</script` sequence escaped. It writes `src/widgets-generated.ts`.
- Scripts: `build:widgets`, and `dev`, `deploy`, `test`, `typecheck` all build first.

## Migrations and data

No new migrations. Step 9 uses the step 8 schema (the sales tables and the policy tables from step 8, unchanged).

## Creating the Neon branch and resources

Step 9 must not disturb the databases steps 5–8 are graded against, so it gets its own branch and its own dev branch.

### The branch tree

```text
main
  └── step-05-demo            (step 5)
        └── step-06           (step 6 production)
              ├── step-06-dev
              └── step-07     (step 7 production)
                    ├── step-07-dev
                    └── step-08           (step 8 production)
                          └── step-08-dev
                          └── step-09           (step 9 production — its Hyperdrive points here)
                                └── step-09-dev (migrations, tests, widget build)
```

### Making them, in the Neon console

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-08` exists.
2. Click **New Branch**. Set **Branch name** to `step-09` and **Parent branch** to `step-08`, then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-09-dev` and **Parent branch** to `step-09`, then **Create Branch**. Migrations, the role check, the matrix, the query check and the widget build all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Two are needed: `step-09` for production Hyperdrive, and `step-09-dev` for local development and testing. Both went into my password manager, not into Git and not into chat. Each one arrives with `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked.

### What goes where

| What | Branch |
|---|---|
| Hyperdrive `learn-mcp-step-09`, created from the **connector** direct (non-pooled) string | `step-09` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-09-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-09-dev` |
| The three `DATABASE_TEST_*` strings | `step-09-dev` |

The three test strings, all on `step-09-dev`:

| Variable | Role | Purpose |
|---|---|---|
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

### Workers AI token (not a Neon string)

The embed script (`npm run embed`) and the real-model eval need a Workers AI API token and account ID. They live in a git-ignored `.env.embed` file next to `.dev.vars`, never in the Worker and never as a secret:

```
WORKERS_AI_API_TOKEN=<a Workers AI-only API token>
CLOUDFLARE_ACCOUNT_ID=<your Cloudflare account id>
```

Do not name them `CLOUDFLARE_API_TOKEN` — Wrangler reads that one for deploys. The embedder reads them with `restEmbedderFromEnv`, errors name the missing variable, never its value.

### Two gotchas

- Run `npm install` first if `node --import tsx` fails with `ERR_MODULE_NOT_FOUND` (tsx lives in `devDependencies`).
- Run everything from inside the `step-09-generative-ui-mcp-apps` folder.

## How to run it

These commands follow the same order as steps 6, 7 and 8. Run them from the `step-09-generative-ui-mcp-apps` folder. The order matters: the seed and the embed both need your company's id, and the embed must run after the migrations.

```powershell
cd step-09-generative-ui-mcp-apps
npm install

# Local checks, no database needed (each builds the widgets first)
npm run build:widgets     # three pages, about 860 KB each
npm run typecheck         # wrangler types && tsc, then the widgets' own tsconfig
npm test                  # 147 tests in the Workers runtime, no network

# 1. Auth database (D1): create it, paste its id into wrangler.jsonc,
#    then apply the four migrations (0001-0004)
npx wrangler d1 create learn-mcp-step-09-neon-production
npx wrangler d1 migrations apply learn-mcp-step-09-neon-production --remote

# 2. Cloudflare resources, then paste each printed id into wrangler.jsonc
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-09 --connection-string='<direct connector string, step-09 branch>'
#    ^ The shared HYPERDRIVE binding takes THIS id — the one for the step-09
#      branch. Verify with: npx wrangler hyperdrive get <id> → name must be
#      learn-mcp-step-09 and database the shared neondb on step-09.

# 3. Dev branch: migrate as the owner (DATABASE_URL comes from .dev.vars)
npm run db:migrate

# 4. Production: migrate with the production owner string in the shell,
#    which takes precedence over the dev string in .dev.vars
$env:DATABASE_URL = '<owner string, step-09 branch>'
npm run db:migrate
Remove-Item Env:DATABASE_URL

# 5. Secrets, then deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

### Sign up, then find your company id

Connect the server in Claude (**Settings → Connectors**, using this step's `/mcp` URL), sign up, and create or join a company. Then:

```powershell
npx wrangler d1 execute learn-mcp-step-09-neon-production --remote --command "select id, name from organization"
```

Why: the next two steps need the company id exactly as stored. Create a second company for Cedar Ridge Foods the same way.

### Copy the sample sales into your company

```powershell
npm run db:seed -- <your-org-id>
```

Why: the copy includes product descriptions, so the order form has products, and the sales chart has data. The seed reads the step 9 branch, the same branch Hyperdrive points at. If it runs against `step-09-dev`, row-level security will honestly show your tools nothing.

### Create the embedding token file

Create a Workers AI-only token in Cloudflare. Then create `.env.embed` in the step folder:

```
WORKERS_AI_API_TOKEN=paste-the-token
CLOUDFLARE_ACCOUNT_ID=paste-your-account-id
```

Why: policy search still runs in this server, and the step 9 branch has no policy rows yet. The file is git-ignored and Wrangler never reads it.

### Load the policies for both companies

```powershell
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods
```

Why: the policy tools search stored embeddings, which exist only for the company ids in this new database.

### When the orders table comes back empty

An empty result with no error is the same signal as in step 6: the query ran and row-level security returned zero rows for your company. It is not a connection problem — that would say "could not be reached". Check, in this order:

```powershell
# 1. Which branch does Hyperdrive actually use?
npx wrangler hyperdrive info learn-mcp-step-09

# 2. My company id, from D1
npx wrangler d1 execute learn-mcp-step-09-neon-production --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.orders group by org_id;
```

- Your org id is missing → the seed has not run for you on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string.
- No rows at all → migrations have not run on that branch. Migrate first, then seed.
- Your org id is there with rows → the date filter is the problem: "last week" may fall outside the demo data. Ask for a month you know has sales, or drop the filter.


## What I verified, and what I have not

Verified here:

- `npm run build:widgets` builds all three pages (about 860 KB each). The Worker dry-run bundles with them (8.4 MiB raw, 1.7 MiB gzipped).
- Type checks pass for the server and for the widgets.
- 147 unit tests pass. The new ones check: the three `ui://` resources serve self-contained HTML; each tool is linked to the right widget; `create_order` has no widget; each description names its situation; the read tools are read-only; a worst-case form payload fits the host cap.
- The widgets render, theme, resize and call tools back.
- Deployment, and the connector setup in Claude and ChatGPT.


## Prompts to try

Each should open a different widget:

1. Table: "Show me all orders from January 2025 in a table" or "List our orders for Acme in November."
2. Chart: "Chart our revenue by month last year." or "Which products sell best? Show me a chart."
3. Form: "I want to enter a new order." (the form opens with the customer and product lists filled in)
4. No widget: "Create order ORD-2026-0150 for the customer with email ops@example.com, 2 of Desk Lamp LED." (every detail given, so `create_order` runs directly)
5. Text: "How many orders did we get last month?" (may open the chart or answer in text; note which)

## Screenshots

- `claude.png`: Revenue charts.
- `chatgpt.png`: the same table in ChatGPT.
- `claude-form.png`: the order form, with the customer and product dropdowns filled, before submit.
- `chatgpt-form.png`: the same form in ChatGPT.


## Open items

- Shrink the widget bundles (they are about 860 KB each). Check whether the SDK's React entry can drop its validation code.
- Confirm in each client that `callServerTool` works from the widget, and whether the host asks the user to approve `create_order`.
- Confirm the theme and size behaviour in both clients, then tune the CSS.
- Decide whether `create_order` from the widget should also send a message into the chat (`app.sendMessage`), so the model knows the order was saved.

---

Tagged `step-09-done` and pushed to my fork. Submitted through the form with my fork URL and this step's live `/mcp` URL.