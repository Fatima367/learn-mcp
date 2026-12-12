// Part 2: a short run of READ-ONLY prompts with the staging server attached through
// the Claude API MCP connector. The connector really runs the tools it calls, so
// only read-only tools are allowed here. Widgets are NOT checked by this script:
// the API returns no UI, so widgets are checked in the manual pass.

import { requireEnv, loadPrompts, score, table, writeResult, MODEL, API } from "./lib.mjs";

const url = requireEnv("STAGING_MCP_URL");
const token = requireEnv("STAGING_MCP_TOKEN");
const apiKey = requireEnv("ANTHROPIC_API_KEY");

// Beta header for the MCP connector. Verify against
// https://platform.claude.com/docs/en/agents-and-tools/mcp-connector before running.
const MCP_BETA = process.env.MCP_CONNECTOR_BETA ?? "mcp-client-2025-04-04";

const readOnly = new Set(["list_orders", "get_sales_summary", "search_sales_policy", "find_products", "view_draft", "list_recent_events", "list_my_companies", "show_order_form", "get_report_status", "describe_schema", "get_company_settings", "list_notes", "get_note", "list_company_members"]);
const prompts = loadPrompts().filter((p) => p.connector_run && p.read_only);

const rows = [];
for (const p of prompts) {
  const res = await fetch(API, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": MCP_BETA,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1000,
      mcp_servers: [{ type: "url", url, name: "staging", authorization_token: token }],
      tools: [{
        type: "mcp_toolset",
        mcp_server_name: "staging",
        default_config: { enabled: false },
        configs: Object.fromEntries([...readOnly].map((n) => [n, { enabled: true }])),
      }],
      messages: [{ role: "user", content: p.prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Connector run failed on prompt ${p.id}: HTTP ${res.status}`);
  const data = await res.json();
  const uses = data.content.filter((b) => b.type === "mcp_tool_use");
  const s = score(p, uses);
  rows.push({ id: p.id, persona: p.persona, expected: p.expected_tool, ...s });
  console.log(`${s.pass ? "PASS" : "FAIL"} ${p.id} -> ${s.chosen}`);
}

const passed = rows.filter((r) => r.pass).length;
const md = `# Connector run, read-only (${new Date().toISOString().slice(0, 10)})\n\nModel: \`${MODEL}\`. Read-only tools only. Widgets NOT checked here (see the manual pass).\n\nScore: ${passed}/${rows.length}\n\n${table(rows)}`;
writeResult("./results/latest-connector.md", md);
console.log(`Score ${passed}/${rows.length}`);
