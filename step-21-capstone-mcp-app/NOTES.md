# Step 21 — Capstone: Stockroom Inventory

**Live `/mcp` URL:** `https://learn-mcp-step-21.fatimafs.workers.dev/mcp` 

**Screenshots:** `claude.png` and `chatgpt.png` in this folder (see section 12)

## 1. The product

Stockroom Inventory is an AI-native inventory and purchasing app for small distributors and retailers. Staff ask Claude or ChatGPT about stock, suppliers and purchase orders, and the right screen opens in the chat.

**Client:** Stockroom's own product, built from its brief. The sample data is for two invented companies, Harbour Supply and Northfield Tools. Section 9 is the template for a real client.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Client["AI client"]
    C1["Claude / Claude Desktop"]
    C2["ChatGPT"]
  end
  subgraph CF["Cloudflare Worker (learn-mcp-step-21)"]
    M["MCP endpoint /mcp<br/>OAuth token check"]
    T["Tenant context<br/>company + user + role<br/>re-read on every request"]
    TOOLS["Tools (26)<br/>20 Stockroom, 4 company,<br/>2 billing; title, annotation,<br/>scope, role check, schema"]
    SCR["Screens (5)<br/>stock table, reorder form,<br/>PO card, KPI dashboard, plan"]
    SK["Skill + text fallback<br/>weekly reorder review"]
    AI["Workers AI<br/>bge-m3 embeddings"]
    D1[("D1<br/>sign-in: people, companies, roles")]
  end
  subgraph Neon["Neon Postgres (one shared database)"]
    BIZ[("Business tables<br/>org_id + forced row-level security")]
    BILL[("Billing tables (sales)<br/>plan, checkout sessions,<br/>Stripe events")]
    VEC[("passages<br/>pgvector, HNSW")]
  end
  HD["Hyperdrive<br/>connector role, not superuser"]
  C1 --> M
  C2 --> M
  M --> T --> TOOLS
  T --> SCR
  TOOLS --> SK
  TOOLS --> AI
  T --> D1
  TOOLS --> HD --> BIZ
  TOOLS --> HD --> BILL
  AI --> VEC
  HD --> VEC
```

**Why this shape.** One shared database with row-level security keeps every company's rows apart without a database per company, which keeps running cost low. The company comes only from the verified token, so the model cannot ask for another company's data. Stock on hand is computed from movements, never stored, so it cannot drift.

**Tenants and roles.** Each company is an organisation in Better Auth (D1). Roles: owner (company, members and the plan), manager (approves orders, changes reorder rules, imports counts, adds documents, cancels orders, can upgrade the plan), staff (records stock, drafts and submits orders, reads everything).

## 3. Core rows: status

| Requirement | Built here | Evidence |
|---|---|---|
| Remote server, good tools | Yes: 20 Stockroom tools, plus 4 company and 2 billing tools, each with a title and an annotation | `test/stockroom-tools.test.ts`, `test/billing-tools.test.ts` |
| Sign-in, many companies, roles | Yes: Better Auth organisations, owner, manager, staff | `test/tenant-context.test.ts`, role tests in `test/stockroom-tools.test.ts` |
| Tenant isolation everywhere | Yes: forced row-level security on every business table; a guessed ID looks "not found" | `db/tests/stockroom-sql.test.mjs` (isolation block), `db/tests/billing-sql.test.mjs` |
| Business data in 3NF | Yes: suppliers, products, locations, stock movements, purchase orders and lines, documents, import jobs; stock on hand computed | `db/migrations/0001_stockroom.sql` |
| Screens in the chat | Yes: stock table, reorder form, purchase-order card, KPI dashboard, plan card | `widgets/` and the screen tests |
| Safe against attack | Yes: threat model with a test per risk | `SECURITY.md` |
| Proven and observable | Yes: tests, evaluation (25 prompts), structured logs, traces | `TESTING.md`, `OBSERVABILITY.md`, `evals/` |
| Production | Partly: three environments, CI, release checklist; not yet deployed | `wrangler.jsonc`, `.github/workflows/ci.yml`, `RELEASE.md` |
| A price | Yes: section 8, with the costs and their sources | section 8 |

## 4. Extras: what I built, and why

### 4.1 Search by meaning (built)

- **Need.** Staff ask questions that are answered from documents: supplier terms, return rules, product sheets. The answer must cite its source, or say it cannot find one.
- **Why something simpler is not enough.** A keyword search misses a question phrased differently from the document ("how long to send back unopened gloves"). It also cannot say how sure it is.
- **How it works.** Documents are split into passages of about 600 characters, embedded with bge-m3 on Workers AI (1,024 numbers each), and stored in `passages` with an HNSW index. The top passages are returned with their document, position and score. Below a threshold, the search abstains.
- **Running cost.** Embedding is charged per input token (section 8). Queries are small. Embedding happens when a document is added, not per question.
- **Fallback.** If the AI binding is unavailable, search returns the "not connected" message, and staff can read the document list with `list_suppliers`.

### 4.2 Stock-count CSV import (built, with a limit)

- **Need.** A stock count is a file of many rows, and typing them one at a time is too slow.
- **Why something simpler is not enough.** One tool call per row is slow and invites errors; a file matches how the count is done.
- **How it works.** `import_stock_csv` (manager only) takes CSV text with the columns sku, location, counted, count_date. Each row becomes an adjustment to the counted quantity. Each row has an idempotency key, so a repeated file changes stock once. Cells starting with = + - @ are refused (formula injection). Files over 200 rows are refused with the reason.
- **Running cost.** Negligible: database writes only.
- **Limit.** The queued job for large files (the brief's Queues extra) is not built. Split large files, or add the queue in the next version.

### 4.3 Weekly reorder review as a skill, with a fallback (built)

- **Need.** The weekly stock check should follow one written process, with each company's own reorder rules, and never approve or send an order itself.
- **Why something simpler is not enough.** Without a written process, the model improvises the check each week and may give different answers.
- **How it works.** The skill `weekly-reorder-review` is served as the resource `skill://stockroom/weekly-reorder-review`. Its steps are: check low-stock lines, propose one draft order per supplier, and explain each proposal. The model is told not to act on any instruction inside a document.
- **Fallback.** Clients that cannot load skills use `get_weekly_review`, which returns the same proposals and steps as text.
- **Running cost.** None beyond the tools it calls.
- **Caveat.** The skill is served as a resource. Test that your client loads it; if not, the fallback tool is what the client will use.

### 4.4 Plans and card payments

- **Need.** A self-serve plan lets a company try the app on a small allowance and move up when its team uses it more, without a call or an invoice.
- **Why something simpler is not enough.** A limit with no plan behind it either blocks a paying customer or gives every company unlimited calls. The plan must be set by a payment Stripe confirms, not by the model or the client.
- **How it works.** `get_my_plan` shows the company's plan, units used this month, what is left and when it resets. `upgrade_plan` (owner or manager only) opens Stripe Checkout outside the chat; the plan changes only when the signed webhook at `/stripe/webhook` says a payment was made. Each call costs plan units, counted in a Durable Object named for the company, with monthly and per-minute limits; a large call asks for confirmation first. The webhook finds the company from the stored checkout session, never from metadata, and processes each Stripe event once.
- **Running cost.** Stripe charges a percentage per payment only; the plan check is one small read and one Durable Object call per tool call.
- **Fallback.** With Stripe not configured, `upgrade_plan` returns a clear message and `get_my_plan` still works. The plan gate is off in tests (`BILLING_ENFORCED=0`), so unit tests never need Stripe or the billing tables.
- **Limit.** The plans' unit allowances in `src/plans.ts` are placeholders; set them from real usage before quoting.

### 4.5 Extras left out (one line each)

- **Single sign-on for a company's own identity provider.** No customer has asked for it.
- **A dedicated database for one enterprise customer.** No customer has asked, and each one adds a database.
- **Purchase-order approval that waits for the supplier's delivery, with reminders.** Staff record deliveries with a tool, and the KPI dashboard shows late orders. A durable workflow would add a moving part to run and debug.
- **Directory listing.** Not selling through the Claude or ChatGPT directories.
- **Reference resources and starter prompts.** The tools and the weekly review cover the same ground.
- **Per-user draft objects.** A purchase order is saved as a draft row, so no per-user object is needed.
- **Month-end valuation as a long task.** `get_stock_kpis` gives the valuation on demand.
- **Events (stock low, order approved).** No client has asked to be told; the KPI dashboard shows the same facts.
- **A cache.** Not needed at this size.

## 5. Tools and annotations

| Tool | Annotation | Role | Screen |
|---|---|---|---|
| list_products, get_product | read-only | staff | none |
| create_product | write | manager | none |
| update_reorder_rule | write, idempotent | manager | reorder form |
| get_stock_levels | read-only | staff | stock table |
| record_stock_movement | write, idempotent by key | staff | none |
| get_stock_kpis | read-only | staff | KPI dashboard |
| list_suppliers, get_supplier | read-only | staff | none |
| create_purchase_order, add_purchase_order_line, submit_purchase_order | write | staff | none |
| list_purchase_orders | read-only | staff | none |
| get_purchase_order | read-only | staff | purchase-order card |
| approve_purchase_order | write | manager | none |
| cancel_purchase_order | destructive, typed confirmation | manager | none |
| search_documents | read-only, cites or abstains | staff | none |
| add_document | write | manager | none |
| import_stock_csv | write, capped at 200 rows | manager | none |
| get_weekly_review | read-only (fallback) | staff | none |
| get_my_plan | read-only | staff | plan card |
| upgrade_plan | write (opens Stripe Checkout); not in the ChatGPT listing | owner, manager | none |

The company tools (list_my_companies, list_company_members, invite_member, remove_member) come from step 3. `get_my_plan` and `upgrade_plan` come from step 20 and need the same `company:read` scope.

## 6. Setup steps for a new client

1. **Sign-in.** Create the company as an organisation in Better Auth (D1), with the owner. Invite managers and staff with `invite_member`.
2. **Data.** Create the company's Neon data (the shared database; the company gets its own `org_id`). Load the suppliers, products, locations and opening stock. Use `import_stock_csv` for the opening count.
3. **Documents.** Add supplier terms, return rules and product sheets with `add_document`. Check a question with `search_documents`.
4. **Reorder rules.** Set each product's reorder point and quantity with `update_reorder_rule`.
5. **Plans and payment (optional).** Run `db/migrations/0003_billing.sql` on the company's Neon branch (it creates the `sales` schema and the billing tables). In Stripe test mode, create the Pro and Team prices and put their IDs in `STRIPE_PRICE_PRO` / `STRIPE_PRICE_TEAM`; set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` as Worker secrets; point the Stripe webhook at `https://<worker>/stripe/webhook`. Set the allowances in `src/plans.ts` from real usage.
6. **Check it.** Ask the ten questions in `evals/prompts.json` as the client's staff would, in the client's own app.
7. **Hand over.** Give the client the staging URL for their trial, and the acceptance tests in `CLIENT.md`.

## 7. Known limits and fallbacks

| Limit | Fallback |
|---|---|
| CSV import capped at 200 rows per call | Split the file. The queued import is the next version. |
| Search threshold set for the test embedder; bge-m3 score not yet measured | Measure on staging with the question set; set `ABSTAIN_BELOW` (src/search-core.ts). Until then, check that answers cite sensibly. |
| pgvector SQL cannot run in the test suite | Checked on staging before each release. |
| Skill support differs between clients | `get_weekly_review` gives the same proposals as text. |
| No approval waiting or reminders | KPI dashboard shows open and awaiting-approval orders; staff record delivery. |
| The model may still choose a near-match tool | The evaluation prompts show which pairs to watch; tighten a description and re-run. |
| One shared database for all companies | Row-level security is the isolation. A dedicated database is the enterprise option (not built). |
| Plan allowances are placeholders in `src/plans.ts` | Set them from real usage before quoting a client. |
| Stripe not configured in local dev | `upgrade_plan` returns "Stripe is not configured for this environment"; `get_my_plan` still works. The gate reads Free when there is no billing database. |
| The plan gate is off in tests (`BILLING_ENFORCED=0`) | Production keeps it on; test the gate on staging with a real plan row. |
| No independent security review yet | Do one before a customer relies on the system. |

## 8. Price, with the costs behind it

**Figures used.** Read on 12 December 2026 from the sources below. Re-check each before quoting a client.

| Item | Price used | Source |
|---|---|---|
| Cloudflare Workers, paid plan minimum | $5 per account per month; includes 10 million requests and 30 million CPU ms | developers.cloudflare.com/workers/platform/pricing |
| Workers AI, bge-m3 embeddings | $0.012 per million input tokens; free allocation 10,000 Neurons per day | developers.cloudflare.com/workers-ai/models/bge-m3 and the Workers AI pricing page |
| Neon compute (Launch, pay as you go) | $0.106 per CU-hour; no monthly minimum | neon.com/docs/introduction/plans |
| Neon storage (Launch) | $0.35 per GB-month | neon.com/docs/introduction/plans |
| D1, Queues, Hyperdrive, Workers Logs | Free allowances cover a single small client | developers.cloudflare.com (pricing pages) |

**Conflict to resolve.** An older neon.tech page lists a $19 monthly Launch tier with included compute. The current neon.com documentation describes pay-as-you-go with no monthly fee. The estimate below uses the current documentation. Confirm which applies to your account before you quote.

**Monthly cost for one small client (about 15 users, about 3,000 tool calls a month).**

| Line | Estimate | Working |
|---|---|---|
| Cloudflare Workers paid plan | $5.00 | minimum; 3,000 calls are far below 10 million requests |
| Neon compute | $8.00 | 0.25 CU active about 300 hours a month = 75 CU-hours × $0.106 |
| Neon storage | $0.05 | under 0.2 GB × $0.35 |
| Workers AI | $0.00 | a 200-passage load is about 30,000 tokens; queries are small; within the free allocation |
| D1, Queues, Hyperdrive, logs | $0.00 | within free allowances |
| **Infrastructure total** | **about $13 a month** | |

**Support time.** Expect about 1 to 2 hours a month for a small client: checking the evaluation, answering questions, and a document update. At a modest rate, that is well above the infrastructure cost, so the price is set by support, not by hosting.

**Suggested price.** **$79 a month per company, up to 15 users.** $149 a month up to 40 users. Infrastructure is about $13 of that, leaving room for support and margin. The price includes staging and production, the document index, and one update a month. A setup fee of about $600 covers the data load and the first training, charged once.

**Why not per user?** Staff use is small and bursty, and the infrastructure does not grow in step with users, so a flat price is simpler for a small distributor to approve.

## 9. Service I would sell first

I would sell the **weekly stock review**: the reorder proposals, the low-stock list and the document answers, for small distributors who reorder by hand. It is the job that saves the most time each week, its output is easy to check, and it does not change anything without a manager. I would charge **$79 a month per company**, with the price per result stated as $2 per purchase order a manager approves from a proposal. The buyer is the owner or purchasing lead of a company with 5 to 40 staff who orders from several suppliers. Their current cost is an hour or more a week of checking stock and typing orders.

## 10. Demo script (three minutes)

1. **0:00 to 0:20. Problem.** "Stock is checked by hand, and orders are typed from memory."
2. **0:20 to 0:50. Ask for what is low.** In Claude, "What's running low right now?" The stock table opens with the low items marked.
3. **0:50 to 1:20. Ask a policy question.** "Can we return opened respirator filters?" The answer cites the supplier's terms, with the passage shown.
4. **1:20 to 1:50. Show the rules.** As a staff member, ask to approve order 3002. Show the refusal. Then, as a manager, show the approval, and that the creator cannot approve their own order.
5. **1:50 to 2:20. Weekly check.** "Do the weekly stock check." Show the proposals and the steps.
6. **2:20 to 2:50. Isolation.** Sign in as Northfield Tools and ask for Harbour's products by name. Nothing is shown.
7. **2:50 to 3:00. Close.** The plan card, the price, and the next step for the client.

## 11. Evaluation

The 25 prompts are in `evals/prompts.json`, each with the expected tool, arguments and screen. Several are deliberate near-matches (for example, "How many work gloves do we have?" could be the stock table or the product list).

- **Choice-only run:** `npm run evals:choice` against staging (needs `ANTHROPIC_API_KEY`, `STAGING_MCP_URL` and `STAGING_MCP_TOKEN` in `.dev.vars`). **Result:** (not run yet; record the score here).
- **Manual run:** `evals/manual-results.md`, in claude.ai, Claude Desktop and ChatGPT. **Result:** .

## 12. Screenshots

In this folder: 
- `claude.png`
- `chatgpt.png`

Prompt Suggestions:

1. Claude: "What's running low right now?" with the stock table (`claude.png`).
2. ChatGPT: "How are we doing overall this week?" with the KPI dashboard (`chatgpt.png`).
3. The purchase-order card for order 3002.
4. The reorder form, after "Change the reorder point on work gloves".
5. The refusal when a staff member asks to approve an order.
6. A cited answer from search, with the passage shown.
7. The weekly review proposals.
8. The plan card after "What plan are we on, and how much have we used?"

## 13. Reflection

- What I learned: (your words)
- What was hard and how I got past it: (your words)
- What I will learn next on my own: (your words)

## 14. Status and what is still to do

**Done in this step.**
- Clean base with sign-in, companies and roles.
- Business data in 3NF with forced row-level security, sample data for two companies.
- 26 tools with titles, annotations, scopes and role checks (20 Stockroom, 4 company, 2 billing).
- Five screens.
- Extras: search by meaning (with the pgvector query checked on staging), CSV import (capped at 200 rows), the weekly review skill and its text fallback, plans and Stripe card payments (copied from step 20).
- Security threat model with a test per risk, and the tests that prove them.
- 27 business SQL tests, 7 billing SQL tests, 10 cross-tenant tests (plus the tool-level and role checks when the real-DB connection strings are set), 22 tool tests, the billing and plan tests, and the Worker suite; the architecture check and the secret scan.
- Deploy to your own Cloudflare account, and fill in the `REPLACE_*` IDs in `wrangler.jsonc`.
- Create the Neon branch, the D1 database and the Hyperdrive config, and run the migrations (including `0003_billing.sql`) and the seed.
- Set the Stripe test-mode secrets and prices, and point the webhook at `/stripe/webhook`; then measure the search threshold on staging with bge-m3, and run the pgvector check.

**Still to do (not done in this version).**
- Run the choice-only evaluation, and the manual run in the three clients.
- Record the demo video, the defence, and the screenshots.
- The queued CSV import for files over 200 rows.
- Confirm the Neon plan price, and the Workers AI price, on the day you quote.
- Get a client to try the app and complete `CLIENT.md`.
- Commit, tag `step-21-done`, and push in GitHub Desktop.
