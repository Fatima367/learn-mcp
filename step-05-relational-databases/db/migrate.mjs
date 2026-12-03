// db/migrate.mjs
//
// Applies the numbered SQL files in db/migrations/ in name order, once each,
// and records every file it applies in schema_migrations.
//
// Rules this script enforces:
//   1. Files run in name order (0001_..., 0002_..., ...). Name them that way.
//   2. A file that is already recorded is skipped.
//   3. Each new file runs inside one transaction together with its record, so
//      a failed file leaves nothing half-applied.
//   4. If an applied file has changed since it ran (its checksum differs), the
//      script stops. Write a new migration instead of editing an old one.
//   5. A Postgres advisory lock stops two runs from applying files at once.
//
// Run with: npm run db:migrate   (reads DATABASE_URL from .dev.vars)

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");
const NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
// Arbitrary but fixed. Every migration run uses the same lock key.
const LOCK_KEY = 827354019;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Add it to .dev.vars (local) or pass it in the shell.");
  process.exit(1);
}

// Print the host only, never the password, so you can see which branch is used.
const { host } = new URL(url);
console.log(`Migrating database on host: ${host}`);

const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
for (const f of files) {
  if (!NAME_PATTERN.test(f)) {
    console.error(`Migration file name "${f}" must look like 0001_short_description.sql`);
    process.exit(1);
  }
}

const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("Connection error:", err.message));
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
        console.error(
          `Refusing to continue: ${f} was already applied, but its contents have changed. ` +
            "Write a new migration instead of editing an applied one.",
        );
        process.exit(1);
      }
      continue;
    }

    console.log(`Applying ${f} ...`);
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
      console.error(`Failed on ${f}, rolled back: ${err.message}`);
      process.exit(1);
    }
  }

  console.log(ran === 0 ? "Nothing to apply. Database is up to date." : `Applied ${ran} migration(s).`);
} finally {
  await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  await client.end().catch(() => {});
}
