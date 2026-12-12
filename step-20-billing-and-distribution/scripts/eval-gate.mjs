// eval-gate.mjs: the release gate for the eval pass rate.
// Reads evals/results/latest-choice.json (written by choice-eval.mjs) and
// evals/baseline.json. It FAILS (exit 1) when:
//   - there is no result file (the eval did not run),
//   - the baseline is not set yet (fail closed: production is blocked until a human sets it),
//   - the pass rate is more than MAX_DROP below the baseline.
// The threshold is in percentage points: 0.05 = five points.
import { readFileSync, existsSync } from "node:fs";

const MAX_DROP = Number(process.env.EVAL_MAX_DROP ?? 0.05);
const resultPath = new URL("../evals/results/latest-choice.json", import.meta.url);
const basePath = new URL("../evals/baseline.json", import.meta.url);

if (!existsSync(resultPath)) { console.error("gate: no eval result file. The eval did not run. Blocking."); process.exit(1); }
const result = JSON.parse(readFileSync(resultPath, "utf8"));
const base = existsSync(basePath) ? JSON.parse(readFileSync(basePath, "utf8")) : { pass_rate: null };
if (typeof base.pass_rate !== "number") {
  console.error("gate: evals/baseline.json has no pass_rate. Set it after a good run (see RELEASE.md). Blocking.");
  process.exit(1);
}
const floor = base.pass_rate - MAX_DROP;
const line = `gate: pass rate ${(result.pass_rate * 100).toFixed(1)}% (${result.passed}/${result.total}), baseline ${(base.pass_rate * 100).toFixed(1)}%, floor ${(floor * 100).toFixed(1)}%`;
if (result.pass_rate < floor) { console.error(`${line}. BLOCKED: pass rate dropped too far.`); process.exit(1); }
console.log(`${line}. OK.`);
