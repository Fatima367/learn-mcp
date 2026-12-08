# Step 12 — Background Work with Queues

**Live `/mcp` URL:** `https://learn-mcp-step-12.fatimafs.workers.dev/mcp`

## What I built

- **`bulk_import_orders`** (write): takes CSV text, checks the header and size limits, records an import in Neon, splits the rows into batches of 50, queues each batch, and returns the import ID straight away. Rate-limited to 20 write calls per user per minute.
- **`get_import_status`** (read-only): rows done, rows failed with their reasons, and whether the import is finished. Only the user who started an import can see it. Summarised: at most 10 failed rows listed, plus the three most common failure reasons.
- **The queue consumer** (`src/order-import-queue.ts`): validates each message, re-checks membership and role in the database, saves each valid row through the company's tenant router, and records every row's outcome.
- **The dead-letter consumer**: a message that ran out of retries has its rows marked failed, so its import finishes instead of waiting forever.
- **Migration `0014_order_imports.sql`**: the imports table and the per-row results table, with forced row-level security.
- **The queues:** `learn-mcp-step-12-order-imports` (producer and consumer) and `learn-mcp-step-12-order-imports-dlq` (consumer).



## How it works

1. The model calls `bulk_import_orders` with CSV text.
2. The tool checks the header (exactly `order_number,customer_email,order_date,product_name,quantity`), the 500-row limit and the 200,000-character limit. A bad file is refused before anything is written.
3. It inserts an import row with status `queued` and the row count, through the tenant router.
4. It splits the rows into batches of 50. Each message holds the tenant envelope (company, user, request), the import ID, the company's routing (tier and database binding), and the rows as raw cells with their row numbers.
5. It sends the batches to the queue and returns the import ID.
6. The consumer, for each message:
   - reads the envelope and checks the message's shape;
   - reads membership and role from D1 (never from the message);
   - checks the import exists in this company, and is not refused;
   - refuses the whole import with a reason if the user has left the company or the role may not import;
   - for each row, in its own transaction: skips it if already recorded, otherwise validates it and saves the order and its row result together.
7. The dead-letter consumer marks each still-unrecorded row failed with a reason.
8. `get_import_status` counts the recorded rows. The import is finished when every row is handled, or when it was refused.

## Queues in plain words

- **Producer:** the code that sends a message to a queue. `bulk_import_orders` is the producer here.
- **Consumer:** a Worker that receives messages from a queue. Here, the same Worker is the consumer — its `queue()` entry point handles both queues.
- **Batching:** a consumer gets several messages in one call. `max_batch_size` is the most per call, and `max_batch_timeout` is how long the queue waits to fill a batch before sending what it has. This step uses 5 messages (up to 250 rows) and 5 seconds.
- **At-least-once delivery:** a message is always delivered at least once, but may arrive twice. The consumer must therefore be idempotent. Here every row is keyed by its company, import and row number, so a second delivery is skipped.
- **Acknowledgement:** each message is acked (done) or retried (try again later) on its own. An ack is never re-delivered. Without an ack, the message comes back.
- **Retries:** `max_retries` is how many times a message may be retried before it is moved to the dead-letter queue. This step uses 3, with a 15-second delay between attempts.
- **Dead-letter queue (DLQ):** where a message goes after its last retry. Without a consumer, a DLQ keeps messages for four days, then deletes them, so this step consumes it too.

## The import, end to end

`bulk_import_orders` validates, records a `queued` import row, enqueues batches, and returns. The consumer writes each row idempotently through `forTenant`, so row-level security applies. Failed rows stay failed with a reason; transient errors retry; the DLQ finishes what the retries could not.

## Message shape

```
{
  tenant:          { orgId, userId, requestId },   // the step 7 envelope
  importId:        "<uuid>",
  tier:            "shared" | "enterprise",         // routing only, not authority
  databaseBinding: null | "<binding name>",
  rows:            [{ rowNo: 1, cells: ["IMP-1", "a@b.co", "2026-11-02", "Desk Lamp LED", "2"] }, ...]
}
```

## Idempotence

Each row's result has the primary key `(org_id, import_id, row_no)`. In one transaction, the consumer checks for that key, then saves the order and writes the row result. Either both happen or neither does. A redelivered message finds its rows already recorded and skips them. A duplicate order number inside the company is recorded as a failed row, not a second order.

## Which errors retry, and which do not

- **Retry (`message.retry`):** transient database errors: a lost connection, a serialisation conflict, a deadlock, a shutdown. The message comes back after 15 seconds. Rows already recorded are skipped on the next try.
- **Do not retry (`message.ack`), but record:** a bad row (wrong date, unknown customer or product, quantity out of range), a duplicate order number, a row the database refuses permanently. These are facts about the row, so the row is recorded as failed with its reason.
- **Do not retry, drop:** a malformed message; a message for an import that is not in this company. Logged, never touching another company's data.
- **Refuse the import:** the user has left the company, or their role may not import. The whole import is marked refused with a reason, and its remaining messages are skipped.

## Why the role and membership are checked again

A message can wait in the queue for minutes. In that time the user may have left the company or changed roles. The envelope proves who started the import; it does not prove they still may. So the consumer reads membership from D1 each time, the same way every tool does.

## Why the company check and the envelope both matter

The envelope identifies the company and user. The import ID is looked up inside that company's database, under row-level security, so an import ID from another company is simply not found.

## Migrations

`0014_order_imports.sql` creates `sales.order_imports` and `sales.order_import_rows`, with length and count checks and forced RLS. The connector can read, insert and update imports, and read and insert rows. It cannot delete.

## Creating the Neon branch and resources

This step follows the pattern established in steps 06–11. Step 11 started a new Neon project because the first project had reached the free plan's limit of 10 branches. Step 12 continues on that same project.

Neon Free allows 10 branches per project ([Neon plans](https://neon.com/docs/introduction/plans)). When you create `step-12`, delete graded branches from earlier steps (for example `step-05` to `step-08` once their grades are in) so you stay under the limit. Never delete `main` or a branch your current step is using, and never delete a branch before its step is graded.

### The branch tree (step 11's project)

```text
main (default branch of the project step 11 created)
  └── step-11           (production — Hyperdrive connects here)
        └── step-12           (production — Hyperdrive connects here)
              └── step-12-dev (migrations, role checks and the tests)
```

### Making them, in the Neon console

1. Open the project step 11 created, go to **Branches** in the left sidebar, and confirm `step-11` exists (or `main` if you prefer to branch from there).
2. Click **New Branch**. Set **Branch name** to `step-12` and **Parent branch** to `step-11` (or `main`), then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-12-dev` and **Parent branch** to `step-12`, then **Create Branch**. Migrations, the role checks and the tests all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

### Connection strings

With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Two are needed: `step-12` for production Hyperdrive, and `step-12-dev` for local development and testing. Both go into a password manager, not into Git and not into chat. Each one arrives with `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the test variables, so the server's certificate is checked.

### What goes where

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-12`, created from the **connector** direct (non-pooled) string | `step-12` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-12-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-12-dev` |
| The three `DATABASE_TEST_*` strings | `step-12-dev` |

The three test strings, all on `step-12-dev`:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the two test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

### Cloudflare resources

As in earlier steps, with the step number in every name:

```
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
npx wrangler queues list
```

Then a D1 database `learn-mcp-step-12-queues`, a KV namespace `NOTES`, and a Hyperdrive config `learn-mcp-step-12`. Paste the IDs into both `wrangler.jsonc` and `wrangler.test.jsonc`.

## How to run it

1. `npm ci`
2. `npx wrangler queues create` for both queues (commands below)
3. `npm run build:widgets`, then `npm run typecheck`
4. `npm test` (no network)
5. `npm run db:migrate` (applies `0014`)
6. `npm run deploy`
7. Sign up for each company, run `db:seed` for each, and import a sample CSV in Claude

### Detailed deployment steps

```powershell
cd step-12-queues
npm install

# 1. Create the two queues
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
npx wrangler queues list

# Why: the first queue receives the import batches. The second is the dead-letter
# queue, where batches that ran out of retries go. list confirms both exist.
# The names are fixed, because the wrangler config refers to them.

# 2. Create the auth database and paste its id into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-12-queues

# 3. Set BETTER_AUTH_URL and MCP_RESOURCE in wrangler.jsonc to your deployed URL.
#    .dev.vars overrides both with http://localhost:8787 for local dev.

# 4. Generate and apply the D1 schema (regenerate only if the config changes)
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-12-queues --local    # local dev
npx wrangler d1 migrations apply learn-mcp-step-12-queues --remote   # production

# 5. Local secret (copy .dev.vars.example to .dev.vars and paste a random value)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 6. Create the Neon project, branch and resources
#    Continue on step 11's Neon project: branch step-12 from step-11,
#    then step-12-dev as child. Create Hyperdrive from the connector string.
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-12 --connection-string='<direct connector string, step-12 branch>'

# 7. Deploy, then set the production secret
npx wrangler login
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET


# 8. Dev branch: migrate as the owner
$env:DATABASE_URL = '<owner string, step-12-dev branch>'
npm run db:migrate

# 9. Production: migrate with the production owner string
$env:DATABASE_URL = '<owner string, step-12 production branch>'
npm run db:migrate

# 10. Sign up, then find your company id
npx wrangler d1 execute learn-mcp-step-12-queues --remote --command "select id, name from organization"

# 11. Copy demo data into your company
npm run db:seed -- <your-org-id>

# 12. Create Workers AI token file (policy search still runs in this server)
#    Create .env.embed in the step folder:
#    WORKERS_AI_API_TOKEN=paste-the-token
#    CLOUDFLARE_ACCOUNT_ID=paste-your-account-id

# 13. Load the policies for both companies
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods
```

The order matters. The migrations must succeed before the connector password is set, because migration 0008 creates the role. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. The deploy needs the three resource IDs in `wrangler.jsonc`, or it fails. Durable Objects need no separate creation: deploying the migration creates them.

### Sign up, then find your company id

Connect the server in Claude (**Settings → Connectors**, using this step's `/mcp` URL), sign up, and create or join a company. (Command already listed in step 9 of the detailed deployment steps above.)

### Copy the sample sales into your company

Already run in step 10 of the detailed deployment steps above (`npm run db:seed -- <your-org-id>`).

### Create the embedding token file

Create a Workers AI-only token in Cloudflare. Then create `.env.embed` in the step folder:

```
WORKERS_AI_API_TOKEN=paste-the-token
CLOUDFLARE_ACCOUNT_ID=paste-your-account-id
```

### Load the policies for both companies

Already run in step 12 of the detailed deployment steps above (`npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods`).

### When the import list or status is empty

An empty result with no error means the query ran and row-level security returned zero rows for your company. It is not a connection problem — that would say "could not be reached". Check, in this order:

1. Which branch does Hyperdrive actually use?

```powershell
npx wrangler hyperdrive info learn-mcp-step-12
```

2. My company id, from D1

```powershell
npx wrangler d1 execute learn-mcp-step-12-queues --remote --command "select id, name from organization"
```

Then, in the Neon SQL editor **on the branch Hyperdrive names**, as the owner:

```sql
select org_id, count(*) from sales.order_imports group by org_id;
```

- Your org id is missing → the seed has not run for you on that branch. Run `npm run db:seed -- <my-company-id>` with that branch's **owner** string.
- No rows at all → migrations have not run on that branch. Migrate first, then seed.
- Your org id is there with rows → the mismatch is elsewhere: Hyperdrive on the wrong branch, or I signed in with a different account than the one I seeded.

## What I verified, and what I have not

Verified here:

- Type check passes. The Worker dry-run bundles with the producer and both consumers.
- `npm test` passes (no network): CSV parsing (header, row and size limits, quoted commas, column counts), row validation, the retry classification, message shape checks (a malformed message is acked, not retried), and that the import tools refuse before anything is queued.
- Six tests against a real Postgres, through the connector role with row-level security:
  - a line saved once, even when delivered twice
  - a bad row recorded with its reason
  - a duplicate order number recorded, so the import can finish
  - a different company cannot see an import's status
  - a different company cannot write rows into it
- The full queue path in a deployed Worker.

Not verified yet:

- The dead-letter path with a real message that exhausts its retries.

## Client support

Claude (web and Desktop) and ChatGPT.

## Sample file

`samples/bad-rows.csv` has ten rows. Five are good, and the rest are deliberately wrong so the result shows each kind of failure:
- row 3: unknown customer email
- row 4: unknown product
- row 5: quantity 0 (below the minimum)
- row 6: invalid date (month 13)
- row 8: duplicate order number (IMP-2026-0002 already used in row 2)
- row 9: quantity `abc` (not a number)

Expect rows 1, 2, 7 and 10 to import, and the six bad rows to fail with a reason each. (Row 8's duplicate depends on row 2 saving first.)

## Prompts to try

1. "Import the attached CSV file[upload samples/bad-rows.csv].
    Start the background import and return the import ID, total number of rows, and initial status.
    Do not wait for the import to finish."
2. "Check import ID: PASTE_IMPORT_ID_HERE.
    Show the total rows, successfully imported rows, failed rows, failure reasons, and whether processing is finished."

(repeat until it says finished)
3. "Why did any rows fail?"
4. "Import this CSV with the wrong header: order,email,qty" (refused before anything is queued)
5. As a user from the other company, "Check on import <id>." (refused: not your import)

## Dashboard

Cloudflare dashboard → **Queues** → `learn-mcp-step-12-order-imports`: the messages in flight, the consumer, and its settings. Then `learn-mcp-step-12-order-imports-dlq` for messages that failed their retries. Workers & Pages → `learn-mcp-step-12` → **Logs** shows the consumer's log lines (for example `order_import_failed`) for each batch.

## Screenshots

- `claude.png`: the import started in claude.ai, with the import ID returned.
- `chatgpt.png`: the same import in ChatGPT (custom MCP server).
- `claude-import-status.png`: `get_import_status` showing imported rows, failed rows and reasons.
- `chatgpt-import-status.png`: the same import status in ChatGPT.

## Open items

- Real-queue checks: a full 50-row batch delivered, and a message that exhausts its retries.
- Whether `max_concurrency` of 2 is right for the database connection limit at the expected import sizes.
- A per-company import limit, so one company can't fill the queue.
- Clean up old import rows (currently kept indefinitely).
- After the step's grade is in, delete older Neon branches to stay under the free plan's 10-branch limit.

---

Tagged `step-12-done` and pushed to my fork
