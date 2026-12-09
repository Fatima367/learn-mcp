# Step 15 — Events

**Live `/mcp` URL:** `https://learn-mcp-step-15.fatimafs.workers.dev/mcp`

**Project defence video:** (add the link before submitting)

## What I built

- **Two events** (`src/events-core.ts`): `order.created` (order number, date, customer name, total and line count) and `sales.threshold_reached` (month, revenue and target). Payloads carry names and figures, never email addresses or other personal data.
- **Transactional outbox** (`src/events-store.ts`, migration `0017`): the event is written in the same transaction as the order. A rolled-back order leaves no event behind.
- **Publisher** (`src/events-publisher.ts`): after the order commits, the new outbox IDs go to the `learn-mcp-step-15-events` queue. A cron runs every minute and re-queues anything still unpublished, so a lost queue send is not a lost event.
- **Per-company subscriptions** (`src/company-events.ts`): one `CompanyEvents` Durable Object per company, named `org:<orgId>:events`, holding every member's subscriptions.
- **Webhook delivery** with a signed body, checked URLs and no followed redirects.
- **Four tools** (`src/events-tools.ts`): `subscribe_events`, `unsubscribe_events`, `list_recent_events` (the fallback for clients without Events), and `set_sales_threshold` (admins and owners only).
- **Delivery records** (`sales.event_deliveries`): a webhook is claimed before it is sent, so a duplicate queue message does not send it twice.
- **Tests**: `test/events-core.test.ts`, `test/company-events.test.ts`, `test/events-tools.test.ts`, and the real-Postgres checks in `db/tests/events.test.ts`.

## Events in plain words

- **Subscribe:** a client says which event it wants and how it wants it delivered. Two modes are built here: **poll** (the client reads recent events itself) and **webhook** (the server POSTs each event to an https URL).
- **Emit:** the server records an event when something changes. Here the change is a saved order, and the event is written in the same transaction.
- **Poll:** the client asks for recent events with `list_recent_events`. This works in every client, with or without Events support.
- **Push:** a long-lived connection that carries events as they happen. **Not built** (see open items).
- **Webhook:** the server calls the client's URL. The receiver must be reachable at a public address.

The Events extension (`io.modelcontextprotocol/events`, SEP-3415, Beta) defines `events/list`, `events/poll`, `events/stream` and `events/subscribe`. **This step does not implement those protocol methods.** The four tools give the same information through ordinary tool calls, so any MCP client can use them. Adding the protocol methods would be a separate piece of work. The extension is still Beta, so check the client support matrix before testing.

## How an event travels

1. A member saves an order with `create_order`.
2. Inside that order's transaction, `emitOrderEvents` writes `order.created`. If the order took the month past the company's target, it also writes `sales.threshold_reached`.
3. After the commit, `enqueueEvents` sends the outbox IDs to the events queue. If that send fails, the row stays unpublished and the cron sweep picks it up later.
4. The queue consumer loads the event, finds the company's webhook subscribers in the `CompanyEvents` object, and claims each delivery.
5. Each webhook is signed and POSTed. A successful send marks the delivery `sent`; a failure releases the claim so the retry can try again.
6. The event is marked published when delivery work is done.
7. A polling client reads the same event through `list_recent_events`, scoped to its own company and its own subscription.
8. After ten failed attempts the event is closed and logged, so one broken webhook cannot retry forever.

## The two events

| Event | Fires when | Payload |
| --- | --- | --- |
| `order.created` | an order commits | `orderNumber`, `orderDate`, `customer`, `total`, `lineCount` |
| `sales.threshold_reached` | a month's revenue first reaches the company's target | `month`, `totalRevenue`, `threshold` |

Every event has an envelope: `id` (`evt_<outbox id>`), `type`, `occurredAt`, `tenant.orgId` and `data`. A webhook body adds `recipient.userId`, so a receiver knows which subscription it belongs to.

The outbox's unique key is what makes each event happen once:

- `order:<orderNumber>` for an order;
- `threshold:<YYYY-MM>` for a month's target.

A repeated emit with the same key does nothing.

## Where subscriptions live

Subscriptions live in **one Durable Object per company**, named `org:<orgId>:events`. Each subscription is keyed by event and user (`sub:<eventName>:<userId>`), so a user has at most one subscription per event, and subscribing again replaces the old one.

A per-company object is the right shape because `sales.threshold_reached` is company-wide: one place must be able to list every subscriber for the fan-out. The trade-off is that the object holds every member's subscriptions, so a bug in it could expose the whole company's list. The mitigation is that every method takes the company from its object name, the name comes only from the verified company ID, and a test checks that one company's subscribers never appear in another company's object.

The **"threshold already fired this month"** marker is in Neon, not the object. The threshold check runs inside the order transaction, and the outbox's unique key makes the crossing fire once. If the marker lived in the Durable Object, it could disagree with the order transaction after a failure.

## Delivery, duplicates and failures

- **Ordering:** events are numbered by the outbox ID, so a subscriber can order them.
- **At least once:** a queue message can arrive twice. Each webhook delivery is claimed in `sales.event_deliveries` before it is sent, so the duplicate finds the claim and does nothing.
- **Retries:** a failed send releases its claim and retries after 30 seconds, up to 10 attempts. After that the event is marked published and logged as `events_closed_after_attempts`.
- **Lost sends:** if the queue send fails after the commit, the outbox row stays unpublished. The cron sweep finds unpublished events older than five seconds and re-queues up to 50 per company.
- **Polling:** a poll subscription does not send anything. The client reads recent events with `list_recent_events`; the event is still recorded and marked published like any other.
- **Signatures:** each webhook carries `x-learn-mcp-event-id` and `x-learn-mcp-signature: t=<time>,v1=<HMAC-SHA256 of "<time>.<body>">`. The secret is shown once when the subscription is made.

## Webhook URL checks

Checked when the subscription is saved, and again before each send:

- https only, no username or password, default port only;
- no `localhost`-style names (`.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`, `.localdomain`);
- no private, loopback, link-local (including cloud metadata `169.254.169.254`), carrier-grade NAT, multicast or reserved IPv4 literals;
- no IPv6 literals at all;
- redirects are refused (`redirect: "manual"`), so the URL that was checked is the URL that is called.

**Limit:** a public-looking DNS name that resolves to a private address cannot be caught inside a Worker, because the Worker cannot resolve DNS itself. The address checks and the no-redirect rule reduce the risk, but they do not remove it.

## Who can see what

- The company and user come from the verified token, resolved once per request. No tool takes a company or user ID as input.
- Subscriptions are readable only inside the caller's company object. Another company's object is never addressed.
- `list_recent_events` requires the caller's own subscription to that event, and reads the outbox under row-level security, so another company's events are simply not there.
- `set_sales_threshold` is limited to owners and admins. The stored target belongs to the company.
- `subscribe_events` and `unsubscribe_events` are rate-limited to 20 write calls per user per minute, like the other write tools.
- The events test proves the cross-company boundary directly: a different company's connector sees zero rows in this company's outbox, and one company's subscribers never appear in another company's object.

## Choices I made, and why

- **A transactional outbox, not a direct send.** Sending from inside `create_order` would either slow the tool or lose the event when the order succeeds and the send fails. The outbox makes the event atomic with the order and lets the queue do the delivery.
- **One unique key per event.** `order:<number>` stops a duplicate order announcement; `threshold:<month>` makes the threshold fire once, however many orders cross it.
- **One Durable Object per company, not per user.** The threshold event is company-wide, so the fan-out needs one place that sees every subscriber.
- **Claims in Neon, not in the object.** The claim must be durable and transactional with the delivery record, and it must survive a Durable Object restart.
- **Poll and webhook only.** Push needs a long-lived connection and client support that does not exist yet. The two built modes already cover every client through `list_recent_events`.
- **No Events protocol methods.** They are Beta, and hand-writing them before clients implement them would add code with nothing to test against. The tools are the working path now.
- **A fallback tool that requires a subscription.** It keeps the "who asked for this event" boundary, so the fallback is not an open read of the company's history.
- **No personal data in payloads.** A model or webhook receiver gets IDs, names and totals, not emails or full customer records.
- **Secrets shown once.** The webhook secret is returned at subscription time and stored in the company object; it is never listed again.

## Migrations and data

`0017_events.sql` creates three tables in `sales`, all with forced row-level security:

- `outbox`: one row per event, with the unique `(org_id, event_key)`, `published_at` and `attempts`;
- `event_deliveries`: one row per event and user, with a `claimed` or `sent` status;
- `monthly_thresholds`: one target per company, in integer cents.

The connector can read, insert and update the outbox, read and write deliveries, and read, insert and update thresholds. It cannot delete outbox rows.

## Creating the Neon branch and resources

Step 15 gets its own branch and its own Cloudflare resources, following the pattern from steps 06 to 14. Branching from step 14 means migration `0017` never touches the database step 14 is graded against.

### The branch tree

```text
main
  └── step-11
        └── step-12
              └── step-13
                    └── step-14          (production for step 14)
                          └── step-15          (production — Hyperdrive connects here)
                                └── step-15-dev (migrations, role checks and the tests)
```

Neon Free allows 10 branches per project. Delete graded branches from earlier steps as you go, never `main`, never the branch the current step uses, and never a branch before its step is graded.

### Making them, in the Neon console

1. **Branches** → confirm `step-14` exists.
2. **New Branch**: name `step-15`, parent `step-14`.
3. **New Branch**: name `step-15-dev`, parent `step-15`.
4. Turn off branch expiration / auto-delete on both if Neon offers it.
5. Check the page against the tree above.

### Connection strings

With a branch selected, **Connect**, check that the **Branch** dropdown names the branch you mean, and copy the string. Two are needed: `step-15` for production Hyperdrive, `step-15-dev` for local development and tests. Keep both in a password manager, never in Git or chat. Change `sslmode=require` to `sslmode=verify-full`.

### What goes where

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-15`, from the **connector** direct (non-pooled) string | `step-15` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate`, `db:seed` and the events test cleanup) | `step-15-dev` |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (connector role) | `step-15-dev` |
| `POLICY_CONNECTOR_URL` (connector role, used by `test:events-db`) | `step-15-dev` |

### Cloudflare resources

The auth D1 database, KV namespace and Workers AI binding follow the earlier steps. New for step 15:

- three queues: `learn-mcp-step-15-events`, `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`;
- one Hyperdrive config, `learn-mcp-step-15`;
- the `CompanyEvents` Durable Object class, created by the deploy from migration `v2`;
- the step-13 Workflow (`learn-mcp-step-15-sales-report`), created by deploying its binding;
- a cron trigger (`* * * * *`) for the outbox sweep.

Paste every new ID into both `wrangler.jsonc` and `wrangler.test.jsonc`.

## How to run it

See **Detailed deployment steps** below for the full sequence with alternates.

### Detailed deployment steps

```powershell
cd step-15-events
npm install

# 1. Create this step's queues (queue names carry the step number)
npx wrangler queues create learn-mcp-step-15-events
npx wrangler queues create learn-mcp-step-15-order-imports
npx wrangler queues create learn-mcp-step-15-order-imports-dlq
npx wrangler queues list
#    Alternate (reuse existing): use step-14's order-import queues instead
#    (learn-mcp-step-14-order-imports and ...-dlq). The events queue is new,
#    so create learn-mcp-step-15-events either way.

# 2. Auth database: this step can reuse an earlier step's D1 (paste its id into wrangler.jsonc).
#    If you start from an empty account, create one and paste its id:
npx wrangler d1 create learn-mcp-step-15-neon-production
#    Then apply the auth schema (only when the database is new):
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-15-neon-production --local
npx wrangler d1 migrations apply learn-mcp-step-15-neon-production --remote
#    Alternate (REUSE EXISTING - RECOMMENDED): use step-14's database id and name
#    (run `npx wrangler d1 list` to see them), which avoids the D1 database limit.
#    Alternate: migrate to existing step-14's database

# 3. Neon: create step-15 from step-14, then step-15-dev from step-15 (see above).

# 4. Hyperdrive in front of step-15, using the connector direct string
npx wrangler hyperdrive create learn-mcp-step-15 --connection-string='<direct connector string, step-15 branch>'
#    Paste the printed id into the HYPERDRIVE binding in wrangler.jsonc.

# 5. KV namespace: reuse an earlier step's NOTES id (already in wrangler.jsonc), or:
# npx wrangler kv namespace create NOTES
#    Alternate (kv - reuse existing): use step-14's NOTES namespace id from wrangler.jsonc (avoid limit)

# 6. Local secrets: copy .dev.vars.example to .dev.vars and fill it in.
#    CRITICAL: If you reuse an earlier step's D1 database, use the same BETTER_AUTH_SECRET
#    value you set in an earlier step (from your password manager).
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 7. Migrate the dev branch as the owner, then the production branch as the owner.
$env:DATABASE_URL = '<owner string, step-15-dev>'
npm run db:migrate
$env:DATABASE_URL = '<owner string, step-15>'
npm run db:migrate

# 8. Deploy, then set the production secret.
npx wrangler login
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET

# 9. Sign up through the client, then find your company id.
npx wrangler d1 execute learn-mcp-step-15-neon-production --remote --command "select id, name from organization"

# 10. Copy the demo sales into your company.
npm run db:seed -- <your-org-id>

# 11. Embedding token file (.env.embed), then load the policies.
# WORKERS_AI_API_TOKEN=...
# CLOUDFLARE_ACCOUNT_ID=...
npm run embed -- <your-org-id>=brightline-supply <second-org-id>=cedar-ridge-foods

# 12. Tests
npm test
npm run typecheck
npm run test:events-db
```

The order matters. The queues must exist before the deploy, or the trigger update fails. Migrations must run before the connector password is used, because `0008` creates the role. The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. Deploying creates the Durable Object class, the Workflow and the cron.

## What I verified, and what I have not

Verified here:

- Type check passes, and the Worker bundles with the `CompanyEvents` Durable Object, the events queue and the cron.
- 277 unit tests in 29 files pass, including all step-14 tests. The new tests cover:
  - webhook URLs (15 bad addresses refused, a public https host accepted);
  - signatures and one-time secrets;
  - payload summaries that contain no email addresses;
  - one company's subscribers never appearing in another company's object;
  - one subscription per user per event, with resubscribe replacing the old one;
  - the tool refusals (unsafe URL, missing URL, member cannot set a target);
  - `list_recent_events` refusing a caller with no subscription.
- Five real-Postgres checks pass (`npm run test:events-db`):
  - a rolled-back order leaves no event;
  - a repeated key is stored once;
  - a webhook is claimed once;
  - the threshold fires once per month;
  - another company cannot see the outbox.


## Client support

The Events extension is Beta, and client support is still rolling out. What this server guarantees either way:

- every client can subscribe by poll and read events with `list_recent_events`;
- a client that can receive webhooks can subscribe by webhook;
- a client without Events support still has the tools, so the rest of the server works.

## Test plan for each client

### Claude

1. Connect `https://learn-mcp-step-15.fatimafs.workers.dev/mcp` in **Settings → Connectors**, sign in, and pick your company.
2. Ask: *"Subscribe me to order.created by polling."* Expect a confirmation that polling is on.
3. Ask: *"Create an order for customer ... with product ... quantity 1."* Then ask: *"List my recent order.created events."* Expect the new order at the top with its ID and summary.
4. As an admin, ask: *"Set the monthly sales target to 1.00."* Then ask a member to create an order and list `sales.threshold_reached`. Expect one event for that month, and no duplicate after a second order.

### ChatGPT

1. Add the same URL under **Settings → Plugins** (developer mode), sign in, and pick the company.
2. Repeat the poll subscription and `list_recent_events` steps. The tools work the same way.
3. If ChatGPT's Events support is webhook-only, subscribe by webhook to a request-inspection URL and show the signed POST arriving. Otherwise record the support status in this file.

### MCP Inspector (the protocol view)

```powershell
npx @modelcontextprotocol/inspector
```

- URL: `https://learn-mcp-step-15.fatimafs.workers.dev/mcp`, transport Streamable HTTP, with your OAuth token.
- Call `subscribe_events` with `{"eventName":"order.created","delivery":"poll"}`.
- Call `create_order` to trigger an event, then `list_recent_events` with `{"eventName":"order.created","limit":5}`.
- Call `subscribe_events` with webhook delivery and an inspection URL. Save the secret shown once.
- Trigger another order. Confirm the request has `x-learn-mcp-event-id` and `x-learn-mcp-signature`, and recompute the signature with the secret.

### The cross-tenant checks

1. As a user of company A, subscribe to `order.created` and create an order. As a user of company B, subscribe to `order.created` and call `list_recent_events`: expect no company A events.
2. As a user of company B, call `list_recent_events` without subscribing: expect the "not subscribed" refusal.
3. In the Neon SQL editor on the `step-15-dev` branch, as the connector, read the outbox for company B and confirm company A's rows are invisible.
4. Check the `CompanyEvents` objects: company A's subscribers do not appear in company B's object (the unit test covers this; repeat it in the dashboard if you want a screenshot).

## Prompts to try

1. Member: *"Subscribe me to order.created by polling."*
2. Member: *"Create an order for customer Ali Raza: 2 Desk Lamp LED."*
3. Member: *"List my recent order.created events."*
4. Admin: *"Set the monthly sales target to 1.00."*
5. Member: *"Subscribe me to sales.threshold_reached by polling, then list the events."*
6. Member: *"Create another order in the same month."* Then list the threshold events again: still one for that month.
7. Member: *"Unsubscribe me from order.created."*
8. Member: *"Set the monthly sales target to 100000."* (refused: admins only)

## Dashboard

Cloudflare dashboard → **Queues** → `learn-mcp-step-15-events`: messages in flight, the consumer and its retry settings. Workers & Pages → `learn-mcp-step-15` → **Logs** shows `events_delivery_retry` and `events_closed_after_attempts`. The **Durable Objects** tab shows the `CompanyEvents` objects, one per company.

## Screenshots to add

- `claude.png`: showing a new order in Claude.
- `chatgpt.png`: the same event in ChatGPT, or a note on Events support if the tool path is the only one available.
- `claude-subscribe.png`: event subscription.
- `claude-sales-threshold.png`: the threshold event, with no duplicate after a second order.


## Open items

- **The protocol methods** (`events/list`, `events/poll`, `events/stream`, `events/subscribe`) are not implemented. They would be hand-written, as Tasks was.
- **Push delivery** is not built; poll and webhook cover every client for now.
- **Public-looking hosts that resolve to private addresses** cannot be caught in a Worker.
- **The cron** scans every company each minute. That is fine for a small number of companies, but should be sharded for many.
- **Event retention:** the outbox keeps every event forever. Add a cleanup for old published rows.
- **Deployment checks:** run a live webhook and the cron sweep in production before the step is graded.

---

Tagged `step-15-done` and pushed to my fork.
