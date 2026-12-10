import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import { DRAFT_MAX_LINES, RATE_LIMIT } from "../src/user-state";
import { userStateStub } from "../src/user-state-helper";
import type { TenantContext } from "../src/tenant";

// No database here: HYPERDRIVE is removed, so anything that needs Neon reports "not configured".
// The draft lives in UserState, which runs in the test runtime, so drafts and limits are real.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const uid = () => Math.random().toString(36).slice(2, 10);

async function call(t: TenantContext, name: string, args: object = {}): Promise<any> {
  const res = await createTenantHandler(testEnv, t)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text).result;
}

async function tools(t: TenantContext): Promise<any[]> {
  const res = await createTenantHandler(testEnv, t)(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text).result.tools;
}

describe("draft tools: keep the draft in UserState", () => {
  it("add_to_draft then view_draft shows the line, and merges repeats", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    await call(t, "add_to_draft", { productName: "Desk Lamp LED", quantity: 2 });
    const second = await call(t, "add_to_draft", { productName: "desk lamp led", quantity: 3 });
    expect(second.content[0].text).toContain("× 5");
    const view = await call(t, "view_draft");
    expect(view.content[0].text).toContain("Desk Lamp LED × 5");
  });

  it("clear_draft asks first, then empties the draft with the sealed state", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    await call(t, "add_to_draft", { productName: "Wireless Mouse", quantity: 1 });
    const first = await call(t, "clear_draft");
    expect(first.structuredContent.confirmationRequired).toBe(true);
    expect(first.structuredContent.confirmationWord).toBe("CLEAR");
    // Nothing has changed yet.
    expect((await call(t, "view_draft")).content[0].text).toContain("Wireless Mouse");
    const second = await call(t, "clear_draft", {
      confirmation: "CLEAR",
      confirmationState: first.structuredContent.confirmationState,
    });
    expect(second.isError).toBeUndefined();
    expect((await call(t, "view_draft")).content[0].text).toBe("The draft is empty.");
  });

  it("refuses a draft with more than the line limit, and says nothing was added", async () => {
    // Checked on the object directly: going through the tools would hit the per-minute write limit first.
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    const stub = userStateStub(env, t);
    for (let i = 0; i < DRAFT_MAX_LINES; i++) await stub.addLine({ productName: `Product ${i}`, quantity: 1 }, Date.now());
    const over = await stub.addLine({ productName: "One too many", quantity: 1 }, Date.now());
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.message).toContain("at most 20");
      expect(over.message).toContain("Nothing was added");
    }
    expect((await stub.getDraft())?.lines).toHaveLength(DRAFT_MAX_LINES);
  });

  it("submit_draft keeps the draft when the order cannot be saved (no database here)", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    await call(t, "add_to_draft", { productName: "Printer Paper A4 (ream)", quantity: 4 });
    const first = await call(t, "submit_draft", { orderNumber: "ORD-T-1", customerEmail: "ops@example.com" });
    expect(first.structuredContent.confirmationWord).toBe("ORD-T-1");
    const submitted = await call(t, "submit_draft", {
      orderNumber: "ORD-T-1",
      customerEmail: "ops@example.com",
      confirmation: "ORD-T-1",
      confirmationState: first.structuredContent.confirmationState,
    });
    expect(submitted.isError).toBe(true);
    expect(submitted.content[0].text).toContain("not configured");
    // The draft is cleared only after the order is saved, so it must still be here.
    expect((await call(t, "view_draft")).content[0].text).toContain("Printer Paper A4 (ream) × 4");
  });

  it("submit_draft refuses an empty draft before anything else", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    const r = await call(t, "submit_draft", { orderNumber: "ORD-T-2", customerEmail: "ops@example.com" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("empty");
  });

  it("annotations: view_draft is read-only; the other three are writes, and clear is destructive", async () => {
    const list = await tools({ orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" });
    const ann = (n: string) => list.find((t) => t.name === n)?.annotations;
    expect(ann("view_draft").readOnlyHint).toBe(true);
    for (const n of ["add_to_draft", "clear_draft", "submit_draft"]) expect(ann(n).readOnlyHint, n).toBe(false);
    expect(ann("clear_draft").destructiveHint).toBe(true);
    expect(ann("submit_draft").destructiveHint).toBe(false);
  });

  it("the write limit applies to draft tools: call 21 in a minute is refused, with a retry time", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    for (let i = 0; i < RATE_LIMIT.writes; i++) await call(t, "clear_draft");
    const limited = await call(t, "clear_draft");
    expect(limited.isError).toBe(true);
    expect(limited.content[0].text).toContain("Try again in");
    expect(limited.content[0].text).toContain("Nothing was changed");
    // Reads are not limited.
    expect(await call(t, "view_draft")).toBeDefined();
  });

  it("a member can use the draft tools: they are not admin-only", async () => {
    const t: TenantContext = { orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" };
    const r = await call(t, "add_to_draft", { productName: "Ballpoint Pen (box of 10)", quantity: 1 });
    expect(r.isError).toBeUndefined();
  });
});
