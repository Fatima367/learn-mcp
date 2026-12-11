// Part 1: choice-only. Reads the staging server's tool definitions, sends each
// prompt to the Claude API with those tools, and checks which tool and arguments
// the model CHOSE. Nothing is executed: no MCP tool is ever called.

import { requireEnv, loadPrompts, stagingTools, score, table, writeResult, MODEL, API } from "./lib.mjs";

const url = requireEnv("STAGING_MCP_URL");
const token = requireEnv("STAGING_MCP_TOKEN");
const apiKey = requireEnv("ANTHROPIC_API_KEY");

const tools = (await stagingTools(url, token)).map((t) => ({
  name: t.name,
  description: t.description ?? "",
  input_schema: t.inputSchema ?? { type: "object", properties: {} },
}));
console.log(`Loaded ${tools.length} tools from staging.`);

const rows = [];
for (const p of loadPrompts()) {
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
  rows.push({ id: p.id, persona: p.persona, expected: p.expected_tool ?? "(no tool)", ...s });
  console.log(`${s.pass ? "PASS" : "FAIL"} ${p.id} -> ${s.chosen}`);
}

const passed = rows.filter((r) => r.pass).length;
// Machine-readable result for the release gate (scripts/eval-gate.mjs).
writeResult("./results/latest-choice.json", JSON.stringify({ model: MODEL, passed, total: rows.length, pass_rate: passed / rows.length, at: new Date().toISOString() }, null, 2));
const md = `# Choice-only eval (${new Date().toISOString().slice(0, 10)})\n\nModel: \`${MODEL}\`. Tools: ${tools.length} from staging tools/list. No tool was executed.\n\nScore: ${passed}/${rows.length}\n\n${table(rows)}`;
writeResult("./results/latest-choice.md", md);
console.log(`Score ${passed}/${rows.length}`);
