// db/migrate-lib.mjs
//
// The shared part of the migration scripts: load the numbered files, check
// their names and checksums, and apply them to ONE database under a lock.
// db/migrate.mjs (the shared database) and db/migrate-tenants.mjs (every
// tenant database) both use this, so both enforce exactly the same rules:
//
//   1. Files run in name order (0001_..., 0002_..., ...). Name them that way.
//   2. A file that is already recorded is skipped.
//   3. Each new file runs inside one transaction together with its record, so
//      a failed file leaves nothing half-applied.
//   4. If an applied file has changed since it ran (its checksum differs), the
//      script stops. Write a new migration instead of editing an old one.
//   5. A Postgres advisory lock stops two runs from applying files at once.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");
const NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
// Arbitrary but fixed. Every migration run uses the same lock key.
const LOCK_KEY = 827354019;

export async function loadMigrationFiles() {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    if (!NAME_PATTERN.test(f)) {
      throw new Error(`Migration file name "${f}" must look like 0001_short_description.sql`);
    }
  }
  return files;
}

/**
 * Applies every pending migration to one database.
 *
 * @param {object} options
 * @param {string} options.connectionString  owner role, direct (non-pooled) URL
 * @param {string} [options.label]           shown in every line, e.g. "shared" or a binding name
 * @returns {Promise<{ ran: number, host: string }>}
 * Throws on any failure; callers decide whether that exits the process.
 */
export async function migrateDatabase({ connectionString, label }) {
  const tag = label ? `[${label}] ` : "";
  // Print the host only, never the password, so you can see which branch is used.
  const { host } = new URL(connectionString);
  console.log(`${tag}Migrating database on host: ${host}`);

  const files = await loadMigrationFiles();
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => console.error(`${tag}Connection error: ${err.message}`));
  await client.connect();

  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);

    await client.query(`
      create table if not exists schema_migrations (
        filename   text primary key,
        checksum   text not null,
        applied_at timestamptz not null default now()
      )
    `);

    const { rows } = await client.query("select filename, checksum from schema_migrations");
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

    let ran = 0;
    for (const f of files) {
      const sql = await readFile(join(MIGRATIONS_DIR, f), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");

      if (applied.has(f)) {
        if (applied.get(f) !== checksum) {
          throw new Error(
            `${f} was already applied, but its contents have changed. ` +
              "Write a new migration instead of editing an applied one.",
          );
        }
        continue;
      }

      console.log(`${tag}Applying ${f} ...`);
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query(
          "insert into schema_migrations (filename, checksum) values ($1, $2)",
          [f, checksum],
        );
        await client.query("commit");
        ran++;
      } catch (err) {
        await client.query("rollback");
        throw new Error(`Failed on ${f}, rolled back: ${err.message}`);
      }
    }

    return { ran, host };
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    await client.end().catch(() => {});
  }
}
