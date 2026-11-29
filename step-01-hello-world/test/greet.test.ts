import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

// SELF.url is an RPC stub in the Workers test pool, not a string, so use a
// literal URL: SELF routes any host to the Worker under test.
const MCP_URL = "https://example.com/mcp";

// Streamable HTTP may answer with plain JSON or as a single SSE "data:" event.
// Read the JSON-RPC response from either.
async function callMcp(params: object): Promise<any> {
  const res = await SELF.fetch(MCP_URL, {
    method: "POST",
    headers: MCP_HEADERS,
    body: JSON.stringify(params),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

describe("greet tool", () => {
  it("answers 20 concurrent requests, each with its own name (no state shared between requests)", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Friend${i}`);

    const responses = await Promise.all(
      names.map((name, i) =>
        callMcp({
          jsonrpc: "2.0",
          id: i + 1,
          method: "tools/call",
          params: { name: "greet", arguments: { name } },
        }),
      ),
    );

    responses.forEach((payload, i) => {
      expect(payload.id).toBe(i + 1);
      expect(payload.result.content[0].text).toContain(`Hello, ${names[i]}!`);
    });
  });
});
