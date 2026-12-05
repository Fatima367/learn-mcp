**Live server:** `https://learn-mcp-step-07.fatimafs.workers.dev/mcp`

# Step 07 — Multi-tenant MCP server: one deployment, many companies

---

## What I built

Step 6 made the sales server production-ready for one company at a time. Step 7 makes it serve many companies from one deployment. Stockroom signs many small distributors on a shared plan, and one large retailer that needs its own database and its own sign-in. Each company's people, settings and data must stay apart from every other company's.

The main idea is that the company comes only from the verified token. Tools never accept a company or user ID, so a model that is confused, or steered by text it reads, cannot ask for another company's data.

The new parts:

- **Tenant context.** `resolveTenant` (`src/tenant.ts`) reads the user and company claims from the verified token, then re-reads the membership row from D1 on **every** request. A removed member or a demoted admin loses access on the next call, without waiting for the token to expire. The result is one `TenantContext` — user, company, role, tier, database binding — passed unchanged into every tool, resource and prompt handler.
- **Tenants catalog (D1).** A `tenants` table records each company's isolation tier (`shared` or `enterprise`) and, for enterprise companies, the Hyperdrive binding that reaches its own database. It lives in D1 beside the membership tables because the tier must be known **before** any Neon connection exists. A company with no row is shared-tier, so old companies keep working with no backfill.
- **Tenant router.** `scopeFor` (`src/db.ts`) turns the tenant context into a database connection. Shared-tier companies use the shared Hyperdrive connection with row-level security, exactly as in step 6. An enterprise company uses its own Hyperdrive binding to its own Neon database. A missing or broken binding fails closed (`tenant_binding_missing`) and never falls back to the shared database. No tool code knows which tier it is on.
- **Company tools.** The server now has 16 tools. The five new ones: `list_my_companies` and `get_company_settings` (any member), `update_company_settings` (owner or admin), and `invite_member` and `remove_member` (owner or admin). `list_company_members` is now admin-only too, through the shared `requireAdmin` guard in `src/guards.ts`.
- **Settings in Neon, cached in KV.** `sales.company_settings` (migration `0010`) holds currency, fiscal year start and sales threshold, with forced row-level security. The value is cached in Workers KV under `tenantKey(ctx, "settings")` for 60 seconds; an update clears the key rather than overwriting it, so the next read comes from the database.
- **Tenant-scoped helpers.** `tenantKey()` builds KV keys that start with the caller's company, `tenantObjectName()` does the same for Durable Object names, and `TenantEnvelope` carries `{ orgId, userId, requestId }` for the queue messages, Workflow runs, tasks and events later steps will add.
- **Per-company single sign-on (optional).** `/sso-link` lets a signed-in owner or admin link one company's OIDC identity provider to its organization, and the sign-in page gets a "company sign-in" box. Staff who arrive through it are added to that company as **members**. This section of the notes has its own heading below, because the step asked how it differs from step 4.
- **Cross-tenant tests.** `test/tenancy-cross-tenant.test.ts` acts as company A and tries to reach company B through guessed order IDs, note keys, a missing binding, a company the user doesn't belong to, and access after removal. Every attempt must fail. The results are recorded in `TENANCY.md`.

## How it works

Four layers, same as step 6 but now one context per company:

1. **Token.** The bearer token is issued for one company. When the token is minted, `customAccessTokenClaims` stamps in the `orgId` — the company chosen by `primaryOrganizationId`, whose order of preference is written down in `src/tenant.ts`. Nothing else in the token is trusted for access.
2. **Tenant resolution.** `resolveTenant` reads the claims, then checks the membership row in D1 for this request. If the membership is gone, the call returns 403, even if the token still verifies. In the same query it reads the role (what the caller may do) and the tier and binding (which database to reach).
3. **Router and `forTenant`.** The router picks the shared or dedicated connection. `forTenant` opens a transaction, sets `app.tenant_id` to the company for that transaction only, runs the tool's queries and commits. A pooled connection can never carry one company into the next request.
4. **Row-level security.** Every business table has `FORCE ROW LEVEL SECURITY` with `USING (org_id = current_setting('app.tenant_id', true))` and a matching `WITH CHECK`. If no company is set, nothing matches.

**A company tool call, from start to finish:**

1. The request arrives with a verified token. `orgId` is read from the token, and the membership is re-checked in D1.
2. The tool's zod schema validates the input. A company or user ID in the input is rejected — no tool takes one.
3. `forTenant` opens the right connection and sets the company for this transaction.
4. The tool runs fixed queries with the company as a parameter, and the result is returned as text and structured content. Caller-dependent reads carry `cacheScope: "private"` so no shared cache can hand one company's answer to another.

## Choices I made, and why

**One tenant context per request, checked against the database.** The token says which company the caller speaks for. The membership row says whether that is still true and what role the caller has. Re-reading membership on every request closes the gap where a removed person's token keeps working until it expires (book 18.14).

**Shared tables with row-level security for most companies, a dedicated database for enterprise.** Shared tables keep one Neon branch, one Hyperdrive config and one migration path, which is cheap to run and back up. An enterprise company gets its own database, so its data is physically separate. The comparison of all three models, with costs and trade-offs, is in `TENANCY.md`.

**The tier lives in D1, not Neon.** You cannot choose a connection string until you know which kind of company is asking, so the tier must be readable before any Neon connection exists. It is tenancy configuration about a company, not business rows, so it sits beside the membership tables.

**No tool accepts a company or user ID.** If a tool took an `org_id` argument, a careless or misled model could read another company's data. The company comes from the token only. To switch companies, the user reconnects, and `list_my_companies` tells them so.

**Fail closed in the router.** An enterprise company whose Hyperdrive binding is missing gets a clear `tenant_binding_missing` error rather than quietly landing in the shared database. A loud refusal is recoverable; a silent fallback is the leak this whole step exists to prevent.

**Company settings live in Neon, cached in KV.** The database is the source of truth (so row-level security applies and the row is backed up); KV only makes reads cheap. The cache key starts with the caller's company and expires after a minute, and an update clears it instead of writing a possibly stale value back.

**Membership writes go through Better Auth's adapter.** The organization plugin's HTTP endpoints expect a cookie session, which an MCP tool call does not have, so `invite_member` and `remove_member` use the plugin's own adapter (`src/org-adapter.ts`). The plugin still owns the rules; we only call it from the request's tenant context. Invitations are accepted on the signed-in `/invite` page, never by the model.

**SSO registration is a page, not a tool.** Registering a provider means writing an IdP **client secret**. As a tool argument it would travel through the model's context and into logs; as a form post from the admin's browser to Better Auth's own endpoint it stays between them. The page narrows the choice to the caller's own companies, and the plugin re-checks the session and the admin role itself — that check, not the page, is the boundary.

**SSO memberships are members only.** `organizationProvisioning.defaultRole` is `"member"`. Nothing in the SSO setup can hand out admin or owner rights.

**Tests use real migrations and a real D1 schema.** `test/apply-migrations.ts` applies the same migration files as production, so the tests run against the same tables and rules that will be deployed.

## Per-company SSO, and how it differs from step 4

Step 4 added `@better-auth/sso` so a company *can* register its own OIDC or SAML provider: SSO there proves **who** the person is — identity only. The provider is registered with the auth server, the person arrives with their company's account, and after that our own rules decide what they may do. Nothing links the provider to a company, so signing in says nothing about *where* they should land.

Step 7 links the provider row to an **organization** (`organizationId`), and that changes what a sign-in means:

1. **Linking.** A signed-in owner or admin of a company posts to `/sso-link` (issuer, domain, client ID and secret, their own company from a dropdown). Better Auth's `/sso/register` requires a signed-in session and admin rights **in that organization**, so nobody can link a provider to a company they don't administer.
2. **Arriving.** The sign-in page has a "company sign-in" box: the person types their company's sign-in name (its slug), not a provider ID, and the server resolves the linked provider. After the identity provider authenticates them, the plugin creates the account link and adds them to that company with the role `member` — never admin or owner, and only if they are not already a member.
3. **Landing.** This is the part step 4 never had: which company does their token speak for? Everyone gets a personal company at sign-up, and the oldest membership would normally win. `primaryOrganizationId` therefore prefers **the company whose identity provider they signed in with** (the membership is re-checked in the same query, so someone who has since been removed falls through), and only otherwise falls back to the oldest membership.

**When someone belongs to two companies,** one token still speaks for exactly one company (book 18.10) — never two, and never a choice made by a tool:

- If one of their companies is the one they signed in through, that company wins, even if their personal company is older.
- If neither (or none) is SSO-linked — Carol in companies A and B — the oldest membership wins, which is the company they connected with.
- To work in the other company they **reconnect** and pick it there. `list_my_companies` shows all their companies, marks the current one, and says "reconnect to switch"; no tool changes the company a token speaks for.
- Membership and role are re-read on every request, so being removed from either company takes effect on the very next call.

The identity provider's origin must also be listed in the server's `SSO_TRUSTED_ORIGINS` setting, or Better Auth refuses to read its discovery document.

## Migrations

There are two migration sets, exactly as in step 5 and step 6, and step 7 adds to both.

**D1 (`migrations/`, applied with `wrangler d1 migrations apply`)** — auth and tenancy configuration:

| File | What it does |
| --- | --- |
| `0001_better_auth.sql` | Better Auth's users, sessions, accounts, organizations, members, invitations and clients. |
| `0002_tenants.sql` | The `tenants` catalog: `org_id` and `tier` (`shared` or `enterprise`). Lives in D1 because the tier is needed before any Neon connection exists. |
| `0003_tenants_database_binding.sql` | Adds `database_binding` and the CHECK that makes an enterprise row name its binding, so the router can never find an enterprise company with nowhere to connect. Rebuilds the table the documented SQLite way. |
| `0004_sso_provider.sql` | Better Auth's `ssoProvider` table. Its `organizationId` column is the link to the company, with `ON DELETE CASCADE` so a deleted company's provider link goes with it. |

**Neon (`db/migrations/`, applied with `npm run db:migrate`)** — business schema, same files on every tenant database:

| File | What it does |
| --- | --- |
| `0001`–`0009` | Unchanged from steps 5 and 6: the sales schema, the normalizations, the demo company, forced row-level security, `app_connector` and `products.list_price`. |
| `0010_company_settings.sql` | The per-company settings table (`sales.company_settings`) with forced row-level security, granted to `app_connector`, and the same defaults the code falls back to. |

The runner refuses to continue if an applied file has changed, so every fix is a new numbered file. There are no down migrations.

## Security review

- **Cross-company reads.** Every business query filters on the caller's `org_id`, and row-level security is a second guard. The cross-tenant suite (`test/tenancy-cross-tenant.test.ts`) proves the D1 and KV layers; `db/tests/matrix.test.ts` proves the Postgres layer; `test/query-scope.test.ts` checks that every query text still carries `org_id = $1`.
- **Cross-company writes.** `WITH CHECK` refuses a row for another company, and the connector has no update or delete grant on tenant tables.
- **No company or user ID as input.** Checked in the test suite: every tool's input schema rejects one, and no tool accepts a company or user ID at all.
- **Membership is re-checked every request.** A removed member's next call is 403; a demoted admin loses the admin tools on their next call. The token's own signature is not enough on its own.
- **Fail closed.** An enterprise company with a missing or broken binding gets `tenant_binding_missing`; the server never falls back to the shared database.
- **KV isolation.** Every KV key starts with the caller's company (`tenantKey`), so one company's prefix can never produce another company's key. Caller-dependent reads return `cacheScope: "private"`.
- **Invitations.** The server sends no email: the link is handed over by hand, and accepting it requires being signed in with a verified address that matches the invitation. The link alone never grants membership. Recorded as an open item.
- **SSO.** Linking needs a signed-in session and admin rights in the target organization — checked by the plugin, not just by the page. Sign-in provisioning only ever grants `member`. The client secret goes straight from the admin's form to Better Auth and is never a tool argument or a log line, and Better Auth only reads from origins listed in `SSO_TRUSTED_ORIGINS`.
- **Logs.** Database errors log only the error code, constraint and table name, never row values or company data. The `/mcp` diagnostics log claim names and booleans, never token values.
- **Secrets.** `BETTER_AUTH_SECRET` is a Worker secret. Connection strings live only in `.dev.vars` (ignored by git) or in the shell for one command. `.dev.vars.example` contains placeholders only, and no Neon string is committed.

## Creating the Neon branches

Step 7 must not disturb the databases step 5 and step 6 are graded against, so it gets its own branch, its own dev branch, and — for the enterprise tier — its own dedicated database.

### The branch tree

```text
main
  └── step-05-demo            (step 5)
        └── step-06           (step 6 production — its Hyperdrive points here)
              ├── step-06-dev
              └── step-07     (step 7 production — THIS step's Hyperdrive points here)
                    └── step-07-dev (migrations, role checks, matrix and query tests)
```

`step-07` is created from `step-06` (prompt 1 of the step says so), so it starts with the same schema and roles; the new migration `0010` then runs on top.

### Making them, in the Neon console

1. Open the project, go to **Branches** in the left sidebar, and confirm `step-06` and `step-06-dev` exist.
2. Click **New Branch**. Set **Branch name** to `step-07` and **Parent branch** to `step-06`, then **Create Branch**. This is the branch production Hyperdrive will point at.
3. Click **New Branch** again. Set **Branch name** to `step-07-dev` and **Parent branch** to `step-07`, then **Create Branch**. Migrations, the role check, the matrix and the query check all run here.
4. Disable branch expiration / auto-delete on both, if Neon offers it, so nothing disappears on its own.
5. Check the **Branches** page against the tree above before going further.

**Roles and the connector password.** Neon copies a parent branch's roles into a child branch, so `neondb_owner` and `app_connector` come across from `step-06`. Password resets are branch-scoped, though, so if Hyperdrive refuses the connector password on the new branch, set it again in that branch's SQL editor, connected to `step-07`:

```sql
ALTER ROLE app_connector PASSWORD '<a long random password>';
```

Use a fresh random value from your password manager and save it as "Neon Step 07 Connector". Migration `0008` creates the role; this is only the password Hyperdrive checks when the config is created.

**Connection strings.** With each branch selected, click **Connect**, check that the **Branch** dropdown names the branch you mean (the dialog defaults to something else), and copy the string. Every string arrives as `sslmode=require` — change it to `sslmode=verify-full` in `.dev.vars` and in the three `DATABASE_TEST_*` variables, so the server's certificate is checked. Strings go in the password manager and `.dev.vars`, never into Git or a chat.

**What goes where:**

| What | Branch |
| --- | --- |
| Hyperdrive `learn-mcp-step-07`, created from the **connector** direct (non-pooled) string | `step-07` |
| `DATABASE_URL` in `.dev.vars` (owner string, for `db:migrate` and `db:seed`) | `step-07-dev` |
| The local Hyperdrive connection string (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, connector role) | `step-07-dev` |
| The three `DATABASE_TEST_*` strings | `step-07-dev` |

**The three test strings, all on `step-07-dev`.** The matrix and the query check seed test companies, so all three point at the dev branch, never at `step-07`:

| Variable | Role | Purpose |
| --- | --- | --- |
| `DATABASE_TEST_OWNER_URL` | `neondb_owner` | seeds the test companies, runs the privileged catalog checks |
| `DATABASE_TEST_CONNECTOR_URL` | `app_connector` | the restricted role the Worker uses |
| `DATABASE_TEST_BYPASS_URL` | a `BYPASSRLS` role | runs the queries with row-level security switched off |

For the third one the owner string can be reused, because Neon's `neondb_owner` carries `BYPASSRLS`. Confirm it first in the SQL editor:

```sql
select rolname, rolbypassrls from pg_roles where rolname = current_user;
```

It returned `true` for me, so the owner string serves as the bypass string. `app_connector` must never be used for it — that is the whole point of the third connection.

**Two gotchas from step 6 that still apply:** run `npm install` first if `node --import tsx` fails with `ERR_MODULE_NOT_FOUND` (tsx lives in `devDependencies`), and run everything from inside the `step-07-multi-tenancy` folder.

### The enterprise (dedicated) database — optional

The suite works without one, but the enterprise tier is the point of this step, so this is how to stand one up. A dedicated tenant database is either a second database on the `step-07` branch or its own branch (`step-07-tenant-b`, parent `step-07`); both work, because the router only ever sees a connection string.

1. **Create it**, in the Neon console or SQL editor: `create database acme_tenants;` on the chosen branch (or create the branch).
2. **Migrate it together with everything else.** The tenant migration script applies the same numbered files to the shared database first and then each enterprise database:

   ```powershell
   $env:DATABASE_URL='<shared owner string, step-07-dev>'
   $env:TENANT_DATABASE_URLS='HYPERDRIVE_TENANT_B=<enterprise owner string>'
   npm run db:migrate:tenants            # applies 0001-0010 to both
   npm run db:migrate:tenants -- --list  # print the targets, connect to nothing
   Remove-Item Env:DATABASE_URL, Env:TENANT_DATABASE_URLS
   ```

   The `BINDING` name must match the `database_binding` you will put in the `tenants` row, and the binding name must never be plain `HYPERDRIVE` (that is the shared config).
3. **Give its connector a password.** Migration `0008` runs on the new database too and creates `app_connector`; set its password with the `ALTER ROLE` above, on the branch that database lives on (passwords are branch-scoped).
4. **Create its Hyperdrive config** from that database's direct connector string, and paste the binding and id into the `hyperdrive` array in `wrangler.jsonc`. **The shared `HYPERDRIVE` entry must keep the id of the Hyperdrive you created for the `step-07` branch in the "How to run it" step — never replace it with the enterprise id.** The enterprise database gets its own entry, named after the binding you will put in the `tenants` row:

   ```powershell
   npx wrangler hyperdrive create learn-mcp-step-07-tenant-b --connection-string='<enterprise direct connector string>'
   ```

   ```jsonc
   "hyperdrive": [
     { "binding": "HYPERDRIVE", "id": "<shared, created for the step-07 branch — DO NOT reuse the tenant-b id>" },
     { "binding": "HYPERDRIVE_TENANT_B", "id": "<from the command above — enterprise, acme_tenants>" }
   ]
   ```

   > ⚠️ **The mistake that produces "settings could not be reached":** if the shared `HYPERDRIVE` id points at the enterprise Hyperdrive (`learn-mcp-step-07-tenant-b`, database `acme_tenants`), every tool call — including `list_orders` — reads the enterprise database instead of the shared one. `list_orders` then returns empty (no orders there), and the settings tools fail with `42P01` because `sales.company_settings` exists only where migration `0010` ran. The worker is not broken and no redeploy of code fixes it: correct the id in `wrangler.jsonc`, apply the migrations to **the database the id points at**, and deploy. Check which database a config reaches before pasting its id:

   ```bash
   npx wrangler hyperdrive get <id>   # prints name, host and database
   ```

5. **Mark the company in D1.** The `tenants` row is what routes it:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-multi-tenancy --remote --command "insert into tenants (org_id, tier, database_binding) values ('<company-id>', 'enterprise', 'HYPERDRIVE_TENANT_B')"
   ```

   If the binding is missing from `wrangler.jsonc`, that company's calls fail closed with `tenant_binding_missing` — deliberately, instead of falling back to the shared database.
6. **Seed it like any other company**, with `DATABASE_URL` set to the *enterprise* owner string, so the demo rows land in the company's own database:

   ```powershell
   $env:DATABASE_URL='<enterprise owner string>'
   npm run db:seed -- <company-id>
   Remove-Item Env:DATABASE_URL
   ```

The `tenants` rows (in D1) and `TENANT_DATABASE_URLS` (in `.dev.vars`) are two halves of the same list, and the migration script cannot read D1, so they are checked by hand: when you promote a company, do both in the same sitting.

## How to run it

These commands are for PowerShell, as in steps 5 and 6. Run them from the `step-07-multi-tenancy` folder. The order matters.

```powershell
cd step-07-multi-tenancy
npm install

# Local checks, no database needed
npm test                 # 115 tests in the Workers runtime
npm run typecheck        # wrangler types && tsc

# 1. Auth and tenancy database (D1): create it, paste its id into wrangler.jsonc,
#    then apply the four migrations (0001-0004)
npx wrangler d1 create learn-mcp-step-07-multi-tenancy
npx wrangler d1 migrations apply learn-mcp-step-07-multi-tenancy --remote

# 2. Cloudflare resources, then paste each printed id into wrangler.jsonc
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-07 --connection-string='<direct connector string, step-07 branch>'
#    ^ The shared HYPERDRIVE binding takes THIS id — the one for the step-07
#      branch, not the enterprise (tenant-b) config. Verify with:
#      npx wrangler hyperdrive get <id>   → "name" must be learn-mcp-step-07
#      and "database" must be the shared neondb on the step-07 branch.

# 3. Dev branch: migrate as the owner (DATABASE_URL comes from .dev.vars)
npm run db:migrate

# 4. Optional enterprise database: migrate shared + every tenant database
$env:DATABASE_URL='<shared owner string, step-07-dev>'
$env:TENANT_DATABASE_URLS='HYPERDRIVE_TENANT_B=<enterprise owner string>'
npm run db:migrate:tenants
Remove-Item Env:DATABASE_URL, Env:TENANT_DATABASE_URLS

# 5. Database-backed test suites, on the DEV branch only, never production
$env:DATABASE_TEST_OWNER_URL     = '<owner string, step-07-dev>'
$env:DATABASE_TEST_CONNECTOR_URL = '<connector string, step-07-dev>'
$env:DATABASE_TEST_BYPASS_URL    = '<owner string with BYPASSRLS, step-07-dev>'
npm run test:role        # app_connector has no BYPASSRLS and cannot escalate
npm run test:matrix      # one company against every table and every tool
npm run test:queries     # every business query with RLS bypassed
Remove-Item Env:DATABASE_TEST_OWNER_URL, Env:DATABASE_TEST_CONNECTOR_URL, Env:DATABASE_TEST_BYPASS_URL

# 6. Production: migrate with the production owner string in the shell.
#    Run this against EVERY database the Worker reads: the shared step-07
#    branch, and each enterprise database (acme_tenants, ...). A database that
#    missed this step is the one whose company's settings tools fail with
#    "could not be reached" while its other tools work.
$env:DATABASE_URL = '<owner string, step-07 branch>'
npm run db:migrate
Remove-Item Env:DATABASE_URL

# 6b. Optional: the same, for each enterprise database
$env:DATABASE_URL = '<enterprise owner string, e.g. acme_tenants>'
npm run db:migrate
Remove-Item Env:DATABASE_URL

# 7. My company id, from D1 (the seed needs it)
npx wrangler d1 execute learn-mcp-step-07-multi-tenancy --remote --command "select id, name from organization"

# 8. Production: copy the demo company into MY company, same branch as step 6
$env:DATABASE_URL = '<owner string, step-07 branch>'
npm run db:seed -- <my-company-id>
Remove-Item Env:DATABASE_URL

# 9. Secrets, then deploy
npx wrangler secret put BETTER_AUTH_SECRET
# Optional, if you link an identity provider (see the SSO section):
# npx wrangler secret put SSO_TRUSTED_ORIGINS   # e.g. https://login.acme.com
npm run deploy

# 10. After sign-up, mark any enterprise company (see the enterprise section above)
npx wrangler d1 execute learn-mcp-step-07-multi-tenancy --remote --command "insert into tenants (org_id, tier, database_binding) values ('<company-id>', 'enterprise', 'HYPERDRIVE_TENANT_B')"
```

The order matters. The D1 migrations must run before the first sign-up (the tenants catalog and the SSO table live there). The Hyperdrive config needs a working connector password, because Cloudflare checks the connection when it is created. **Check each `npx wrangler hyperdrive get <id>` before pasting its id into `wrangler.jsonc`: the shared `HYPERDRIVE` id must print `name: learn-mcp-step-07` and the shared database — not `learn-mcp-step-07-tenant-b` / `acme_tenants`, which belongs to the enterprise binding.** The seed runs after you know your company's id, and must target **the same branch Hyperdrive reads**, or row-level security will honestly show your tools nothing.

## Tests

`npm test` runs **115 tests in 13 files** in the Workers runtime, with no database:

- **Auth and pages** (4): the 401 challenge, discovery metadata, CORS, and the sign-in/consent pages.
- **Server and notes tools** (15): the four notes tools (titles, tags, bodies, the `confirm: true` guard), the note resources and the `summarize_notes` prompt, and statelessness — twenty concurrent creates all kept and readable.
- **Sales and order tools** (30): `sales-tools` (8), `order-tools` (12) and `create-order` (10) — input rules, money in cents, annotations, the no-database path, and the pure query helpers.
- **Company tools** (9, `test/company-tools.test.ts`): `list_my_companies` marking the current company and saying "reconnect to switch", a member refused on every admin action, the KV settings cache hit, the fail-closed read with no database, an empty update refused before touching the database, invite → pending invitation row → remove → 403 on the removed person's next call, the last-owner and unknown-address guards, and the annotations on all five tools.
- **SSO** (11, `test/sso.test.ts`): the company sign-in box, an unknown company's slug starting nothing, `/sso-link` refusing signed-out and non-admin visitors, an admin seeing only their own companies, a provider row bound to the right `organizationId`, a refused cross-company link, the plugin's own session and role check, and `primaryOrganizationId` preferring the SSO company then falling back.
- **Tenant basics** (4, `test/tenant.test.ts`): per-user note isolation, and `list_company_members` being admin-only.
- **Tenant context** (12, `test/tenant-context.test.ts`): membership and role re-read on every request, no tool accepting a company or user ID as input, and the tenant helpers (`tenantKey`, the envelope).
- **Tenant router** (9, `test/tenant-router.test.ts`): shared and dedicated routing, the missing-binding fail-closed branch, and tools learning nothing about the tier they are on.
- **Cross-tenant suite** (15, `test/tenancy-cross-tenant.test.ts`): membership decides the company, access after removal, KV key isolation, router isolation with no silent fallback, and guessed order IDs. Every attempt to reach company B from company A fails, as recorded in `TENANCY.md`.
- **Query scope** (4): every business query text contains `org_id = $1`.
- **Safe logging** (2): database errors keep the code, constraint and table, and drop the message and detail.

Three checks need a real database and fail, rather than skip, when their connection strings are missing: `npm run test:role` (4), `npm run test:matrix` (11) and `npm run test:queries` (15), all against `step-07-dev` as described in the Neon section. The Postgres row-level security proof lives there, not in the Worker suite.

The plant harness from step 6 (`npm run plant`) is carried over unchanged: its anchors in `src/db.ts` and `src/order-tools.ts` still match, so the three planted bugs can be tried again if needed.

## What I verified, and what I have not

**Verified locally.** `npm test` passes all 115 tests across 13 files, and `npm run typecheck` exits clean. Along the way I fixed two problems in the SSO test file, and both were in the test harness rather than the server. The first was the session cookie: Better Auth signs it, so the test had to build `${token}.${signature}` with `makeSignature`, and because the test server runs at an https URL the cookie's name is `__Secure-better-auth.session_token`. The second was shared test data: one test's provider row leaked into the next, so each test now uses its own provider ID.

**Verified on Neon.** <Fill in after you run the dev-branch checks, for example: "migrations 0001-0010 applied to step-07-dev and to step-07; test:role, test:matrix and test:queries passed on step-07-dev; the matrix showed company B's rows never visible to company A.">

**Verified in Claude and ChatGPT.** <Fill in after the prompt tests, for example: "Alice, Bob and Carol behaved as in the prompts below, and the cross-company requests were refused in both clients.">

**Not yet verified.** <List anything you did not test, for example: the SSO sign-in flow against a real identity provider (the tests use discovery off and no network), the enterprise database if you did not create one, or the deployed Worker's Hyperdrive binding.>

## Client support

| Client | Registration | Notes |
| --- | --- | --- |
| claude.ai | CIMD | Connector URL is this step's `/mcp` URL |
| ChatGPT | CIMD | Needs developer mode or the Connectors option enabled |

## Prompts to try
```text
Please demonstrate my company's multi-tenant MCP access:

1. Identify my company and my current active organization.
2. Retrieve my five most recent orders.
3. Retrieve my company settings.
4. Try to change the currency to EUR.
```

***OR***

Use the same prompts in Claude and ChatGPT, as two users in different companies. Ask each client to name the tools it used.

**As Alice (member of company A, shared tier):**
1. "Use list_orders to show my five most recent orders." Alice sees company A's orders only.
2. "Use get_company_settings to read this company's settings." This works, because any member may read.
3. "Use update_company_settings to set currency to EUR." This is refused with 403, because only owners and admins may change settings.
4. "Ask for order ORD-<an order ID from company B> by ID." This is refused with the same "not found" text a missing order gets, so nothing leaks.
5. "Use list_my_companies." Alice sees company A only.

**As Bob (owner of company B, enterprise tier):**
1. "Use list_orders to show my five most recent orders." Bob sees company B's orders only, from B's dedicated database.
2. "Use update_company_settings to set currency to EUR." This works, because Bob is an owner.
3. "Use list_my_companies." Bob sees company B only.

**As Carol (member of both A and B):**
1. Connect and pick company A, then ask "Use list_orders." Carol sees A's orders.
2. Reconnect and pick company B, then ask "Use list_orders." Carol sees B's orders. A company picker must not loop back to A, because each connection speaks for one company for its whole life.

**Cross-company check, in both clients:** Alice asks for company B's order by ID, and Bob asks for company A's order by ID. Both are refused with the same text as a missing order.

## Screenshots

- `claude.png`: Identifying current active organization and role, retrieving orders and company settings, settings update.
- `chatgpt.png`: the same sequence in ChatGPT.

## Confirming which database each company's queries reached

- **In Cloudflare.** `npx wrangler hyperdrive info learn-mcp-step-07` shows the branch and host the shared config points at, and `npx wrangler hyperdrive info learn-mcp-step-07-tenant-b` shows the enterprise one. The binding names must match the `tenants` rows in D1.
- **In Neon.** While using the prompts, run on each branch in the SQL editor:

  ```sql
  select current_database(), usename, application_name, state
    from pg_stat_activity where usename = 'app_connector';
  select org_id, count(*) from sales.orders group by org_id;
  ```

  The second query is the useful one: company B's `org_id` appears only in its own database, and company A's only in the shared one. A company's rows exist in exactly one place — if they appear in both, something is wrong with the tier assignment.
- **In logs.** `npx wrangler tail learn-mcp-step-07` while you prompt. `mcp_claims` and `mcp_refused` show which claims arrived and why a call was refused — claim names and booleans only, never token values or company data.

## Open items

- **Enterprise database.** `HYPERDRIVE_TENANT_B` is optional. Skip it if you have no dedicated tenant; the suite still passes without it.
- **`TENANT_DATABASE_URLS` and the `tenants` rows are checked by hand.** The migration script cannot read D1, so promoting a company means updating both, in the same sitting.
- **A real identity provider.** The SSO tests run with discovery switched off and no network, so the flow against Okta, Entra ID or Keycloak has not been exercised end to end. So has the `SSO_TRUSTED_ORIGINS` secret in production, if no provider is linked.
- **Invitations send no email.** The link is handed over by hand; acceptance needs a signed-in, verified address that matches. Written up in the step's README checklist and in `TENANCY.md`.
- **Rate limits.** Nothing limits how often `create_order` runs for one company. Planned for a later step.
- **Down migrations.** None in either runner. A bad migration must be fixed with a new numbered file.
- **Test database.** `npm test` runs against the local Workers runtime, not Neon. The Postgres row-level security proof is in `db/tests/matrix.test.ts` and runs separately.
- **Hardcoded workers.dev hostname.** `wrangler.jsonc` names `fatimafs.workers.dev`. If your Cloudflare subdomain is different, change `BETTER_AUTH_URL` and `MCP_RESOURCE` to the URL `npm run deploy` prints, or every MCP connection fails.
- **The `zod-init.ts` workaround** from step 4 is still needed.

---

Tagged `step-07-done` and pushed to my fork. Submitted through the form with my fork URL and this step's live `/mcp` URL.
