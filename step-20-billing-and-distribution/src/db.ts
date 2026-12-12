// src/db.ts
//
// The one place where the Worker talks to Postgres — and the one place that
// decides WHICH Postgres. That decision is the tenant router:
//
//   scopeFor(env, tenant)   turns the resolved tenant context into a
//                           TenantScope (company + connection string):
//                             shared tier     → the shared HYPERDRIVE config
//                             enterprise tier → the Hyperdrive binding named
//                                               in the tenants table, which
//                                               points at that company's own
//                                               Neon database
//                           Anything misconfigured fails CLOSED: an enterprise
//                           company is never answered from the shared database.
//
//   forTenant(ctx, fn)      the only way a tool reads or writes sales data. It
//                           opens a transaction on that connection, sets the
//                           company for that transaction with
//                           set_config(..., true), runs fn, and commits. The
//                           company setting ends with the transaction, so a
//                           pooled connection can never carry it into another
//                           request — on the shared database OR a dedicated
//                           one (they run the same RLS migrations).
//
//   withDb(env, fn)         opens one connection and closes it. Used only inside
//                           forTenant, and by the schema-only read path.
//
// Tool code never sees any of this: it calls runQuery()/forTenant() with the
// tenant context and does not know which tier it is talking to.
//
// Logging: database errors are logged as a code, a constraint name and a table
// name, never the message. Postgres messages can contain the values that broke
// a rule (for example "Key (org_id, email)=(org-b, ...)"), and logs must not
// hold company data.

import { Client } from "pg";
import type { TenantContext } from "./tenant";

export type DbEnv = {
  HYPERDRIVE?: { connectionString: string };
  // The tenant router indexes arbitrary Hyperdrive bindings by name
  // (HYPERDRIVE_ACME, ...), so the type says: anything else is unknown and
  // must be checked at runtime before use.
  [binding: string]: unknown;
};

// What forTenant needs: the verified company and the connection string.
export type TenantScope = { orgId: string; connectionString: string };

// The router's answer: either the connection to use, or why there is none.
// Callers turn the reason into a message the model can show the user.
export type ScopeResult =
  | { ok: true; scope: TenantScope }
  | { ok: false; reason: "shared_config_missing" | "tenant_binding_missing" };

// The Worker connects to the SHARED database ONLY through Hyperdrive, as the
// connector role. There is no fallback to DATABASE_URL: that string is the
// owner's, used for migrations.
export function connectionStringFor(env: DbEnv): string | undefined {
  return env.HYPERDRIVE?.connectionString;
}

// A binding name is an env key like HYPERDRIVE_ACME: uppercase letters,
// digits and underscores. It is validated because it indexes into env, and it
// must never be "HYPERDRIVE" — that is the shared config, and an enterprise
// row pointing at it would silently route the company to the wrong database.
export const BINDING_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,62}$/;

// The tenant router. Shared-tier companies get the shared Hyperdrive config;
// enterprise companies get the binding their tenants row names. A missing or
// unusable enterprise binding is an error, never a fallback to shared.
export function scopeFor(env: DbEnv, tenant: TenantContext): ScopeResult {
  if (tenant.tier !== "enterprise") {
    const connectionString = connectionStringFor(env);
    return connectionString
      ? { ok: true, scope: { orgId: tenant.orgId, connectionString } }
      : { ok: false, reason: "shared_config_missing" };
  }

  const name = tenant.databaseBinding;
  if (!name || name === "HYPERDRIVE" || !BINDING_NAME_PATTERN.test(name)) {
    // Logged as IDs and codes only. The binding name itself is config, not
    // company data, but the reason is all an operator needs to find the row.
    console.error(
      JSON.stringify({ event: "tenant_route_error", orgId: tenant.orgId, reason: "bad_binding_name" }),
    );
    return { ok: false, reason: "tenant_binding_missing" };
  }

  // Look the binding up in the Worker's env. In production it is a
  // `"hyperdrive"` entry in wrangler.jsonc; in tests it is any object with a
  // connectionString. The index signature types it as unknown, and the checks
  // below are what actually protect us.
  const bound = env[name];
  const connectionString =
    typeof bound === "object" && bound !== null
      ? (bound as { connectionString?: unknown }).connectionString
      : undefined;
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    console.error(
      JSON.stringify({ event: "tenant_route_error", orgId: tenant.orgId, reason: "binding_unbound" }),
    );
    return { ok: false, reason: "tenant_binding_missing" };
  }
  return { ok: true, scope: { orgId: tenant.orgId, connectionString } };
}

// The only fields of a database error that may be logged.
export function dbErrorFields(err: unknown): { code?: string; constraint?: string; table?: string } {
  const e = err as { code?: unknown; constraint?: unknown; table?: unknown };
  return {
    code: typeof e.code === "string" ? e.code : undefined,
    constraint: typeof e.constraint === "string" ? e.constraint : undefined,
    table: typeof e.table === "string" ? e.table : undefined,
  };
}

export async function withDb<T>(
  scope: { connectionString: string },
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: scope.connectionString });
  client.on("error", (err: unknown) => {
    console.error(JSON.stringify({ event: "db_client_error", ...dbErrorFields(err) }));
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch((err: unknown) => {
      console.error(JSON.stringify({ event: "db_end_error", ...dbErrorFields(err) }));
    });
  }
}

// forTenant(ctx, fn): one transaction, one company. If fn throws, the
// transaction rolls back and the error is rethrown for the caller to map.
// The company is set for this transaction only (set_config's third argument
// is true), so a pooled connection is clean when it is handed to the next
// request — whether that request serves the same company or another one.
export async function forTenant<T>(
  ctx: TenantScope,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withDb(ctx, async (client) => {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------
// Billing lookups (step 20). The Stripe webhook has no signed-in company, so
// row-level security would hide its record. These two functions set ONE
// transaction-local value (the session ID or the subscription ID) and read the
// ONE row that matches it. The policies on the billing tables match only that
// value. Nothing here sets app.tenant_id, and the answer is a company ID only.
// ---------------------------------------------------------------------------
export async function lookupByBillingKey<T>(
  env: { HYPERDRIVE?: { connectionString: string } },
  setting: "app.checkout_session" | "app.stripe_subscription",
  value: string,
  sql: string,
): Promise<T | null> {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) return null;
  try {
    return await withDb({ connectionString }, async (client) => {
      await client.query("begin");
      try {
        await client.query("select set_config($1, $2, true)", [setting, value]);
        const r = await client.query(sql, [value]);
        await client.query("commit");
        return (r.rows[0] as T | undefined) ?? null;
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      }
    });
  } catch (err) {
    console.error(JSON.stringify({ event: "billing_lookup_error", ...dbErrorFields(err) }));
    return null;
  }
}
