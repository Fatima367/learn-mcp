import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

// SELF routes any host to the Worker under test, so a literal URL is fine.
const MCP_URL = "https://example.com/mcp";

// The caller these tests act as. In production the same values come from the
// verified access token plus a fresh membership lookup (src/tenant.ts).
const TENANT: TenantContext = { orgId: "org-tests", userId: "user-tests", role: "owner", tier: "shared" };

// Streamable HTTP may answer with plain JSON or as a single SSE "data:" event.
async function callMcp(params: object): Promise<any> {
  const res = await createTenantHandler(env, TENANT)(
    new Request(MCP_URL, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(params),
    }),
  );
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

const RESOURCES_LIST = {
  jsonrpc: "2.0",
  id: 2,
  method: "resources/list",
};

const RESOURCES_READ = (uri: string) => ({
  jsonrpc: "2.0",
  id: 3,
  method: "resources/read",
  params: { uri },
});

const PROMPTS_LIST = {
  jsonrpc: "2.0",
  id: 4,
  method: "prompts/list",
};

const PROMPTS_GET = (name: string, args?: object) => ({
  jsonrpc: "2.0",
  id: 5,
  method: "prompts/get",
  params: { name, arguments: args ?? {} },
});

// claude.ai sends prompts/get without an `arguments` field at all when every
// argument is optional. This is the exact request shape it makes.
const PROMPTS_GET_NO_ARGUMENTS = (name: string) => ({
  jsonrpc: "2.0",
  id: 6,
  method: "prompts/get",
  params: { name },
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
  it("does not delete on the first call; it explains and offers a sealed confirmation", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "Keep me", body: "Still here" }),
    );
    const id = create.result.structuredContent.id;

    const payload = await callMcp(TOOLS_CALL("delete_note", { id }));
    expect(payload.error).toBeUndefined();
    expect(payload.result.structuredContent.confirmationRequired).toBe(true);
    expect(payload.result.structuredContent.confirmationWord).toBe("DELETE");
    expect(payload.result.structuredContent.confirmationState).toMatch(/^v1\./);

    const still = await callMcp(TOOLS_CALL("get_note", { id }));
    expect(still.result.structuredContent.title).toBe("Keep me");
  });

  it("deletes a note on the second call with the sealed state and the typed word", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "To delete", body: "will be gone" }),
    );
    const id = create.result.structuredContent.id;

    const first = await callMcp(TOOLS_CALL("delete_note", { id }));
    const { confirmationState } = first.result.structuredContent;

    const payload = await callMcp(
      TOOLS_CALL("delete_note", { id, confirmation: "DELETE", confirmationState }),
    );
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

describe("resources", () => {
  it("lists note resources", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "Resource note", body: "Body for resource test" }),
    );
    const id = create.result.structuredContent.id;

    const list = await callMcp(RESOURCES_LIST);
    expect(payloadError(list)).toBeUndefined();
    const uris = list.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toContain(`note://${id}`);
  });

  it("reads a note resource by uri", async () => {
    const create = await callMcp(
      TOOLS_CALL("create_note", { title: "Read me", body: "Resource body text" }),
    );
    const id = create.result.structuredContent.id;

    const read = await callMcp(RESOURCES_READ(`note://${id}`));
    expect(read.result.contents[0].uri).toBe(`note://${id}`);
    expect(read.result.contents[0].text).toContain("Read me");
    expect(read.result.contents[0].text).toContain("Resource body text");
  });
});

describe("prompts", () => {
  it("lists summarize_notes prompt", async () => {
    const list = await callMcp(PROMPTS_LIST);
    expect(payloadError(list)).toBeUndefined();
    const names = list.result.prompts.map((p: { name: string }) => p.name);
    expect(names).toContain("summarize_notes");
  });

  it("gets summarize_notes prompt with optional tag", async () => {
    const get = await callMcp(PROMPTS_GET("summarize_notes", { tag: "pricing" }));
    expect(get.result.messages[0].content.text).toContain("pricing");
    expect(get.result.messages[0].role).toBe("user");
  });

  it("gets summarize_notes prompt when the client sends no arguments at all", async () => {
    const get = await callMcp(PROMPTS_GET_NO_ARGUMENTS("summarize_notes"));
    expect(payloadError(get)).toBeUndefined();
    expect(get.result.messages[0].role).toBe("user");
    expect(get.result.messages[0].content.text).toContain("summarize the notes");
  });
});

function payloadError(payload: any): string | undefined {
  if (payload.error) return String(payload.error);
  if (payload.result?.isError) return String(payload.result.content[0]?.text);
  return undefined;
}
