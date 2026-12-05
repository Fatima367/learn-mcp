# Tenancy: how this server keeps companies apart

This file records the isolation model and the results of the cross-tenant
suite (`test/tenancy-cross-tenant.test.ts`, run with `npm test`).

## The model in one paragraph

A request arrives at `/mcp` with a bearer token that was issued for exactly
one company. `resolveTenant` (src/tenant.ts) reads the `sub` (user) and
`orgId` (company) claims, then re-reads the membership row from D1 on **every
request** — so a removal or demotion takes effect on the next call. The
resulting `TenantContext` (user, company, role, tier, database binding) is
passed unchanged into every tool, resource and prompt handler. No tool ever
takes a company or user ID as an argument.

## The five doors, and what stops each one

| Door | What company A tries | What stops it |
| --- | --- | --- |
| Membership (D1) | Act for company C, which the user does not belong to | `resolveTenant` returns 403 — "not a member" |
| Removal (D1) | Keep acting for company A after being removed | Membership is re-read every request; the next call is 403 |
| KV keys | Read/write a key under company B's prefix | `tenantKey()` builds the key from the caller's own `orgId` only; A's prefix can never produce B's key |
| Guessed order IDs | Read company B's order by guessing its id / order number | Every business query filters on `org_id = $1` (the caller's company) **and** runs inside `forTenant`, which sets `app.tenant_id`; RLS is the second guard |
| Router | Reach company B's dedicated database from the shared config | An enterprise company with a missing/invalid binding fails closed (`tenant_binding_missing`); it never falls back to the shared database |
| RLS (Neon) | Read another company's rows even if a query's `WHERE` clause were removed | `FORCE ROW LEVEL SECURITY` + `USING (org_id = current_setting('app.tenant_id', true))` on every business table; proven by `db/tests/matrix.test.ts` |

## Two companies, one shared-tier and one dedicated

The suite seeds:

- **Company A** — shared tier (no `tenants` row → shared). Data lives in the
  shared Neon database behind row-level security.
- **Company B** — enterprise tier (a `tenants` row names `HYPERDRIVE_TENANT_B`).
  Data lives in its own Neon database, reached only through that binding.
- **Company C** — a third company the test user does **not** belong to.

The test user belongs to both A and B (the two-company case), so every
attempt is made from a real membership, not a forged one.

## Results

All attempts fail, as required. `npm test` runs the suite in the Workers
runtime with no real Neon; the Postgres RLS layer is proven separately by
`db/tests/matrix.test.ts` against a real database.

| Attempt | Result |
| --- | --- |
| Resolve company A (member) | ✅ allowed — tenant A, shared tier |
| Resolve company B (member, enterprise) | ✅ allowed — tenant B, enterprise tier, binding `HYPERDRIVE_TENANT_B` |
| Resolve company C (not a member) | 🚫 403 "not a member" |
| Token with no `orgId` claim | 🚫 403 |
| Token with no `sub` | 🚫 401 |
| Act for A after removal | 🚫 403 "membership was removed" |
| Act for B after A removal | ✅ still allowed (B membership untouched) |
| KV key for A vs B | different keys; A's prefix never yields B's key |
| List by A's prefix over a namespace holding both | returns only A's key |
| Guessed B note id from A's context | key is A's, not B's |
| Route A | shared database |
| Route B with missing binding | 🚫 `tenant_binding_missing` (no fallback) |
| Route B with its binding present | B's own database, `orgId` = B |
| Scope a tool receives for A | `orgId` = A (never the guessed B) |

## What is proven where

- **This suite (`npm test`)** — D1 membership, removal, KV prefix rule, router
  fail-closed, and the scope a tool receives. No database needed.
- **`db/tests/matrix.test.ts`** — the Postgres RLS layer: one company against
  every table and every tool, cross-company writes refused, not-found messages
  identical, a cursor from one company revealing nothing of another.
- **`test/query-scope.test.ts`** — every business query text carries
  `org_id = $1` (a text check, so it can be fooled, but it runs everywhere).