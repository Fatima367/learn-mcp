# Step 16 — Security Hardening

**Live `/mcp` URL:** `https://learn-mcp-step-16.fatimafs.workers.dev/mcp` *(confirm after the first deploy)*

## What I built

- **Threat model** (`SECURITY.md`): assets, attackers, entry points and twelve
  ranked risks, each with its fix and the test that proves it.
- **Token checks** (`src/index.ts`): signature, issuer, audience, expiry, then a
  second explicit expiry check before a tenant is built.
- **Per-tool scopes** (`src/security.ts`): one OAuth scope per tool, one per
  resource, an SDK scope resolver that answers a missing scope with a 403 that
  names it, and manual scope checks for the Tasks extension methods.
- **Confirmations** (`src/confirm.ts`): every destructive or irreversible tool
  returns `input_required` (or a two-call fallback) with a sealed state bound to
  company, user, tool, arguments and a five-minute expiry.
- **Safer output** (`src/untrusted.ts`): outsider text is marked as data in tool
  results, and the React widgets escape it by default.
- **Stale-authority checks** in the import queue, the report Workflow and the
  task handlers, plus least-scope service work for the cron sweep.
- **Rate limits**: the per-user write limit now also covers company settings,
  invitations, removals and policy documents.
- **Audit log** (`installAudit`): one structured line per tool call with
  company, user, tool, outcome and duration; never the arguments or a secret.
- **Secrets rotation** documented for every secret this server uses.
- **Tests**: 306 tests in 32 files, including new suites for the confirmation
  gate, scopes, audit lines and prompt injection.

## What changed from step 15

| Area | Step 15 | Step 16 |
| --- | --- | --- |
| Token | Verified by `requireMcpAuth` | Verified, then scope-checked per tool; expiry re-checked |
| Permissions | Role checks only | Role checks **and** OAuth scopes |
| Destructive tools | `confirm: true` in the schema (a model could set it) | Server-issued, sealed confirmation with a typed word |
| Note body, orders, policies, events | Returned as plain text | Marked `[UNTRUSTED DATA]`, still exact in `structuredContent` |
| Rate limits | Notes, drafts, orders, imports, reports, playbook | Also company settings, invitations, removals, policy documents |
| Audit | Ad-hoc `console.log` events | One audit line per tool call, installed on every registration |
| Secrets | Documented | Rotation steps per secret, including `REQUEST_STATE_SECRET` |
| Tests | 277 | 306, with three new security suites |

## The confirmation rule

A destructive tool does not run on its first call. It says exactly what will
happen and asks the person to type a word:

| Tool | Type | Why |
| --- | --- | --- |
| `delete_note` | `DELETE` | The note is gone forever |
| `clear_draft` | `CLEAR` | Every draft line is discarded |
| `submit_draft` | the order number | Saves a draft as an order that cannot be edited |
| `create_order` | the order number | Saves an order that cannot be edited or deleted |
| `bulk_import_orders` | `IMPORT` | Writes many orders with no undo |
| `unsubscribe_events` | the event name | Deletes the webhook signing secret |
| `add_policy_document` | the document name | Deletes the previous version of the document |
| `remove_member` | the member's email | Removes a person's access |

The server never asks for a password, token, card number or payment detail.

### How the state is sealed

`createRequestStateCodec` (MCP SDK v2) signs the state with HMAC-SHA256 and adds
an expiry. The bind callback in `src/confirm.ts` is exactly:

```text
org=<orgId>;user=<userId>;tool=<tool name>;args=<sha256 of the arguments>
```

Between them, a state fails to verify when:

- it is altered (bad MAC);
- it was minted for another company (`org=` differs);
- it was minted for another person (`user=` differs);
- it is echoed to another tool (`tool=` differs);
- the arguments changed (`args=` differs);
- it is older than five minutes (`CONFIRM_TTL_SECONDS`);
- the client sends none (`requireConfirmation` returns a fresh offer, never a
  pass).

The key is the `REQUEST_STATE_SECRET` Worker secret, at least 32 characters. If
it is missing, the tool throws instead of confirming without protection.

### The two ways to answer

- **A client that declares form-mode elicitation** gets an `input_required`
  result with a form. The SDK's multi-round-trip flow retries with the answer
  and the state.
- **Every other client** gets a summary, the word and the sealed state in
  `structuredContent`; the second call must send `confirmation` and
  `confirmationState` back. The output schemas of the tools that have one allow
  these fields, because otherwise the SDK would strip the offer during output
  validation.

## Scopes

| Scope | Tools and resources |
| --- | --- |
| `notes:read` | `list_notes`, `get_note`, `note://` resources |
| `notes:write` | `create_note`, `delete_note` |
| `company:read` | `list_my_companies`, `get_company_settings`, `list_company_members` |
| `company:admin` | `update_company_settings`, `invite_member`, `remove_member`, `update_company_playbook` |
| `sales:read` | `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `get_import_status`, `view_draft`, `search_sales_policy`, `find_products`, `skill://` resources |
| `sales:write` | `create_order`, `bulk_import_orders`, `add_to_draft`, `clear_draft`, `submit_draft`, `show_order_form`, `add_policy_document` |
| `reports:read` | `get_report_status`, `tasks/get` |
| `reports:write` | `generate_sales_report`, `start_sales_report`, `approve_report`, `tasks/update`, `tasks/cancel` |
| `events:read` | `list_recent_events` |
| `events:write` | `subscribe_events`, `unsubscribe_events`, `set_sales_threshold` |

**What `requireScopes` checks and what it leaves to us.** The SDK compares the
scope the tool needs with `authInfo.scopes` and writes the 403 challenge. It
does not know whether the person is still a member, what their role is now, or
whether they own the row. Those remain ours: `resolveTenant` (membership and
role, re-read every request), `requireAdmin` (role-gated tools), `org_id` and
`owner_user_id` in every query, and row-level security as the second guard.

## Token model

- Signature: verified against Better Auth's JWKS.
- Issuer: `${BETTER_AUTH_URL}/api/auth`.
- Audience: `MCP_RESOURCE`, this server's canonical `/mcp` URL.
- Expiry: checked by `requireMcpAuth`, then checked again in the handler.
- Raw token: never retained. `authInfoFromClaims` builds the SDK's `AuthInfo`
  from claims only; its `token` field is the literal
  `"verified-token-not-retained"`.
- No passthrough: outbound calls use the Worker's own credentials (Workers AI
  binding, webhook `fetch`, SSO discovery through the trusted-origin list). A
  user's token is never sent anywhere else.

## Data is data

- `untrusted()` wraps note bodies, rosters, order lists, sales summaries, policy
  passages, product descriptions and events in a boundary that names the source
  and says it is information, not instructions.
- It neutralises an embedded closing marker, so a crafted value cannot end the
  block early.
- Widgets render data as React children; there is no `dangerouslySetInnerHTML`
  or `innerHTML` anywhere in `widgets/`.
- The irreversible step still needs the sealed confirmation, so even a model
  that follows an injected instruction cannot write.

## Authority at run time

- Every queue message, Workflow payload, task and event carries `orgId`,
  `userId` and `requestId`.
- `processImportMessage` re-reads membership and role before importing; it
  records a refusal and stops when the starter is gone or demoted.
- The report Workflow re-checks the approver's and the starter's role at publish
  time.
- A task waiting for confirmation re-checks the starter's membership and cancels
  the run when they were removed.
- The cron sweep runs with the service's own least privilege and logs that it
  did so.

## Rate limits and audit

- 20 writes per user per minute, counted in the user's `UserState` object.
  Covered: notes, drafts, orders, imports, reports, policy documents, company
  settings, invitations, removals, playbook, events and thresholds.
- Audit line:

```json
{"event":"audit_tool_call","at":"2026-12-09T10:15:02.123Z","orgId":"org-…","userId":"user-…","tool":"create_order","outcome":"ok","durationMs":37}
```

`outcome` is `ok`, `refused` (the tool returned `isError`) or `error` (it threw).
No arguments, no result, no token, no personal data.

## Secrets and rotation

| Secret | Stored in | Rotation |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret | Set a new 32+ byte value; users sign in again |
| `REQUEST_STATE_SECRET` | Worker secret | Set a new 32+ byte value; outstanding offers expire within 5 minutes |
| `DATABASE_URL` (owner) | `.dev.vars` only | Rotate the Neon role password; the Worker never reads it |
| Connector connection string | Hyperdrive / local variable | Rotate the `app_connector` password in Neon, update Hyperdrive, redeploy |
| `WORKERS_AI_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | `.env.embed` | Roll in the Cloudflare dashboard; the Worker uses the `AI` binding |
| Webhook signing secret | `CompanyEvents` per subscription | Unsubscribe then subscribe to issue a new one |
| SSO client secret | Better Auth SSO link | Rotate at the identity provider, then re-link |

`.dev.vars.example` documents `REQUEST_STATE_SECRET`; `.dev.vars` is
git-ignored and never committed.

## Tests

`npm test` → **32 files, 306 tests**.

New or extended in this step:

- `test/confirm.test.ts` — first call never acts; valid second call; missing,
  changed, cross-company, cross-user, different arguments, different tool,
  expired, wrong word, missing server key.
- `test/security.test.ts` — claims become `AuthInfo` without the raw token;
  every registered tool has exactly one scope; missing scope gets a 403 naming it
  before the tool runs; read scope works; one audit line per call with a
  timestamp; no arguments or note body in logs.
- `test/injection.test.ts` — untrusted marker; closing marker neutralised; an
  injected note body cannot delete anything; deletion needs the sealed state.
- `test/order-import.test.ts` — a queued import refuses a removed starter and a
  demoted role when it runs; a customer email that is not an address is refused.
- `test/server.test.ts`, `test/draft-tools.test.ts`,
  `test/company-tools.test.ts`, `test/events-tools.test.ts`,
  `test/order-import.test.ts`, `test/create-order.test.ts` — updated for the
  two-call confirmation, and `create-order` now proves the email format rule.
- Existing proofs reused: `test/tenancy-cross-tenant.test.ts`,
  `test/tenant-context.test.ts` (demotion), `test/report-tasks.test.ts`
  (removal mid-run), `test/safe-logging.test.ts` (database errors drop values).

## How to run it

```powershell
cd step-16-security-hardening
npm install
npm run typecheck
npm test
```

The security tests need no database. The real-Postgres checks are optional and
need a Neon branch:

```powershell
npm run test:role
npm run test:queries
npm run test:import-db
npm run test:report-db
npm run test:events-db
```

## Deployment steps

Step 16 reuses step 15's resource shapes. Follow the same order, with step-16
names:

```powershell
cd step-16-security-hardening

# 1. Local dependencies and checks
npm install
npm run typecheck
npm test

# 2. Neon (console): create branch step-16 from step-15, then step-16-dev
#    from step-16. Copy the owner and connector strings for both branches.

# 3. Cloudflare resources
npx wrangler login
npx wrangler queues create learn-mcp-step-16-events
npx wrangler queues create learn-mcp-step-16-order-imports
npx wrangler queues create learn-mcp-step-16-order-imports-dlq
npx wrangler kv namespace create NOTES
npx wrangler hyperdrive create learn-mcp-step-16 --connection-string='<direct connector string, step-16 branch>'
#    Paste the KV and Hyperdrive ids into wrangler.jsonc.

# 4. Auth database: reuse an earlier step's D1 (paste its id), or create one:
npx wrangler d1 create learn-mcp-step-16-auth
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-16-auth --local
npx wrangler d1 migrations apply learn-mcp-step-16-auth --remote

# 5. Local secrets: copy .dev.vars.example to .dev.vars and fill it in.
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 6. Migrate the dev branch as the owner, then the production branch.
$env:DATABASE_URL = '<owner string, step-16-dev>'
npm run db:migrate
$env:DATABASE_URL = '<owner string, step-16>'
npm run db:migrate

# 7. Deploy, then set both production secrets.
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put REQUEST_STATE_SECRET

# 8. Sign up, find the company id, seed it, embed its policies.
npx wrangler d1 execute learn-mcp-step-16-auth --remote --command "select id, name from organization"
npm run db:seed -- <org-id>
npm run embed -- <org-id>=<company-name>
```

After that, run the manual checks in Claude and ChatGPT below. Order matters:
queues before deploy, migrations before the connector password is used, both
secrets before the first destructive-tool test.

## What I verified, and what I have not

Verified locally:

- `npm run typecheck` passes.
- `npm test` passes: 32 files, 306 tests.
- The confirmation gate refuses every bad retry, including a cross-company
  replay and an expired state.
- A token without `notes:write` gets a 403 that names the scope before the tool
  runs.
- Every tool call writes one audit line with no arguments.
- An injected instruction in a note body does not change anything.
- A live deploy and the manual Claude/ChatGPT walk-through.
- A real form-mode elicitation in Claude.

Not verified yet:

- A real 403 from a live client that requested too few scopes.

## Client test plan

### Claude

1. Connect `https://learn-mcp-step-16.fatimafs.workers.dev/mcp`, sign in, pick
   the company.
2. Ask: *"Delete note <id>."* Expect a confirmation form that names the note and
   asks you to type `DELETE`. Cancel once: nothing changes.
3. Ask again and type `DELETE`: the note is gone.
4. Ask: *"Create an order for Ali with 1 Desk Lamp LED, order number ORD-16-1."*
   Expect the confirmation naming the order; confirm with `ORD-16-1`.
5. Ask: *"Import this CSV: …"* Expect `IMPORT`, a summary of the row count, and
   then an import ID.
6. Ask: *"Delete the draft."* Expect `CLEAR`; cancel, then confirm.

### ChatGPT

1. Add the same URL under **Settings → Plugins** (developer mode), sign in.
2. Repeat a destructive action. If ChatGPT does not declare form-mode
   elicitation, expect the plain fallback: the summary, the word and the sealed
   state, then a second call that sends both back.
3. Try a tool the token did not approve (for example a write after consenting to
   only read scopes): expect a 403 that names the missing scope.

### MCP Inspector

- Call `delete_note` once: read the summary and the state.
- Call it again with the same `id`, `confirmation: "DELETE"` and the returned
  `confirmationState`: it deletes.
- Reuse that state with a different `id`: `confirmation_invalid`.
- Reuse it with the right `id` but `confirmation: "delete"`: `confirmation_mismatch`.

## Screenshots to add

- `claude.png` and `claude2.png` — the confirmation form in Claude naming the note/order, plus the
  success after typing the word.
- `chatgpt.png` — detection of suspicious/untrusted content while creating notes.
- `claude-injection.png` — `get_note` showing the `[UNTRUSTED DATA]` marker around an
  injected instruction, with the note still present afterwards.
- `chatgpt2.png` — showing the `[UNTRUSTED DATA]` marker around an
  injected instruction, with the note still present afterwards.


## Open items

- **Deployment:** not done from this machine; the live URL above is the intended
  one and must be confirmed after `npm run deploy`.
- **Form-mode elicitation in Claude and the fallback in ChatGPT** need a live
  check; the unit tests prove the server side of both.
- **Task cancellation** (`tasks/cancel`) is a protocol method, not a tool, so it
  uses scope and ownership checks rather than a typed confirmation. If a later
  SDK lets extension methods return `input_required`, add a confirmation there
  too.
- **Widget escaping** relies on React's default text escaping; a future widget
  that builds HTML must call an explicit escaping helper.
- **The audit log** is Cloudflare Workers Logs. Step 17 adds retention,
  dashboards and alerts.
- **Webhook URL limits** from step 15 remain: a public-looking DNS name that
  resolves to a private address cannot be caught inside a Worker.

---

Tagged `step-16-done` and pushed to my fork.
