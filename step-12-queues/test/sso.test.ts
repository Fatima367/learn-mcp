// Tests for per-company single sign-on (step 07, prompt 6):
//
//   * The sign-in page offers company sign-in, and an unknown company's
//     sign-in is refused — a slug alone never starts a flow.
//   * /sso-link is for a signed-in owner or admin only: it lists only the
//     companies that person may administer, and a provider can only be
//     linked to one of those. The plugin's own session + role check is
//     tested directly too, because the page's list is a convenience, not
//     the security boundary.
//   * The registered provider row carries the organizationId — the link that
//     makes staff land in THAT company with the member role.
//   * primaryOrganizationId prefers the company whose identity provider they
//     signed in with, and falls back to the oldest membership when that
//     membership is gone — so a token never speaks for a company the person
//     was removed from.
//
// The client secret travels from the admin's form to Better Auth in-process
// (no network); discovery is switched off in the test so no IdP is contacted.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuth, type AuthEnv } from "../src/auth";
import { primaryOrganizationId } from "../src/tenant";
import { signInPage, ssoLinkPage } from "../src/pages";
import { makeSignature } from "better-auth/crypto";

// Auth values pinned so the suite runs without .dev.vars, plus the origin of
// the test identity provider: Better Auth refuses to read from an origin it
// does not know (SSO_TRUSTED_ORIGINS in production). The URL is the test
// origin, not the deployed one, so a fork with a different subdomain still
// typechecks. The double cast widens only that literal type; every key of Env
// is still required.
const testEnv = {
  ...env,
  BETTER_AUTH_SECRET: "test-secret-that-is-longer-than-thirty-two-characters",
  BETTER_AUTH_URL: "https://example.com",
  SSO_TRUSTED_ORIGINS: "https://idp.example.test",
} as unknown as typeof env & AuthEnv;

const NOW = "2026-12-03";

async function seedCompany(orgId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  )
    .bind(userId, `User ${userId}`, `${userId}@example.test`, NOW, NOW)
    .run();
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "organization" (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, `Org ${orgId}`, `slug-${orgId}`, NOW)
    .run();
  await env.DB.prepare(
    'INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(`m-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

// A session row plus the cookie the page sends, so /sso-link sees a real
// signed-in user without a network round trip.
//
// Better Auth verifies an HMAC signature on the session cookie, so the value
// must be `${token}.${signature}` where the signature is HMAC-SHA256 of the
// token with BETTER_AUTH_SECRET (better-auth/crypto#makeSignature).
async function sessionCookie(userId: string, token: string): Promise<string> {
  await env.DB.prepare(
    'INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(`s-${token}`, "2030-01-01", token, NOW, NOW, userId).run();
  const signature = await makeSignature(token, testEnv.BETTER_AUTH_SECRET);
  // Better Auth names the session cookie "better-auth.session_token". Because
  // the test server runs at an https:// URL, the cookie also gets the
  // "__Secure-" prefix, so the name the server reads is
  // "__Secure-better-auth.session_token".
  return `__Secure-better-auth.session_token=${token}.${signature}`;
}

// The identity-provider settings an admin posts, with discovery off so the
// registration touches no network (and no real IdP is needed in a test).
function providerForm(organizationId: string, providerId = "acme-oidc"): URLSearchParams {
  return new URLSearchParams({
    organizationId,
    providerId,
    issuer: "https://idp.example.test/",
    domain: "acme.test",
    clientId: "cid",
    clientSecret: "secret",
    skipDiscovery: "on",
    authorizationEndpoint: "https://idp.example.test/authorize",
    tokenEndpoint: "https://idp.example.test/token",
    jwksEndpoint: "https://idp.example.test/jwks",
  });
}

function post(cookie: string, form: URLSearchParams): Request {
  return new Request("https://example.com/sso-link", {
    method: "POST",
    headers: { cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
}

describe("sign-in page company sign-in", () => {
  it("offers a company sign-in box", async () => {
    const html = await signInPage().text();
    expect(html).toMatch(/Continue with company sign-in/);
    expect(html).toMatch(/api\/auth\/sign-in\/sso/);
  });

  it("refuses a company with no linked provider — a slug alone starts nothing", async () => {
    const auth = createAuth(testEnv);
    await expect(
      auth.api.signInSSO({
        body: { organizationSlug: "no-such-company", callbackURL: "/sign-in" },
      }),
    ).rejects.toThrow();
  });
});

describe("/sso-link page", () => {
  it("sends a signed-out visitor to sign in first", async () => {
    const res = await ssoLinkPage(
      createAuth(testEnv),
      testEnv,
      new Request("https://example.com/sso-link"),
    );
    const text = await res.text();
    expect(text).toMatch(/Sign in first/);
    expect(text).not.toMatch(/Link a company/);
  });

  it("tells a member (not an admin) there is nothing they may link", async () => {
    await seedCompany("org-member", "u-member", "member");
    const cookie = await sessionCookie("u-member", "tok-member");
    const res = await ssoLinkPage(
      createAuth(testEnv),
      testEnv,
      new Request("https://example.com/sso-link", { headers: { cookie } }),
    );
    const text = await res.text();
    expect(text).toMatch(/not an owner or admin of/);
    expect(text).not.toMatch(/Link a company/);
  });

  it("shows an admin only their own companies", async () => {
    await seedCompany("org-admin", "u-admin", "owner");
    await seedCompany("org-stranger", "u-stranger", "owner");
    const cookie = await sessionCookie("u-admin", "tok-admin");
    const res = await ssoLinkPage(
      createAuth(testEnv),
      testEnv,
      new Request("https://example.com/sso-link", { headers: { cookie } }),
    );
    const text = await res.text();
    expect(text).toMatch(/Link a company/);
    expect(text).toContain("org-admin");
    expect(text).not.toContain("org-stranger");
  });

  it("links an OIDC provider to the admin's own company, binding the row to its organizationId", async () => {
    await seedCompany("org-link", "u-link", "owner");
    const cookie = await sessionCookie("u-link", "tok-link");
    const res = await ssoLinkPage(
      createAuth(testEnv),
      testEnv,
      post(cookie, providerForm("org-link")),
    );
    const text = await res.text();
    expect(text).toMatch(/can sign in with its own identity provider/);

    const row = await env.DB.prepare(
      'SELECT "organizationId" AS org, "issuer", "domain" FROM "ssoProvider" WHERE "providerId" = ?',
    )
      .bind("acme-oidc")
      .first<{ org: string; issuer: string; domain: string }>();
    // The organizationId is the whole feature: it is what links the identity
    // provider to the company and what makes staff land there as members.
    expect(row?.org).toBe("org-link");
    expect(row?.issuer).toBe("https://idp.example.test/");
    expect(row?.domain).toBe("acme.test");
  });

  it("refuses to link a provider to a company the person does not administer", async () => {
    await seedCompany("org-own", "u-own", "owner");
    await seedCompany("org-other", "u-other", "owner");
    const cookie = await sessionCookie("u-own", "tok-own");
    const res = await ssoLinkPage(
      createAuth(testEnv),
      testEnv,
      post(cookie, providerForm("org-other", "refuse-oidc")),
    );
    const text = await res.text();
    expect(text).toMatch(/your own companies/);
    const row = await env.DB.prepare(
      'SELECT "organizationId" AS org FROM "ssoProvider" WHERE "providerId" = ?',
    )
      .bind("refuse-oidc")
      .first();
    expect(row).toBeNull();
  });

  it("the plugin itself refuses a sessionless registration — the page is not the boundary", async () => {
    await seedCompany("org-guard", "u-guard", "owner");
    const auth = createAuth(testEnv);
    // No cookie at all: sessionMiddleware must reject before anything is read.
    await expect(
      auth.api.registerSSOProvider({
        body: {
          providerId: "guarded",
          issuer: "https://idp.example.test/",
          domain: "guard.test",
          organizationId: "org-guard",
          oidcConfig: { clientId: "cid", clientSecret: "secret" },
        },
        headers: {}, // no session cookie
      }),
    ).rejects.toThrow();

    // And a signed-in person who is only a member of the company is refused
    // even though they post straight to the plugin with no page in between.
    await seedCompany("org-guard", "u-plain", "member");
    const cookie = await sessionCookie("u-plain", "tok-plain");
    await expect(
      auth.api.registerSSOProvider({
        body: {
          providerId: "guarded",
          issuer: "https://idp.example.test/",
          domain: "guard.test",
          organizationId: "org-guard",
          oidcConfig: { clientId: "cid", clientSecret: "secret" },
        },
        headers: { cookie },
      }),
    ).rejects.toThrow();

    const row = await env.DB.prepare(
      'SELECT id FROM "ssoProvider" WHERE "providerId" = ?',
    )
      .bind("guarded")
      .first();
    expect(row).toBeNull();
  });
});

describe("primary organization (which company a token speaks for)", () => {
  // The row the SSO plugin writes on sign-in: a provider linked to a company,
  // and an account tying the person to that provider.
  async function seedSsoAccount(
    providerId: string,
    orgId: string,
    userId: string,
  ): Promise<void> {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "ssoProvider" (id, issuer, "providerId", "organizationId", domain) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(`p-${providerId}`, "https://idp.example.test/", providerId, orgId, "acme.test")
      .run();
    await env.DB.prepare(
      'INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(`a-${providerId}-${userId}`, `acc-${userId}`, providerId, userId, NOW, NOW)
      .run();
  }

  it("prefers the company whose identity provider they signed in with", async () => {
    // The personal company from sign-up is the OLDEST membership — the rule
    // that would otherwise win. SSO must beat it, or staff would land in
    // their own personal company instead of the one they work for.
    await seedCompany("org-personal", "u-staff", "owner");
    await seedCompany("org-employer", "u-staff", "member");
    await seedSsoAccount("prefers-oidc", "org-employer", "u-staff");

    expect(await primaryOrganizationId(testEnv, "u-staff")).toBe("org-employer");
  });

  it("falls back to the oldest membership once the SSO membership is gone", async () => {
    await seedCompany("org-personal", "u-gone", "owner");
    await seedCompany("org-employer", "u-gone", "member");
    await seedSsoAccount("acme-oidc", "org-employer", "u-gone");
    // Removed from the company by an admin: the account row survives (it is
    // auth data), but there is no membership left to select.
    await env.DB.prepare('DELETE FROM "member" WHERE id = ?').bind(
      "m-org-employer-u-gone",
    ).run();

    expect(await primaryOrganizationId(testEnv, "u-gone")).toBe("org-personal");
  });

  it("is null when the person belongs to no company", async () => {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
    )
      .bind("u-nobody", "Nobody", "nobody@example.test", NOW, NOW)
      .run();

    expect(await primaryOrganizationId(testEnv, "u-nobody")).toBeNull();
  });
});
