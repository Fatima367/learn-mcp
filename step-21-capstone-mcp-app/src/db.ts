// src/db.ts
//
// The one place where the Worker talks to Postgres.
//
//   forTenant(ctx, fn)      the only way a tool reads or writes business data.
//                           It opens a transaction, sets the company for that
//                           transaction with set_config(..., true), runs fn,
//                           and commits. The company setting ends with the
//                           transaction, so a pooled connection can never
//                           carry it into another request.
//
//   withDb(env, fn)         opens one connection and closes it. Used only inside
//                           forTenant.
//
// Every company shares one Neon database. Row-level security, forced by the
// migrations, is what keeps one company's rows out of another's answer. Tools
// never see the connection string: they call forTenant() with the tenant
// context, and this module does the rest.
//
// Logging: database errors are logged as a code, a constraint name and a table
// name, never the message. Postgres messages can contain the values that broke
// a rule (for example "Key (org_id, email)=(org-b, ...)"), and logs must not
// hold company data.

import { Client } from "pg";
import type { TenantContext } from "./tenant";

export type DbEnv = {
  HYPERDRIVE?: { connectionString: string };
};

// What forTenant needs: the verified company and the connection string.
export type TenantScope = { orgId: string; connectionString: string };

// The router's answer: either the connection to use, or why there is none.
export type ScopeResult =
  | { ok: true; scope: TenantScope }
  | { ok: false; reason: "shared_config_missing" };

// The Worker connects to the shared database ONLY through Hyperdrive, as the
// connector role. There is no fallback to DATABASE_URL: that string is the
// owner's, used for migrations.
export function scopeFor(env: DbEnv, tenant: TenantContext): ScopeResult {
  const connectionString = env.HYPERDRIVE?.connectionString;
  return connectionString
    ? { ok: true, scope: { orgId: tenant.orgId, connectionString } }
    : { ok: false, reason: "shared_config_missing" };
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
// Billing lookups (step 20)
//
// The Stripe webhook runs with no signed-in user, so it has no company to set.
// It knows only the Checkout session ID or the subscription ID Stripe names.
// These two helpers set ONE transaction-local value (the session ID or the
// subscription ID) and read the ONE row that matches it. The policies on the
// billing tables match only that value, so row-level security would hide every
// other company's record. Nothing here sets app.tenant_id, and the answer is a
// company ID only.
// ---------------------------------------------------------------------------
export async function lookupByBillingKey<T>(
  env: DbEnv,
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

/** The message a tool shows when the database has not been configured yet. */
export function scopeErrorText(reason: Extract<ScopeResult, { ok: false }>["reason"]): string {
  return reason === "shared_config_missing"
    ? "This server is not connected to its business database yet. Ask the operator to set the HYPERDRIVE binding."
    : "This company's data is not reachable right now. Try again in a moment.";
}
