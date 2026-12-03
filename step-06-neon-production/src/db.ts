// src/db.ts
//
// The one place where the Worker talks to Postgres.
//
//   forTenant(ctx, fn)  the only way a tool reads or writes sales data. It opens
//                       a transaction, sets the company for that transaction
//                       with set_config(..., true), runs fn, and commits. The
//                       company setting ends with the transaction, so a pooled
//                       connection can never carry it into another request.
//   withDb(env, fn)     opens one connection and closes it. Used only inside
//                       forTenant, and by the schema-only read path.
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

// The Worker connects ONLY through Hyperdrive, as the connector role. There is
// no fallback to DATABASE_URL: that string is the owner's, used for migrations.
export function connectionStringFor(env: DbEnv): string | undefined {
  return env.HYPERDRIVE?.connectionString;
}

// Builds the scope from the verified token. Null when Hyperdrive is not bound.
export function scopeFor(env: DbEnv, tenant: TenantContext): TenantScope | null {
  const connectionString = connectionStringFor(env);
  return connectionString ? { orgId: tenant.orgId, connectionString } : null;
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
