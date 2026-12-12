# Distribution: Claude directory and ChatGPT

This page is the submission pack. It is a working draft, not legal advice. Have a lawyer read the privacy policy and terms before anything is published, and fill in every `[BRACKETED]` item.

## 1. Two listings, one server

| | Claude Connectors Directory | ChatGPT directory |
|---|---|---|
| Setting | `LISTING_MODE` not set (full) | `LISTING_MODE=chatgpt` |
| Plans and limits | Shown | Shown (limits only) |
| `upgrade_plan` tool | Registered | **Not registered** |
| Upgrade wording and checkout link | Shown | **Never shown** |
| Why | Claude's directory allows it (see section 2) | OpenAI's plugin guidelines: commerce only for physical goods; upgrade promotions and direct links to upgrade or checkout pages are not allowed |

The `LISTING_MODE=chatgpt` setting is read by `planGate` (wording) and by the tool registration (the tool does not exist). It must be deployed as **its own Worker** (for example `learn-mcp-step-20-chatgpt`) so the two listings never share a build. Creating that Worker is a manual step (section 6).

**Open risk:** OpenAI's guidelines also say digital services and subscriptions are not allowed to be sold through plugins. Paid plans may therefore need to stay out of the ChatGPT listing entirely. Ask OpenAI support before submitting. Until they answer, the ChatGPT listing is **free-only**: set `STRIPE` price variables empty in that Worker, so the paid plans are not offered there.

## 2. Claude directory: completed checklist

Source: Claude's submission and review-criteria documents (claude.com/docs/connectors/building/submission and review-criteria), read for this step.

| Item | Status | Evidence |
|---|---|---|
| Remote MCP server over HTTPS | Done when deployed | `https://learn-mcp-step-20.<subdomain>.workers.dev/mcp` |
| Every tool has a title | **Done** | `test/directory-checklist.test.ts`. Titles are filled in from the tool name at registration if missing |
| Every tool has a `readOnlyHint` or `destructiveHint` | **Done** | Same test. Destructive tools also carry `destructiveHint: true` |
| Security standard | Partly | Step 16 security (token checks, scopes, sealed confirmations, tenant isolation). A third-party review is still needed |
| Tool descriptions are accurate and do not favour other services | Done | Descriptions state what each tool does. Checked for self-promotion wording |
| MCP Apps: screenshots | **Missing** | Section 5 lists them |
| Privacy policy URL | Draft below | Needs your host and a lawyer |
| Terms | Draft below | Needs a lawyer |
| Authentication for reviewers | **Missing** | Section 4 (test account plan) |
| Plan and role of the submitter | Yours to check | A paid Claude plan; on Team or Enterprise, an Owner submits |
| External links allowlist | Not needed | The checkout page opens in the browser. Confirm with Claude's portal if asked |
| Working end-to-end before review | Pending | Section 7 walkthrough |

## 3. ChatGPT directory: completed checklist

Source: OpenAI's app and plugin guidelines and the review page, read for this step.

| Item | Status | Evidence |
|---|---|---|
| Real, reachable MCP endpoint (no placeholder URL) | Done when deployed | The production `/mcp` URL |
| Complete app, no trial or demo-only features | Yours to check | Free plan works end to end |
| Clear, accurate tool names and descriptions | Done | Step 19 tool descriptions |
| No promotion of other apps, no endorsement claim | Done | Checked |
| Commerce only for physical goods | **Blocker for paid plans** | See section 1. The ChatGPT listing is free-only until OpenAI confirms |
| No upgrade or checkout links | Done with `LISTING_MODE=chatgpt` | Tool not registered; wording removed |
| Login with no extra steps | Yours to check | Sign-in is a normal OAuth flow. Reviewers need a demo account (section 4) |
| Demo account with sample data | **Missing** | Section 4 |
| Business name verified (if publishing under one) | **Missing** | Your choice of name and verification |
| Permission `api.apps.write` on the OpenAI Platform | **Missing** | Ask the organisation owner |
| Screenshots (optional for apps) | Recommended | Section 5 |

## 4. Test account plan for reviewers

Reviewers need working accounts that show each plan and each rule. Create them in the **staging** environment, with sample data (the `db:seed` data). Never give reviewers production accounts.

| Account | Company | Role | Plan | Purpose |
|---|---|---|---|---|
| `reviewer-owner@[domain]` | Demo Company A | owner | Pro | Upgrade, usage, all tools |
| `reviewer-member@[domain]` | Demo Company A | member | Pro | Shows a member cannot upgrade |
| `reviewer-free@[domain]` | Demo Company B | owner | Free | Shows the limit message and the reset date |
| `reviewer-other@[domain]` | Demo Company C | owner | Team | Shows company isolation (no data from A or B) |

Give reviewers, in the submission form only: the sign-in details above, the staging `/mcp` URL, and a short guide:

1. Ask "How did we do last month?" (key numbers).
2. Ask "What plan are we on?" (the plan card).
3. As `reviewer-member`, ask to upgrade: it must be refused.
4. As `reviewer-free`, use up the Free allowance (ask for a 12-month report), then check the limit message and the reset date.
5. As `reviewer-owner`, ask to upgrade to Team: a Stripe **test-mode** page opens. Pay with Stripe's test card `4242 4242 4242 4242`, any future expiry, any CVC. The plan changes after the webhook.

Rotate these passwords after review. Do not put them in this file.

## 5. Screenshots each directory needs

| Directory | Required | Screenshots |
|---|---|---|
| Claude (MCP Apps) | Yes | 1. Key numbers for last month. 2. Dashboard with a forecast panel (striped bars and the rough-guide note). 3. Comparison table. 4. Plan card with usage. 5. Limit message in chat with its reset date. 6. Upgrade prompt (URL mode) in chat. 7. Member refused to upgrade |
| ChatGPT | Optional, recommended | 1. Key numbers. 2. Dashboard. 3. Plan card (no upgrade wording). 4. Limit message in the free listing |

Take them with the staging demo data, in light and dark theme, at desktop and phone width. Do not show real company names, emails or prices.

## 6. Manual steps you must do

1. Create the ChatGPT Worker (`learn-mcp-step-20-chatgpt`) with `LISTING_MODE=chatgpt` and empty Stripe price variables.
2. Confirm with OpenAI whether paid plans may appear in the ChatGPT listing at all.
3. Host the privacy policy and terms at public URLs. Put the URLs in both listings.
4. Create the reviewer accounts (section 4) and seed their data.
5. Take the screenshots (section 5).
6. Verify your business name if you publish under one (ChatGPT).
7. Get the `api.apps.write` permission on the OpenAI Platform (ChatGPT).
8. Run the walkthrough (section 7) and record the results.

## 7. Walkthrough: test-mode purchase, a limit, an upgrade

Run this on **staging** with Stripe **test mode** only.

1. **Set up Stripe (test mode).** In the Stripe dashboard (test mode), create two products: Pro and Team, each with a monthly recurring price. Copy each `price_...` ID. Create a webhook endpoint pointing to `https://learn-mcp-step-20-staging.<subdomain>.workers.dev/stripe/webhook`, subscribed to `checkout.session.completed` and `customer.subscription.deleted`. Copy its signing secret (`whsec_...`).
2. **Set the secrets** (section 8).
3. **Check the plan.** In Claude, ask "What plan are we on?". Expect Free, with the usage shown.
4. **Hit the limit.** Ask for a 12-month report on Free. Expect a refusal that says the report is larger than the Free allowance per run, or, after enough calls, that the monthly allowance is used up and when it resets.
5. **Upgrade.** Ask "Upgrade us to Pro." Expect a prompt that opens the Stripe test checkout page outside the chat. Pay with `4242 4242 4242 4242`.
6. **Confirm the change.** Wait a few seconds, then ask "What plan are we on?" again. Expect Pro. The change came from the webhook; check the Worker logs for `stripe_webhook` with result `applied`.
7. **Repeat in ChatGPT** on the free listing: check the plan card and the limit message, and confirm that no upgrade wording or link appears.
8. **Record** each step as PASS or FAIL in `evals/results/billing-walkthrough.md` with the time.

## 8. Secrets (you run these yourself)

```powershell
npx wrangler secret put STRIPE_SECRET_KEY --env staging          # sk_test_... from Stripe test mode
npx wrangler secret put STRIPE_WEBHOOK_SECRET --env staging      # whsec_... from the webhook endpoint
```

The price IDs are in `wrangler.jsonc` as `STRIPE_PRICE_PRO` and `STRIPE_PRICE_TEAM` (replace the `REPLACE_` values with your `price_...` IDs). They are not secret, so they are not set with `wrangler secret put`. The deploy guard refuses while they are placeholders.

## 9. Privacy policy (draft)

**[Company name]** runs the sales assistant connector ("the service"). This policy explains what we collect and why.

- **What we collect.** Your sign-in identity (name and email) from your identity provider; the company you belong to and your role; the sales data your company asks the service to read, which stays in your company's database; the names of tools you use and when; plan and usage counts per company; and payment details, which Stripe collects and stores. We do not see or store full card numbers.
- **Why.** To run the tools you ask for, to enforce your plan's limits, to bill your company, to keep the service secure, and to fix faults.
- **Where it lives.** Application data is stored in a database hosted by Neon and in Cloudflare's network. Logs keep the company ID, user ID, tool name, timing and outcome. They do not keep tool arguments, note contents or secrets.
- **Who else sees it.** Cloudflare (hosting), Neon (database), Stripe (payments), and the AI model provider when a conversation runs through it. We do not sell data.
- **How long.** Usage counts are kept for the current and previous month. Logs are kept for [N] days. Company data is deleted when the company asks us to delete it, subject to legal duties to keep billing records for [N] years.
- **Your choices.** You can ask to see, correct or delete your data at [contact]. Owners and admins can remove members and cancel the plan.
- **Children.** The service is for business use and is not for anyone under 18.
- **Changes.** We will tell you of material changes by [method].
- **Contact.** [Name, email, postal address].

## 10. Terms of use (draft)

1. **The service.** [Company name] provides a connector that lets your AI assistant read and act on your company's sales data, within your plan's limits.
2. **Accounts.** You must be authorised by your company. Keep your sign-in private. Owners and admins are responsible for who joins the company.
3. **Plans and payment.** Plans are billed monthly through Stripe. Prices are shown before you pay. Plans renew until cancelled. Upgrades take effect when the payment is confirmed. Refunds follow [refund policy].
4. **Limits.** Each plan includes a monthly allowance of units and a per-minute rate. A request over the limit is refused, and the allowance resets on the first day of the next month.
5. **Your data.** You keep ownership of your company's data. You let us process it to run the service.
6. **Acceptable use.** Do not use the service to break the law, to attack other companies, to extract data you are not allowed to see, or to bypass limits.
7. **AI output.** Answers come from an AI model and can be wrong. Check important numbers against your own records. Forecasts are estimates, not promises.
8. **Availability.** We aim for high availability but do not guarantee it. Planned maintenance will be announced where possible.
9. **Liability.** To the extent the law allows, [Company name] is not liable for indirect loss, and its total liability is limited to fees paid in the [N] months before the claim.
10. **Ending.** You can cancel at any time. We can suspend an account that breaks these terms.
11. **Changes.** We may change these terms with [N] days' notice.
12. **Law.** These terms are governed by the law of [jurisdiction].

## 11. What is still missing before you can submit

1. A ChatGPT answer on paid plans (section 1). Until then, the ChatGPT listing is free-only.
2. Public URLs for the privacy policy and terms, and a lawyer's review of both.
3. Reviewer accounts with sample data (section 4), in staging.
4. Screenshots for both directories (section 5).
5. A verified business name (ChatGPT), and the `api.apps.write` permission.
6. An independent security review of the server (Claude's standard).
7. A successful walkthrough on staging (section 7), in both clients.
8. The production deploy, after the staging walkthrough passes.
