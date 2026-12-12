# Step 20 — Billing and Distribution

**Live URLs**
- Production: `https://learn-mcp-step-20.fatimafs.workers.dev/mcp` 

## What I built

- **Three plans** (`plans.ts`): Free, Pro and Team. Each has a monthly allowance of units, a per-minute limit and a largest single run. The numbers are placeholders until you check your free-tier limits.
- **Plan B pricing.** A single lookup costs 1 unit. A report costs 10 units per month it covers, so a year-long report costs 120. A large call (25% or more of the monthly allowance) asks for confirmation first.
- **The check on every call** (`billing-gate.ts`). Before a tool runs, the server reads the company's plan from Neon under its own row-level security, refuses a call that is too large, and counts the call in the company's usage object. A refused call does no tool work. If the plan cannot be read, the call is refused (fail closed).
- **Usage counted in one place** (`usage-counter.ts`). One Durable Object per company, named `org:<orgId>:usage` by the tenant helper. Counting is synchronous, so twenty calls at once can't go past the limit.
- **A clear, recoverable limit message.** It says what happened, when the allowance resets, and how to go up a plan. `get_my_plan` and `upgrade_plan` always work, so a company at its limit can still see and fix it.
- **The plan card** (`get_my_plan`, `widgets/plan`). Plan and usage only. No checkout, no upgrade button, no link.
- **Upgrade from the chat** (`upgrade_plan`). Only an owner or admin can start it. The server creates a Stripe Checkout session for that company, records the session against the company, and returns the page as a link. Where the client supports it, the same page opens through a URL-mode prompt. The plan changes only when Stripe's webhook says so.
- **The Stripe webhook** (`billing-webhook.ts`, `billing-core.ts`, `billing-store.ts`). It verifies the signature over the raw body (with a 5-minute tolerance), finds the company from the stored session or subscription (never from metadata), records each event ID once, and ignores any event older than the change already applied.
- **Narrow lookups under row-level security** (`db.ts`, migration `0018_billing.sql`). The webhook has no signed-in company, so row-level security would hide its record. Two lookups set one transaction value (the session or the subscription ID) and read one row. Nothing else can read across companies.
- **Cancellation stops queued work.** A report records the plan it was queued on, and checks the plan before reading, computing and publishing. An import checks before each message. A changed or cancelled plan stops the job at its next check.
- **ChatGPT listing mode** (`LISTING_MODE=chatgpt`). The upgrade tool is not registered and the limit wording makes no upgrade offer, because OpenAI's guidelines don't allow upgrade promotion or links in plugins.
- **Directory readiness.** Every tool has a title, filled in from its name at registration. A test checks that every tool has a title and a read-only or destructive annotation.

## Tests

| Suite | What it proves | Result |
|---|---|---|
| `test/billing-core.test.ts` (9) | The six required webhook and cancellation cases, plus the signature checks | Passing |
| `test/usage-counter.test.ts` (4) | Twenty concurrent calls can't pass a limit of ten; per-minute limit; monthly reset; refused calls aren't counted | Passing |
| `test/billing-tools.test.ts` (9) | A member is refused an upgrade; the gate refuses at the limit and fails closed; `get_my_plan` and `upgrade_plan` stay allowed; the plan card has no checkout wording | Passing |
| `test/plans.test.ts` (5) | Costs, the confirmation threshold, limit messages, no upgrade wording in the ChatGPT listing | Passing |
| `test/directory-checklist.test.ts` (2) | Every tool has a title and a read-only or destructive annotation | Passing |
| `db/tests/billing-sql.test.mjs` (7) | Row-level security as an ordinary role: a company sees only its own plan; the narrow lookups return one row; a repeated event is recorded once; a company can't change another's plan | Passing (`npm run test:billing-sql`) |

The full Workers suite passes after the gate was added (see the run in the step folder). Earlier steps' tests that depend on the database are unaffected, because the test configuration sets `BILLING_ENFORCED` to `"0"` (there is no billing database in tests). Production configs set `"1"`.

## The six cases you asked for

1. **A member who isn't an owner or admin is refused** — `billing-tools.test.ts`, "a member who is not an owner or admin is refused".
2. **A webhook for a session recorded against company A can't change company B, even when its metadata names B** — `billing-core.test.ts`. The handler never reads metadata.
3. **The same event delivered twice changes the plan once** — `billing-core.test.ts`, and the `stripe_events` insert in the SQL test.
4. **An older event arriving after a newer one doesn't undo it** — `billing-core.test.ts`.
5. **Twenty tool calls at once can't go past the usage limit** — `usage-counter.test.ts`.
6. **A cancellation while a report or import is queued stops the work at its next run-time check** — `billing-core.test.ts` covers the rule (`stillEntitled`). The checks in the workflow and the import queue call it; they need a live database to run end to end.

## Set up, in order

Run these in PowerShell from the step folder. Each one needs your accounts.

```powershell
# 1. Local checks
npm ci
npm run build:widgets
npm test
npm run test:dashboard-sql
npm run test:billing-sql
npm run check:architecture
npm run check:secrets

# 2. Stripe (test mode, in the Stripe dashboard)
#    a. Create products Pro and Team, each with a monthly recurring price. Copy each price_... ID.
#    b. Create a webhook endpoint: https://learn-mcp-step-20-staging.<subdomain>.workers.dev/stripe/webhook
#       Events: checkout.session.completed and customer.subscription.deleted. Copy the whsec_... secret.
#    c. Put the price IDs in wrangler.jsonc (STRIPE_PRICE_PRO and STRIPE_PRICE_TEAM in env.staging).

# 3. Cloudflare and Neon: the same resources as step 19, with the step-20 names
npx wrangler login
npx wrangler queues create learn-mcp-step-20-staging-events
npx wrangler queues create learn-mcp-step-20-staging-order-imports
npx wrangler queues create learn-mcp-step-20-staging-order-imports-dlq
npx wrangler kv namespace create NOTES --env staging
npx wrangler d1 create learn-mcp-step-20-staging-auth
npx wrangler hyperdrive create learn-mcp-step-20-staging --connection-string='<connector string, step-20-staging>'
npx wrangler d1 migrations apply learn-mcp-step-20-staging-auth --remote --env staging

# 4. Schema (includes the billing tables, migration 0018), then deploy staging
$env:DATABASE_URL = '<owner string, step-20-staging>'
npm run migrate:staging
npm run deploy:staging

# 5. Secrets (paste each key at its prompt; never put them in a file)
npx wrangler secret put STRIPE_SECRET_KEY --env staging
npx wrangler secret put STRIPE_WEBHOOK_SECRET --env staging
npx wrangler secret put BETTER_AUTH_SECRET --env staging
npx wrangler secret put REQUEST_STATE_SECRET --env staging
```

Production follows the same steps with `--env production`, through CI after manual approval. Use **live** Stripe keys only in production, and only after the test-mode walkthrough passes.

## Stripe keys, secrets and price IDs

Step 20 needs two Stripe secrets and two non-secret values. Keep them apart — mixing them up is the most common setup mistake.

**The two secrets** — add them with `wrangler secret put`, never commit them:

- `STRIPE_SECRET_KEY` — your Stripe API secret key, `sk_test_...` in test mode. Get it from Stripe API Keys (https://dashboard.stripe.com/test/apikeys): make sure you are in Test mode, open the Secret key section, click **Reveal test key**, and copy the key. Keep it private — it can charge customers.
- `STRIPE_WEBHOOK_SECRET` — the signing secret for your webhook destination, `whsec_...`. Get it from Stripe Webhooks (https://dashboard.stripe.com/test/webhooks) after you create the destination, open it, click **Reveal**, and copy the key. It is not the same value as the API key.

From PowerShell in the step folder, paste each key at its prompt:

```powershell
npx wrangler secret put STRIPE_SECRET_KEY --env staging
npx wrangler secret put STRIPE_WEBHOOK_SECRET --env staging
```

wrangler confirms each one when it is stored. Secrets are never written back to the terminal and never committed.

**The two price IDs** — not secrets; they go in `wrangler.jsonc`, under `env.staging`:

- `STRIPE_PRICE_PRO` — the `price_...` ID of the Pro product's monthly recurring price.
- `STRIPE_PRICE_TEAM` — the `price_...` ID of the Team product's monthly recurring price.

In Stripe Test mode, create the Pro and Team products, each with a recurring **monthly** price (not a one-time payment), and copy each Price ID from the product's Prices section. In `wrangler.jsonc`:

jsonc
"STRIPE_PRICE_PRO": "price_1ABC123yourActualProPriceID",
"STRIPE_PRICE_TEAM": "price_1XYZ789yourActualTeamPriceID"

Use the real IDs, not examples, and keep the quotation marks. Both prices must be monthly and recurring, because the code expects monthly subscriptions.

**The webhook destination.** Use `https://learn-mcp-step-20-staging.<your-subdomain>.workers.dev/stripe/webhook`, and subscribe it to `checkout.session.completed` and `customer.subscription.deleted`. The `whsec_...` secret comes from that same destination.

**Test vs live.** Staging uses `sk_test_...` and the test-mode `whsec_...`; production uses `sk_live_...` and a separate live-mode `whsec_...`. Never mix them — a test key against a live webhook (or the reverse) means events never arrive or signature checks fail. Complete the staging checkout and webhook walkthrough before adding live keys.

## The ChatGPT listing

Create a separate Worker (`learn-mcp-step-20-chatgpt`) with `LISTING_MODE` set to `chatgpt`, its own resources, and **empty** Stripe price variables, so no paid plan is offered there. Keep it free-only until OpenAI confirms paid plans are allowed in the ChatGPT directory (see DISTRIBUTION.md, section 1).

## Walkthrough: test-mode purchase, a limit, an upgrade

The full steps are in `DISTRIBUTION.md`, section 7. In short:

1. In Claude, ask "What plan are we on?" — expect Free with its usage.
2. Ask for a 12-month report on Free — expect a refusal that explains the limit.
3. Ask to upgrade to Pro — a Stripe **test** checkout opens outside the chat. Pay with `4242 4242 4242 4242`.
4. A few seconds later, ask "What plan are we on?" again — expect Pro. The Worker log shows `stripe_webhook` with result `applied`.
5. Repeat the plan check in ChatGPT on the free listing, and confirm there is no upgrade wording or link.

Record each step as PASS or FAIL in `evals/results/billing-walkthrough.md`.

## Screenshots

- `claude.png`
- `chatgpt.png`
- `stripe-checkout.png`
- `payment-success.png`

## Open items

- **Free-tier limits and prices.** The plan numbers are placeholders. Check the free limits of Workers, Durable Objects, Queues, Workflows, Hyperdrive and Neon, and set the numbers from them.
- **Paid plans in the ChatGPT listing.** Ask OpenAI support. Until they answer, the ChatGPT listing is free-only.
- **Elicitation.** The URL-mode prompt is wired, with the link as the fallback. Check it in each client during the walkthrough; a client without support will show only the link.
- **The step-16 sealing helper.** The upgrade prompt is not sealed with `REQUEST_STATE_SECRET`. The secret exists, but the existing helper signs the confirm-then-act flow, not an upgrade link. Add a sealed token there if you want the prompt bound to the person who asked.
- **Live checks not run here:** the Stripe test payment, the webhook delivery, the deploy, and the two-client walkthrough. These need your Stripe and Cloudflare accounts.
- **The lesson link.** The step README points at lesson 20.15. The matching content is lesson 20.17, "Charging and the screen". Check the link.
- **Legal.** The privacy policy and terms are drafts. A lawyer must review them before publishing.
- **Security review.** Claude's directory requires the server to meet its security standard. Get an independent review before submitting.

## Notes on the code

- The plan check runs in `installAudit`, before the tool body, through a gate passed in by the server. The gate is on unless `BILLING_ENFORCED` is `"0"`, which only the test configuration sets. A misconfigured deployment therefore keeps the gate on.
- `readPlan` distinguishes "no billing database configured" (Free, used only by local tests) from "the database could not be read" (refused). Confusing these would let a company get unlimited calls during an outage.
- The webhook never reads the Stripe `metadata` for the company. The company comes only from the session row the server stored when it created the session.
- The narrow lookups set `app.checkout_session` or `app.stripe_subscription`, not `app.tenant_id`. The architecture rule that only the database module sets the tenant still holds.
- Test coverage for the database-backed checks in the queued jobs (the workflow and the import queue) is still to add: they need a live database. The pure rule behind them is tested.


---

Tagged `step-20-done` and pushed to my fork.