// src/tool-bad-design.ts
//
// Deliberately BAD example of a tool. This file exists to be compared against
// the good "list_notes" tool in notes-tool-design-comparison.md. It is NOT
// registered on the MCP server — the server only registers the good tools.
//
// What makes this bad:
//  - Vague name ("handle" — meaningless to a model)
//  - No description — the model has no idea what it does or when to call it
//  - Loose inputSchema — `z.any()` accepts every possible input
//  - No outputSchema — the model cannot rely on the result shape
//  - Returns only text, no structuredContent — nothing machine-readable
//  - Mutates shared state without an annotation — hosts cannot know it writes
//  - Names its input parameter "data" — no hint about what belongs inside
//
// It is kept type-correct (so the project still typechecks) but intentionally
// weak at the MCP-contract level — that is the point of the comparison.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const badServer = new McpServer({
  name: "learn-mcp-step-02",
  version: "0.1.0",
});

// Bad tool: vague name. Kept out of the real server; this file exists only
// as a comparison against the good tools in server.ts.
badServer.registerTool(
  "handle",
  {
    // Bad: no description whatsoever — the model has no signal about when to call this
    inputSchema: {
      // Bad: "data" accepts ANY shape and has no length limits or constraint
      data: z.any().describe("your stuff"),
    },
    // Bad: outputSchema is intentionally omitted so the result shape is opaque
    annotations: { readOnlyHint: false },
  },
  // Bad: parameter typed as `any` (no shape hint for the model)
  async (args: { data: any }) => {
    // Bad: we ignore the shape of the data entirely and just forward it.
    // A real tool validates this at the schema level before acting.
    const payload = args.data;
    // Bad: no structuredContent — only human text, nothing machine-readable
    return {
      content: [{ type: "text" as const, text: "done: " + JSON.stringify(payload) }],
    };
  },
);

export {};
