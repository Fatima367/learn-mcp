// db/tests/plants/plant.mjs
//
// Plants one of three bugs so the matrix can be shown to catch it, then
// restores the original code. The originals are kept in db/tests/plants/.backup.
//
//   node db/tests/plants/plant.mjs apply bug1|bug2|bug3
//   node db/tests/plants/plant.mjs revert bug1|bug2|bug3
//
// bug1  a policy whose WITH CHECK is true (in the database, applied as the owner)
// bug2  a tool query run outside forTenant, on a connection with no company set
// bug3  a list query with no org_id filter (row-level security still hides rows)

import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const [action, bug] = process.argv.slice(2);
const root = process.cwd();
const backupDir = join(root, "db/tests/plants/.backup");
mkdirSync(backupDir, { recursive: true });

const codeBugs = {
  bug2: {
    files: ["src/order-tools.ts", "src/db.ts"],
    edits: {
      "src/order-tools.ts": [
        [
          "const result = await runQuery(env, tenant, async (db) => {\n        const r = await db.query(LIST_ORDERS_SQL",
          "const result = await runQueryWithoutTenant(env, async (db) => {\n        const r = await db.query(LIST_ORDERS_SQL",
        ],
        [
          'import { forTenant, scopeFor, dbErrorFields } from "./db";',
          'import { forTenant, scopeFor, dbErrorFields, runQueryWithoutTenant } from "./db";',
        ],
      ],
      "src/db.ts": [
        [
          "// forTenant(ctx, fn): one transaction, one company.",
          `// PLANTED BUG 2: a query run outside forTenant. No company is set, so the
// connector sees nothing, and any code path that forgets forTenant gets this.
export async function runQueryWithoutTenant<T>(
  env: DbEnv,
  job: (client: Client) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  const connectionString = connectionStringFor(env);
  if (!connectionString) return { ok: false, message: "not configured" };
  try {
    return { ok: true, value: await withDb({ connectionString }, job) };
  } catch (err) {
    return { ok: false, message: "unavailable" };
  }
}

// forTenant(ctx, fn): one transaction, one company.`,
        ],
      ],
    },
  },
  bug3: {
    files: ["src/order-queries.ts"],
    edits: {
      "src/order-queries.ts": [["where o.org_id = $1\n", "where $1::text is not null\n"]],
    },
  },
};

function backupOf(file) {
  return join(backupDir, file.replaceAll("/", "__") + ".orig");
}

if (bug === "bug1") {
  const owner = new pg.Client({ connectionString: process.env.DATABASE_TEST_OWNER_URL });
  await owner.connect();
  // Same single-session note as matrix.test.ts: the local PGlite harness needs SET ROLE.
  if (process.env.DATABASE_TEST_SINGLE_SESSION === "1") await owner.query("set role neondb_owner");
  const check = action === "apply" ? "true" : "org_id = current_setting('app.tenant_id', true)";
  await owner.query(
    `alter policy tenant_isolation on sales.orders
       using (org_id = current_setting('app.tenant_id', true))
       with check (${check})`,
  );
  await owner.end();
  console.log(`bug1 ${action === "apply" ? "planted: sales.orders WITH CHECK is true" : "reverted"}`);
} else if (codeBugs[bug]) {
  const spec = codeBugs[bug];
  for (const file of spec.files) {
    const path = join(root, file);
    if (action === "apply") {
      if (!existsSync(backupOf(file))) copyFileSync(path, backupOf(file));
      let text = readFileSync(path, "utf8");
      for (const [from, to] of spec.edits[file] ?? []) {
        const n = text.split(from).length - 1;
        if (n !== 1) throw new Error(`${bug}: expected one match in ${file}, found ${n}`);
        text = text.replace(from, to);
      }
      writeFileSync(path, text);
    } else {
      copyFileSync(backupOf(file), path);
    }
  }
  console.log(`${bug} ${action === "apply" ? "planted" : "reverted"}`);
} else {
  console.error("usage: plant.mjs apply|revert bug1|bug2|bug3");
  process.exit(1);
}
