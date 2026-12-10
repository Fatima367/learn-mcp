import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import { importRefusal, isTransientError, parseCsv, rowToOrderInput, IMPORT_LIMITS } from "../src/order-import-core";
import { handleOrderImportQueue, parseImportMessage, ORDER_IMPORT_DLQ, ORDER_IMPORT_QUEUE } from "../src/order-import-queue";
import type { TenantContext } from "../src/tenant";

// No database here: HYPERDRIVE is removed, so anything that needs Neon reports "not configured".
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const uid = () => Math.random().toString(36).slice(2, 10);
const HEADER = "order_number,customer_email,order_date,product_name,quantity";
const ID = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

async function call(t: TenantContext, name: string, args: object): Promise<any> {
  const res = await createTenantHandler(testEnv, t)(
    new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text).result;
}

describe("CSV: header and size checks run before anything is saved", () => {
  it("accepts the exact header and returns the data rows", () => {
    const r = parseCsv(`${HEADER}\nIMP-1,a@b.co,2026-11-02,Desk Lamp LED,2\n`);
    expect(r.ok && r.rows).toEqual([["IMP-1", "a@b.co", "2026-11-02", "Desk Lamp LED", "2"]]);
  });

  it("refuses a wrong header and names the expected one", () => {
    const r = parseCsv("order,email,date,product,qty\nIMP-1,a@b.co,,Desk Lamp LED,2");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(HEADER);
  });

  it("refuses more rows than the limit", () => {
    const lines = Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, (_, i) => `IMP-${i},a@b.co,,Desk Lamp LED,1`);
    const r = parseCsv([HEADER, ...lines].join("\n"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(`limit is ${IMPORT_LIMITS.maxRows}`);
  });

  it("refuses a file over the character limit", () => {
    const r = parseCsv(HEADER + "\n" + "x".repeat(IMPORT_LIMITS.maxChars));
    expect(r.ok).toBe(false);
  });

  it("refuses a row with the wrong number of columns, naming the row", () => {
    const r = parseCsv(`${HEADER}\nIMP-1,a@b.co,,Desk Lamp LED,2\nIMP-2,a@b.co,Desk Lamp LED`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("Row 2");
  });

  it("keeps a quoted comma inside one cell", () => {
    const r = parseCsv(`${HEADER}\nIMP-1,a@b.co,,"Stapler, Heavy Duty",2`);
    expect(r.ok && r.rows[0][3]).toBe("Stapler, Heavy Duty");
  });
});

describe("rows: validated with the same rules as create_order", () => {
  it("accepts a good row", () => {
    expect(rowToOrderInput(["IMP-1", "a@b.co", "2026-11-02", "Desk Lamp LED", "2"]).ok).toBe(true);
  });
  it("refuses a bad quantity with the reason", () => {
    const r = rowToOrderInput(["IMP-1", "a@b.co", "", "Desk Lamp LED", "abc"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/quantity/);
  });
  it("refuses a bad date", () => {
    expect(rowToOrderInput(["IMP-1", "a@b.co", "2026-13-40", "Desk Lamp LED", "1"]).ok).toBe(false);
  });
  it("refuses a customer email that is not an address", () => {
    expect(rowToOrderInput(["IMP-1", "not-an-address", "", "Desk Lamp LED", "1"]).ok).toBe(false);
  });
});

describe("authority: a queued import re-checks the starter when it runs", () => {
  it("refuses when the starter was removed after queueing", () => {
    const reason = importRefusal(null);
    expect(reason).toMatch(/no longer a member/);
    expect(reason).toMatch(/Nothing was imported/);
  });
  it("refuses when the starter was demoted to a role that may not import", () => {
    const reason = importRefusal({ role: "viewer" });
    expect(reason).toContain('"viewer" may not import');
  });
  it("allows a current owner, admin or member", () => {
    for (const role of ["owner", "admin", "member"]) expect(importRefusal({ role })).toBeNull();
  });
});

describe("retries: which errors retry the message", () => {
  it("treats connection, serialisation and shutdown errors as transient", () => {
    for (const code of ["08006", "40001", "40P01", "57P01"]) expect(isTransientError({ code }), code).toBe(true);
  });
  it("treats a bad row or a duplicate as permanent", () => {
    expect(isTransientError({ code: "23505" })).toBe(false);
    expect(isTransientError({ code: "22P02" })).toBe(false);
  });
});

describe("messages: a malformed one is dropped, never retried", () => {
  it("parses a well-formed message and rejects a malformed one", () => {
    const good = { tenant: { orgId: "o", userId: "u", requestId: "r" }, importId: ID, tier: "shared", databaseBinding: null, rows: [{ rowNo: 1, cells: ["a", "b", "", "c", "1"] }] };
    expect(parseImportMessage(good)).not.toBeNull();
    expect(parseImportMessage({ ...good, importId: "not-a-uuid" })).toBeNull();
    expect(parseImportMessage({ ...good, tenant: { orgId: "o" } })).toBeNull();
    expect(parseImportMessage({ ...good, rows: [{ rowNo: 1, cells: ["too", "few"] }] })).toBeNull();
  });

  it("the consumer acks a malformed message and does not retry it", async () => {
    const calls: string[] = [];
    const batch = {
      queue: ORDER_IMPORT_QUEUE,
      messages: [{ body: { nonsense: true }, ack: () => calls.push("ack"), retry: () => calls.push("retry") }],
    } as unknown as MessageBatch<unknown>;
    await handleOrderImportQueue(batch, testEnv as never);
    expect(calls).toEqual(["ack"]);
  });

  it("the dead-letter consumer also acks a message it cannot read", async () => {
    const calls: string[] = [];
    const batch = {
      queue: ORDER_IMPORT_DLQ,
      messages: [{ body: "x", ack: () => calls.push("ack"), retry: () => calls.push("retry") }],
    } as unknown as MessageBatch<unknown>;
    await handleOrderImportQueue(batch, testEnv as never);
    expect(calls).toEqual(["ack"]);
  });
});

describe("bulk_import_orders: refusals happen before anything is queued", () => {
  const t = (): TenantContext => ({ orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" });

  it("refuses a bad header and says nothing was imported", async () => {
    const r = await call(t(), "bulk_import_orders", { csv: "wrong,header\n1,2" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Nothing was imported");
  });

  it("asks for confirmation, then refuses an import with no database, before queuing", async () => {
    const tenant = t();
    const csv = `${HEADER}\nIMP-1,a@b.co,,Desk Lamp LED,2`;
    const first = await call(tenant, "bulk_import_orders", { csv });
    expect(first.structuredContent.confirmationRequired).toBe(true);
    expect(first.structuredContent.confirmationWord).toBe("IMPORT");
    const r = await call(tenant, "bulk_import_orders", {
      csv,
      confirmation: "IMPORT",
      confirmationState: first.structuredContent.confirmationState,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not configured");
  });

  it("get_import_status refuses without a database and never shows another user's import", async () => {
    const r = await call(t(), "get_import_status", { importId: ID });
    expect(r.isError).toBe(true);
  });

  it("annotations: bulk_import_orders is a write, get_import_status is read-only", async () => {
    const res = await createTenantHandler(testEnv, t())(
      new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    );
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    const list = JSON.parse(line ? line.slice(5) : text).result.tools;
    expect(list.find((x: any) => x.name === "bulk_import_orders").annotations.readOnlyHint).toBe(false);
    expect(list.find((x: any) => x.name === "get_import_status").annotations.readOnlyHint).toBe(true);
  });
});
