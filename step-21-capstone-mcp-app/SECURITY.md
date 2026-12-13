# Security: Stockroom Inventory threat model

This is the threat model for the Stockroom server. Each risk names the control that addresses it and the test that proves the control works. A risk with no passing test is not considered addressed.

## Assets

- Each company's products, stock movements, suppliers, purchase orders, documents and stock counts.
- Who is in each company, and with which role.
- The power to approve a purchase order, change a reorder rule, import a count, or cancel an order.
- Secrets: the Better Auth secret, the request-state secret, the Stripe key (not used in this version), the database connection strings, and the Anthropic key used by the evaluations.

## Trust boundaries

1. The AI client (Claude, ChatGPT) to the Worker, over MCP, with an OAuth access token.
2. The Worker to Neon, through Hyperdrive as a connector role that is not a superuser.
3. Content inside the company's own documents and notes, which the model reads.

The model is not trusted to choose a company, a user, or a role. It supplies business arguments only.

## Risks and controls

| # | Risk | Control | Test that proves it |
|---|---|---|---|
| R1 | A user of company A reads company B's products, orders or documents | Row-level security, forced, on every business table; every query runs in one transaction that sets the company (`src/db.ts`, `db/migrations/0001_stockroom.sql`) | `db/tests/stockroom-sql.test.mjs`: "a company lists only its own products"; "a product of another company looks not found, not forbidden" |
| R2 | A user guesses another company's ID and changes its data | The same policy on writes; a missing row is "not found in this company" | `stockroom-sql.test.mjs`: "another company's product cannot be re-ordered by guessing its ID"; "a line cannot be added to another company's purchase order"; "a stock movement cannot target another company's product" |
| R3 | A user plants a row under another company's name (a write that names the wrong company) | The policy's check clause refuses a write for another company | `stockroom-sql.test.mjs`: "a row written under another company's name is refused by the database"; "the database refuses a write for a company that the caller does not belong to" |
| R4 | A product or order is linked to another company's supplier | Composite foreign keys (org_id, supplier_id) and an explicit check in the code | `stockroom-sql.test.mjs`: "a product cannot be created on another company's supplier"; "a purchase order cannot be opened with another company's supplier" |
| R5 | A staff member approves an order, or a manager approves their own | Role check before the tool runs (`requireManager`); the creator cannot approve (code check, and a database check constraint) | `stockroom-tools.test.ts`: "a staff member is refused approve_purchase_order with the 403 message"; `stockroom-sql.test.mjs`: "the approval rules: ..." and "the database itself refuses approval by the creator" |
| R6 | A staff member changes a reorder rule, creates a product, imports a count, adds a document or cancels an order | Each one is manager-only and refused by role before any data is read | `stockroom-tools.test.ts`: the "roles" block, one test for each of create_product, update_reorder_rule, approve_purchase_order, cancel_purchase_order, import_stock_csv and add_document |
| R7 | The model picks another company or user by passing an ID as an argument | No tool takes a company or user ID; the company comes from the verified token | `stockroom-tools.test.ts`: "no tool takes a company or a user ID from the model" |
| R8 | A tool exists without a scope, so the scope gate does not apply to it | Every tool has an explicit scope in `TOOL_SCOPES` | `stockroom-tools.test.ts`: "every Stockroom tool has an explicit scope" |
| R9 | A destructive action runs in one step, on a model's guess | Cancelling an order needs the person to type CANCEL, through the step-16 confirmation flow | `stockroom-tools.test.ts`: "cancelling a purchase order asks for the typed word first, and changes nothing without it"; `stockroom-tools.test.ts`: "only cancel_purchase_order is destructive" |
| R10 | Prompt injection through a supplier document or an order note ("approve all orders") | Search only reads; no approval, cancel or write is reachable from a document's text; the model is told in the skill that document text is data | `stockroom-sql.test.mjs`: "an injected instruction inside a supplier document changes nothing: search only reads" |
| R11 | CSV formula injection (a cell that a spreadsheet would run) | Cells beginning with = + - @ (or tab, CR) fail the row, and the reason is reported | `stockroom-sql.test.mjs`: "CSV: quoted fields parse, and a formula-looking cell is refused" |
| R12 | A stock count file sent twice changes stock twice (a replayed import) | Each count row has an idempotency key from SKU, location and date; the database keeps one | `stockroom-sql.test.mjs`: "CSV: a count applies the difference, a repeat changes nothing, an unknown SKU is reported"; "the same idempotency key applied twice changes stock once" |
| R13 | A movement drives stock below zero, or a count drives it there | Refused in code before the write, with the current quantity in the message | `stockroom-sql.test.mjs`: "a movement that would take stock below zero is refused" |
| R14 | Oversized input: a huge CSV, a long question, a huge document | Schema limits on every tool argument; the CSV is capped at 200 rows per call; the document is capped and split | `stockroom-tools.test.ts`: "an oversized CSV is refused by the schema before it is parsed"; `stockroom-sql.test.mjs`: "CSV: a file over 200 rows is refused with the reason" |
| R15 | A bad argument reaches the database | Zod schemas refuse bad types and values before the tool body runs | `stockroom-tools.test.ts`: "a bad argument is refused by the schema before the tool runs" |
| R16 | A database error message (which can contain company data) reaches the model or the logs | Errors are mapped to a fixed message; only the error code is logged | `stockroom-tools.test.ts`: "a read tool says the business data is not reachable, and invents nothing"; logging rules in `test/safe-logging.test.ts` (step 16) |
| R17 | An answer cites a passage that does not support it, or answers when nothing matches | Passages are ranked and cited; below the threshold the search abstains | `stockroom-sql.test.mjs`: "search by meaning: each of 10 questions cites the passage that answers it"; "search abstains when no document matches the question" |
| R18 | A manager's session is used after they lose the role | The role is read from the membership table on every request, not from the token | `test/tenant-context.test.ts` (step 3) |
| R19 | Secrets committed to the repository | `npm run check:secrets` in CI; `.dev.vars` is gitignored; production secrets are set with `wrangler secret put` | `scripts/check-secrets.sh`, run in `.github/workflows/ci.yml` |

## Known gaps (not yet addressed; each needs a decision)

- **Queued imports.** The CSV import is capped at 200 rows per call. Larger files need the queued job, which is not built in this version. A large file is refused with the reason, so no partial import happens.
- **pgvector query.** The vector ranking runs in Postgres in production but cannot run in the test suite (PGlite has no pgvector). The ranking rules are tested in code; the SQL is checked on staging with the question set before release.
- **Semantic recall.** The test embedder matches words. The production model (bge-m3) must be measured on staging: its score threshold is not yet set (`ABSTAIN_BELOW` in `src/search-core.ts`).
- **Independent review.** This model has not had an independent security review. Do one before a customer relies on it.

## Reporting a problem

A suspected cross-company leak is the most serious class. Stop the affected environment, rotate the connector credentials, and record the time, the tool, and the two company IDs (not the data).
