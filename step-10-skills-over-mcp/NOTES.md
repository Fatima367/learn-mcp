# Step 10 — Skills over MCP

**Live server:** `https://learn-mcp-step-10.fatimafs.workers.dev/mcp`

## What I built

- **`monthly-sales-review` skill** (shared, versioned): guides the model through a monthly sales review using `get_sales_summary` and `list_orders`, with widgets and a short narrative summary with recommendations. `src/skills/monthly-sales-review/1.0.0/SKILL.md`.
- **`company-playbook` skill** (per-company): each company sees only its own playbook, built from its saved settings in Neon (`sales_target`, `product_terms`, `signoff_steps`). Rendered as quoted data under `# Company playbook (version N)`, never as instructions to the model. URI: `skill://company/<slug>/company-playbook/SKILL.md`.
- **`update_company_playbook`** (admin only): saves the three settings, with hard limits of 300, 800 and 600 characters. Only the fields given are changed. Each save raises the playbook version, and the `company-playbook` skill changes, so clients ask the user to approve it again.
- **Migration `0013_company_playbook.sql`**: one row per company, forced row-level security, and the same connector grants as the other sales tables.
- **Tool descriptions** kept to what each tool does and the rules that hold on every call (date format, limits, currency, and when to confirm).
- **SDK upgrade**: `@modelcontextprotocol/server` from 2.0.0 to 2.4.0. The skills extension (`@modelcontextprotocol/server/ext/skills`) first ships in 2.4.0. Existing code compiled and passed unchanged.
- **Skill sources built per request**: `src/skill-sources.ts` builds a `SkillSource` for each caller's company, so the list it returns, and the URIs it answers to, belong only to that company.

## How it works

1. The client connects, and the server advertises the Skills over MCP extension (`io.modelcontextprotocol/skills`).
2. `skills/list` returns each skill's entry: its `skill://` URI, its frontmatter (name and description), and its files, each with a digest and size. The client shows the list.
3. The client calls `skills/get` for a skill. It also reads the files (`resources/read` on the `skill://` URIs). The SDK checks each file's size and digest against the entry.
4. Before the client loads a skill, it asks the user to approve it. The server cannot approve anything. The client decides, and remembers the approval only for the digest it approved.
5. When the playbook changes, its digest changes. The client sees a new skill and asks for approval again.

The company comes from the verified token, through `createServer(env, tenant)`. A new `SkillSource` is built for each request, so the list it returns, and the URIs it answers to, belong only to that company.

## Choices I made, and why

- **What the SDK does for us.** The SDK handles the protocol methods, the `skill://` resource template, file verification (size and digest, and frontmatter that matches the entry), the caching fields on the 2026-07-28 revision, and paging. I wrote none of that.
- **What we decide.** Which skills each caller sees (here: the shared skill to everyone, and only the caller's own playbook). The content of each file. The cache scope and TTL. Who may update the playbook (admins and owners). The limits on playbook text.
- **Cache scope: `private`, TTL 0.** The playbook differs by company, so no shared cache may hold it. A TTL of 0 means the client checks again on each use, so an updated playbook is never served stale. The extension applies one cache hint to every skill, so the shared skill is also private. That costs a little speed and nothing else.
- **Per-company URIs.** The playbook's URI includes the company's slug (`skill://company/<slug>/company-playbook/SKILL.md`). A company can't guess another's URI and get a useful answer, because the source answers only for its own URIs.
- **Playbook as data, not instructions.** The settings are written as JSON strings inside a fenced block under the heading "Saved settings (data)", with a sentence telling the model to treat them as facts. Control characters are stripped on save, and a code fence in the text is replaced, so a value can't break out of the block.
- **The version is in the file.** `SKILL.md` contains the playbook version and every value, so any change changes the digest. The extension has no version field, so this is how the client learns about a change.
- **Procedure in the skill, rules in the tools.** A monthly review spans three tools and a narrative, so its steps live in the skill. Each tool keeps only its own rules, because a client that never loads the skill still reads the descriptions.
- **Shared skill in a versioned folder.** `src/skills/<name>/<version>/` next to the tools. `npm run build:widgets` bundles every file into `src/skills-generated.ts`, so the Worker reads no files at runtime. A new version is a new folder.

## Migrations

`0013_company_playbook.sql` creates `sales.company_playbook` with length checks, forced RLS, and grants for the connector (read, insert, update, no delete). Run `npm run db:migrate`, then `npm run db:migrate:tenants` for enterprise companies.

## Creating the Neon branch and resources

Step 10 gets its own Neon branch and its own database resources, following the pattern established in step 06.

### The branch tree

```text
main
  └── step-05-demo            (step 5)
        └── step-06           (production — Hyperdrive connects here)
              ├── step-06-dev (migrations, role checks and the tests)
              └── step-07     (step 7 production)
                    ├── step-07-dev
                    └── step-08           (step 8 production)
                          ├── step-08-dev
                          └── step-09           (step 9 production)
                                └── step-10           (step 10 — its Neon branch and Hyperdrive)
                                      └── step-10-dev (migrations, skill tests)
```

### Making them, in the Neon console

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-09` exists.
2. Click **New Branch**. Set **Branch name** to `step-10` and **Parent branch** to `step-09`, then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-10-dev` and **Parent branch** to `step-10`, then **Create Branch**. Migrations, the role checks, and the skill tests all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Two are needed: `step-10` for production Hyperdrive, and `step-10-dev` for local development and testing. Both went into my password manager, not into Git and not into chat. Each one arrives with `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked.

### What goes where

| What | Branch |
|---|---|
| Hyperdrive `learn-mcp-step-10`, created from the **connector** direct (non-pooled) string | `step-10` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-10-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-10-dev` |
| The three `DATABASE_TEST_*` strings | `step-10-dev` |

The three test strings, all on `step-10-dev`:

| Variable | Role | Purpose |
|---|---|---|
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the two test companies, runs the privileged catalog checks |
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
- Run everything from inside the `step-10-skills-over-mcp` folder.

## How to run it

1. `npm ci`
2. `npm run build:widgets` (also bundles the skill files)
3. `npm run typecheck`
4. `npm test` (158 tests, no network)
5. `npm run db:migrate`, then `npm run deploy`
6. Sign up for each company, run `db:seed` for each, and set the playbook as an admin (prompt below)
7. Test in Claude, Claude Desktop and ChatGPT, or with the MCP Inspector

### Detailed deployment steps

```powershell
cd step-10-skills-over-mcp
npm install

# 1. Create the auth database and paste its id into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-10-skills-over-mcp

# 2. Set BETTER_AUTH_URL and MCP_RESOURCE in wrangler.jsonc to your deployed URL.
#    .dev.vars overrides both with http://localhost:8787 for local dev.

# 3. Generate and apply the schema (regenerate only if the config changes)
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-10-skills-over-mcp --local    # local dev
npx wrangler d1 migrations apply learn-mcp-step-10-skills-over-mcp --remote   # production

# 4. Local secret (copy .dev.vars.example to .dev.vars and paste a random value)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

npx wrangler login
npm run deploy

# 5. Deploy, then set the production secret
npx wrangler secret put BETTER_AUTH_SECRET

# 6. Create the Neon branch and resources (run after deploying the Worker)
#    Branch step-10 from step-09, then create step-10-dev as child
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-10 --connection-string='<direct connector string, step-10 branch>'

# 7. Dev branch: migrate as the owner
$env:DATABASE_URL = '<owner string, step-10-dev branch>'
npm run db:migrate

# 8. Production: migrate with the production owner string
$env:DATABASE_URL = '<owner string, step-10 production branch>'
npm run db:migrate

# 9. Seed your company on the production branch
npx wrangler d1 execute learn-mcp-step-10-skills-over-mcp --remote --command "select id, name from organization"

# 10. Copy demo data into your company
npm run db:seed -- <your-org-id>

# 11. Create Workers AI token file
#    Create .env.embed in the step folder:
#    WORKERS_AI_API_TOKEN=paste-the-token
#    CLOUDFLARE_ACCOUNT_ID=paste-your-account-id

# 12. Load the policies for both companies
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods
```

### Sign up, then find your company id

Connect the server in Claude (**Settings → Connectors**, using this step's `/mcp` URL), sign up, and create or join a company. (Command already listed in step 9 of the detailed deployment steps above.)

Why: the next two steps need the company id exactly as stored. Create a second company for Cedar Ridge Foods the same way.

### Copy the sample sales into your company

Already run in step 10 of the detailed deployment steps above (`npm run db:seed -- <your-org-id>`).

Why: the copy includes product descriptions, so the order form has products, and the sales chart has data. The seed reads the step 10 branch, the same branch Hyperdrive points at. If it runs against `step-10-dev`, row-level security will honestly show your tools nothing.

### Create the embedding token file

Create a Workers AI-only token in Cloudflare. Then create `.env.embed` in the step folder:

```
WORKERS_AI_API_TOKEN=paste-the-token
CLOUDFLARE_ACCOUNT_ID=paste-your-account-id
```

Why: policy search still runs in this server, and the step 10 branch has no policy rows yet. The file is git-ignored and Wrangler never reads it.

### Load the policies for both companies

Already run in step 12 of the detailed deployment steps above (`npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods`).

Why: the policy tools search stored embeddings, which exist only for the company ids in this new database.

### Set the playbook as an admin

Connect as an admin user in each company and ask the server:

> "Set our sales target to 150000 revenue for Q1."

`update_company_playbook` writes to `sales.company_playbook` on the **Neon** branch (through `forTenant` and row-level security), not to D1. Then ask the monthly review question again and check the new value appears.

### When the orders table comes back empty

An empty result with no error is the same signal as in step 6: the query ran and row-level security returned zero rows for your company. It is not a connection problem — that would say "could not be reached". Check, in this order:

1. Which branch does Hyperdrive actually use?

```powershell
npx wrangler hyperdrive info learn-mcp-step-10
```

2. My company id, from D1

```powershell
npx wrangler d1 execute learn-mcp-step-10-skills-over-mcp --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.orders group by org_id;
```

- Your org id is missing → the seed has not run for you on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string. It prints `Company "<id>" now has 68 orders and 124 order lines.`
- No rows at all → migrations have not run on that branch. Migrate first, then seed.
- Your org id is there with rows → the mismatch is elsewhere: Hyperdrive on the wrong branch, or I signed in with a different account than the one I seeded.

The same reasoning applies to any empty answer from `get_sales_summary`.

## What I verified, and what I have not

Verified here:

- The server compiles on 2.4.0. The widget build still runs. The Worker dry-run bundles (8.5 MiB raw, 1.7 MiB gzipped).
- 158 unit tests pass, including:
  - each company's `skills/list` contains only its own playbook URI, and the shared skill is listed for both
  - `skills/get` and `resources/read` for another company's playbook return an error and no content
  - the playbook is rendered as quoted data, including an injection attempt that stays inside its quoted string
  - the playbook's digest changes when a setting changes
  - a member gets a 403 from `update_company_playbook`
  - a too-long field and an empty update are refused
  - a `companyId` passed as input is refused
  - caching fields are `private` with TTL 0 on the 2026-07-28 revision

Not verified yet:
- The database side of the playbook (the loader and the migration). The unit tests use fixtures. Run `npm run db:migrate` on the dev branch and check the playbook row is isolated.

## Client support

| Client | Support | Notes |
|---|---|---|
| claude.ai | Skills extension (beta) | On by default for Pro, Max and Ultra plans |
| Claude Desktop | Skills extension (beta) | Same flow as web |
| ChatGPT | Partial support | Skills available but with limitations; fall back to MCP Inspector |
| Clients without skills support | Use MCP Inspector | `skills/list` and `resources/read` views available |

## Prompts to try

Sign in as a user from each company (Acme and Globex in the examples).

1. Monthly review, Acme: "Do a sales review for last month."
2. Monthly review, Globex: "How did last month go for us? Give me the summary."
3. Playbook, Acme: "What is our sales target for this quarter, and who signs off discounts?"
4. Playbook, Globex: the same question. Each answer must come from that company's own playbook, not the other's.
5. Admin only: as an admin, "Set our sales target to 150000 revenue for Q1." Then ask question 3 again and check the new value appears.
6. Member: as a member, ask the same as prompt 5. It must be refused, and no playbook changes.

## Screenshots

- `claude.png`: monthly-sales-review claude.ai (skills over MCP is a beta extension; on claude.ai it is on by default for Pro/Max/Ultra plans, admin-enabled on Team, Enterprise to follow — on a free plan the skill may not be available and Claude falls back to calling the Stockroom tools directly).
- `chatgpt.png`: the same review in ChatGPT (partial support for the Skills over MCP extension).


## Open items

- Run the playbook migration on the dev branch and test the database side (the loader and isolation).
- Confirm in each client whether skills are shown, approved and used, and record what each one does.
- Decide whether the shared skill should be `public` cacheable, since it is the same for every company. The extension applies one hint to every skill, so this needs a separate source.
- Consider a second version of the monthly review, to check that a new folder's digest triggers a new approval.
- Verify that Hyperdrive caching is off after creating the config (it is a dashboard setting; code cannot enforce it).
- Consider whether `update_company_playbook` should also send a message into the chat (`app.sendMessage`), so the model knows the playbook was updated.
- Consider whether the `company-playbook` skill should support per-company versioned SKILL.md files (currently rendered from Neon data on each request).

---

Tagged `step-10-done` and pushed to my fork. Submitted through the form with my fork URL and this step's live `/mcp` URL.