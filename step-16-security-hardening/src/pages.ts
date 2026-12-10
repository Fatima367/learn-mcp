// src/pages.ts
//
// The pages in the sign-in flow: sign-in, consent, and the invitation page
// (the only page here that changes data). The OAuth pages call Better Auth's
// JSON API from the browser, so no server-side session state is needed; the
// invitation page uses the browser's session cookie, because accepting an
// invitation is only allowed for the signed-in person it was sent to.
//
// How the flow resumes: when Better Auth sends a user to /sign-in or /consent,
// it puts the signed authorization request in the query string (client_id,
// redirect_uri, scope, sig, exp, ...). The page must send that query back as
// `oauth_query` on the next POST. Better Auth verifies the signature and then
// answers `{ redirect: true, url }`, which the page follows. Without this, the
// flow stops after sign-in and the user is left on a dead page.
//
// These pages are part of the sign-in path, so they carry headers that stop
// them being abused: no framing (clickjacking on the consent button), no
// referrer leaks (the URL can contain a signed consent query), and no caching
// of a page that belongs to one person's sign-in.

import { orgAdapterFor, type Auth } from "./org-adapter";

const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  // No framing at all: a consent page inside someone else's iframe is a
  // clickjacking attack on "Allow".
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
    "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; " +
    "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  // The consent URL carries a signed authorization request; never send it to
  // another site.
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const STYLES = `
:root{--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--bg:#f4f6f9;--brand:#111827;--err:#b42318}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  background:radial-gradient(1200px 600px at 50% -10%,#e8eefb 0%,var(--bg) 55%);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  color:var(--ink);padding:24px}
.card{width:100%;max-width:400px;background:#fff;border:1px solid var(--line);
  border-radius:16px;padding:32px 28px;box-shadow:0 10px 30px rgba(15,23,42,.08)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:24px}
.mark{width:34px;height:34px;border-radius:9px;background:var(--brand);color:#fff;
  display:grid;place-items:center;font-weight:700;font-size:17px}
.brand b{font-size:15px;letter-spacing:.2px}
h1{font-size:22px;line-height:1.25;margin:0 0 6px}
p.sub{margin:0 0 22px;color:var(--muted);font-size:14px;line-height:1.5}
.tabs{display:flex;gap:4px;background:#f1f5f9;border-radius:10px;padding:4px;margin-bottom:20px}
.tabs button{flex:1;border:0;background:transparent;padding:9px 8px;border-radius:7px;
  font:inherit;font-size:14px;font-weight:600;color:var(--muted);cursor:pointer}
.tabs button.on{background:#fff;color:var(--ink);box-shadow:0 1px 3px rgba(15,23,42,.12)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;
  font:inherit;font-size:14px;background:#fff;color:var(--ink)}
input:focus{outline:none;border-color:#94a3b8;box-shadow:0 0 0 3px rgba(148,163,184,.25)}
.btn{width:100%;margin-top:20px;padding:12px;border:0;border-radius:9px;background:var(--brand);
  color:#fff;font:inherit;font-size:14px;font-weight:600;cursor:pointer}
.btn:hover{background:#1f2937}
.btn:disabled{opacity:.6;cursor:default}
.btn.secondary{background:#fff;color:var(--ink);border:1px solid var(--line);margin-top:10px}
.btn.secondary:hover{background:#f8fafc}
.err{min-height:20px;margin:12px 0 0;font-size:13px;color:var(--err)}
.foot{margin-top:22px;padding-top:16px;border-top:1px solid var(--line);
  font-size:12px;line-height:1.5;color:var(--muted)}
.done{text-align:center;padding:8px 0}
.done .mark{margin:0 auto 14px;width:44px;height:44px;font-size:20px}
`;

const page = (title: string, content: string, script: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Stockroom</title><style>${STYLES}</style></head>
<body><main class="card">
<div class="brand"><span class="mark">S</span><b>Stockroom</b></div>
${content}
</main><script>${script}</script></body></html>`,
    { headers: SECURITY_HEADERS },
  );

// Shared by both pages: read the signed authorization query and post it back.
const OAUTH_HELPER = `
var q = location.search.charAt(0) === "?" ? location.search.slice(1) : "";
var err = document.getElementById("err");
async function post(path, body) {
  var payload = body;
  // Only a page reached through /oauth2/authorize has a signed query. On a
  // direct visit there is none, and Better Auth treats it as a normal sign-in.
  if (q && new URLSearchParams(q).has("sig")) payload = Object.assign({}, body, { oauth_query: q });
  var r = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify(payload)
  });
  var data = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error(data.message || "Something went wrong. Please try again.");
  return data;
}
// Same, without oauth_query: the company sign-in carries the pending
// authorization in its callbackURL instead, because it leaves the page for
// the identity provider and comes back through /oauth2/authorize.
async function postPlain(path, body) {
  var r = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify(body)
  });
  var data = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error(data.message || "Something went wrong. Please try again.");
  return data;
}
`;

export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="sub">Use the email and password for your Stockroom account.</p>
<div id="auth">
  <div class="tabs" role="tablist">
    <button id="tab-in" class="on" type="button">Sign in</button>
    <button id="tab-up" type="button">Create account</button>
  </div>
  <form id="f">
    <label for="in-email">Email</label>
    <input id="in-email" name="email" type="email" autocomplete="email" required>
    <label for="in-password">Password</label>
    <input id="in-password" name="password" type="password" autocomplete="current-password" required>
    <button class="btn" type="submit">Sign in</button>
  </form>
  <form id="s" hidden>
    <label for="up-name">Name</label>
    <input id="up-name" name="name" autocomplete="name" required>
    <label for="up-email">Email</label>
    <input id="up-email" name="email" type="email" autocomplete="email" required>
    <label for="up-password">Password</label>
    <input id="up-password" name="password" type="password" minlength="8"
      autocomplete="new-password" required>
    <button class="btn" type="submit">Create account</button>
  </form>
</div>
<div id="sso" style="border-top:1px solid var(--line);margin-top:22px;padding-top:6px">
  <label for="in-company">Work account?</label>
  <input id="in-company" name="company" placeholder="your company's sign-in name"
    autocomplete="organization" style="margin-top:2px">
  <button class="btn secondary" id="sso-go" type="button">Continue with company sign-in</button>
  <p class="sub" style="font-size:12px;margin:8px 0 0">
    If your company linked its identity provider, its staff sign in with the
    accounts IT manages instead of a Stockroom password.</p>
</div>
<div id="done" class="done" hidden>
  <span class="mark">S</span>
  <h1>You are signed in</h1>
  <p class="sub">You can close this tab and return to Claude or ChatGPT.</p>
</div>
<p class="err" id="err"></p>
<p class="foot">Only sign in if you started this from an MCP client you trust.</p>`,
    `${OAUTH_HELPER}
var formIn = document.getElementById("f");
var formUp = document.getElementById("s");
var tabIn = document.getElementById("tab-in");
var tabUp = document.getElementById("tab-up");
function tab(up) {
  formIn.hidden = up;
  formUp.hidden = !up;
  tabIn.className = up ? "" : "on";
  tabUp.className = up ? "on" : "";
  err.textContent = "";
}
tabIn.onclick = function () { tab(false); };
tabUp.onclick = function () { tab(true); };
function finish(data) {
  if (data && data.url) { location.href = data.url; return; }
  // No OAuth request in flight (the page was opened directly).
  document.getElementById("auth").hidden = true;
  document.getElementById("done").hidden = false;
}
formIn.onsubmit = function (e) {
  e.preventDefault(); err.textContent = "";
  var d = new FormData(e.target);
  post("/api/auth/sign-in/email", { email: d.get("email"), password: d.get("password") })
    .then(finish).catch(function (x) { err.textContent = x.message; });
};
formUp.onsubmit = function (e) {
  e.preventDefault(); err.textContent = "";
  var d = new FormData(e.target);
  post("/api/auth/sign-up/email", { name: d.get("name"), email: d.get("email"), password: d.get("password") })
    .then(finish).catch(function (x) { err.textContent = x.message; });
};
// Company sign-in (SSO): the person types their company's sign-in name (its
// slug), not a provider ID — the server resolves which identity provider that
// company linked. The identity provider then sends the browser back to
// /oauth2/authorize with the pending authorization, so the app continues
// without asking for a Stockroom password at all.
document.getElementById("sso-go").onclick = function () {
  err.textContent = "";
  var slug = document.getElementById("in-company").value.trim();
  if (!slug) { err.textContent = "Enter your company's sign-in name."; return; }
  var callbackURL = q ? "/api/auth/oauth2/authorize?" + q : "/sign-in";
  postPlain("/api/auth/sign-in/sso", { organizationSlug: slug, callbackURL: callbackURL })
    .then(finish).catch(function (x) { err.textContent = x.message; });
};
// A person who arrived from an identity provider lands back here with a
// session; say so instead of showing an empty sign-in form again.
if (!q) {
  fetch("/api/auth/get-session", { credentials: "include" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (d && d.session) {
        document.getElementById("auth").hidden = true;
        document.getElementById("done").hidden = false;
      }
    })
    .catch(function () {});
}`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
<p class="sub">An app is asking to use your Stockroom notes on your behalf.
It will act as you and can only see your own company's data.</p>
<button class="btn" id="yes" type="button">Allow</button>
<button class="btn secondary" id="no" type="button">Deny</button>
<p class="err" id="err"></p>
<p class="foot">If you did not start this, choose Deny.</p>`,
    `${OAUTH_HELPER}
async function answer(accept) {
  err.textContent = "";
  document.getElementById("yes").disabled = true;
  document.getElementById("no").disabled = true;
  try {
    var data = await post("/api/auth/oauth2/consent", { accept: accept });
    if (data.url) { location.href = data.url; return; }
    err.textContent = "Could not continue. Please close this tab and try again.";
  } catch (x) {
    err.textContent = x.message;
  } finally {
    document.getElementById("yes").disabled = false;
    document.getElementById("no").disabled = false;
  }
}
document.getElementById("yes").onclick = function () { answer(true); };
document.getElementById("no").onclick = function () { answer(false); };`,
  );
}

// A plain landing page, so visiting the root is not a 404.
export function landingPage(): Response {
  return page(
    "Stockroom MCP",
    `<h1>Stockroom MCP</h1>
<p class="sub">This is the sign-in service for Stockroom's MCP server.
If you arrived from Claude or ChatGPT, close this tab and return to the app.</p>
<a class="btn" href="/sign-in" style="display:block;text-align:center;text-decoration:none">Sign in</a>
<p class="foot">Stockroom · sales assistant for distributors and retailers</p>`,
    `var q = "";`,
  );
}

// /sso-link — where a company's owner or admin links its OIDC identity
// provider to the organization (step 07, prompt 6).
//
// Why a page and not an MCP tool, same as /invite: registering a provider
// means writing an IdP CLIENT SECRET, and a tool argument would put that
// secret into the model's context and into logs. Here it travels from the
// admin's browser to Better Auth's own `/sso/register` endpoint over the
// signed-in session cookie, and that endpoint re-checks everything itself:
// a session is required, and for an organization-linked provider the caller
// must be an owner or admin OF THAT ORGANIZATION. So even a hand-crafted
// POST cannot link a provider to a company the person does not administer —
// this page narrows the choice to their own companies, the plugin refuses the
// rest.
//
// The link that matters is the row's `organizationId`. On every sign-in
// through this provider the SSO plugin adds the person to that company as a
// member (organizationProvisioning.defaultRole in src/auth.ts), and their
// connection then speaks for that company (primaryOrganizationId in
// src/tenant.ts).
export async function ssoLinkPage(
  auth: Auth,
  env: { DB: D1Database },
  request: Request,
): Promise<Response> {
  const fail = (title: string, message: string): Response =>
    page(
      title,
      `<h1>${esc(title)}</h1>
<p class="sub">${esc(message)}</p>
<a class="btn secondary" href="/" style="display:block;text-align:center;text-decoration:none">Back to Stockroom</a>`,
      `var q = "";`,
    );

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return page(
      "Company sign-in setup",
      `<h1>Link your company's sign-in</h1>
<p class="sub">This page is only for a signed-in owner or admin of a company.
Sign in first, then open it again.</p>
<a class="btn" href="/sign-in">Sign in first</a>`,
      `var q = "";`,
    );
  }

  // The companies this person may administer — the only ones they may link a
  // provider to. The plugin checks this again; we check it first so the form
  // never offers a company they cannot choose anyway.
  const adminOrgs = await env.DB.prepare(
    'SELECT m."organizationId" AS id, o.name AS name, o.slug AS slug, m.role AS role ' +
      'FROM member m JOIN "organization" o ON o.id = m."organizationId" ' +
      'WHERE m."userId" = ? AND m.role IN (\'owner\', \'admin\') ORDER BY o.name ASC',
  )
    .bind(session.user.id)
    .all<{ id: string; name: string; slug: string; role: string }>();
  const orgs = adminOrgs.results ?? [];

  const noOrgs = () =>
    page(
      "Company sign-in setup",
      `<h1>Link your company's sign-in</h1>
<p class="sub">You are signed in as ${esc(session!.user.email)}, but you are not an owner or admin of
any company on this server, so there is nothing you may link here. Ask a company owner for the admin
role, or sign in with the account that has it.</p>
<a class="btn secondary" href="/">Back to Stockroom</a>`,
      `var q = "";`,
    );

  if (request.method === "POST") {
    if (orgs.length === 0) return noOrgs();

    const form = await request.formData().catch(() => null);
    const text = (name: string): string => String(form?.get(name) ?? "").trim();
    const organizationId = text("organizationId");
    const providerId = text("providerId");
    const issuer = text("issuer");
    const domain = text("domain");
    const clientId = text("clientId");
    const clientSecret = text("clientSecret");
    const skipDiscovery = form?.get("skipDiscovery") === "on";
    const authorizationEndpoint = text("authorizationEndpoint");
    const tokenEndpoint = text("tokenEndpoint");
    const jwksEndpoint = text("jwksEndpoint");

    const bad = (message: string) => fail("Link company sign-in", message);

    // The choice is limited to a company this person administers. Anything
    // else is refused here (and again by the plugin, which is the real check).
    if (!orgs.some((org) => org.id === organizationId)) {
      return bad("Choose one of your own companies to link. Providers are only linked to a company you own or administer.");
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(providerId)) {
      return bad("The provider ID may contain letters, digits, dot, dash and underscore, up to 64 characters (for example acme-oidc).");
    }
    const httpsUrl = (value: string) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      } catch {
        return false;
      }
    };
    if (!httpsUrl(issuer)) return bad("The issuer must be the identity provider's URL, for example https://login.example.com/tenant/v2.0");
    if (!/^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$/.test(domain)) {
      return bad("The email domain is the address staff sign in with, for example acme.com (comma-separated if the company has several).");
    }
    if (!clientId) return bad("The client ID is the value the identity provider gave you for this application.");
    if (!clientSecret) return bad("The client secret is required: the identity provider will not issue tokens without it.");
    if (skipDiscovery && (!httpsUrl(authorizationEndpoint) || !httpsUrl(tokenEndpoint) || !httpsUrl(jwksEndpoint))) {
      return bad("With discovery switched off, all three endpoint URLs are required (authorization, token and JWKS).");
    }

    try {
      await auth.api.registerSSOProvider({
        headers: request.headers,
        body: {
          providerId,
          issuer,
          domain,
          organizationId,
          oidcConfig: {
            clientId,
            clientSecret,
            pkce: true,
            ...(skipDiscovery
              ? { skipDiscovery: true, authorizationEndpoint, tokenEndpoint, jwksEndpoint }
              : {}),
          },
        },
      });
    } catch (err) {
      return bad(authErrorMessage(err));
    }

    const org = orgs.find((candidate) => candidate.id === organizationId)!;
    return page(
      "Company sign-in linked",
      `<h1>${esc(org.name)} can sign in with its own identity provider</h1>
<p class="sub">Staff of ${esc(org.name)} now sign in by typing <b>${esc(org.slug)}</b> in the
"Your company's sign-in" box on the sign-in page. Each person who does is added to
${esc(org.name)} as a <b>member</b> — the link never grants admin rights — and their connection then
speaks for ${esc(org.name)}.</p>
<p class="sub">Providers linked to your companies:
${(await existingProviders(env, orgs.map((o) => o.id)))
  .map((p) => `• ${esc(p.providerId)} — ${esc(p.domain)}`)
  .join("<br>")}</p>
<a class="btn" href="/sign-in">Done</a>`,
      `var q = "";`,
    );
  }

  if (orgs.length === 0) return noOrgs();

  const providers = await existingProviders(
    env,
    orgs.map((o) => o.id),
  );

  return page(
    "Company sign-in setup",
    `<h1>Link a company's sign-in</h1>
<p class="sub">Signed in as <b>${esc(session.user.email)}</b>. Linking connects one identity provider
(Okta, Microsoft Entra ID, Keycloak — anything that speaks OIDC) to one of your companies. Staff who
sign in through it are added to that company as members.</p>
<form method="post" action="/sso-link">
  <label for="l-org">Company</label>
  <select id="l-org" name="organizationId" required style="width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;font:inherit;font-size:14px;background:#fff">
    ${orgs.map((o) => `<option value="${esc(o.id)}">${esc(o.name)} (${esc(o.role)})</option>`).join("")}
  </select>
  <label for="l-provider">Provider ID</label>
  <input id="l-provider" name="providerId" placeholder="acme-oidc" required
    pattern="[A-Za-z0-9._\\-]{1,64}">
  <label for="l-issuer">Issuer URL</label>
  <input id="l-issuer" name="issuer" type="url" placeholder="https://login.example.com/tenant/v2.0" required>
  <label for="l-domain">Staff email domain</label>
  <input id="l-domain" name="domain" placeholder="acme.com" required>
  <label for="l-client">Client ID</label>
  <input id="l-client" name="clientId" required autocomplete="off">
  <label for="l-secret">Client secret</label>
  <input id="l-secret" name="clientSecret" type="password" required autocomplete="new-password">
  <label style="font-weight:400;margin-top:14px">
    <input type="checkbox" name="skipDiscovery" style="width:auto;margin-right:8px">
    Enter the endpoint URLs by hand instead of OIDC discovery</label>
  <div id="l-endpoints" hidden>
    <label for="l-authz">Authorization endpoint</label>
    <input id="l-authz" name="authorizationEndpoint" type="url">
    <label for="l-token">Token endpoint</label>
    <input id="l-token" name="tokenEndpoint" type="url">
    <label for="l-jwks">JWKS endpoint</label>
    <input id="l-jwks" name="jwksEndpoint" type="url">
  </div>
  <button class="btn" type="submit">Link this provider</button>
</form>
<p class="err" id="err"></p>
${providers.length ? `<p class="foot">Already linked: ${providers.map((p) => `${esc(p.providerId)} → ${esc(p.domain)}`).join(", ")}</p>` : ""}
<p class="foot">The identity provider's origin must be in the server's <b>SSO_TRUSTED_ORIGINS</b>
setting, or Better Auth refuses to read from it. Linking stores the client secret in D1 (encrypted at
rest by Cloudflare) and never shows it again.</p>`,
    `var q = "";
var box = document.getElementById("l-endpoints");
var check = document.querySelector('input[name="skipDiscovery"]');
function toggle() { box.hidden = !check.checked; }
check.onchange = toggle; toggle();`,
  );
}

// Providers already linked to any of these companies (for the form's footer
// and the success page). Provider IDs are ours; nothing here exposes secrets.
async function existingProviders(
  env: { DB: D1Database },
  orgIds: string[],
): Promise<Array<{ providerId: string; domain: string }>> {
  if (orgIds.length === 0) return [];
  const placeholders = orgIds.map(() => "?").join(", ");
  const rows = await env.DB.prepare(
    `SELECT "providerId" AS providerId, "domain" FROM "ssoProvider" WHERE "organizationId" IN (${placeholders})`,
  )
    .bind(...orgIds)
    .all<{ providerId: string; domain: string }>();
  return rows.results ?? [];
}

// Escapes anything that came from the database or the URL before it goes into
// HTML — invitation emails and organization names are user-supplied text.
const HTML_ENTITIES: Record<string, string> = {
  // "\x26" is the ampersand, so these entity references survive any layer that
  // might try to decode HTML on the way through.
  "&": "\x26amp;",
  "<": "\x26lt;",
  ">": "\x26gt;",
  '"': "\x26quot;",
  "'": "\x26#39;",
};
function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] ?? c);
}

// Reads the reason an auth API call failed without trusting its shape.
function authErrorMessage(err: unknown): string {
  const body = (err as { body?: { message?: unknown } } | null)?.body?.message;
  if (typeof body === "string" && body) return body;
  return err instanceof Error ? err.message : "The invitation could not be accepted.";
}

// /invite?invitation=<id> — where an invitee accepts an invitation.
//
// Why a page and not an MCP tool: acceptance must happen as the signed-in
// person the invitation was sent to, in a browser, with a session cookie. The
// invite_member tool never accepts anything — this server sends no email, so
// the admin passes the link on by hand, and the link alone must never be
// enough to join a company. Three conditions are checked here, and the plugin
// checks them again inside acceptInvitation:
//
//   1. the visitor is signed in to this server,
//   2. the signed-in address is VERIFIED,
//   3. it matches the invitation's address exactly (case-insensitive).
//
// A POST performs the change, so accepting is never a side effect of merely
// loading a page.
export async function invitePage(auth: Auth, env: { DB: D1Database }, request: Request): Promise<Response> {
  const url = new URL(request.url);
  let invitationId = url.searchParams.get("invitation") ?? "";
  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    invitationId = String(form?.get("invitation") ?? invitationId);
  }

  const fail = (title: string, message: string): Response =>
    page(
      title,
      `<h1>${esc(title)}</h1>
<p class="sub">${esc(message)}</p>
<a class="btn secondary" href="/" style="display:block;text-align:center;text-decoration:none">Back to Stockroom</a>`,
      `var q = "";`,
    );

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(invitationId)) {
    return fail(
      "Invitation",
      "This invitation link is incomplete. Ask the person who invited you to send the whole link.",
    );
  }

  const orgs = await orgAdapterFor(auth);
  const invitation = await orgs.findInvitationById(invitationId);
  if (!invitation) {
    return fail("Invitation", "This invitation does not exist. Ask the person who invited you for a fresh link.");
  }
  if (invitation.status !== "pending") {
    return fail("Invitation", "This invitation was already used or cancelled.");
  }
  if (new Date(invitation.expiresAt).getTime() < Date.now()) {
    return fail("Invitation", "This invitation has expired. Ask the person who invited you for a new one.");
  }

  const org = await env.DB.prepare('SELECT name FROM "organization" WHERE id = ?')
    .bind(invitation.organizationId)
    .first<{ name: string }>();
  const orgName = org?.name ?? "the company";
  const invitedEmail = invitation.email;

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return page(
      "Join " + orgName,
      `<h1>Join ${esc(orgName)}?</h1>
<p class="sub">This invitation was sent to <b>${esc(invitedEmail)}</b>. Sign in with that address in this browser,
then come back to this link to accept.</p>
<a class="btn" href="/sign-in">Sign in first</a>
<p class="foot">The link alone is not enough: the signed-in address must match the invitation and be verified.</p>`,
      `var q = "";`,
    );
  }

  const signedInEmail = session.user.email;
  if (signedInEmail.toLowerCase() !== invitedEmail.toLowerCase()) {
    return fail(
      "Wrong account",
      `You are signed in as ${signedInEmail}, but this invitation is for ${invitedEmail}. ` +
        "Sign out, sign in with the invited address, then open this link again.",
    );
  }
  if (!session.user.emailVerified) {
    return fail(
      "Email not verified",
      `${signedInEmail} is not a verified address on this server, and an invitation may only be accepted ` +
        "by a verified account with the exact invited address. This server never sends email, so there is " +
        "no verification link to click here: ask the server owner to verify the address first, then open " +
        "this link again.",
    );
  }

  if (request.method !== "POST") {
    return page(
      "Join " + orgName,
      `<h1>Join ${esc(orgName)}?</h1>
<p class="sub">You are signed in as <b>${esc(signedInEmail)}</b>, the address this invitation was sent to.
Accepting adds you to ${esc(orgName)} as <b>${esc(invitation.role)}</b>.</p>
<form method="post" action="/invite">
  <input type="hidden" name="invitation" value="${esc(invitationId)}">
  <button class="btn" type="submit">Accept invitation</button>
</form>
<p class="foot">After joining, return to Claude or ChatGPT and reconnect the app to work in this company.</p>`,
      `var q = "";`,
    );
  }

  // The plugin's own endpoint, called with the browser's session cookie: its
  // session, address-match, expiry, membership-limit and status checks all run.
  try {
    await auth.api.acceptInvitation({ body: { invitationId }, headers: request.headers });
  } catch (err) {
    return fail("Invitation", authErrorMessage(err));
  }

  return page(
    "Joined " + orgName,
    `<h1>You joined ${esc(orgName)}</h1>
<p class="sub">You are now a <b>${esc(invitation.role)}</b> of ${esc(orgName)}. Close this tab, return to
Claude or ChatGPT, and reconnect the app so your connection speaks for this company.</p>
<a class="btn" href="/">Done</a>`,
    `var q = "";`,
  );
}
