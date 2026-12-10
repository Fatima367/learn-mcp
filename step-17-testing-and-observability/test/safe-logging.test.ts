import { describe, expect, it } from "vitest";
import { dbErrorFields } from "../src/db";

// Postgres error messages and details can carry the row values that broke a
// rule, for example "Key (org_id, email)=(org-b, b@x.test) already exists".
// The Worker logs only the code, constraint and table, so no row value can
// reach the logs.
describe("database error logging", () => {
  it("keeps the code, constraint and table, and drops the message and detail", () => {
    const err = Object.assign(new Error("Key (org_id, email)=(org-b, secret@b.test) already exists."), {
      code: "23505",
      constraint: "customers_org_id_email_key",
      table: "customers",
      detail: "Key (org_id, email)=(org-b, secret@b.test) already exists.",
    });
    const fields = dbErrorFields(err);
    expect(fields).toEqual({ code: "23505", constraint: "customers_org_id_email_key", table: "customers" });
    expect(JSON.stringify(fields)).not.toContain("secret@b.test");
  });

  it("returns empty fields for a non-database error", () => {
    expect(dbErrorFields(new Error("socket hang up"))).toEqual({ code: undefined, constraint: undefined, table: undefined });
  });
});
