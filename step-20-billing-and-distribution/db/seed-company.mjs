// db/seed-company.mjs
//
// Copies the demo company 'demo-stockroom' into YOUR company, so your
// signed-in account can see the sample sales.
//
// Usage:  npm run db:seed -- <your-org-id>
//
// <your-org-id> is the company ID stored in D1 (the organization table). It must
// match exactly, because the MCP server finds rows by that ID.
//
// The script runs every statement in one transaction. If one fails, nothing is
// copied. Running it twice is safe: rows that already exist are skipped.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const DEMO_ORG = "demo-stockroom";
const targetOrg = process.argv[2];

if (!targetOrg) {
  console.error("Usage: npm run db:seed -- <your-org-id>");
  process.exit(1);
}
if (targetOrg === DEMO_ORG) {
  console.error("Refusing to copy the demo company into itself. Pass your own org ID.");
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Add it to .dev.vars or pass it in the shell.");
  process.exit(1);
}

console.log(`Copying demo data into org "${targetOrg}" on host: ${new URL(url).host}`);

// The SQL file is split into blocks, each tagged "-- @@ demo" or "-- @@ target".
// Row-level security applies to the owner too, so each block sets the company
// it runs for, with set_config(..., true): the setting lasts for this
// transaction only. Demo blocks read the demo rows; target blocks write yours.
const sqlFile = await readFile(join(import.meta.dirname, "seed", "copy_demo_company.sql"), "utf8");
const blocks = sqlFile
  .split(/^-- @@ (demo|target)\s*$/m)
  .slice(1)
  .reduce((acc, _, i, arr) => (i % 2 === 0 ? [...acc, { tag: arr[i], sql: arr[i + 1].trim() }] : acc), []);

const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("Connection error:", err.message));
await client.connect();

try {
  await client.query("begin");
  for (const block of blocks) {
    const company = block.tag === "demo" ? DEMO_ORG : targetOrg;
    await client.query("select set_config('app.tenant_id', $1, true)", [company]);
    await client.query(block.sql, block.tag === "target" ? [targetOrg] : []);
  }
  await client.query("commit");
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error("Seed failed and was rolled back. Check the database logs for details.");
  console.error(`Error code: ${err.code ?? "unknown"}`);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}

const { rows } = await (async () => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("select set_config('app.tenant_id', $1, false)", [targetOrg]);
    return await c.query(
      `select (select count(*)::int from sales.orders where org_id = $1) as orders,
              (select count(*)::int from sales.order_items where org_id = $1) as order_items`,
      [targetOrg],
    );
  } finally {
    await c.end();
  }
})();
console.log(`Done. Company "${targetOrg}" now has ${rows[0].orders} orders and ${rows[0].order_items} order lines.`);
