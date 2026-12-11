import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";
import { checkShape, createOrderInput, fromCents, toCents } from "../src/order-create";

// No HYPERDRIVE in the test env, so any call that reached the write step would
// say "not configured". Input checks run first and never reach the database.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const TENANT: TenantContext = { orgId: "org-tests", userId: "user-tests", role: "member", tier: "shared" };

async function callMcp(params: object): Promise<any> {
  const res = await createTenantHandler(testEnv, TENANT)(
    new Request("https://example.com/mcp", { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(params) }),
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const base = { orderNumber: "ORD-1", customerEmail: "ali@a.test", items: [{ productName: "Green", quantity: 2 }] };

describe("create_order: registration and annotations", () => {
  it("is registered as a write tool, not read-only, and not destructive", async () => {
    const payload = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tool = (payload.result.tools as any[]).find((t) => t.name === "create_order");
    expect(tool).toBeDefined();
    expect(tool.annotations.readOnlyHint).toBe(false);
    expect(tool.annotations.destructiveHint).toBe(false);
    expect(tool.annotations.idempotentHint).toBe(false);
    expect(tool.annotations.openWorldHint).toBe(false);
  });

  it("asks for confirmation first, then refuses with a clear message when the database is not bound", async () => {
    const first = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_order", arguments: base } });
    expect(first.result.structuredContent.confirmationRequired).toBe(true);
    const payload = await callMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          ...base,
          confirmation: "ORD-1",
          confirmationState: first.result.structuredContent.confirmationState,
        },
      },
    });
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("not configured");
  });
});

describe("create_order: strict input", () => {
  it("accepts a valid order", () => {
    expect(createOrderInput.safeParse(base).success).toBe(true);
  });

  it("requires exactly one of customerEmail or customerName", () => {
    expect(createOrderInput.safeParse({ ...base, customerEmail: undefined }).success).toBe(false);
    expect(createOrderInput.safeParse({ ...base, customerName: "Ali" }).success).toBe(false);
    expect(createOrderInput.safeParse({ ...base, customerEmail: undefined, customerName: "Ali" }).success).toBe(true);
  });

  it("rejects unknown fields, including any company or price the model might try to send", () => {
    expect(createOrderInput.safeParse({ ...base, orgId: "org-b" }).success).toBe(false);
    expect(createOrderInput.safeParse({ ...base, items: [{ productName: "Green", quantity: 1, unitPrice: 0.01 }] }).success).toBe(false);
  });

  it("rejects quantities outside 1 to 1000 and non-whole quantities", () => {
    for (const quantity of [0, -1, 1001, 1.5]) {
      expect(createOrderInput.safeParse({ ...base, items: [{ productName: "Green", quantity }] }).success).toBe(false);
    }
  });

  it("rejects an empty order and one over 20 lines", () => {
    expect(createOrderInput.safeParse({ ...base, items: [] }).success).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => ({ productName: `P${i}`, quantity: 1 }));
    expect(createOrderInput.safeParse({ ...base, items: many }).success).toBe(false);
  });

  it("rejects a bad order number and a bad date", () => {
    expect(createOrderInput.safeParse({ ...base, orderNumber: "ORD 1;" }).success).toBe(false);
    expect(createOrderInput.safeParse({ ...base, orderDate: "2026-02-31" }).success).toBe(false);
  });

  it("rejects a customer email that is not an address, and an over-long one", () => {
    expect(createOrderInput.safeParse({ ...base, customerEmail: "not-an-address" }).success).toBe(false);
    expect(createOrderInput.safeParse({ ...base, customerEmail: `a@${"x".repeat(200)}.test` }).success).toBe(false);
  });

  it("flags a date before 2020 or in the future, and a repeated product", () => {
    const today = "2026-12-03";
    const early = checkShape({ ...base, orderDate: "2019-12-31" } as any, today);
    expect(early.map((i) => i.field)).toContain("orderDate");
    const future = checkShape({ ...base, orderDate: "2026-12-04" } as any, today);
    expect(future.map((i) => i.field)).toContain("orderDate");
    const dup = checkShape(
      { ...base, items: [{ productName: "Green", quantity: 1 }, { productName: "green", quantity: 2 }] } as any,
      today,
    );
    expect(dup[0].field).toBe("items[1].productName");
  });
});

describe("create_order: money", () => {
  it("adds prices in cents without floating-point drift", () => {
    expect(toCents("0.10") + toCents("0.20")).toBe(30);
    expect(fromCents(toCents("10.50") * 3)).toBe("31.50");
    expect(fromCents(5)).toBe("0.05");
  });
});
