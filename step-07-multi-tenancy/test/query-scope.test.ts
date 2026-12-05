// The static check for query scope (the bug the matrix cannot see).
//
// Row-level security hides another company's rows even when a query forgets
// its org_id filter, so the data matrix still passes. This check catches the
// forgotten filter directly: every SQL text that reads or writes a business
// table must filter on org_id = $1. The runtime check that catches it when
// RLS is bypassed is in db/tests/matrix.test.ts.
//
// This is a text check. It needs no database, so it runs in every `npm test`.
import { describe, expect, it } from "vitest";
// The source is imported as raw text, so the test reads exactly the file that ships.
// @ts-expect-error vite raw import
import createOrderSource from "../src/order-create.ts?raw";
import { LIST_ORDERS_SQL, SUMMARY_TOTALS_SQL, summarySql } from "../src/order-queries";
import { QUESTION_IDS, QUESTIONS } from "../src/sales-queries";

const FILTER = /org_id\s*=\s*\$1\b/;

describe("query scope: every business query filters on the company", () => {
  it("the list and totals queries", () => {
    expect(LIST_ORDERS_SQL).toMatch(FILTER);
    expect(SUMMARY_TOTALS_SQL).toMatch(FILTER);
  });

  it("the grouped summary query, for every group-by", () => {
    for (const group of ["month", "product", "customer"] as const) {
      expect(summarySql(group), group).toMatch(FILTER);
    }
  });

  it("every named business question", () => {
    for (const id of QUESTION_IDS) {
      expect(QUESTIONS[id].normalized, id).toMatch(FILTER);
    }
  });

  it("every SQL literal in create_order that touches sales tables", () => {
    const source: string = createOrderSource;
    const literals = [...source.matchAll(/`([^`]*)`/g)].map((m) => m[1]);
    const business = literals.filter((sql) => /\b(from|into|join)\s+sales\./.test(sql));
    expect(business.length).toBeGreaterThan(0);
    for (const sql of business) {
      // An insert names org_id as a column and passes the company as $1.
      const scoped = /\binsert\s+into\b/.test(sql)
        ? /\(\s*org_id\b[^)]*\)\s*values\s*\(\s*\$1\b/.test(sql)
        : FILTER.test(sql);
      expect(scoped, sql.trim().slice(0, 80)).toBe(true);
    }
  });
});
