// src/index.ts
//
// Cloudflare Workers entry point. Routes /mcp requests to the MCP handler.
// The handler is built inside fetch() so the Worker's real env (which holds
// the NOTES KV binding) is in scope. Nothing is kept between requests, so the
// server stays stateless.

import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer, type Env } from "./server";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }
    const handler = createMcpHandler(() => createServer(env));
    return handler.fetch(request);
  },
};
