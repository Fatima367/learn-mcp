// src/server.ts
//
// Builds a fresh MCP server for every request. Nothing about a request is
// kept in module scope, so each copy of the Worker can answer any request —
// the stateless model required by MCP 2026-07-28 and by Cloudflare Workers.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Called on EVERY request. Build everything per request here; keep nothing at module level.
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "0.1.0" },
    {
      instructions:
        "Stockroom sales assistant — greet someone by name, or get the current time.",
    },
  );

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: {
        name: z.string().describe("The person to greet."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to Stockroom.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current time, optionally in an IANA time zone.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("IANA time zone, e.g. Europe/London. Defaults to UTC."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      let text: string;
      try {
        text = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: zone,
        }).format(new Date());
      } catch {
        return {
          content: [{ type: "text", text: `Unknown timezone: ${zone}` }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text }] };
    },
  );

  return server;
}