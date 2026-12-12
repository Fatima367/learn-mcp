// The /mcp route must be protected. These tests go through the real Worker, so
// they cover the wiring (token check, discovery metadata) rather than the tools.

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("/mcp without a token", () => {
  it("returns 401 with a WWW-Authenticate challenge", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    // RFC 9728: tell the client where the protected-resource metadata lives.
    expect(challenge).toContain("resource_metadata");

    // A browser must be able to read that challenge, so the CORS headers are on
    // the 401 as well as on successful responses.
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
  });
});

describe("discovery metadata", () => {
  it("serves protected-resource metadata naming this server", async () => {
    const res = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(JSON.stringify(body)).toContain("/mcp");
  });
});

describe("CORS", () => {
  it("answers the preflight for browser-based MCP hosts", async () => {
    const res = await SELF.fetch("https://example.com/mcp", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    // Bearer tokens only: credentials must never be allowed.
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });
});

describe("sign-in and consent pages", () => {
  it("cannot be framed and leak no referrer", async () => {
    const res = await SELF.fetch("https://example.com/consent");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
