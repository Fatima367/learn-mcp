# Testing: Stockroom Inventory

Five layers. Each catches what the others miss.

| Layer | Command | What it proves | Count |
|---|---|---|---|
| Unit and Worker tests | `npm test` | Tool list, titles, annotations, scopes, role refusals, screen links, no-database messages, the server's resources | 22 tool tests and the rest of the Worker suite |
| Business SQL tests (PGlite, ordinary role, real row-level security) | `npm run test:stockroom-sql` | Isolation between companies, guessed IDs, stock arithmetic, idempotency, the approval rules, CSV, search ranking and abstaining, injection, weekly review | 27 |
| Cross-tenant tests (same schema, fresh company pair, RLS forced) | `npm run test:cross-tenant` | Company A sees its own rows in every business table and none of company B's; the real tool handlers cannot return or change company B's data | 10 in PGlite, plus tool-level and role checks when the real-DB connection strings are set |
| Architecture check | `npm run check:architecture` | The rules in ARCHITECTURE.md (who may set the tenant, open transactions, import the driver) | 8 rules |
| Secret scan | `npm run check:secrets` | No secret-like value in a tracked file | — |
| Evaluation | `npm run evals:choice` (against staging) | The model picks the right tool, arguments and screen for 25 prompts | 25 prompts |

Plus the manual run in claude.ai, Claude Desktop and ChatGPT (`evals/manual-results.md`), which only a person can do.

## Commands, in order

```powershell
npm ci
npm run build:widgets
npm run typecheck
npm test
npm run test:stockroom-sql
npm run test:cross-tenant
npm run check:architecture
npm run check:secrets
```

## What the tests do not cover

- The pgvector SQL (no pgvector in PGlite). Checked on staging.
- Real Cloudflare behaviour: rate limits, the AI binding, Hyperdrive. Checked on staging.
- How the model chooses tools in a live client. Checked by the evaluation and the manual run.
