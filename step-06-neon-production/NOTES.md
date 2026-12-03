**Live server:** `https://learn-mcp-step-06.fatimafs.workers.dev/mcp`

# Step 06 — Production data tools: Hyperdrive, least-privilege roles, row-level security

---

## What I built

Step 5 proved the sales data was correct, but the tools were not ready for real clients. Each request opened a fresh connection to Neon, the tools could only read, nothing stopped a bad query from reading another company's rows, and a long order list could overflow the model's context.

Step 6 makes the data path production-ready. The Worker now connects through Cloudflare Hyperdrive to the production Neon branch, as a role that can read and write business rows but cannot change the schema or bypass row-level security. Every business table has a row-level security policy, and every tool reads and writes through one helper, `forTenant`, which sets the company for a single transaction. The tools are:

- **`list_orders`**: one page of orders, filtered by date, customer or product, with a cursor for the next page.
- **`get_sales_summary`**: revenue, units and order counts grouped by month, product or customer, with whole-company totals.
- **`create_order`**: records one order in a single transaction, copies the current price onto each line, and refuses bad input with a message the model can act on.
- The step 5 tools (`describe_schema`, `answer_business_question`, `compare_designs`) run through the same helper.

The part to read first is `src/db.ts`. Everything else depends on the rule it enforces: a company's rows are reachable only through a transaction that has set that company.

## How it works

Four layers, from the outside in:

1. **Token.** The request carries a token that has already been checked. Its `orgId` claim is the caller's company. The company is never a tool argument.
2. **Tool.** The zod schema rejects anything outside the allowed shape before any database code runs. Filters become parameters. Only fixed SQL text is ever joined into a query.
3. **`forTenant(ctx, fn)`.** Opens a transaction, runs `select set_config('app.tenant_id', $1, true)` with the company as a parameter, runs the tool's queries, and commits. If anything throws, it rolls back. The `true` makes the setting last for this transaction only, so a pooled connection never carries a company into the next request.
4. **Row-level security.** Every business table has `enable` and `force row level security` and one policy for all roles: `USING (org_id = current_setting('app.tenant_id', true))`, with the same `WITH CHECK`. With no company set, `current_setting` returns null and nothing matches, so the query sees nothing.

**A `create_order` call, from start to finish:**

1. The schema checks the shape: exactly one of `customerEmail` or `customerName`, 1 to 20 items, whole quantities from 1 to 1000, no unknown fields.
2. Inside the transaction, the customer and each product are looked up in the caller's company. A name that matches two rows is refused.
3. Each product must have a current price (`list_price`). A product with no price is refused.
4. The order date must be between 2020-01-01 and today.
5. If anything is wrong, nothing is saved. The reply lists every problem at once, each with a fix.
6. If everything is right, the order and its lines are inserted in the same transaction. Each line copies the current `list_price` into `unit_price`, and the total is summed in cents on the server.
7. A duplicate order number raises the unique-violation error. The tool maps it to a message asking for a different number.

## Choices I made, and why

**Hyperdrive in front of Neon.** Without pooling, every request opens a new connection to Neon: TCP, TLS and a login, each taking several round trips, and each using one of Neon's limited connections. Hyperdrive keeps warm connections near the Worker and reuses them. The Worker connects to Hyperdrive, not to Neon. The Cloudflare docs (checked August 2026) say to use the direct, non-pooled Neon string, because Hyperdrive does its own pooling.

**Pooling changes what state can leak.** A pooled connection is shared between requests. A session-level setting such as a company ID would survive into the next request, so the company is set with `set_config(..., true)` inside a transaction, which ends with the transaction. The same reasoning applies to the caching setting below.

**Hyperdrive query caching is off.** Hyperdrive can serve a read from its cache without reaching the database, and it keys that cache on the SQL text and its parameters. It cannot see the company setting, which lives in the session. If a list query ran the same SQL for two companies and relied on row-level security to filter the rows, one company's cached rows could be served to the other, and row-level security would never run. The current queries pass `org_id` as a parameter, so the keys differ, but a future query might not. Turning caching off removes the risk. Book lesson 19.9 covers this. This is a dashboard setting, not code.

**Two roles.** The owner runs migrations and seeds. It is never given to the Worker. The connector (`app_connector`) is what the Worker uses: it can select, insert on orders and order lines, and read the rest, but it cannot update or delete, change the schema, truncate, or bypass row-level security. The connector is created in SQL rather than in the Neon console, because roles made in the console or API join `neon_superuser`, which carries `BYPASSRLS` and skips every policy.

**One policy for every role.** `FORCE` makes the policy apply to the table owner as well, so migrations and seeds set the company before they write a company's rows, the same way the tools do.

**Keyset pagination, not `OFFSET`.** A page is found by the last row's `(order_date, id)`, so a page stays stable when new orders arrive, and large lists stay fast. The cursor is base64url JSON, checked when it comes in, and it never carries a company or user ID. A cursor from another company returns nothing of theirs, because row-level security still applies.

**Summaries and pages sized for the model.** A page holds at most 25 orders, and each row summarizes its items rather than listing them. A summary holds at most 50 groups, and says so when it truncates. Filters narrow a long list rather than asking for more rows.

**A current price on the product.** Step 5's design copies `unit_price` onto each line on purpose. Migration 0009 adds `products.list_price`, backfilled from each product's most recent sale in the same company. A product that was never sold has no price and cannot be ordered until someone sets one. Only the owner can change prices.

**Errors that do not leak rows.** Postgres error messages can contain the values that broke a rule, such as "Key (org_id, email)=(org-b, …) already exists". The Worker logs only the error code, constraint name and table name. Tool replies never echo a row value, and a customer or product that is missing gives exactly the same text as one that belongs to another company.

**Demo copy through temp tables.** The seed script copies the demo company into yours. Row-level security applies to the owner too, so each block of the copy runs under one company. The demo rows are read into temp tables first, and your company's rows are written from those.

## Migrations

| File | What it does |
| --- | --- |
| `0001`–`0007` | Unchanged from step 5. `0007` loads the demo company before row-level security exists, so it needs no company setting. |
| `0008_least_privilege_and_rls.sql` | Creates `app_connector` (no `BYPASSRLS`), grants only what it needs, turns on forced row-level security on the five business tables, adds the `tenant_isolation` policy for all roles, revokes `TRUNCATE` from both roles, and fails if a view is not `security_invoker`, a materialized view exists, or a `SECURITY DEFINER` function exists in `sales` or `staging`. |
| `0009_product_list_price.sql` | Adds `products.list_price` and backfills it per company, one company at a time, with that company set. |

The runner refuses to continue if an applied file has changed, so every fix is a new numbered file. The one exception is a file that was never applied to a branch.

## Security review

- **Cross-company reads.** Every business query filters on `org_id = $1`, and row-level security is a second guard. Both are checked: the data matrix runs the real tools as one company, and the query check runs every business query with row-level security bypassed to prove the filter is there. See "Tests" below.
- **Cross-company writes.** `WITH CHECK` refuses a row for another company. The connector has no update or delete grant, so those fail before row-level security is reached. The matrix checks both.
- **Foreign keys.** Every key includes `org_id`, so an order line cannot point at another company's product even if the application has a bug.
- **SQL injection.** The model never writes SQL. Group-by choices come from a fixed lookup table, and filter text is parameterized and has its `%` and `_` escaped.
- **Privilege escalation.** The connector cannot run `SECURITY DEFINER` functions, read a view that does not run as the caller, read a materialized view, truncate, or read the staging tables. Migration 0008 fails rather than apply a shape that breaks these rules.
- **Logs.** Database errors are logged as code, constraint and table only. A test checks that a message with row values never reaches the log.
- **Secrets.** The production owner string is used only for migrations, in your shell, and is never a Worker secret. The connector string goes into Hyperdrive, not into a file. `.dev.vars` is git-ignored.
- **Connection encryption.** Every Neon string I use now ends in `sslmode=verify-full`. The strings originally came out of the Neon console with `sslmode=require`, change them to `verify-full` in `.dev.vars`, in the production `DATABASE_URL` and in the three `DATABASE_TEST_*` variables, so the server's certificate is checked. `require` still works, but `pg` plans to change what it means in a later major version, and the migration runner warned about it. After the change, `npm run db:migrate` reported nothing to apply and no warning.

## Creating the Neon branches

Step 5's branch is left alone. Step 06 gets its own production branch and its own dev branch, so a migration I try on dev can never reach the database step 5 is graded against.

The branch tree ended up like this:

```text
main
  └── step-05-demo            (step 5)
        └── step-06           (production — Hyperdrive connects here)
              └── step-06-dev (migrations, role checks and the tests)
```

How I made them, in the Neon console:

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-05-demo` exists. I did not create a second step 5 branch, and I did not copy step 6 over step 5.
2. Click **New Branch**. Set **Branch name** to `step-06` and **Parent branch** to `step-05-demo`, then **Create Branch**. This is the branch Hyperdrive will point the deployed Worker at.
3. Click **New Branch** again. Set **Branch name** to `step-06-dev` and **Parent branch** to `step-06`, then **Create Branch**. This is where migrations, the role checks and the matrix run.
4. On both new branches I disabled branch expiration / auto-delete, if Neon offered it, so the production database cannot disappear on its own.
5. I checked the **Branches** page against the tree above before going further.

**Connection strings.** With each branch selected, I clicked **Connect**, checked that the **Branch** dropdown named the branch I meant (the dialog defaults to something else), and copied the string. Two are needed: `step-06` for production Hyperdrive, and `step-06-dev` for local development and testing. Both went into my password manager, not into Git and not into chat. Each one arrives with `sslmode=require`, change that to `sslmode=verify-full` in every string in — `.dev.vars`, the production `DATABASE_URL`, and the three `DATABASE_TEST_*` variables — because `pg` plans to change what `require` means in a later major version.

**The connector password.** Migration 0008 creates `app_connector`, but a role created with no password cannot be logged into, and Hyperdrive checks the connection when it is created. So after the migration ran on `step-06-dev`, I set the password in the Neon SQL editor, connected to that branch:

```sql
ALTER ROLE app_connector PASSWORD '<a long random password>';
```

The password came from my password manager's generator and is saved as "Neon Step 06 Dev Connector". Migration 0008 creates the role; this sets the password Hyperdrive needs.

**The three test strings, all on `step-06-dev`.** The matrix and the query check read three environment variables, and all three must point at the dev branch, because both tests seed test companies:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the two test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one I reused the owner string, because Neon's `neondb_owner` has `BYPASSRLS`. I confirmed that in the SQL editor first:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

It returned `true`, so the owner string serves as the bypass string. `app_connector` must never be used for it — that is the whole point of the third connection.

Then, from `step-06-neon-production`:

```powershell
$env:DATABASE_TEST_OWNER_URL     = '<owner string, step-06-dev>'
$env:DATABASE_TEST_CONNECTOR_URL = '<connector string, step-06-dev>'
$env:DATABASE_TEST_BYPASS_URL    = '<bypass string, step-06-dev>'
npm run test:matrix     # 11 tests: one company against every table and every tool
npm run test:queries    # 15 tests: every business query with RLS bypassed
Remove-Item Env:DATABASE_TEST_OWNER_URL, Env:DATABASE_TEST_CONNECTOR_URL, Env:DATABASE_TEST_BYPASS_URL
```

**Never point those three at `step-06`.** They create companies and rows. Production only ever gets the migrations, through `npm run db:migrate` with the production owner string passed in the shell.

**One gotcha I hit:** `node --import tsx` failed with `ERR_MODULE_NOT_FOUND` because `tsx` was listed in `devDependencies` but missing from `node_modules`. Running `npm install` in the step folder fixed it before any test ran.

## How to run it

These commands are for PowerShell, as in step 5. Run them from the `step-06-neon-production` folder. The full sequence, with an explanation of each command, is in the step handout.

```powershell
cd step-06-neon-production
npm install

# Local checks, no database needed
npm test
npm run typecheck

# Dev branch: migrate as the owner (reads DATABASE_URL from .dev.vars)
npm run db:migrate
npm run test:role

# Data matrix and query check: run on the DEV branch only, never production
$env:DATABASE_TEST_OWNER_URL     = '<owner string, dev branch>'
$env:DATABASE_TEST_CONNECTOR_URL = '<connector string, dev branch>'
$env:DATABASE_TEST_BYPASS_URL    = '<a role with BYPASSRLS, dev branch>'
npm run test:matrix
npm run test:queries
Remove-Item Env:DATABASE_TEST_OWNER_URL, Env:DATABASE_TEST_CONNECTOR_URL, Env:DATABASE_TEST_BYPASS_URL

# Production: migrate with the production owner string passed in the shell,
# which takes precedence over the dev string in .dev.vars
$env:DATABASE_URL = '<owner string, production branch>'
npm run db:migrate

# My company id, from D1 (run this first: the seed needs it)
npx wrangler d1 execute learn-mcp-step-06-neon-production --remote --command "select id, name from organization"

# Production: copy the demo company into MY company on that same branch.
# Migration 0007 only loads the demo-stockroom company; my own rows come
# from the seed. It is idempotent, and it prints the order count when done.
$env:DATABASE_URL = '<owner string, production branch>'
npm run db:seed -- <my-company-id>
Remove-Item Env:DATABASE_URL

# Cloudflare: create the resources, paste their ids into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-06-neon-production
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-06 --connection-string='<direct connector string, production branch>'
npx wrangler d1 migrations apply learn-mcp-step-06-neon-production --remote

# Secrets, then deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

The order matters. The migrations must succeed before the connector password is set, because migration 0008 creates the role. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. The deploy needs the three resource IDs in `wrangler.jsonc`, or it fails.

The seed matters as much as the migrations. Migrations build the schema and load only the `demo-stockroom` company; without the seed my company has no rows, and row-level security then shows my tools nothing.

### When `list_orders` comes back empty

My first live prompt, *"List my five most recent orders…"*, came back with no orders and no cursor, and Claude suggested the account was new. That is the wrong conclusion to draw from it, and worth recording.

An empty page with no error means the query ran and row-level security returned zero rows for my company. It is not a connection problem — a connection problem would say "could not be reached". So the schema is fine and the data is not, and only two things can cause that:

1. **The seed never ran on the branch the Worker reads.** Step 6's run list goes from migrations straight to Hyperdrive, so it is easy to migrate production and never seed it.
2. **The seed ran on a different branch than Hyperdrive points at.** Seeding `step-06-dev` while Hyperdrive reads `step-06` gives a correct schema and zero rows for my company.

I checked it in this order:

```powershell
# 1. Which branch does Hyperdrive actually use?
npx wrangler hyperdrive info learn-mcp-step-06

# 2. My company id, from D1
npx wrangler d1 execute learn-mcp-step-06-neon-production --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.orders group by org_id;
```

- `demo-stockroom` is there but my org id is not → the seed has not run for me on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string, never a `DATABASE_TEST_*` string. It prints `Company "<id>" now has 68 orders and 124 order lines.`
- No rows at all → migrations `0001`–`0007` have not run on that branch. Migrate first, then seed.
- My org id is there with 68 orders → the mismatch is elsewhere: Hyperdrive on the wrong branch, or I signed in with a different account than the one I seeded.

The same reasoning applies to any empty answer from `get_sales_summary` or `answer_business_question`.

## Tests

`npm test` runs 59 tests in the Workers runtime, with no database.

- **Auth, tenant and notes** (23, unchanged from step 4).
- **Sales and order tools** (30): registration and annotations, input rules, money in cents, the no-database path, and the pure query helpers.
- **Static query scope** (4, `test/query-scope.test.ts`): every business query text contains `org_id = $1`. This is a text check, so it can be fooled, but it runs everywhere.
- **Safe logging** (2): database errors keep the code, constraint and table, and drop the message and detail.
- **Demo copy and migrations**: checked in the scratch environment, not in the repo.

Three checks need a real database and fail, rather than skip, when their connection strings are missing:

- `npm run test:role` (4 tests): `app_connector` has no `BYPASSRLS`, is not a superuser, is not in `neon_superuser`, and cannot create roles, databases or replication slots.
- `npm run test:matrix` (11 tests): acts as one company against every table and every tool, using the real handlers and `forTenant`. It checks that company B's data never appears, that cross-company writes fail, that not-found messages match, that the cursor from one company reveals nothing of another, that a company can place its own order at the current price, and the lesson 19.10 grants.
- `npm run test:queries` (15 tests): runs every business query with row-level security bypassed, and fails if the results differ from what the company sees. This is the check that catches a query that forgets its company filter.

### Which check catches which bug

I planted three bugs to confirm that each check does its job. Plant and revert with `npm run plant -- apply bugN` and `npm run plant -- revert bugN`.

| Bug | Data matrix | Query check | Static test |
| --- | --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` | **caught**: company A inserts a row for company B | not caught | not caught |
| 2. `list_orders` runs outside `forTenant` | **caught**: company A sees none of its own orders | not caught | not caught |
| 3. `list_orders` has no `org_id` filter | **not caught**: row-level security still hides company B's rows | **caught**: the bypass role returns company B's rows | **caught** |

Bug 3 is the important one. Row-level security makes the matrix pass even though the query is wrong, so the matrix alone is not enough. A missing filter is only dangerous when row-level security is not there to stop it, which is why the query check runs without it.

## What I verified, and what I have not

**Checked locally, against an in-process Postgres (PGlite):**

- All nine migrations apply in order to a fresh database.
- The connector role cannot see another company's rows, cannot write them, and sees nothing when no company is set.
- `placeOrder` copies the current price onto each line, leaves earlier orders unchanged, refuses bad input without writing anything, maps a duplicate order number, and cannot change prices or the schema.
- Paging through a company's orders returns each order once, and none of another company's.
- The filters match literally, and the summaries and totals match the line items.
- The matrix (11), the query check (15) and the Worker suite (59) pass, and each planted bug is caught as described above.
- The migrations on the Neon dev and production branches.
- Hyperdrive connecting to the production branch, and caching being off.
- The deployed Worker, the live tools, and both client screenshots.


| Prompt | Expected from the demo data (from step 5) |
| --- | --- |
| Top 3 customers by spend | faisal@javedelectric.pk 190,690.00; hina.farooq@greenmart.pk 177,250.00; sana.m@brightcafe.pk 135,840.00 |
| Highest revenue month | 2025-01 91,690.00; 2025-02 90,050.00; 2025-03 73,440.00 |
| Top 3 products by units | A5 Notebook (200 pages) 104; Wireless Mouse 94; Laptop Sleeve 14in 91 |

## Client support

| Client | Registration | Notes |
| --- | --- | --- |
| claude.ai | CIMD | Connector URL is this step's `/mcp` URL |
| ChatGPT | CIMD | Needs developer mode or the Connectors option enabled |

## Prompts to try

Use the same prompts in both clients. Ask each client to name the tools it used.

1. *"Use list_orders to show my five most recent orders. Then use the next cursor to fetch the next page. Explain how pagination works."*
2. *"List my five most recent orders with list_orders. Then fetch the next page with the cursor you were given, and tell me how many orders you have read so far."*
3. *"Use get_sales_summary grouped by month, all months, highest revenue first, and show the totals."*
4. *"Use get_sales_summary grouped by customer, limit 5. Who spent the most?"*
5. *"Use get_sales_summary grouped by product to find an exact product name, then create an order with orderNumber ORD-STEP6-001 for customer <a customer name from step 3>, with 2 units of that product. Show the total it returns."*
6. *"Create an order with orderNumber ORD-STEP6-002 for customer nobody@example.com. Show me the exact message you get back, and say whether anything was saved."*
7. *"List orders for customer <the same name> and confirm ORD-STEP6-001 is there."*

Prompt 6 should be refused with a message that lists the problem and says nothing was saved. Prompt 7 should show the order from prompt 5.

## Screenshots to add

- `claude.png`: prompt 1, 6, 7 and 5 in claude.ai
- `chatgpt.png`: the same two steps in ChatGPT.


## Confirming that requests go through Hyperdrive

- **In Cloudflare.** Open the Hyperdrive configuration `learn-mcp-step-06` in the dashboard. After a few prompts, its metrics or query activity should show requests. If that panel stays empty, the Worker is not using the binding.
- **In Neon.** On the production branch, run `select usename, application_name, client_addr, state from pg_stat_activity where usename = 'app_connector';`. Rows here show the Worker's connector role holding connections. Owner connections should be absent while the Worker runs.
- **In logs.** Run `npx wrangler tail learn-mcp-step-06` while you use the prompts. A failing query logs `sales_query_error` with a code, and no company data.

## Open items

- **The owner and `BYPASSRLS` on Neon.** Neon's default owner, `neondb_owner`, holds `BYPASSRLS`, so the policies do not apply to it. The Worker never uses the owner, so the boundary that matters holds. The seed scripts still set the company, so they are correct either way. A migration role without `BYPASSRLS` would make the owner subject to the policies as well.
- **Hardcoded workers.dev hostname.** `wrangler.jsonc` names `fatimafs.workers.dev`. If your Cloudflare subdomain is different, change `BETTER_AUTH_URL` and `MCP_RESOURCE` to the URL that `npm run deploy` prints, or the MCP connection fails.
- **Hyperdrive caching.** It is a dashboard setting. Check it after creating the config, because code cannot enforce it.
- **`staging.flat_sales` has no `org_id`.** Real company data must never be loaded there. The connector has no access to it, so `compare_designs` returns "could not be reached" for company users.
- **The notes tools.** They still use KV and are unchanged from step 4.
- **No update, delete or customer tools.** `create_order` is the only write. Editing and cancelling orders, and creating customers, are later steps.
- **Rate limits.** Nothing limits how often `create_order` can run for one company.
- **Down migrations.** The runner has none, so a bad migration must be fixed forward.
- **Bundle prices and quantities.** Carried over from step 5: the per-product split of bundle prices is an estimate, and the flat table counts a bundle once.
- **Local Hyperdrive.** Local `wrangler dev` needs the connector's dev string set as the Hyperdrive local connection, as described in `.dev.vars.example`. I have not confirmed that name against the current Hyperdrive docs.
- **The `zod-init.ts` workaround** from step 4 is still needed.
