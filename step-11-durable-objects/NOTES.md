# Step 11 — Durable Objects (per-user draft orders and rate limits)

**Live server:** `https://learn-mcp-step-11.fatimafs.workers.dev/mcp`

## What I built

- **`UserState` Durable Object** (`src/user-state.ts`), one per signed-in user. It holds the user's draft order (up to 20 products, each up to 1,000 units), the user's write-rate counter (at most 20 write calls per minute), and an alarm that clears a draft left untouched for 24 hours.
- **Four draft tools** (`src/draft-tools.ts`): `add_to_draft` (write, rate-limited), `view_draft` (read-only), `clear_draft` (write, rate-limited, destructive) and `submit_draft` (write, rate-limited), which saves the draft as one order using the same logic as `create_order` and clears the draft only after the order is saved.
- **The write limit on every write tool**: `add_to_draft`, `clear_draft`, `submit_draft`, `create_order` and `update_company_playbook`.
- **Name helper** (`src/user-state-helper.ts`): gets the object with step 7's `tenantObjectName`, using the company ID and user ID from the verified token.
- **Shared order logic**: the body of `create_order` moved into `runCreateOrder` (`src/order-tools.ts`), so the direct tool and `submit_draft` save orders the same way.
- **Wrangler config**: a `USER_STATE` binding to class `UserState`, and a `v1` migration with `new_sqlite_classes`.

## How it works

1. A signed-in user calls a draft tool. The tool gets its user's object with `env.USER_STATE.getByName("org:<orgId>:user:<userId>")`.
2. A write tool first calls `checkWriteLimit`. If the user has used their 20 calls in the last minute, the tool returns an error that says how many seconds to wait, and nothing changes.
3. `add_to_draft` stores the line in the object's storage and sets the alarm for 24 hours from now. Each change moves the alarm, so the alarm always counts from the last touch.
4. `submit_draft` reads the draft, saves it as an order through `runCreateOrder`, and only then clears the draft. A refused order keeps the draft, and the message lists the problems.
5. When the alarm fires, the object checks the draft's last-touch time. If it is 24 hours old it is removed. If it was touched since, the alarm is set again.

## Durable Objects in plain words

- **Naming:** a Durable Object is found by a name. Every request that uses the same name reaches the same object, anywhere in the world. Here the name is `org:<orgId>:user:<userId>`, so one object belongs to one user in one company.
- **Storage:** each object has private storage that lives with it. Only that object can read or write it. Here it holds the draft, the rate-limit timestamps and the alarm time.
- **Consistency:** an object handles one event at a time, and it doesn't deliver new events while it is waiting for storage. So two calls that arrive together run one after the other. The rate counter can't be double-counted or lost. The test below checks this with 25 calls started at once.
- **Alarms:** an object can schedule itself to wake later. The alarm is one per object, and setting it again replaces the old time.

## Why `/mcp` stays stateless

`/mcp` still calls `createMcpHandler(() => createServer(env, tenant))` on every request, so nothing about a conversation is kept in the Worker's memory. The Durable Object holds only the user's draft and counter, the things that must survive between requests. The `/mcp` handler does not depend on which Worker instance receives the request.

## How this differs from the McpAgent pattern

The older `McpAgent` pattern gave each MCP session its own Durable Object, which held the whole session: the protocol state and the conversation. Here:

- the Durable Object is **per user**, not per session. A user's draft survives across sessions, clients and devices.
- the MCP protocol stays **stateless**. Each request builds its server and reads what it needs.
- the object holds only the **business state** that must persist (the draft and the counter), so there is no session to clean up when a conversation ends.

## Naming: why it comes from the verified token

Whoever can choose the name can reach any object. If a tool took a user ID from the model or from a caller, one user could read or change another user's draft or counter. The name is built only from the company and user IDs the auth layer verified. Including the company ID also means two companies that share a user ID still get different objects. A test checks this.

## Rate limit

- Limit: 20 write calls per user per minute, counted as timestamps in the user's object.
- A call is allowed while fewer than 20 timestamps fall in the last 60 seconds.
- When refused, the reply names the seconds to wait, until the oldest call leaves the window. Reads are not limited.
- The caller passes its clock (`Date.now()`), so tests can move time forward. The timestamps the object stores decide the limit.

## Migrations and data

- Durable Object migration `v1` creates the `UserState` class with SQLite storage. Changing it later needs a new migration tag.
- No Neon or D1 migrations are needed for the draft. Submitted orders go to the existing order tables.

## Creating the Neon project and resources

This step needs a new Neon project, not a new branch on the old one. The previous project (steps 06–10) has reached the free plan's limit of 10 branches, so a new branch cannot be created there. Step 11 therefore starts a fresh Neon project and creates its production branch inside it.

### The branch tree (new project)

```text
main (default branch of the new project)
  └── step-11           (production — Hyperdrive connects here)
        └── step-11-dev (migrations, role checks and the tests)
```

### Making them, in the Neon console

1. In the Neon console, click **New Project**. Name it `learn-mcp-step-11` (or similar) and pick the region closest to your Cloudflare Workers region. The default branch created with the project is `main`.
2. Open the project, go to **Branches** in the left sidebar, and confirm `main` exists.
3. Click **New Branch**. Set **Branch name** to `step-11` and **Parent branch** to `main`, then **Create Branch**. This is the branch production Hyperdrive will point at.
4. Click **New Branch** again. Set **Branch name** to `step-11-dev` and **Parent branch** to `step-11`, then **Create Branch**. Migrations, the role checks and the tests all run here.
5. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
6. Check the **Branches** page against the tree above before going further.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Two are needed: `step-11` for production Hyperdrive, and `step-11-dev` for local development and testing. Both go into a password manager, not into Git and not into chat. Each one arrives with `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked.

### What goes where

| What | Branch |
|---|---|
| Hyperdrive `learn-mcp-step-11`, created from the **connector** direct (non-pooled) string | `step-11` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-11-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-11-dev` |
| The three `DATABASE_TEST_*` strings | `step-11-dev` |

The three test strings, all on `step-11-dev`:

| Variable | Role | Purpose |
|---|---|---|
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the two test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

### Two gotchas

- Run `npm install` first if `node --import tsx` fails with `ERR_MODULE_NOT_FOUND` (tsx lives in `devDependencies`).
- Run everything from inside the `step-11-durable-objects` folder.

Durable Objects need no separate creation: deploying the migration creates them. Cloudflare resources (D1, KV, Hyperdrive) are created as in earlier steps.

## How to run it

1. `npm ci`
2. `npm run build:widgets`
3. `npm run typecheck`
4. `npm test` (174 tests, no network)
5. `npm run db:migrate` (no new Neon migrations; confirms the schema)
6. `npm run deploy` (uploads the Worker and creates the Durable Object class)

### Detailed deployment steps

```powershell
cd step-11-durable-objects
npm install

# 1. Create the auth database and paste its id into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-11-durable-objects

# 2. Set BETTER_AUTH_URL and MCP_RESOURCE in wrangler.jsonc to your deployed URL.
#    .dev.vars overrides both with http://localhost:8787 for local dev.

# 3. Generate and apply the schema (regenerate only if the config changes)
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-11-durable-objects --local    # local dev
npx wrangler d1 migrations apply learn-mcp-step-11-durable-objects --remote   # production

# 4. Local secret (copy .dev.vars.example to .dev.vars and paste a random value)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 5. Deploy, then set the production secret
npx wrangler secret put BETTER_AUTH_SECRET

# 6. Create the Neon project and resources (run after deploying the Worker)
#    New Neon project: main -> step-11 -> step-11-dev (see "Creating the Neon project" above)
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-11 --connection-string='<direct connector string, step-11 branch>'

npx wrangler login
npm run deploy

# 7. Dev branch: migrate as the owner
$env:DATABASE_URL = '<owner string, step-11-dev branch>'
npm run db:migrate

# 8. Production: migrate with the production owner string
$env:DATABASE_URL = '<owner string, step-11 production branch>'
npm run db:migrate

# 9. Sign up, then find your company id
npx wrangler d1 execute learn-mcp-step-11-durable-objects --remote --command "select id, name from organization"

# 10. Copy demo data into your company
npm run db:seed -- <your-org-id>

# 11. Create Workers AI token file (policy search still runs in this server)
#    Create .env.embed in the step folder:
#    WORKERS_AI_API_TOKEN=paste-the-token
#    CLOUDFLARE_ACCOUNT_ID=paste-your-account-id

# 12. Load the policies for both companies
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods
```

The order matters. The migrations must succeed before the connector password is set, because migration 0008 creates the role. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. The deploy needs the three resource IDs in `wrangler.jsonc`, or it fails. Durable Objects need no separate creation: deploying the migration creates them.

### Sign up, then find your company id

Connect the server in Claude (**Settings → Connectors**, using this step's `/mcp` URL), sign up, and create or join a company. (Command already listed in step 9 of the detailed deployment steps above.)

Why: the next steps need the company id exactly as stored. Create a second company for Cedar Ridge Foods the same way.

### Copy the sample sales into your company

Already run in step 10 of the detailed deployment steps above (`npm run db:seed -- <your-org-id>`).

Why: the copy includes product descriptions, so the order form has products, and the sales chart has data. The seed reads the step 11 branch, the same branch Hyperdrive points at. If it runs against `step-11-dev`, row-level security will honestly show your tools nothing.

### Create the embedding token file

Create a Workers AI-only token in Cloudflare. Then create `.env.embed` in the step folder:

```
WORKERS_AI_API_TOKEN=paste-the-token
CLOUDFLARE_ACCOUNT_ID=paste-your-account-id
```

Why: policy search still runs in this server, and the step 11 branch has no policy rows yet. The file is git-ignored and Wrangler never reads it.

### Load the policies for both companies

Already run in step 12 of the detailed deployment steps above (`npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods`).

Why: the policy tools search stored embeddings, which exist only for the company ids in this new database.

### When `list_orders` comes back empty

An empty page with no error means the query ran and row-level security returned zero rows for your company. It is not a connection problem — a connection problem would say "could not be reached". So the schema is fine and the data is not, and only two things can cause that:

1. **The seed never ran on the branch the Worker reads.** Step 11's run list goes from migrations straight to Hyperdrive, so it is easy to migrate production and never seed it.
2. **The seed ran on a different branch than Hyperdrive points at.** Seeding `step-11-dev` while Hyperdrive reads `step-11` gives a correct schema and zero rows for my company.

Check it in this order:

```powershell
# 1. Which branch does Hyperdrive actually use?
npx wrangler hyperdrive info learn-mcp-step-11

# 2. My company id, from D1
npx wrangler d1 execute learn-mcp-step-11-durable-objects --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.orders group by org_id;
```

- `demo-stockroom` is there but my org id is not → the seed has not run for me on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string, never a `DATABASE_TEST_*` string. It prints `Company "<id>" now has 68 orders and 124 order lines.`
- No rows at all → migrations `0001`–`0007` have not run on that branch. Migrate first, then seed.
- My org id is there with 68 orders → the mismatch is elsewhere: Hyperdrive on the wrong branch, or I signed in with a different account than the one I seeded.

The same reasoning applies to any empty answer from `get_sales_summary` or `answer_business_question`.

## What I verified, and what I have not

Verified here:

- Type check passes. The Worker dry-run bundles with the `USER_STATE` binding (8.5 MiB raw, 1.7 MiB gzipped).
- 174 unit tests pass, including:
  - the name is `org:<orgId>:user:<userId>`, and two companies with the same user ID get different objects
  - the same company and user always reach the same object
  - 25 simultaneous write checks allow exactly 20 and refuse 5, each with a retry time
  - a refused user regains access after the minute passes
  - one user's calls don't use up another's allowance
  - an alarm clears a draft 24 hours old, and keeps a fresh one
  - `add_to_draft` merges repeats, refuses a 21st line (checked on the object), and refuses a 21st write call in a minute
  - `submit_draft` keeps the draft when the order can't be saved, and refuses an empty draft
  - annotations: `view_draft` is read-only, `clear_draft` is destructive, the others are writes
- Saving an order from a draft against the real database (the tests have no database). Check it in production with the prompts below.

Not verified:

- Alarms in production. The alarm test runs the real alarm handler, but the scheduled time in production is not observed here. Local `wrangler dev` alarms can fail after code edits; restart it after changes.

## Client support

Claude (web and Desktop) and ChatGPT.

## Prompts to try

Sign in as a user from one company. Each prompt builds on the last.

1. "Start a draft order for me with the following products:

   * 2 Desk Lamp LED
   * 3 Ballpoint Pen (box of 10)
   * 1 Wireless Mouse

   After adding them, show me the complete draft with product names, quantities, and total line items."
2. "Add 3 Ballpoint Pen (box of 10) and 1 Wireless Mouse to the draft."
3. "Show me the draft."
4. "Remove the mouse: clear the draft and start again with 2 Desk Lamp LED and 3 Ballpoint Pen (box of 10)." (clear, then re-add)
5. Submit my current draft as order ORD-2026-0201 for hina.farooq@greenmart.pk, dated 27 Nov. Confirm that the order was successfully saved, then show me the current draft to verify it has been cleared.
6. "Submit the draft again as ORD-2026-0201." (refused: the draft is empty after a save, or the number is already used)
7.  Rate limit: "Test my draft write rate limit. Make 25 separate add_to_draft tool calls, each adding 1 Wireless Mouse. Execute them as quickly as possible within the same minute. Do not combine calls. Report the successful and rejected calls, including the retry message." ()

Some clients run calls in parallel and some one after another. If a client runs them one at a time, the minute refills while it works, so ask for enough calls to pass 20 at that pace (for example 30 or more).

## Where to see the Durable Object

Cloudflare dashboard → Workers & Pages → `learn-mcp-step-11` → **Durable Objects** tab. It lists the `UserState` class and its object count. Each object is named `org:…:user:…`, so you can find one user's draft by name.

## Screenshots

- `claude.png`: the draft flow in claude.ai (draft built).
- `chatgpt.png`: the same flow in ChatGPT.
- `claude-save-order.png`: the saved order's confirmation.
- `chatgpt-save-order.png`: refused, the draft is empty after a save
- `claude-rate-limit.png`: the "Too many changes… Try again in N seconds" reply.


## Open items

- `create_order` and `update_company_playbook` now count against the write limit. Decide whether reads should share the limit, and whether a per-company limit is also needed.
- Store a draft's header (order number, customer) inside the draft, so the model doesn't need to restate it on submit.
- Decide how long a submitted draft's history is kept (the object currently keeps only the current draft).
- Confirm alarms and the 24-hour clear in a deployed Worker, by setting a draft and checking the dashboard after a day.

---

Tagged `step-11-done` and pushed to my fork. Submitted through the form with my fork URL and this step's live `/mcp` URL.