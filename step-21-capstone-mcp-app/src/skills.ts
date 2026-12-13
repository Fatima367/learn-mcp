// src/skills.ts: serves the weekly review skill as an MCP resource (skill://).
// The text is bundled ahead of time from src/skills/ by scripts/build-widgets.mjs.
import type { McpServer } from "@modelcontextprotocol/server";
import { SKILL_FILES } from "./skills-generated";

export const SKILL_URIS = {
  weeklyReorderReview: "skill://stockroom/weekly-reorder-review",
} as const;

export function registerSkillResources(server: McpServer): void {
  const text = SKILL_FILES["weekly-reorder-review/1.0.0/SKILL.md"];
  if (!text) throw new Error("The weekly-reorder-review skill was not bundled. Run npm run build:widgets.");
  server.registerResource(
    "Weekly reorder review",
    SKILL_URIS.weeklyReorderReview,
    { description: "How to run the weekly stock review for this company.", mimeType: "text/markdown" },
    async () => ({ contents: [{ uri: SKILL_URIS.weeklyReorderReview, mimeType: "text/markdown", text }] }),
  );
}
