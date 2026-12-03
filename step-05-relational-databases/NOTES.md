**Live server:** `https://learn-mcp-step-05.fatimafs.workers.dev/mcp`

# Step 05 — Neon Postgres, normalized sales data and read-only sales tools

---

## What I built

Step 4 put sign-in and company isolation in front of a list of notes stored in KV. Step 5 adds a business database. A flat sales spreadsheet is normalized step by step into company-owned tables in Neon Postgres, and three read-only tools let Claude or ChatGPT ask about the data.

Accounts and companies stay in D1, as in step 4. The notes tools stay on KV for now, because the step README replaces them with sales data and I wanted them available until the sales tools existed. Removing them is a separate decision, listed under open items.

The part worth reading first is how the data moves: a single flat table becomes five company tables, one normal form at a time, and every stage is checked against the same revenue total.

## How it works

Three stores, each with one job:

- **D1 (`DB`)**: users, sessions, companies and memberships. Unchanged from step 4.
- **Neon (`DATABASE_URL`)**: sales data. The `sales` schema holds the company tables. The `staging` schema holds the flat spreadsheet and the intermediate normal forms, kept so each rule can be checked against the one before it.
- **KV (`NOTES`)**: the step 3–4 notes tools, unchanged.

**A sales tool call, from start to finish:**

1. The request arrives with a token that has already been checked. Its `orgId` claim becomes the caller's company.
2. The tool receives a question ID from the model, one of ten fixed names. The zod schema rejects anything else before any database code runs.
3. `withDb` opens one `pg` client for this request. It attaches an error listener, runs one fixed query with the company ID as its only parameter, and closes the client in a `finally` block.
4. The result is formatted as text and as structured content, and sent back.

Nothing is kept between requests. The company ID is never a tool argument, so the model cannot ask for another company's rows.

## Choices I made, and why

**Neon Postgres for business data, D1 for auth.** The sales data needs joins, foreign keys and CHECK constraints, which are the lessons this step is about. Postgres has all of them, and Hyperdrive, which step 6 adds, sits in front of Postgres. Auth stays on D1 because step 4 already built on it and it works.

**The `pg` driver, connecting directly.** Neon recommends `pg` alongside Hyperdrive, so the query code should survive step 6 with only the connection string changing. `nodejs_compat` is needed for `pg` to run inside a Worker. The cost is a new connection for every request, which is slower than a pooled connection. Hyperdrive fixes that in step 6.

**My own migration runner, not an ORM.** `db/migrate.mjs` applies the numbered files in `db/migrations/` in name order, records each one in `schema_migrations` with a checksum, and runs each file together with its record in one transaction. A Postgres advisory lock stops two runs colliding. I chose this over an ORM because the whole runner fits in one readable file, and an ORM would hide the SQL the step is meant to teach. The trade-off is that there are no down migrations.

**Migration files are never edited once applied.** If `0002` changed after it ran on Neon, the files would no longer describe the database, and the runner refuses to continue when it sees a changed checksum. Every fix is a new numbered file.

**Normalization happens one form at a time.** Each form is its own migration, and each keeps the table it started from, so every rule's effect can be queried.

**Two copies are kept on purpose.** Each one is a fact about a moment in time, so it cannot live only in a table that changes later.

- `unit_price` on `order_items` is the price charged on that line. Printer paper went from 980.00 to 1090.00 in July. Both prices remain on their own orders, and a later list-price change will not rewrite history.
- `city_at_order` on `orders` is where that order was delivered. Customers move. `customers.city` holds the most recent city, and old orders keep the city they were sent to.

**Every key includes `org_id`.** Each primary key is `(org_id, id)`, and each foreign key is `(org_id, x_id)`. An order line cannot point at a product from another company, because no such pair exists, and the database refuses the insert. I tested this by trying it, and it was refused.

**Constraints.** Every column is NOT NULL. CHECK rules cover quantities above zero, prices of zero or more, emails containing `@`, names that are not blank, and order dates from 2020 on. UNIQUE rules cover `(org_id, email)` for customers, `(org_id, name)` for products and categories, and `(org_id, order_number)` for orders.

**The tools never accept SQL.** The model chooses one of ten question IDs, and each ID maps to a fixed query in `src/sales-queries.ts`. The company ID is the only parameter. A model that is confused, or one that has been given instructions by a document it read, cannot write an arbitrary query. The trade-off is that a question not on the list needs a code change.

**`describe_schema` is not scoped.** It reads only catalog metadata: table names, column names, types and constraints. It reads no rows, so there is no company data to scope.

**`compare_designs` is not scoped on the spreadsheet side.** `staging.flat_sales` has no `org_id` column, so every company sees the same spreadsheet. That is acceptable for now because only the demo spreadsheet is loaded there. Real company data must never go into `staging`. This is listed under open items.

**`price_changes` was replaced with `orders_by_city`.** The bundle price split gives each bundled product an allocated price, so the normalized tables reported a notebook price spread of 218.18 when its real price never changed. I did not ship a question that gives a wrong answer.

**The seed copies, it does not share.** The demo company is copied into the signed-in user's company, so each company's rows belong to that company alone. The copy is safe to run twice, because the unique constraints skip rows that already exist.

## Normalizing the flat spreadsheet

The flat table holds 119 order lines, 68 orders, 10 customers and 10 products. Each row repeats the customer and product details.

| Form | Rule | What breaks it | Fix | Result |
| --- | --- | --- | --- | --- |
| 1NF | One value per cell | Four cells hold several products, and the category cell holds several categories | One row per product | 119 → 124 lines |
| 2NF | No dependency on part of a composite key | Order date and customer columns depend only on `order_id` | Orders table | 68 orders |
| 3NF | No dependency through another non-key column | Customer name and city depend on email; category depends on product | Customers and products tables | 10 customers, 10 products |

**1NF decisions.** A bundle records one price for several products. I shared that price across its products in proportion to each product's average single-sale price, and the last rounding cent goes to the first product. Revenue is exact. The bundle's category cell is ignored, because it does not line up with its products: ORD-1067 lists three products and two categories. Each product takes its category from its single-product rows.

**The line key is `(order_id, line_no)`, not the product.** Nine orders contain the same product on more than one line, so the product alone cannot identify a line.

**Revenue is the check at every stage.** The total is 911,890.00 in the flat table, after 1NF, and in the company tables. Quantity goes from 723 to 731 at 1NF. That is correct: a bundle used to count as one unit, and it now counts once for each product in it.

**Anomalies the flat table shows.**

- *Update:* Omar Siddiqui's city lives on every row. Changing one row leaves him with three cities. In the flat table he already has two.
- *Insert:* a customer with no order cannot be recorded, because `order_id` cannot be null.
- *Delete:* deleting Maham Iqbal's two order lines removes the only copy of her name, email and city.

Each normalized table removes at least one of these. The company tables keep a customer as one row, so an update touches one place, and a customer can exist without an order.

## The company tables

```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : "groups"
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"

    CATEGORIES {
        text org_id PK, FK
        bigint id PK
        text name UK
    }
    PRODUCTS {
        text org_id PK, FK
        bigint id PK
        text name UK
        bigint category_id FK
    }
    CUSTOMERS {
        text org_id PK, FK
        bigint id PK
        text name
        text email UK
        text city
    }
    ORDERS {
        text org_id PK, FK
        bigint id PK
        text order_number UK
        bigint customer_id FK
        date order_date
        text city_at_order
    }
    ORDER_ITEMS {
        text org_id PK, FK
        bigint order_id PK, FK
        int line_no PK
        bigint product_id FK
        int quantity
        numeric unit_price
    }
```

Each table has `org_id` as part of its primary key and every foreign key. Foreign keys point to the same company's rows, so a company's data cannot be linked to another company's data, even by a bug in the application.

## Read-only sales tools

Three MCP tools, each marked `readOnlyHint: true`. Each description says when to use the tool, so the model can choose between them.

- **`describe_schema`**: lists the tables, columns, types, required fields, and keys, unique rules and checks. Use it when someone asks how the data fits together.
- **`answer_business_question`**: runs one of ten named questions for the caller's company. Limit 1 to 50 rows, default 10.
- **`compare_designs`**: runs one question on the flat spreadsheet and on the normalized tables, and reports which keys appear on only one side, which values differ, the totals, and four anomaly counts. Use it when someone asks why two numbers disagree.

The ten questions are `monthly_revenue`, `top_products`, `top_customers`, `category_revenue`, `orders_per_month`, `average_order_value`, `customer_cities`, `orders_by_city`, `largest_orders` and `units_by_product`.

## Security review

- **SQL injection.** The model never writes SQL. The question is validated against a fixed list before any database code runs, and the company ID is the only value passed into a query, as a parameter.
- **Cross-company reads.** Every normalized query filters on the caller's `org_id`, and every join carries `org_id`. A company with no orders gets empty results, which I tested.
- **Writes.** Every query in the sales tools is a `SELECT`, and no tool has a write path. The `readOnlyHint` flag tells the client the same thing.
- **Database role.** The connection string uses the Neon owner role, which can write. The tools only read, but the database does not enforce that. A read-only role for the tools is an open item.
- **Secrets.** `DATABASE_URL` is a Wrangler secret in production and sits in `.dev.vars` locally, which git ignores. The migration runner prints only the host name. I never printed or stored the connection string in this repo.
- **Error messages.** When the database fails, the tool says the database cannot be reached. The real error is logged as JSON with the message only. The connection string is not logged.
- **Connection encryption.** The connection string should use `sslmode=verify-full`, so the server's certificate is checked. `require` would work, but `pg` plans to change what it means in a later major version. The migration runner warned about it.

## Creating the Neon branch

The migrations, the seed and the deployed Worker must all use the same branch, so I made one branch for this step and pointed everything at it.

1. Open the [Neon console](https://console.neon.tech), sign in, open the project, and find **Branches** in the left sidebar.
2. Click **New Branch** (or **Create Branch**).
3. Set **Branch name** to `step-05-demo` and **Parent branch** to `main`. If Neon asks which parent to use, it is `main`.
4. Click **Create Branch**. The project now shows two branches: `main` (the original) and `step-05-demo` (the new one).
5. Click **Connect** at the top of the console. In the **Connect to your branch** dialog, set **Branch** to `step-05-demo` — not `main` — plus the available compute, the `neondb` database and the default role. Copy the connection string. It comes out as `postgresql://username:password@ep-example.neon.tech/neondb?sslmode=require`, change the last part to `sslmode=verify-full` before saving it, so the server's certificate is checked (see the security review below).
6. Save it in `.dev.vars` or password manager (Bitwarden or 1Password) as "Neon step-05-demo", with the username, the password and the full string in the notes.

A new branch starts from its parent's state at the time it is created, so `step-05-demo` is a copy of `main`, not an empty database. That is fine: I applied the migrations and the seed to it, which is what made it this step's database.

Then all three operations used that one string:

| Operation | Branch |
| --- | --- |
| `npm run db:migrate` | `step-05-demo` |
| `npm run db:seed` | `step-05-demo` |
| The `DATABASE_URL` secret for the deployed Worker | `step-05-demo` |

The string contains the database password, so it never goes into Git, into a commit, or into a chat.

## How to run it

```powershell
cd step-05-relational-databases
npm install

# 1. Auth database (D1): create it, paste its id into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-05-relational-databases
npx wrangler d1 migrations apply learn-mcp-step-05-relational-databases --remote

# 2. Local secrets: copy the example, then fill in the values
copy .dev.vars.example .dev.vars
# BETTER_AUTH_SECRET: any random value of 32+ characters
# DATABASE_URL: the dev branch string, with sslmode=verify-full

# 3. Sales data (Neon): run against a branch of your choice
$env:DATABASE_URL = '<branch connection string>'
npm run db:migrate         # first run applies 0001-0007; second run applies nothing
Remove-Item Env:DATABASE_URL

# 4. Production secrets, then deploy
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL     # the same branch as step 3
npm run deploy

# 5. Sign up at /sign-in on the deployed URL, then copy the demo data into your company
npx wrangler d1 execute learn-mcp-step-05-relational-databases --remote --command "select id, name from organization"
$env:DATABASE_URL = '<branch connection string>'
npm run db:seed -- <your-company-id>
Remove-Item Env:DATABASE_URL

npm test
npm run typecheck
```

The order matters. The secret must point at the branch you migrated and seeded. The company ID exists only after sign-up, so the seed runs last.

## What the tests cover

`npm test` runs 31 tests in the Workers runtime.

- **Auth, tenant and notes tests** (23 tests, unchanged from step 4): the 401 challenge, discovery metadata, CORS, token rules, notes isolation, and 20 concurrent creates.
- **Sales tool tests** (8 tests, `test/sales-tools.test.ts`): the three tools are registered and marked read-only, the ten question IDs are the only accepted values, SQL typed in place of a question name is rejected, a limit above 50 is rejected, and each tool reports "not configured" when no database is set.

The sales-tool tests build their environment without `DATABASE_URL`, so they never reach a database. The first attempt did not, because the test runner reads `.dev.vars`, and the real connection string there made the "not configured" tests reach Neon. That was the bug that failed three tests.

**What the suite does not cover.** The SQL itself is not tested inside the repo. The migrations, the ten questions, the comparison and the seed were all checked against a Postgres-compatible engine in a scratch project outside the repo. The plan was to test against a real Postgres, using a database that each test run owns. That is still open.

## What I verified, and what I have not

**Checked locally, against a Postgres-compatible engine:**

- Migrations `0001` to `0007` apply in order.
- Revenue is 911,890.00 in the flat table, after 1NF, and in the company tables.
- Constraints refuse an order line pointing at another company's product, a negative quantity or price, a duplicate email, a blank name and an invalid email.
- Running the seed twice creates no duplicates: 68 orders and 124 lines.
- All ten questions run on both designs.
- The type check and all 31 tests pass.

**Neon and the deployed Worker:**

- All seven migrations applied to the Neon branch, with a second run showing nothing to apply.
- The `DATABASE_URL` secret is set.
- The deployed Worker works.

**Checked by me:** the live answers in the chats, and the screenshots. 

The local values to compare against are below.

| Prompt | Expected from the demo data |
| --- | --- |
| Top 3 customers by spend | faisal@javedelectric.pk 190,690.00; hina.farooq@greenmart.pk 177,250.00; sana.m@brightcafe.pk 135,840.00 |
| Highest revenue month | 2025-01 91,690.00; 2025-02 90,050.00; 2025-03 73,440.00 |
| Top 3 products by units | A5 Notebook (200 pages) 104; Wireless Mouse 94; Laptop Sleeve 14in 91 |
| Omar's two cities | `compare_designs` reports one customer recorded in more than one city on the spreadsheet |

## Client support

| Client | Registration | Notes |
| --- | --- | --- |
| claude.ai | CIMD | Connector URL is this step's `/mcp` URL |
| ChatGPT | CIMD | Needs developer mode or the Connectors option enabled |

## Screenshots to add

- `claude.png`: a sales question answered in Claude.ai, showing the tool call.
- `chatgpt.png`: the same question in ChatGPT.


## Open items

- **A read-only database role for the sales tools.** Right now they use the owner role.
- **`staging.flat_sales` has no `org_id`.** Real company data must never be loaded there.
- **The notes tools.** Remove them, or keep them, as a deliberate decision.
- **Bundle prices.** The per-product split is a proportional estimate. Per-product revenue and price history on the normalized side depend on it. A flag on allocated lines would fix this in a later migration.
- **Bundle quantities.** The flat table counts a bundle once, and the normalized tables count it once per product. The totals of revenue are the same, but units are not.
- **Connection per request.** Every request opens its own connection. Hyperdrive, in step 6, fixes this.
- **Down migrations.** The runner has none, so a bad migration has to be fixed forward.
- **The `zod-init.ts` workaround** from step 4 is still needed.
