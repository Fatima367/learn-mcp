# Architecture rules: Stockroom Inventory

Checked by `npm run check:architecture`. Each rule is a search over the source; it fails on a violation and names the file and line. It cannot catch an indirect route, or a runtime fault (the SQL tests and the Worker tests do that).

| Rule | Allowed files |
|---|---|
| Only the database module imports the Postgres driver | `src/db.ts`, `src/auth.ts` |
| Only the database module sets the tenant for a transaction (`app.tenant_id`) | `src/db.ts` |
| Only the database module opens or ends a transaction | `src/db.ts` |
| KV keys are never literal strings in calls | none |
| The literal prefix `org:` appears only in the tenant module | `src/tenant.ts` |
| Durable Object names are never built inline | none |
| Secrets are read from the environment only in the auth and confirmation modules | `src/auth.ts`, `src/confirm.ts` |
| Widgets never import from `src/` | none |

Tools and screens never import the database driver and never build a company ID; they call `forTenant` through `src/db.ts`.
