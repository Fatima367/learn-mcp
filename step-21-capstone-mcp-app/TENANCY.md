# Tenancy: how this server keeps companies apart

This file records the isolation model and the results of the cross-tenant
tests (the parts that run without a database, in the Worker suite; the
Postgres RLS layer is proven in `db/tests/stockroom-sql.test.mjs` against
a real database).

## The model in one paragraph

A request arrives at `/mcp` with a bearer token that was issued for exactly
one company. `resolveTenant` (src/tenant.ts) reads the `sub` (user) and
`orgId` (company) claims, then re-reads the membership row from D1 on **every
request** — so a removal or demotion takes effect on the next call. The
resulting `TenantContext` (user, company, role) is passed unchanged into
every tool, resource and prompt handler. No tool ever takes a company or
user ID as an argument. This product uses **shared Neon tables with forced
row-level security**; there is no per-company database. Every company
shares one database, and RLS is the second guard after the company is set
per transaction.

## The five doors, and what stops each one

| Door | What company A tries | What stops it |
| --- | --- | --- |
| Membership (D1) | Act for company C, which the user does not belong to | `resolveTenant` returns 403 — "not a member" |
| Removal (D1) | Keep acting for company A after being removed | Membership is re-read every request; the next call is 403 |
| KV keys | Read/write a key under company B's prefix | `tenantKey()` builds the key from the caller's own `orgId` only; A's prefix can never produce B's key |
| Guessed order IDs | Read company B's order by guessing its id | Every business query runs inside `forTenant`, which sets `app.tenant_id`; RLS is the second guard (a row that belongs to another company looks "not found") |
| RLS (Neon) | Read another company's rows even if a query's `WHERE` clause were removed | `FORCE ROW LEVEL SECURITY` + `USING (org_id = current_setting('app.tenant_id', true))` on every business table, and the same policy's check clause refuses a write for another company |
| Router | Reach company B's data | There is only one shared database; a missing or broken Hyperdrive connection fails the tool with a clear "not connected" message, never with another company's data |

## Two companies

The sample data seeds two companies, "harbour" and "northfield", in the
shared database. The cross-tenant tests in the Worker suite prove the
membership, removal, KV key and tool-scope rules; the business SQL tests
prove the RLS rules between the companies.

## Results

All attempts fail, as required. `npm test` runs the suite in the Workers
runtime with no real Neon; the Postgres RLS layer is proven by
`db/tests/stockroom-sql.test.mjs` against a real database (it creates the
two companies itself in PGlite).

| Attempt | Result |
| --- | --- |
| Resolve company A (member) | ✅ allowed — tenant A |
| Resolve company C (not a member) | 🚫 403 "not a member" |
| Token with no `orgId` claim | 🚫 403 |
| Token with no `sub` | 🚫 401 |
| Act for A after removal | 🚫 403 "membership was removed" |
| KV key for A vs B | different keys; A's prefix never yields B's key |
| Guessed B product id from A's context | not found (no row of B is visible) |
| A query with no company set | sees no rows (fails closed) |
| Cross-company write under company B's name | refused by the database |

## What is proven where

- **The Worker suite (`npm test`)** — D1 membership, removal, KV prefix
  rule, guessed IDs, and the scope a tool receives.
- **`db/tests/stockroom-sql.test.mjs`** — the Postgres RLS layer: one
  company against every table, cross-company writes refused, guessed IDs
  look "not found", stock arithmetic, idempotency, approval rules, CSV,
  search ranking and abstaining, injection, the weekly review.
