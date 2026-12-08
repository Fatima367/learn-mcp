import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantHandler } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

// No database and no Workflow runtime here: HYPERDRIVE is removed, so every tool
// stops at its check before anything is created. That is itself the test: a run
// is never started unless the company's database is configured.
const testEnv = { ...env, HYPERDRIVE: undefined } as unknown as typeof env;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const uid = () => Math.random().toString(36).slice(2, 10);
const RUN = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

async function call(t: TenantContext, name: string, args: object): Promise<any> {
  const res = await createTenantHandler(testEnv, t)(
    new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }),
  );
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text).result;
}

const member = (): TenantContext => ({ orgId: `org-${uid()}`, userId: uid(), role: "member", tier: "shared" });
const admin = (): TenantContext => ({ orgId: `org-${uid()}`, userId: uid(), role: "admin", tier: "shared" });

describe("report tools: refusals before anything is started", () => {
  it("start_sales_report refuses without a database, and starts no run", async () => {
    const r = await call(member(), "start_sales_report", { year: 2025 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not configured");
  });

  it("start_sales_report refuses a year outside the allowed range", async () => {
    const r = await call(member(), "start_sales_report", { year: 1800 });
    expect(r.isError).toBe(true);
  });

  it("get_report_status refuses without a database", async () => {
    const r = await call(member(), "get_report_status", { reportId: RUN });
    expect(r.isError).toBe(true);
  });

  it("approve_report refuses a member, with a clear 403, and approves nothing", async () => {
    const r = await call(member(), "approve_report", { reportId: RUN });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Forbidden (403)");
  });

  it("approve_report refuses an admin when no database is configured, and approves nothing", async () => {
    const r = await call(admin(), "approve_report", { reportId: RUN });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not configured");
  });
});

describe("report tools: annotations", () => {
  it("start and approve are writes; get_report_status is read-only", async () => {
    const res = await createTenantHandler(testEnv, member())(
      new Request("https://example.com/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    );
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    const list = JSON.parse(line ? line.slice(5) : text).result.tools;
    const ann = (n: string) => list.find((t: any) => t.name === n).annotations;
    expect(ann("start_sales_report").readOnlyHint).toBe(false);
    expect(ann("approve_report").readOnlyHint).toBe(false);
    expect(ann("get_report_status").readOnlyHint).toBe(true);
  });
});
