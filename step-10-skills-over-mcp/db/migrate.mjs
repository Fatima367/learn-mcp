// db/migrate.mjs
//
// Applies the numbered SQL files in db/migrations/ to ONE database: the
// shared one named by DATABASE_URL. The rules (name order, checksums, one
// transaction per file, advisory lock) live in db/migrate-lib.mjs, shared
// with db/migrate-tenants.mjs so both scripts cannot drift apart.
//
// Run with: npm run db:migrate   (reads DATABASE_URL from .dev.vars)

import { migrateDatabase } from "./migrate-lib.mjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Add it to .dev.vars (local) or pass it in the shell.");
  process.exit(1);
}

try {
  const { ran } = await migrateDatabase({ connectionString: url });
  console.log(ran === 0 ? "Nothing to apply. Database is up to date." : `Applied ${ran} migration(s).`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
