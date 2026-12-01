import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

// SELF routes any host to the Worker under test, so a literal URL is fine.
const MCP_URL = "https://example.com/mcp";

// Streamable HTTP may answer with plain JSON or as a single SSE "data:" event.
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

const TOOLS_CALL = (name: string, args: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

// Input problems come back as a tool result with isError: true (the SDK's
// behavior here). The tests check exactly that, and that the message is useful.
function expectToolError(payload: any): string {
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError).toBe(true);
  return String(payload.result.content[0].text);
}

describe("list_notes", () => {
  it("returns an empty list when there are no notes", async () => {
    const payload = await callMcp(TOOLS_CALL("list_notes", {}));
    expect(payload.error).toBeUndefined();
    expect(payload.result.structuredContent.notes).toEqual([]);
    expect(payload.result.content[0].text).toBe("No notes yet.");
  });
});

describe("create_note", () => {
  it("creates a note and returns text + structured content", async () => {
    const payload = await callMcp(
      TOOLS_CALL("create_note", {
        title: "Ali wants pricing by Friday",
        body: "Call Ali at Karachi Foods to confirm the Friday delivery window.",
        tags: ["pricing", "follow-up"],
      }),
    );
    expect(payload.error).toBeUndefined();
    expect(payload.result.content[0].text).toMatch(/^Created note /);
    expect(payload.result.structuredContent.title).toBe("Ali wants pricing by Friday");
    expect(payload.result.structuredContent.tags).toEqual(["pricing", "follow-up"]);
    expect(payload.result.structuredContent.id).toBeTruthy();
  });

  it("rejects a title that is too long", async () => {
    const payload = await callMcp(
      TOOLS_CALL("create_note", { title: "A".repeat(121), body: "Short body." }),
    );
    expectToolError(payload);
  });

  it("rejects an invalid tag", async () => {
    const payload = await callMcp(
      TOOLS_CALL("create_note", { title: "Bad tag note", body: "Body.", tags: ["not-a-real-tag"] }),
    );
    expectToolError(payload);
  });

  it("rejects a missing body", async () => {
    const payload = await callMcp(TOOLS_CALL("create_note", { title: "No body" }));
    expectToolError(payload);
  });
});

describe("get_note", () => {
  it("returns a specific note by id", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "Target note", body: "The content" }),
    );
    const id = create.result.structuredContent.id;

    const payload = await callMcp(TOOLS_CALL("get_note", { id }));
    expect(payload.error).toBeUndefined();
    expect(payload.result.structuredContent.body).toBe("The content");
  });

  it("returns a recoverable not-found error for an unknown id", async () => {
    const payload = await callMcp(TOOLS_CALL("get_note", { id: "does-not-exist" }));
    expect(payload.error).toBeUndefined();
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toMatch(/not found/i);
    expect(payload.result.content[0].text).toMatch(/list_notes/);
  });
});

describe("delete_note", () => {
  it("refuses to delete without confirm: true", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "Keep me", body: "Still here" }),
    );
    const id = create.result.structuredContent.id;

    const payload = await callMcp(TOOLS_CALL("delete_note", { id, confirm: false }));
    expectToolError(payload);

    const still = await callMcp(TOOLS_CALL("get_note", { id }));
    expect(still.result.structuredContent.title).toBe("Keep me");
  });

  it("deletes a note when confirm is true and returns what was deleted", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "To delete", body: "will be gone" }),
    );
    const id = create.result.structuredContent.id;

    const payload = await callMcp(TOOLS_CALL("delete_note", { id, confirm: true }));
    expect(payload.error).toBeUndefined();
    expect(payload.result.structuredContent.deleted.id).toBe(id);

    const gone = await callMcp(TOOLS_CALL("get_note", { id }));
    expect(gone.result.isError).toBe(true);
  });
});

// Statelessness and no lost writes: 20 creates run at the same time, then every
// note must be readable by id and visible in the list. The old shared index
// could drop entries when creates overlapped; this check covers that.
describe("statelessness", () => {
  it("20 concurrent creates are all kept and readable", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i}`);
    const created = await Promise.all(
      titles.map((t) => callMcp(TOOLS_CALL("create_note", { title: t, body: "body" }))),
    );
    const ids = created.map((p) => p.result.structuredContent.id);

    const reads = await Promise.all(ids.map((id) => callMcp(TOOLS_CALL("get_note", { id }))));
    reads.forEach((p, i) => {
      expect(p.result.structuredContent.id).toBe(ids[i]);
      expect(p.result.structuredContent.title).toBe(titles[i]);
    });

    const list = await callMcp(TOOLS_CALL("list_notes", { limit: 100 }));
    const listedIds = new Set(list.result.structuredContent.notes.map((n: { id: string }) => n.id));
    ids.forEach((id) => expect(listedIds.has(id)).toBe(true));
  });
});
