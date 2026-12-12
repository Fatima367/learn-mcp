// src/index.ts
//
// Cloudflare Workers entry point.
//   /api/auth/*, /.well-known/*  Better Auth: sign-in, OAuth endpoints, and
//                                discovery metadata that MCP clients fetch.
//   /sign-in, /consent           Pages for the OAuth sign-in and approval steps.
//   /invite                      Where an invitee accepts a company invitation,
//                                as the signed-in person it was sent to.
//   /mcp                         The MCP server. Requires a valid access token
//                                bound to this server's resource identifier.
//
// Nothing is kept between requests, so the server stays stateless.

// Must come before any other import: it forces zod to initialise, which the
// MCP SDK needs at load time. See the comment in ./zod-init.ts.
import { handleStripeWebhook } from "./billing-webhook";
import "./zod-init";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth, type AuthEnv } from "./auth";
import { createTenantHandler } from "./mcp";
import type { Env as NotesEnv } from "./server";
import { resolveTenant } from "./tenant";
import { authInfoFromClaims } from "./security";
import { handleOrderImportQueue } from "./order-import-queue";
import { handleEvents, sweepPending, EVENTS_QUEUE } from "./events-publisher";

// Workflow classes must be exported from the entry point for Cloudflare to find them.
export { SalesReportWorkflow } from "./report-workflow";

// Durable Object classes must be exported from the entry point for Cloudflare to find them.
export { UserState } from "./user-state";
// Per-company subscriptions and fan-out (step 15).
export { CompanyEvents } from "./company-events";
export { UsageCounter } from "./usage-counter";
import { signInPage, consentPage, landingPage, invitePage, ssoLinkPage } from "./pages";

type Env = NotesEnv & AuthEnv & { HYPERDRIVE: { connectionString: string } };

// CORS for /mcp only. MCP hosts such as Claude and ChatGPT call the server from
// their own back end, but browser-based hosts need this. A wildcard origin is
// safe here because /mcp authenticates with a bearer token and never with
// cookies, so no other site can borrow the caller's credentials. There is
// deliberately no Access-Control-Allow-Credentials.
const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  // Let a browser read the 401 challenge and the session id.
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

function withMcpCors(response: Response): Response {
  const wrapped = new Response(response.body, response);
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS)) {
    wrapped.headers.set(name, value);
  }
  return wrapped;
}

// Builds the OAuth authorization server discovery metadata that MCP clients
// (Claude, ChatGPT) fetch from /.well-known/oauth-authorization-server.
// This tells them where the token endpoint and JWKS live so they can verify
// access tokens. Issued from BETTER_AUTH_URL so the values match what the
// token endpoint actually produces.
function serveAuthorizationServerMetadata(env: AuthEnv): Response {
  const metadata = {
    // Must equal the `iss` in access tokens, which Better Auth sets to the
    // base URL plus its /api/auth base path.
    issuer: `${env.BETTER_AUTH_URL}/api/auth`,
    authorization_endpoint: `${env.BETTER_AUTH_URL}/api/auth/oauth2/authorize`,
    token_endpoint: `${env.BETTER_AUTH_URL}/api/auth/oauth2/token`,
    jwks_uri: `${env.BETTER_AUTH_URL}/api/auth/jwks`,
    registration_endpoint: null,
    introspection_endpoint: `${env.BETTER_AUTH_URL}/api/auth/oauth2/introspect`,
    revocation_endpoint: `${env.BETTER_AUTH_URL}/api/auth/oauth2/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "client_credentials", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post", "private_key_jwt"],
    code_challenge_methods_supported: ["S256"],
  };
  return new Response(JSON.stringify(metadata), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=15, stale-while-revalidate=15, stale-if-error=86400",
    },
  });
}

// True when a URL points at the machine the Worker is running on.
function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Stripe webhook: no sign-in. The signature over the raw body is the check.
    if (url.pathname === "/stripe/webhook" && request.method === "POST") {
      return handleStripeWebhook(request, env);
    }
    // Where Stripe Checkout sends the person back. It says nothing about the plan:
    // the plan changes only when the webhook says so.
    if (url.pathname === "/billing/done") {
      return new Response(
        "<!doctype html><meta charset=utf-8><title>Payment</title><p>Thank you. Your plan changes as soon as Stripe confirms the payment, usually within a few seconds. You can close this page and return to your chat.</p>",
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    // MCP clients learn where this server lives from the discovery metadata,
    // which is built from these two values. If a deployed Worker still has the
    // localhost defaults from wrangler.jsonc, clients are sent to an address
    // that only exists on the developer's machine and report an opaque
    // "couldn't register" error. Say exactly what is wrong instead.
    if (
      !isLoopbackUrl(url.toString()) &&
      (isLoopbackUrl(env.BETTER_AUTH_URL) || isLoopbackUrl(env.MCP_RESOURCE))
    ) {
      return new Response(
        JSON.stringify({
          error: "misconfigured",
          message:
            "BETTER_AUTH_URL and MCP_RESOURCE still point at localhost. " +
            "Set both to this Worker's public URL in wrangler.jsonc and redeploy.",
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }

    const auth = createAuth(env);

    // OAuth authorization server discovery metadata. MCP clients (Claude,
    // ChatGPT) fetch this after a 401 to find the token endpoint, JWKS URI,
    // and other OAuth endpoints they need to verify access tokens.
    // Better Auth's oauth-provider plugin should serve this, but it relies on
    // the issuer path which can be wrong when the auth API is mounted at
    // /api/auth, so we handle it explicitly here.
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return serveAuthorizationServerMetadata(env);
    }

    // JWKS: public keys clients use to verify access token signatures.
    // Proxy to the JWT plugin's /api/auth/jwks endpoint.
    if (url.pathname === "/.well-known/jwks.json") {
      const upstream = new Request(
        new URL("/api/auth/jwks", url.origin).toString(),
        request,
      );
      return auth.handler(upstream);
    }

    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/consent") return consentPage();
    // Where an invitee accepts an invitation: a signed-in browser page, never
    // an MCP tool, because acceptance must be the invited person's own act.
    if (url.pathname === "/invite") return invitePage(auth, env, request);
    // Where an owner or admin links their company's OIDC identity provider.
    // Also a page rather than a tool: it carries a client secret, which must
    // never travel through the model's context or a tool log.
    if (url.pathname === "/sso-link") return ssoLinkPage(auth, env, request);
    if (url.pathname === "/") return landingPage();

    if (url.pathname === "/mcp") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
      }

      // requireMcpAuth checks the bearer token (signature, issuer, audience,
      // expiry) before anything else runs. Without a valid token it returns
      // 401 with a WWW-Authenticate header pointing clients at the metadata.
      // On success it hands us the verified claims.
      const guarded = requireMcpAuth(
        auth,
        async (req, claims) => {
          // Defence in depth: requireMcpAuth already verified signature, issuer,
          // audience and expiry. Re-check the expiry and require the claim to be
          // present, so a future change to the gate cannot silently drop it.
          const exp = typeof claims.exp === "number" ? claims.exp : null;
          if (exp === null || exp * 1000 <= Date.now()) {
            return new Response(
              JSON.stringify({ error: "unauthorized", message: "The access token is expired or has no expiry." }),
              { status: 401, headers: { "Content-Type": "application/json" } },
            );
          }

          // The user and company come from the verified token; the role is
          // read from the membership table right now. Neither is ever taken
          // from a tool argument.
          // Diagnostic: log which claims arrived and why a request was refused.
          // Logs claim NAMES and booleans only, never token values.
          console.log(JSON.stringify({
            event: "mcp_claims",
            hasSub: Boolean(claims.sub),
            hasOrgId: Boolean((claims as { orgId?: string }).orgId),
            claimNames: Object.keys(claims),
          }));
          const resolved = await resolveTenant(env, claims);
          if (!resolved.ok) {
            console.log(JSON.stringify({ event: "mcp_refused", status: resolved.status, reason: resolved.message }));
            return new Response(
              JSON.stringify({
                error: resolved.status === 401 ? "unauthorized" : "forbidden",
                message: resolved.message,
              }),
              {
                status: resolved.status,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          // Scopes, client id and expiry only. The raw token is not retained.
          const authInfo = authInfoFromClaims(claims as Record<string, unknown>, env.MCP_RESOURCE);
          return createTenantHandler(env, resolved.tenant, authInfo)(req);
        },
        {
          // Audience: tokens minted for another service are rejected even if
          // their signature is valid. Issuer: pinned explicitly rather than
          // relying on Better Auth's default, so a baseURL change cannot
          // silently widen what this route accepts.
          resource: env.MCP_RESOURCE,
          // Same value as `iss` in tokens (see serveAuthorizationServerMetadata).
          // Pinning the bare BETTER_AUTH_URL rejected every token.
          issuer: `${env.BETTER_AUTH_URL}/api/auth`,
          // No jwksUrl: the signing keys are read in-process from the JWT
          // plugin. Fetching them over HTTP from this same Worker's public URL
          // fails on workers.dev ("Jwks failed: Not Found"), so every token was
          // rejected after the OAuth exchange succeeded.
        },
      );
      return withMcpCors(await guarded(request));
    }

    return new Response("Not found", { status: 404 });
  },

  // Queue consumers for bulk order imports (both the main queue and its dead-letter queue).
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (batch.queue === EVENTS_QUEUE) return handleEvents(batch, env as never);
    await handleOrderImportQueue(batch, env as never);
  },

  // Cron (every minute): re-queues events not yet published, so a lost send is never a lost event.
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await sweepPending(env as never);
  },
};
