// db/migrate-tenants.mjs
//
// Applies db/migrations/ to EVERY tenant database: the shared one, then each
// enterprise company's own database. One command, one schema version
// everywhere — a company's database must never be one migration behind, or
// its rows fail against a schema the code already assumes.
//
// Where the list of databases comes from:
//
//   DATABASE_URL           the shared database (always migrated first)
//   TENANT_DATABASE_URLS   the enterprise databases, as BINDING=URL pairs
//                          separated by spaces or semicolons, where BINDING
//                          is the `database_binding` column of the tenants
//                          row in D1 and also the Worker's Hyperdrive binding:
//
//    TENANT_DATABASE_URLS=HYPERDRIVE_ACME=postgres://owner@acme-host/neondb?...
//
// Each URL must be the OWNER role's direct (non-pooled) connection string:
// migrations create tables, roles and policies, which the connector role is
// deliberately not allowed to do. Connection strings are secrets, so they
// live only in .dev.vars (never committed).
//
// Keep this list in step with the tenants table in D1: every row with tier
// 'enterprise' must have its binding listed here. This script runs from Node
// and cannot read D1, so the pair (tenants rows, TENANT_DATABASE_URLS) is
// checked by hand — when you promote a company, do both in the same sitting.
//
// Run with:  npm run db:migrate:tenants
//            npm run db:migrate:tenants -- --list    show the targets, connect to nothing

import { migrateDatabase } from "./migrate-lib.mjs";

// Binding names are env keys: uppercase, digits and underscores, and never
// plain "HYPERDRIVE" (that is the shared config, which DATABASE_URL already
// covers). Same shape src/db.ts accepts at runtime.
const BINDING_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,62}$/;

/** Parses TENANT_DATABASE_URLS into { BINDING: ownerUrl, ... }. Throws on anything malformed. */
export function parseTenantDatabaseUrls(raw) {
  const pairs = String(raw ?? "")
    .split(/[;\s]+/)
    .filter(Boolean);
  const urls = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`TENANT_DATABASE_URLS: "${pair}" is not BINDING=postgres://...`);
    const binding = pair.slice(0, at);
    const url = pair.slice(at + 1);
    if (!BINDING_NAME_PATTERN.test(binding) || binding === "HYPERDRIVE") {
      throw new Error(
        `TENANT_DATABASE_URLS: "${binding}" is not a valid binding name ` +
          "(uppercase letters, digits and underscores; never plain HYPERDRIVE).",
      );
    }
    if (!/^postgres(ql)?:\/\//.test(url)) {
      throw new Error(`TENANT_DATABASE_URLS: the URL for ${binding} does not look like a Postgres connection string.`);
    }
    if (binding in urls) {
      throw new Error(`TENANT_DATABASE_URLS: ${binding} is listed twice.`);
    }
    urls[binding] = url;
  }
  return urls;
}

// --list: print what would be migrated and stop. Safe anywhere, connects to nothing.
if (process.argv.includes("--list")) {
  const shared = process.env.DATABASE_URL;
  const targets = Object.entries(parseTenantDatabaseUrls(process.env.TENANT_DATABASE_URLS));
  console.log(`shared${shared ? `  ${(new URL(shared)).host}` : "  (DATABASE_URL not set)"}`);
  for (const [binding, url] of targets) {
    console.log(`${binding}  ${new URL(url).host}`);
  }
  console.log(targets.length === 0 ? "(no enterprise databases configured)" : `${targets.length} enterprise database(s)`);
  process.exit(0);
}

const sharedUrl = process.env.DATABASE_URL;
if (!sharedUrl) {
  console.error("DATABASE_URL is not set. Add it to .dev.vars (local) or pass it in the shell.");
  process.exit(1);
}

let tenants;
try {
  tenants = parseTenantDatabaseUrls(process.env.TENANT_DATABASE_URLS);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const targets = [
  { label: "shared", url: sharedUrl },
  ...Object.entries(tenants).map(([label, url]) => ({ label, url })),
];

let failed = false;
for (const { label, url } of targets) {
  try {
    const { ran } = await migrateDatabase({ connectionString: url, label });
    console.log(`[${label}] ${ran === 0 ? "up to date" : `applied ${ran} migration(s)`}`);
  } catch (err) {
    // One tenant's failure must be visible, and the run must stop: leaving the
    // rest unmigrated silently is worse than a loud partial failure.
    console.error(`[${label}] ${err.message}`);
    failed = true;
    break;
  }
}
if (failed) process.exit(1);
console.log(`Done: ${targets.length} database(s) migrated with the same numbered files.`);
