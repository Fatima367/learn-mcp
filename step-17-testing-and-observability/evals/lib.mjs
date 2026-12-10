// Shared helpers for the evals. Reads secrets from the environment only (npm run
// loads .dev.vars). Never prints a key or token.

import { readFileSync, existsSync } from "node:fs";

export const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
export const API = "https://api.anthropic.com/v1/messages";

export function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. Put it in .dev.vars (local only, never committed).`);
    process.exit(1);
  }
  return v;
}

export function loadPrompts() {
  return JSON.parse(readFileSync(new URL("./prompts.json", import.meta.url), "utf8")).prompts;
}

/** Reads the staging server's tools/list over MCP JSON-RPC. Returns the tool array. */
export async function stagingTools(url, token) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`tools/list failed: HTTP ${res.status}`);
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const body = JSON.parse(line ? line.slice(5).trim() : text);
  return body.result.tools;
}

/** Scores one reply. A null expected tool means the model should NOT call a tool. */
export function score(prompt, toolUses) {
  const names = toolUses.map((t) => t.name);
  if (prompt.expected_tool === null) {
    return { pass: names.length === 0, chosen: names.join(", ") || "(none: asked or refused)", argsOk: true };
  }
  const hit = toolUses.find((t) => t.name === prompt.expected_tool);
  if (!hit) return { pass: false, chosen: names.join(", ") || "(none)", argsOk: false };
  const keys = Object.keys(hit.input ?? {});
  const argsOk = prompt.expected_arg_keys.every((k) => keys.includes(k));
  return { pass: argsOk, chosen: hit.name, argsOk };
}

export function table(rows) {
  const head = "| # | persona | expected | chosen | args | result |\n|---|---|---|---|---|---|\n";
  return head + rows.map((r) => `| ${r.id} | ${r.persona} | ${r.expected} | ${r.chosen} | ${r.argsOk ? "ok" : "missing"} | ${r.pass ? "PASS" : "FAIL"} |`).join("\n") + "\n";
}

export function writeResult(file, markdown) {
  const url = new URL(file, import.meta.url);
  import("node:fs").then((fs) => fs.writeFileSync(url, markdown));
  console.log(`Wrote ${file}`);
}
