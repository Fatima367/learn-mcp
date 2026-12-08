// db/embed-policies.ts
//
// Loads the sales policies for one or more companies. Runs on YOUR machine, not
// in the Worker, because it needs the owner's database URL and a Workers AI
// token that never goes to Cloudflare as a Worker secret.
//
// Usage (from the step folder):
//   npm run embed -- <orgId>=<folder> [<orgId>=<folder> ...]
//   npm run embed -- --dry-run <orgId>=<folder>      split and count only, no network
//
//   <folder> is a directory under policies/, for example brightline-supply.
//   Every .md file in it becomes one document named after the file (discounts.md
//   becomes "discounts"). Each numbered rule becomes one passage.
//
// Order of work, so a failure never leaves a company half-loaded:
//   1. Read and split every file for every company. Any error stops here.
//   2. Embed every passage and product description (network, outside the transaction).
//   3. For each company, in one transaction: replace each document, then embed
//      any product descriptions still missing an embedding.
//
// Secrets: DATABASE_URL (owner, direct) comes from .dev.vars; WORKERS_AI_API_TOKEN
// and CLOUDFLARE_ACCOUNT_ID come from .env.embed. Neither value is printed.

import { readdir, readFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { forTenant } from "../src/db";
import { restEmbedderFromEnv, testEmbedder, type Embedder } from "../src/embedding";
import { embedProductDescriptions, replacePolicyDocument } from "../src/policy-queries";
import { splitRules, type Passage } from "../src/policy-split";

type Document = { name: string; passages: Passage[]; vectors?: number[][] };
type CompanyLoad = { orgId: string; folder: string; documents: Document[] };

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const pairs = args.filter((a) => a !== "--dry-run");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function readCompany(orgId: string, folder: string): Promise<CompanyLoad> {
  const dir = join("policies", folder);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    fail(`No folder named ${dir}. Folders live under policies/ (for example policies/brightline-supply).`);
  }
  const files = entries.filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) fail(`No .md files found in ${dir}.`);
  const documents: Document[] = [];
  for (const file of files) {
    const name = basename(file, ".md");
    const text = await readFile(join(dir, file), "utf8");
    const split = splitRules(text);
    if (!split.ok) fail(`${dir}/${file}: ${split.message}`);
    documents.push({ name, passages: split.passages });
  }
  return { orgId, folder, documents };
}

async function main(): Promise<void> {
  if (pairs.length === 0) fail("Usage: npm run embed -- <orgId>=<folder> [<orgId>=<folder> ...]");
  const targets = pairs.map((pair) => {
    const eq = pair.indexOf("=");
    if (eq < 1 || eq === pair.length - 1) fail(`Expected <orgId>=<folder>, got "${pair}".`);
    return { orgId: pair.slice(0, eq), folder: pair.slice(eq + 1) };
  });

  // 1. Read and split everything first.
  const loads: CompanyLoad[] = [];
  for (const t of targets) loads.push(await readCompany(t.orgId, t.folder));

  const counts = loads.map((l) => `${l.folder}: ${l.documents.length} documents, ${l.documents.reduce((n, d) => n + d.passages.length, 0)} rules`);
  console.log(`Split ok. ${counts.join("; ")}.`);
  if (dryRun) {
    console.log("Dry run: nothing embedded and nothing written.");
    return;
  }

  // 2. Embed. The test embedder is only for local checks of this script.
  const embedder: Embedder =
    process.env.EMBEDDER === "test" ? testEmbedder : restEmbedderFromEnv(process.env);
  for (const load of loads) {
    for (const doc of load.documents) {
      doc.vectors = await embedder.embed(doc.passages.map((p) => p.content));
    }
  }

  // 3. Write, one transaction per company.
  const url = process.env.DATABASE_URL;
  if (!url) fail("DATABASE_URL is not set. Put the OWNER direct connection string in .dev.vars.");
  for (const load of loads) {
    const written = await forTenant({ orgId: load.orgId, connectionString: url }, async (db) => {
      for (const doc of load.documents) {
        await replacePolicyDocument(db, load.orgId, doc.name, doc.passages, doc.vectors ?? [], embedder.model);
      }
      return embedProductDescriptions(db, embedder);
    });
    const rules = load.documents.reduce((n, d) => n + d.passages.length, 0);
    console.log(`${load.folder} (company ${load.orgId}): loaded ${load.documents.length} documents, ${rules} rules; embedded ${written} product descriptions with ${embedder.model}.`);
  }
}

main().catch((err: unknown) => {
  // Database errors carry a code and can echo row values, so only their name is
  // printed. Our own messages (a missing token, a bad vector) are safe to show.
  const isDatabaseError = typeof err === "object" && err !== null && "code" in err;
  const raw =
    err instanceof Error && !isDatabaseError ? err.message : err instanceof Error ? err.name : "unknown error";
  const detail = raw.replace(/\.$/, "");
  console.error(`Embedding failed: ${detail}. Companies that finished before this error keep their new policies; re-run for the rest.`);
  process.exit(1);
});
