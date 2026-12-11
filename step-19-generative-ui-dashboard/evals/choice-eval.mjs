// Part 1: choice-only. Reads the staging server's tool definitions, sends each
// prompt to the Claude API with those tools, and checks which tool and arguments
// the model CHOSE. Nothing is executed: no MCP tool is ever called.

import { requireEnv, loadPrompts, stagingTools, score, table, writeResult, MODEL, API } from "./lib.mjs";
import { readFileSync } from "node:fs";

const url = requireEnv("STAGING_MCP_URL");
const token = requireEnv("STAGING_MCP_TOKEN");
const apiKey = requireEnv("ANTHROPIC_API_KEY");

const rawTools = await stagingTools(url, token);
const byName = Object.fromEntries(rawTools.map((t) => [t.name, t]));
const tools = rawTools.map((t) => ({
  name: t.name,
  description: t.description ?? "",
  input_schema: t.inputSchema ?? { type: "object", properties: {} },
}));
console.log(`Loaded ${tools.length} tools from staging.`);

const rows = [];
const promptFile = process.env.PROMPTS_FILE ?? "";
const prompts = promptFile ? JSON.parse(readFileSync(promptFile, "utf8")).prompts : loadPrompts();
for (const p of prompts) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1000,
      tools,
      messages: [{ role: "user", content: p.prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Claude API error on prompt ${p.id}: HTTP ${res.status}`);
  const data = await res.json();
  const uses = data.content.filter((b) => b.type === "tool_use");
  const s = score(p, uses);
  // Widget check (opt-in per prompt file): the chosen tool must open the expected widget, or none.
  if (p.check_widget && s.pass) {
    const chosen = uses[0] ? byName[uses[0].name] : undefined;
    const uri = chosen?._meta?.ui?.resourceUri ?? null;
    if (uri !== p.expected_widget) { s.pass = false; s.chosen += ` (widget ${uri ?? "none"} != ${p.expected_widget ?? "none"})`; }
  }
  rows.push({ id: p.id, persona: p.persona, expected: p.expected_tool ?? "(no tool)", ...s });
  console.log(`${s.pass ? "PASS" : "FAIL"} ${p.id} -> ${s.chosen}`);
}

const passed = rows.filter((r) => r.pass).length;
// Machine-readable result for the release gate (scripts/eval-gate.mjs).
writeResult(promptFile ? "./results/latest-choice-dashboard.json" : "./results/latest-choice.json", JSON.stringify({ model: MODEL, passed, total: rows.length, pass_rate: passed / rows.length, at: new Date().toISOString() }, null, 2));
const md = `# Choice-only eval (${new Date().toISOString().slice(0, 10)})\n\nModel: \`${MODEL}\`. Tools: ${tools.length} from staging tools/list. No tool was executed.\n\nScore: ${passed}/${rows.length}\n\n${table(rows)}`;
writeResult(promptFile ? "./results/latest-choice-dashboard.md" : "./results/latest-choice.md", md);
console.log(`Score ${passed}/${rows.length}`);
