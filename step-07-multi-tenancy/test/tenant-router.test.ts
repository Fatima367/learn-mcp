// The tenant router (step 07, prompt 4): which database each company's
// queries go to. These are pure routing tests — no connection is opened, only
// the decision is checked — so they run without any Postgres.
//
// The invariant under test: the TIER decides, an enterprise company's binding
// decides where its queries go, and every misconfiguration fails closed onto
// an error message — never back onto the shared database.

import { describe, expect, it, vi } from "vitest";
import { BINDING_NAME_PATTERN, scopeFor, type DbEnv } from "../src/db";
import { runQuery } from "../src/sales-tools";
import type { TenantContext } from "../src/tenant";

const SHARED: DbEnv = { HYPERDRIVE: { connectionString: "postgres://shared-host/neondb" } };
const ENTERPRISE_CONFIG: DbEnv = {
  ...SHARED,
  HYPERDRIVE_ACME: { connectionString: "postgres://acme-host/acmedb" },
};

function sharedTenant(extra: Partial<TenantContext> = {}): TenantContext {
  return { orgId: "org-shared", userId: "u1", role: "member", tier: "shared", ...extra };
}

function enterpriseTenant(databaseBinding?: string | null): TenantContext {
  return { orgId: "org-acme", userId: "u1", role: "member", tier: "enterprise", databaseBinding };
}

// The failure paths log a tenant_route_error line; keep test output clean.
describe("tenant router", () => {
  it("routes a shared-tier company to the shared Hyperdrive config", () => {
    const routed = scopeFor(SHARED, sharedTenant());
    expect(routed).toEqual({
      ok: true,
      scope: { orgId: "org-shared", connectionString: "postgres://shared-host/neondb" },
    });
  });

  it("reports the shared config as missing when it is not bound", () => {
    expect(scopeFor({}, sharedTenant())).toEqual({ ok: false, reason: "shared_config_missing" });
  });

  it("ignores a stale binding on a shared-tier company: the tier decides", () => {
    const routed = scopeFor(ENTERPRISE_CONFIG, sharedTenant({ databaseBinding: "HYPERDRIVE_ACME" }));
    expect(routed.ok).toBe(true);
    if (routed.ok) expect(routed.scope.connectionString).toBe("postgres://shared-host/neondb");
  });

  it("routes an enterprise company to its own config, not the shared one", () => {
    const routed = scopeFor(ENTERPRISE_CONFIG, enterpriseTenant("HYPERDRIVE_ACME"));
    expect(routed).toEqual({
      ok: true,
      scope: { orgId: "org-acme", connectionString: "postgres://acme-host/acmedb" },
    });
  });

  it("never falls back to the shared database when the tenant's binding is missing", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const routed = scopeFor(SHARED, enterpriseTenant("HYPERDRIVE_ACME")); // not bound in env
    expect(routed).toEqual({ ok: false, reason: "tenant_binding_missing" });
    spy.mockRestore();
  });

  it("refuses an enterprise company with no binding name (fail closed)", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(scopeFor(ENTERPRISE_CONFIG, enterpriseTenant(null))).toEqual({
      ok: false,
      reason: "tenant_binding_missing",
    });
    expect(scopeFor(ENTERPRISE_CONFIG, enterpriseTenant(""))).toEqual({
      ok: false,
      reason: "tenant_binding_missing",
    });
    spy.mockRestore();
  });

  it("refuses binding names that would silently reach the wrong database", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Plain HYPERDRIVE is the shared config: an enterprise row naming it would
    // quietly answer the company from the shared database.
    expect(scopeFor(ENTERPRISE_CONFIG, enterpriseTenant("HYPERDRIVE")).ok).toBe(false);
    // An org ID used directly as a binding name (lowercase, dashes) is the
    // realistic mistake; it must be refused, not looked up and missed.
    expect(scopeFor(ENTERPRISE_CONFIG, enterpriseTenant("org-acme")).ok).toBe(false);
    expect(scopeFor(ENTERPRISE_CONFIG, enterpriseTenant("hypherdrive_acme")).ok).toBe(false);
    spy.mockRestore();
  });

  it("accepts only env-key-shaped binding names", () => {
    expect(BINDING_NAME_PATTERN.test("HYPERDRIVE_ACME")).toBe(true);
    expect(BINDING_NAME_PATTERN.test("HYPERDRIVE_ACME_2")).toBe(true);
    expect(BINDING_NAME_PATTERN.test("hypherdrive_acme")).toBe(false);
    expect(BINDING_NAME_PATTERN.test("HYPERDRIVE-ACME")).toBe(false);
    expect(BINDING_NAME_PATTERN.test("2_ACME")).toBe(false);
  });
});

describe("tools learn nothing about the tier", () => {
  it("runQuery gives shared and enterprise companies different advice without either knowing which it is", async () => {
    // Neither env has what these tenants need, so the job never runs: all we
    // observe is the message the tool would surface. The tool code path is
    // identical in both cases — routing happened below it.
    const forShared = await runQuery({}, sharedTenant(), async () => "never runs");
    expect(forShared.ok).toBe(false);
    if (!forShared.ok) expect(forShared.message).toMatch(/bind Hyperdrive/);

    const forEnterprise = await runQuery({}, enterpriseTenant("HYPERDRIVE_ACME"), async () => "never runs");
    expect(forEnterprise.ok).toBe(false);
    if (!forEnterprise.ok) expect(forEnterprise.message).toMatch(/own database is not configured/);
  });
});
