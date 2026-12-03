**Live server:** `https://learn-mcp-step-04.fatimafs.workers.dev/mcp`


# Step 04 — Auth with Better Auth, D1 and companies

---

## What I built

Step 3 was an open notes server: anyone with the URL could read and write every note. Step 4 puts a real sign-in in front of it.

The server is now its own OAuth authorization server. When Claude or ChatGPT adds the connector, it discovers the endpoints, registers itself, sends the user to a sign-in page, asks for consent, and gets an access token. Every request to `/mcp` carries that token, and the server checks it before any tool runs.

Every user also belongs to a company, with a role. For now each user gets one personal company at sign-up. Notes are stored per user, so two people on the same server never see each other's notes.

## How it works

**The sign-in flow**

1. A client calls `/mcp` with no token and gets `401` plus a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource`.
2. The client reads the metadata, then the authorization-server metadata, and finds the authorize and token endpoints.
3. It identifies itself with a Client ID Metadata Document (a URL to its own JSON description) instead of registering dynamically.
4. The user lands on `/sign-in`, creates an account or signs in, then sees `/consent` and approves.
5. The client exchanges the code for an access token bound to this server's URL, and calls `/mcp` again.

**What the server checks on every request**

- Signature, issuer, audience and expiry of the token, before anything else runs.
- The audience must be exactly this server's `/mcp` URL, so a token minted for a different service is refused even though its signature is valid.
- The company comes from the token's `orgId` claim. It is set when the token is issued, from the user's oldest membership (their personal company, for a new user), so the caller does not pick it. No tool takes a company or user ID as an argument; the only `userId` in the code is in an output schema, so a caller cannot name someone else's data.
- The role is **not** trusted from the token. It is re-read from the `member` table on every request, so removing or demoting someone takes effect on their next call.

**Storage**

- D1 (`DB`) holds auth data only: users, sessions, OAuth clients, tokens, organizations and members.
- KV (`NOTES`) holds notes, one key per note: `org:<orgId>:user:<userId>:note:<noteId>`. Listing uses that prefix, so it can only ever return the caller's own notes.
- Nothing is kept in the Worker's memory between requests.

**Tools**

`list_notes`, `get_note`, `create_note`, `delete_note` all work inside the caller's own note prefix. `list_company_members` is new and only works for owners and admins; a member gets a 403-style error.

## Choices I made, and why

**Better Auth as the authorization server.** The book's stack uses one authorization server rather than running Cloudflare's OAuth provider beside it. Better Auth also gives me the organization plugin for companies and roles, and an SSO plugin for later.

**D1 for auth, not KV or Neon.** Auth data is relational (users, sessions, clients, memberships) and must be strongly consistent. D1 is SQLite, cheap, and already the stack's choice for auth.

**Client ID Metadata Documents, not Dynamic Client Registration.** The 2026-07-28 spec prefers CIMD, and both Claude and ChatGPT support it. DCR stays off because unauthenticated dynamic registration lets anyone create a client. Better Auth turns DCR off by default, and I left it that way.

**Email and password for now.** No third-party keys to manage, and it keeps the step about OAuth rather than about Google or GitHub setup. SSO comes later.

**Owner, admin and member.** The person who creates a company becomes its owner, so every company always has someone who cannot be removed from it. A user gets one personal company at sign-up and cannot create more; letting anyone mint companies invites abuse.

**Notes stay in KV.** Notes are small, read-mostly and already work in KV. Business data moves to Neon in step 5, but the notes example stays where it is.

**A `zod-init.ts` workaround.** The Worker would not start with `ZodLazy is not a constructor`. The cause was bundling: zod marks its files side-effect free, so the bundler dropped the initialisation that defines zod's internal classes, and the MCP SDK calls zod while the bundle is still loading. Importing one zod schema first forces that initialisation. The file explains this, and it should be removed once zod or the SDK fixes it.

**CORS on `/mcp` only, with `*`.** Claude and ChatGPT call the server from their own back end, but browser-based hosts need CORS. A wildcard is safe here because `/mcp` authenticates with a bearer token and never with cookies, so no other site can borrow a caller's credentials. Credentials are explicitly not allowed.

## Security review

I reviewed the setup for token validation, redirect URIs, secret handling and CORS, and fixed what I found:

- **Open redirect on `/sign-in`** — `?redirect=` is now limited to same-origin paths, so `/sign-in?redirect=https://evil.example` cannot bounce a user off-site after sign-in.
- **Consent page could be framed** — added `X-Frame-Options: DENY` and `frame-ancestors 'none'`, because a framed consent button is a clickjacking attack on "Allow".
- **Consent code could leak** — added `Referrer-Policy: no-referrer`, since the consent URL carries a `consent_code`.
- **Auth pages were cacheable** — added `Cache-Control: no-store`.
- **No CSP or MIME protection** on pages that take credentials — added both.
- **CIMD allowlist was too loose** — it now also rejects URLs with credentials, odd ports or fragments, and the same check is used to accept a client_id and to fetch it, so the two cannot drift apart.
- **Issuer was implicit** — pinned to `BETTER_AUTH_URL` instead of relying on a default.
- **Weak secret failed obscurely** — `createAuth` now refuses a secret under 32 characters.
- **Note IDs were unrestricted** — now limited to `[A-Za-z0-9_-]`, since they are appended to KV keys.

Still open, and why: no scope-level permissions yet (adding `notes:read`/`notes:write` forces every client to re-consent, so it should be done deliberately); no rate limiting (step 11 and step 16); no audit log (step 16); anyone can self-register at `/sign-in`, which is fine for a bootcamp but wrong for a real client.

## How to run it

```powershell
cd step-04-auth
npm install

# 1. Create the auth database and paste its id into wrangler.jsonc
npx wrangler d1 create learn-mcp-step-04-auth

# 2. Set BETTER_AUTH_URL and MCP_RESOURCE in wrangler.jsonc to your deployed URL.
#    .dev.vars overrides both with http://localhost:8787 for local dev.

# 3. Generate and apply the schema (regenerate only if the config changes)
npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local    # local dev
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote   # production

# 4. Local secret (copy .dev.vars.example to .dev.vars and paste a random value)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

npm run dev
npm test
npm run typecheck

# 5. Deploy, then set the production secret
npx wrangler deploy
npx wrangler secret put BETTER_AUTH_SECRET
```

`auth.cli.ts` exists only so the Better Auth CLI can read the schema: it builds the same config against an empty in-memory SQLite database. The Worker never imports it.

## What the tests cover

`npm test` runs 23 tests in the Workers runtime against a real D1 with the migration applied:

- **Auth wiring** — `/mcp` without a token returns 401 with a `WWW-Authenticate` challenge and the CORS headers a browser needs; the discovery metadata names this server; the preflight works; the auth pages cannot be framed.
- **Tools** — creating, reading, listing and deleting notes; validation errors; 20 concurrent creates are all kept.
- **Tenant isolation** — a note is stored under `org:<orgId>:user:<userId>:note:<id>`; one user cannot read or delete another user's note and gets the same "not found" answer as for a note that does not exist; a member calling `list_company_members` gets a 403-style error.

Tests call the MCP handler with a tenant the test controls, which is exactly what the Worker does after it has verified the token. That keeps the isolation tests about the rule rather than about minting an OAuth token.

## What I verified, and what I have not

Verified locally: typecheck passes, all 23 tests pass, the Worker bundles and starts, the migration applies to a local D1.

Verified on the deployed Worker: the D1 migration is applied to the remote database, `/.well-known/oauth-protected-resource` and the authorization-server metadata both return `200`, and the `/.well-known/oauth-authorization-server/api/auth` path Claude uses resolves. The 401 challenge points at this Worker's own metadata URL.

**Verified:** sign-in works in claude.ai and ChatGPT. Both clients complete the sign-in and consent steps and connect to `/mcp`.

The personal company is created on first sign-up, that `list_notes`, `create_note` and `get_note` work from each client.

`list_company_members` is working.

## Client support

| Client | Registration | Notes |
| --- | --- | --- |
| claude.ai | CIMD | Connector URL is this step's `/mcp` URL |
| Claude Desktop | CIMD | Same URL, same flow |
| ChatGPT | CIMD | Needs developer mode / Connectors enabled |

DCR is off. A client that supports only DCR will not be able to register. The CIMD allowlist currently permits `chatgpt.com` and `claude.ai`; if a client's metadata document lives on another host, its connection will be refused until that host is added in `src/auth.ts`.

## Screenshots

- `claude.png` — signed in, `list_company_members` working
- `chatgpt.png` — the same in ChatGPT
- `access_permission.png` — consent approval screen
- `claude-config` — connector successfully added and authenticated/signed-in

---
