**Live server:** `https://learn-mcp-step-08.fatimafs.workers.dev/mcp`

# Step 08 — Search by Meaning with pgvector

---

## What I built

Step 7 made one deployment serve many companies, each kept apart by the token and row-level security. Step 8 adds search by **meaning** to that same server, inside the same Neon database, under the same forced row-level security, with citations and abstention. Customers ask about discounts, returns and credit terms in their own words, and the answer cites exactly which document and line it came from — or says plainly that the policies don't cover it.

The new parts:

- **pgvector on Neon.** Migration `0011_pgvector_policy_search.sql` enables the `vector` extension, creates `sales.policy_documents` and `sales.policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`, `embedding_model`), and adds `description`, `description_embedding` and `description_embedding_model` to `sales.products`. Every new table carries `org_id` in its keys and `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK`, exactly like step 6's tables.
- **HNSW indexes.** Migration `0012_policy_hnsw_indexes.sql` adds cosine indexes on `policy_passages.embedding` and `products.description_embedding`. At this table size the planner usually scans; the index matters once a company holds thousands of passages.
- **Two companies' policies.** `policies/brightline-supply/` and `policies/cedar-ridge-foods/` hold discounts, returns and credit terms as numbered rules, with Brightline's discount limit lower than Cedar Ridge's.
- **Embedding.** `src/embedding.ts` has one embedder interface with three implementations: the Worker's AI binding (production), the Workers AI REST API for local scripts (`npm run embed`, real-model eval), and a deterministic word-hash test embedder for CI. Every vector must have exactly 1,024 finite numbers or the call throws.
- **Splitting.** `src/policy-split.ts` turns a document into one passage per numbered rule, recording where each rule starts, with size limits.
- **Search queries.** `src/policy-queries.ts` runs `searchPolicyPassages` and `searchProducts` inside `forTenant`, so every row is filtered to the signed-in company, plus `replacePolicyDocument` and product-description embedding.
- **Tools.** `src/policy-tools.ts` registers `search_sales_policy` (read-only, up to three cited passages or `abstained: true`), `find_products` (read-only, up to five products) and `add_policy_document` (admin only, replaces one document).
- **Eval.** `evals/retrieval.json` (12 questions, 6 per company) and `evals/run-retrieval.ts` report found-in-top-three and correct abstentions, fail the build if they drop, and run with the test embedder in CI.
- **Database tests.** `db/tests/policy-search.test.ts` (7 tests, `npm run test:policy-db`) prove one company's search never returns another's passage, against real Postgres through the connector role.

The part worth reading first is `src/policy-queries.ts`. Everything else depends on the rule it enforces: a company's passages are reachable only through a transaction that has set that company, inside `forTenant`.

## How it works

Four layers, from the outside in:

1. **Token.** The request carries a token already checked by Better Auth. Its `orgId` claim is the caller's company. The company is never a tool argument.
2. **Tool.** The zod schema rejects anything outside the allowed shape before any database code runs. The question is plain text, never SQL.
3. **`forTenant(ctx, fn)`.** Opens a transaction, runs `select set_config('app.tenant_id', $1, true)` with the company as a parameter, runs the tool's queries, and commits. The `true` makes the setting last for this transaction only, so a pooled connection never carries one company into the next request.
4. **Row-level security.** Every new business table has `enable` and `force row level security` with one policy: `USING (org_id = current_setting('app.tenant_id', true))`, with the same `WITH CHECK`. With no company set, nothing matches.

**A `search_sales_policy` call, from start to finish:**

1. The request arrives with a verified token. `orgId` is read from it, and the membership is re-checked in D1.
2. The zod schema validates the question: 3 to 500 characters, no unknown fields.
3. The question is embedded with the same model as the passages (`@cf/baai/bge-m3`, 1,024 dimensions), and only rows whose `embedding_model` matches are compared — two models' vectors mean different things.
4. `forTenant` opens the company's connection (shared or dedicated, per step 7) and sets the company for this transaction. RLS limits every row to that company.
5. The three nearest passages above the similarity floor are returned with document, line and similarity. If none clears the floor, the tool returns `abstained: true` and a message telling the model to say the policies don't cover it.
6. The model cites `(document, line)` for every rule it uses.

## Choices I made, and why

**Passages are rules.** Each answer cites one rule, so the citation points at exactly the sentence the answer is based on — `(discounts, line 3)` — not at a whole document.

**The embedding sits in the same row as its passage.** The company filter applies to the vector too, so a separate table could never leak into a search by mistake.

**Each vector records its model.** Vectors from different models mean different things, so search reads only rows from its own model. A question embedded with bge-m3 is never compared with vectors from the test embedder.

**Two embedders, one name.** The test embedder runs in CI with no network. It only shares words, so it measures wiring and ranking, not meaning. The real model is measured separately with the real run.

**Floors are per embedder.** The Workers AI floor is 0.5 (provisional — tune it with `npm run eval:retrieval` and the real model). The test floor is 0.25, tuned on `evals/retrieval.json`: answerable questions score at least 0.44, off-topic ones at most 0.20.

**Abstaining is part of the answer.** A confident wrong rule is worse than "the policies don't say".

**No hybrid search.** The question set gave no evidence it helps, and product codes here are names, so search by words was not added. Add it only if a real-model run shows a product-code miss.

**The eval ranks in memory.** It needs no database, so CI can run it. The SQL is tested separately against Postgres (`npm run test:policy-db`).

## Migrations

| File | What it does |
| --- | --- |
| `0001`–`0010` | Unchanged from steps 5 to 7: the sales schema, normalizations, least-privilege role, forced row-level security, list price, company settings. |
| `0011_pgvector_policy_search.sql` | Enables pgvector, creates `policy_documents` and `policy_passages` with `vector(1024)`, adds description columns to `products`, backfills descriptions per company (each block runs under its own company context because FORCE RLS applies to the owner too), turns on forced RLS with `USING`/`WITH CHECK`, grants `app_connector` select/insert/delete. |
| `0012_policy_hnsw_indexes.sql` | HNSW cosine indexes on `policy_passages.embedding` and `products.description_embedding`. The search sets `hnsw.iterative_scan` so a company-filtered search still returns three rows from an index scan (pgvector 0.8 and later; earlier versions ignore it). |

The runner refuses to continue if an applied file has changed, so every fix is a new numbered file. There are no down migrations.

## Security review

- **Cross-company reads.** Every search filters on the caller's `org_id`, and row-level security is a second guard. `test/tenancy-cross-tenant.test.ts` covers the D1 and KV layers; `db/tests/policy-search.test.ts` proves the Postgres layer; `test/query-scope.test.ts` checks every business query text still carries `org_id = $1`.
- **Cross-company writes.** `WITH CHECK` refuses a row for another company; `replacePolicyDocument` deletes the old version only inside the caller's transaction and company context. The connector has no update grant on tenant tables (insert/delete only for passages).
- **No company or user ID as input.** No tool accepts one. The company comes from the token only, and every tool's schema rejects an ID.
- **Membership re-checked every request.** A removed member's next call is 403; the token signature alone is not enough.
- **Model isolation.** Search reads only rows whose `embedding_model` matches the question's model, so a question is never compared with vectors from another model.
- **Fail closed.** An enterprise company with a missing or broken binding gets `tenant_binding_missing`; the server never falls back to the shared database (step 7 router).
- **KV isolation.** Every KV key starts with the caller's company (`tenantKey`), and caller-dependent reads return `cacheScope: "private"`.
- **Logs.** Database errors log only the error code, constraint and table name, never row values or company data. Embedding failures log only the error name, never the Workers AI token.
- **Secrets.** `BETTER_AUTH_SECRET` is a Worker secret. Connection strings live only in `.dev.vars` (git-ignored) or the shell for one command. `WORKERS_AI_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` live in `.env.embed` (git-ignored), never as Worker secrets. `.dev.vars.example` has placeholders only; no Neon string is committed.
- **Connection encryption.** Every Neon string ends in `sslmode=verify-full` so the server's certificate is checked.

## Creating the Neon branches and resources

Step 8 must not disturb the databases steps 5, 6 and 7 are graded against, so it gets its own branch and its own dev branch.

### The branch tree

```text
main
  └── step-05-demo            (step 5)
        └── step-06           (step 6 production)
              ├── step-06-dev
              └── step-07     (step 7 production)
                    ├── step-07-dev
                    └── step-08           (step 8 production — its Hyperdrive points here)
                          └── step-08-dev (migrations, role checks, matrix/query/policy tests)
```

### Making them, in the Neon console

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-07` exists.
2. Click **New Branch**. Set **Branch name** to `step-08` and **Parent branch** to `step-07`, then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-08-dev` and **Parent branch** to `step-08`, then **Create Branch**. Migrations, the role check, the matrix, the query check and the policy-search tests all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

### Roles and the connector password

Neon copies a parent branch's roles into a child branch, so `neondb_owner` and `app_connector` come across from `step-07`. Password resets are branch-scoped, though, so if Hyperdrive refuses the connector password on the new branch, set it again in that branch's SQL editor, connected to `step-08`:

```sql
ALTER ROLE app_connector PASSWORD '<a long random password>';
```

Use a fresh random value from your password manager and save it as "Neon Step 08 Connector". Migration `0008` creates the role; this is only the password Hyperdrive checks when the config is created.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Every string arrives as `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked. Strings go in the password manager and `.dev.vars`, never into Git or a chat.

### What goes where

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-08`, created from the **connector** direct (non-pooled) string | `step-08` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-08-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-08-dev` |
| The three `DATABASE_TEST_*` strings | `step-08-dev` |

### The three test strings, all on `step-08-dev`

The matrix and the query check seed test companies, so all three point at the dev branch, never at `step-08`:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

It returned `true` for me, so the owner string serves as the bypass string. `app_connector` must never be used for it — that is the whole point of the third connection.

### Step 08-only connection strings

The policy-search tests need two more strings, both on `step-08-dev`:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_URL` (owner) | `neondb_owner` | loads fixtures for `npm run test:policy-db` |
| `POLICY_CONNECTOR_URL` | `app_connector` | what `npm run test:policy-db` uses, the same RLS as production |

Set these in `.dev.vars` (placeholders only in `.dev.vars.example`) or pass them in the shell when running `npm run test:policy-db`.

### Workers AI token (not a Neon string)

The embed script (`npm run embed`) and the real-model eval need a Workers AI API token and account ID. They live in a git-ignored `.env.embed` file next to `.dev.vars`, never in the Worker and never as a secret:

```
WORKERS_AI_API_TOKEN=<a Workers AI-only API token>
CLOUDFLARE_ACCOUNT_ID=<your Cloudflare account id>
```

Do not name them `CLOUDFLARE_API_TOKEN` — Wrangler reads that one for deploys. The embedder reads them with `restEmbedderFromEnv`, errors name the missing variable, never its value.

### Two gotchas

- Run `npm install` first if `node --import tsx` fails with `ERR_MODULE_NOT_FOUND` (tsx lives in `devDependencies`).
- Run everything from inside the `step-08-semantic-search-pgvector` folder.

## How to run it

These commands follow the same order as steps 6 and 7. Run them from the `step-08-semantic-search-pgvector` folder.

```powershell
cd step-08-semantic-search-pgvector
npm install

# Local checks, no database needed
npm test                 # 140 tests in the Workers runtime, no network
npm run typecheck        # wrangler types && tsc

# 1. Auth database (D1): create it, paste its id into wrangler.jsonc,
#    then apply the four migrations (0001-0004)
npx wrangler d1 create learn-mcp-step-08-neon-production
npx wrangler d1 migrations apply learn-mcp-step-08-neon-production --remote

# 2. Cloudflare resources, then paste each printed id into wrangler.jsonc
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-08 --connection-string='<direct connector string, step-08 branch>'
#    ^ The shared HYPERDRIVE binding takes THIS id — the one for the step-08
#      branch. Verify with: npx wrangler hyperdrive get <id> → name must be
#      learn-mcp-step-08 and database the shared neondb on step-08.

# 3. Dev branch: migrate as the owner (DATABASE_URL comes from .dev.vars)
npm run db:migrate

# 4. Database-backed test suites, on the DEV branch only, never production
$env:DATABASE_TEST_OWNER_URL     = '<owner string, step-08-dev>'
$env:DATABASE_TEST_CONNECTOR_URL = '<connector string, step-08-dev>'
$env:DATABASE_TEST_BYPASS_URL    = '<owner string with BYPASSRLS, step-08-dev>'
npm run test:role        # app_connector has no BYPASSRLS and cannot escalate
npm run test:matrix      # one company against every table and every tool
npm run test:queries     # every business query with RLS bypassed
Remove-Item Env:DATABASE_TEST_OWNER_URL, Env:DATABASE_TEST_CONNECTOR_URL, Env:DATABASE_TEST_BYPASS_URL

# 5. Policy-search tests against real Postgres (owner + app_connector, step-08-dev)
$env:DATABASE_URL = '<owner string, step-08-dev>'
$env:POLICY_CONNECTOR_URL = '<connector string, step-08-dev>'
npm run test:policy-db   # 7 tests: cross-company isolation, fail-closed writes
Remove-Item Env:DATABASE_URL, Env:POLICY_CONNECTOR_URL

# 6. Production: migrate with the production owner string in the shell,
#    which takes precedence over the dev string in .dev.vars
$env:DATABASE_URL = '<owner string, step-08 branch>'
npm run db:migrate
Remove-Item Env:DATABASE_URL

# 7. My company id, from D1 (the seed needs it)
npx wrangler d1 execute learn-mcp-step-08-neon-production --remote --command "select id, name from organization"

# 8. Production: copy the demo company into MY company, same branch Hyperdrive reads
$env:DATABASE_URL = '<owner string, step-08 branch>'
npm run db:seed -- <my-company-id>
Remove-Item Env:DATABASE_URL

# 9. Embed policies (real model, needs .env.embed)
$env:WORKERS_AI_API_TOKEN='<token>'
$env:CLOUDFLARE_ACCOUNT_ID='<account id>'
npm run embed -- <my-company-id>=brightline-supply <other-org-id>=cedar-ridge-foods
Remove-Item Env:WORKERS_AI_API_TOKEN, Env:CLOUDFLARE_ACCOUNT_ID

# 10. Secrets, then deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy

# 11. Measure retrieval with the real model (optional but recommended)
$env:EMBEDDER=workers-ai
npm run eval:retrieval    # CI: test embedder, no network — must hold the baseline
Remove-Item Env:EMBEDDER
```

The order matters. The D1 migrations must run before the first sign-up. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. **Check each `npx wrangler hyperdrive get <id>` before pasting its id into `wrangler.jsonc`: the shared `HYPERDRIVE` id must print `name: learn-mcp-step-08` and the shared database.** The seed runs after you know your company's id, and must target **the same branch Hyperdrive reads**, or row-level security will honestly show your tools nothing. Migrations must run before the embed, because the embed writes passages the migrations created.

## Tests

`npm test` runs **140 tests** in the Workers runtime, with no database:

- **Auth and pages** (4): the 401 challenge, discovery metadata, CORS, and the sign-in/consent pages.
- **Server and notes tools** (15): the four notes tools, the note resources and the `summarize_notes` prompt, and statelessness — twenty concurrent creates all kept and readable.
- **Sales and order tools** (30): input rules, money in cents, annotations, the no-database path, and the pure query helpers.
- **Company tools** (9): `list_my_companies` marking the current company, admin-only actions, the KV settings cache hit, fail-closed reads, the last-owner guard, annotations on all five tools.
- **SSO** (11): the company sign-in box, `/sso-link` refusing signed-out and non-admin visitors, provider rows bound to the right `organizationId`, cross-company links refused, `primaryOrganizationId` preferring the SSO company.
- **Tenant basics** (4): per-user note isolation, `list_company_members` admin-only.
- **Tenant context** (12): membership and role re-read on every request, no tool accepting a company or user ID as input, the tenant helpers (`tenantKey`, the envelope).
- **Tenant router** (9): shared and dedicated routing, missing-binding fail-closed, tools learning nothing about the tier.
- **Cross-tenant suite** (15): access after removal, KV key isolation, router isolation with no silent fallback, guessed order IDs. Every attempt to reach company B from company A fails.
- **Query scope** (4): every business query text contains `org_id = $1`.
- **Safe logging** (2): database errors keep the code, constraint and table, drop the message and detail.
- **Embedding** (10): every vector has 1,024 finite numbers, the test embedder is selected by `EMBEDDER=test`, unknown values are refused.
- **Policy split** (6): one passage per numbered rule, line numbers, size limits, clear errors.
- **Policy memory** (3): in-memory ranking matches the SQL rule, floors per embedder.
- **Policy tools** (6): search and product tools registered with the right annotations, admin-only write, abstention messages.

Three checks need a real database and fail, rather than skip, when their connection strings are missing: `npm run test:role` (4), `npm run test:matrix` (11), `npm run test:queries` (15), all against `step-08-dev`; plus `npm run test:policy-db` (7) against `step-08-dev` with `DATABASE_URL` and `POLICY_CONNECTOR_URL`. The Postgres row-level security proof lives there, not in the Worker suite.

## What I verified, and what I have not

**Verified locally.**

- `npm test` passes all 140 tests, and `npm run typecheck` exits clean.
- Migrations `0001` to `0012` apply in order to a fresh local Postgres 16 with pgvector 0.6.0. Forced RLS and the policies are in place.
- Seven database tests pass through the connector role: one company never sees another's passages or products, a connector with no company set sees nothing, and it cannot write rows for another company.
- The retrieval eval with the test embedder: 10 of 10 answerable questions found in the top three, 2 of 2 off-topic questions abstain.
- The embed script: dry run, real load, and its failure cases.
- `EXPLAIN` on 3,000 synthetic passages: the planner uses the HNSW index.

**Verified on Neon.** <Fill in after you run the dev-branch checks, for example: "migrations 0001-0012 applied to step-08-dev and to step-08; test:role, test:matrix, test:queries and test:policy-db passed on step-08-dev; the matrix showed company B's rows never visible to company A.">

**Verified in Claude and ChatGPT.** <Fill in after the prompt tests, for example: "Brightline gave its 10% rule and Cedar Ridge its 15% rule for the same question, both cited, and the off-topic questions abstained in both clients.">
- The real model's scores and the Workers AI floor.
- Deployment, and the Claude and ChatGPT tests.
- Neon's pgvector version and filtered-search behaviour under 0.8.
- Workers AI cost per 1,000 passages (check the current pricing page; storage is about 4 KB per vector before the index).

## Client support

| Client | Registration | Notes |
| --- | --- | --- |
| claude.ai | CIMD | Connector URL is this step's `/mcp` URL |
| ChatGPT | CIMD | Needs developer mode or the Connectors option enabled |

## Prompts to try

Use two companies (Brightline Supply and Cedar Ridge Foods, or your own names), the same prompts in both clients. Ask each client to name the tools it used.

1. *"Can a rep give a customer 12% off this order?"* (Expect a cited discount rule. Brightline: above 10% needs manager approval; Cedar Ridge: 12% is within its 15% limit.)
2. *"Do you sell anything for keeping vaccines cold?"* (Expect an abstention — the policies don't cover it — and no answer from general knowledge.)
3. *"What can keep my laptop safe in my bag?"* (Expect Laptop Sleeve 14in from `find_products`, cited by name.)
4. *"Can I give a 15% discount?"* for each company: Brightline should say no (its limit is 10%); Cedar Ridge should cite its 15% rule.
5. The same question asked by each company must return each company's own rule — never the other company's wording.

Prompt 2 must be refused with the abstention message, not with a confident wrong answer.

## Screenshots

- `claude.png`: a cited discount answer and an abstention, in Claude.
- `chatgpt.png`: the same two answers in ChatGPT.


## Confirming search reaches the right database

- **In Cloudflare.** `npx wrangler hyperdrive info learn-mcp-step-08` shows the branch and host the shared config points at. Verify it is `step-08`, not `step-08-dev` or an enterprise database.
- **In Neon.** While using the prompts, run on each branch in the SQL editor:

  ```sql
  select current_database(), usename, application_name, state
    from pg_stat_activity where usename = 'app_connector';
  select org_id, count(*) from sales.policy_passages group by org_id;
  ```

  Company B's passages appear only in its own database (shared or dedicated), never in company A's. If they appear in both, the tier assignment or Hyperdrive binding is wrong.
- **In logs.** `npx wrangler tail learn-mcp-step-08` while you prompt. `mcp_claims` and `mcp_refused` show which claims arrived and why a call was refused — claim names and booleans only, never token values or company data.

## Open items

- **Tune `WORKERS_AI_MIN_SIMILARITY`** with `EMBEDDER` unset, then record the baseline with `npm run eval:retrieval -- --write-baseline`. Until then, CI uses the test baseline only.
- **Measure Neon's filtered search:** 3 rows per company with the iterative scan on, and a test with many companies.
- **Decide whether to add hybrid search** after a real-model run shows a product-code miss.
- **Enterprise (dedicated) database.** Optional, as in step 7: stand up a tenant database, migrate it with `npm run db:migrate:tenants`, give its connector a password, create its own Hyperdrive config, and mark the company in D1 with `tier = 'enterprise'` and its `database_binding`. The shared `HYPERDRIVE` entry must keep the step-08 id — never replace it with the tenant config's id.
- **Rate limits.** Nothing limits how often `add_policy_document` can run for one company. Planned for a later step.
- **Down migrations.** None. A bad migration must be fixed with a new numbered file.
- **Hardcoded workers.dev hostname.** `wrangler.jsonc` names `fatimafs.workers.dev`. If your Cloudflare subdomain is different, change `BETTER_AUTH_URL` and `MCP_RESOURCE` to the URL `npm run deploy` prints, or the MCP connection fails.
- **The `zod-init.ts` workaround** from step 4 is still needed.

---

Tagged `step-08-done` and pushed to my fork. Submitted through the form with my fork URL and this step's live `/mcp` URL.
