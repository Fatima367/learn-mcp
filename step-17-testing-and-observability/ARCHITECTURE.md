# Architecture rules: status and decisions

The rules below are **proposed**. Each one came from what the code does today,
and each one is checked by `scripts/check-architecture.sh`. The owner decides
each rule. A rule that fails on current code is a question: is the rule wrong,
or the code?

Run the check with `npm run check:architecture`. It fails, not passes, when a
folder is missing or a search errors. What it cannot catch is listed at the top
of the script.

## The rules, and their status today

| ID | Rule | Allowed files | Status today |
|---|---|---|---|
| R1 | Only the database module and the auth module import a database driver (`pg`, `kysely`, `kysely-d1`). Tools, resources and widgets never import one. | `src/db.ts`, `src/auth.ts` | Pass |
| R2 | Only the database module sets the tenant for a transaction (`app.tenant_id`). | `src/db.ts` | Pass |
| R3 | Only the database module opens or ends a transaction. | `src/db.ts` | Pass |
| R4a | KV keys are never literal strings in calls (`NOTES.get`, `put`, `delete`, `list`). | none | Pass |
| R4b | The literal prefix `org:` appears only in the tenant module. | `src/tenant.ts` | **Fails: 3 hits** (see below) |
| R5 | Durable Object names are never built inline in `getByName` or `idFromName`. | none | **Fails: 1 real violation** |
| R6 | Secrets are read from the environment only in the auth and confirmation modules. | `src/auth.ts`, `src/confirm.ts` | Pass |
| R7 | Widgets never import from `src/` (the browser bundle stays separate). | none | Pass |
| R8 | No tool or server file names a tenant field (`orgId`, `userId`, `companyId`, `tenantId`) in a zod schema. | none | **Fails: 3 hits, all output schemas** |

The deliberate-failure test was run: a direct `import { Client } from "pg"` added
to `src/order-tools.ts` made R1 fail at `src/order-tools.ts:1`. The file was
then restored byte for byte.

## Decisions needed

**R5, a real violation.** `src/company-events.ts:41` builds the Durable Object
name inline: `` getByName(`org:${orgId}:events`) ``. The rule says the name must
come from a tenant helper. *Options:* (a) move the name into `tenant.ts` as
`companyEventsName(tenant)` and call it (the code changes, the rule stays);
(b) relax the rule. My recommendation is (a).

**R4b, mixed.** `src/company-events.ts:41` is the same real violation as R5.
The other two hits, `src/server.ts:11` and `src/user-state-helper.ts:5`, are
**comments** that quote the key format. They are false positives. *Options:*
(a) keep the rule and reword those two comments so they do not contain `org:`;
(b) allow comments in the check. My recommendation is (a), so the check stays
simple and honest.

**R8, a rule question.** The three hits are output schemas, not inputs:
`src/company-tools.ts:175` (`list_my_companies` returns each company's `orgId`),
`src/company-tools.ts:198` (`remove_member` returns the removed `userId`), and
`src/server.ts:128` (`list_company_members` returns member `userId`s). They are
correct: the user is shown IDs of companies and members. The rule as written
would forbid them. *Options:* (a) narrow R8 to input schemas only (the grep
cannot tell input from output, so this is hard to check by search); (b) keep R8
as a grep and allow the three output lines by file and line; (c) rely on the
runtime test instead (`test/mcp-two-users.test.ts`, which already checks every
real tool input and passes). My recommendation is (c), and dropping R8 from the
grep list.

## The five questions, answered from the code

1. **Which module alone may open a transaction and set the tenant?** The
   database module, `src/db.ts`, through `withDb` and `forTenant`. Proposed and
   already true (R2, R3).
2. **Which may build KV keys and Durable Object names?** The tenant helpers:
   `tenantKey` and `tenantObjectName` in `src/tenant.ts`, and `userStateName` in
   `src/user-state-helper.ts`. `company-events.ts` is the exception to fix (R5).
3. **Which may read secrets from the environment?** `src/auth.ts` (for
   `BETTER_AUTH_SECRET`) and `src/confirm.ts` (for `REQUEST_STATE_SECRET`). R6.
4. **Which folders may import which?** Tool files may import the tenant-scoped
   helpers in `db.ts` (`withDb`, `forTenant`), never the driver (R1). Widgets
   import nothing from `src/` (R7). Nothing imports from `test/`.
5. **Which inputs may name a tenant?** None. The company comes from the verified
   token (AGENTS.md, Multi-tenancy). Enforced at runtime by
   `test/mcp-two-users.test.ts`. The grep rule R8 is the open question above.
