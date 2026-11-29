// src/index.ts
//
// Cloudflare Workers entry point. Creates the stateless MCP handler once at
// module level, then delegates /mcp requests to it. The handler calls the
// factory (createServer) for each request, so a fresh McpServer is built
// every time — no request state ever leaks into module scope.

import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. For each request the handler calls createServer() to make a fresh McpServer.
const handler = createMcpHandler(() => createServer());

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
};
