// evals/run-retrieval.ts
//
// Measures retrieval against the fixed question set in evals/retrieval.json.
// Two numbers, both must not drop below evals/retrieval-baseline.json:
//   found     answerable questions whose expected document and line are in the top three
//   abstained questions the policies don't answer that correctly return no passage
//
// It ranks passages in memory with the same rule as the database search
// (rankInMemory), so it runs without a database. The SQL itself is tested
// against a real database (db/tests/policy-search.test.ts).
//
//   npm run eval:retrieval                  CI: the test embedder, no network
//   EMBEDDER=workers-ai npm run eval:retrieval
//                                           the real model (needs .env.embed)
//   npm run eval:retrieval -- --write-baseline   record the current numbers
//
// Passages come from policies/<company>/, the same files npm run embed loads.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { restEmbedderFromEnv, testEmbedder, type Embedder } from "../src/embedding";
import { rankInMemory, type MemoryPassage } from "../src/policy-queries";
import { splitRules } from "../src/policy-split";

type Expect = { document: string; line: number } | "abstain";
type Question = { id: string; company: string; question: string; expect: Expect };
type Baseline = { found: number; abstained: number };

const QUESTIONS = "evals/retrieval.json";
const BASELINE = "evals/retrieval-baseline.json";

async function loadPassages(company: string, embedder: Embedder): Promise<MemoryPassage[]> {
  const dir = join("policies", company);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const rows: { document: string; line: number; content: string }[] = [];
  for (const file of files) {
    const split = splitRules(await readFile(join(dir, file), "utf8"));
    if (!split.ok) throw new Error(`${dir}/${file}: ${split.message}`);
    for (const p of split.passages) rows.push({ document: basename(file, ".md"), line: p.line, content: p.content });
  }
  const vectors = await embedder.embed(rows.map((r) => r.content));
  return rows.map((r, i) => ({ ...r, similarity: 0, embedding: vectors[i] }));
}

async function main(): Promise<void> {
  const writeBaseline = process.argv.includes("--write-baseline");
  const embedder: Embedder = process.env.EMBEDDER === "test" ? testEmbedder : restEmbedderFromEnv(process.env);
  const questions = JSON.parse(await readFile(QUESTIONS, "utf8")) as Question[];

  const companies = [...new Set(questions.map((q) => q.company))];
  const passagesByCompany = new Map<string, MemoryPassage[]>();
  for (const company of companies) passagesByCompany.set(company, await loadPassages(company, embedder));

  let answerable = 0;
  let found = 0;
  let abstainQuestions = 0;
  let abstained = 0;
  console.log(`Embedder: ${embedder.model} (floor ${embedder.minSimilarity})`);
  for (const q of questions) {
    const [vector] = await embedder.embed([q.question]);
    const hits = rankInMemory(passagesByCompany.get(q.company) ?? [], vector, embedder.minSimilarity);
    const expect = q.expect;
    let verdict: string;
    if (expect === "abstain") {
      abstainQuestions++;
      const ok = hits.length === 0;
      if (ok) abstained++;
      verdict = ok ? "abstained (correct)" : `answered wrongly: ${hits[0].document} line ${hits[0].line}`;
    } else {
      answerable++;
      const ok = hits.some((h) => h.document === expect.document && h.line === expect.line);
      if (ok) found++;
      const top = hits.map((h) => `${h.document}:${h.line}`).join(", ") || "none";
      verdict = `${ok ? "found" : "MISSED"} (expected ${expect.document}:${expect.line}; top ${top})`;
    }
    console.log(`${q.id.padEnd(6)} ${verdict}`);
  }

  console.log(`\nFound in the top three: ${found} of ${answerable}.`);
  console.log(`Correct abstentions:    ${abstained} of ${abstainQuestions}.`);

  if (writeBaseline) {
    await writeFile(BASELINE, JSON.stringify({ found, abstained }, null, 2) + "\n");
    console.log(`Baseline written to ${BASELINE}.`);
    return;
  }

  const baseline = JSON.parse(await readFile(BASELINE, "utf8")) as Baseline;
  const failures: string[] = [];
  if (found < baseline.found) failures.push(`found dropped from ${baseline.found} to ${found}`);
  if (abstained < baseline.abstained) failures.push(`abstentions dropped from ${baseline.abstained} to ${abstained}`);
  if (failures.length > 0) {
    console.error(`Retrieval regressed: ${failures.join("; ")}.`);
    process.exit(1);
  }
  console.log("Retrieval holds the baseline.");
}

main().catch((err: unknown) => {
  console.error(`Retrieval eval failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
