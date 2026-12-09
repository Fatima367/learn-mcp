-- 0004: Better Auth's SSO provider table (step 07, prompt 6).
--
-- The @better-auth/sso plugin stores each registered identity provider here.
-- The column that matters for tenancy is "organizationId": when a provider
-- carries one, the plugin links every sign-in through that provider to the
-- company, adding the person as a member with the role configured in
-- organizationProvisioning (this server: "member", never admin or owner).
--
-- It is auth data (D1), not business data: it says which identity provider a
-- company signs in with, not anything about that company's customers.
--
-- Column names follow the plugin's default field map (no `fields` overrides
-- are configured in src/auth.ts), so the adapter and this table agree.
--
-- organizationId has a foreign key with ON DELETE CASCADE: when a company is
-- deleted, its provider link goes with it, and nobody can still sign in
-- through an identity provider that belongs to no company.

create table "ssoProvider" (
  "id"             text not null primary key,
  "issuer"         text not null,
  -- Serialized JSON: clientId, clientSecret, endpoints, PKCE flag, scopes.
  "oidcConfig"     text,
  "samlConfig"     text,
  "userId"         text references "user" ("id") on delete cascade,
  "providerId"     text not null unique,
  "organizationId" text references "organization" ("id") on delete cascade,
  "domain"         text not null
);
