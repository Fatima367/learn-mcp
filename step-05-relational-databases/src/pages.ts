// src/pages.ts
//
// The two pages in the OAuth flow: sign-in and consent. They call Better Auth's
// JSON API from the browser, so no server-side session state is needed.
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
};`,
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
