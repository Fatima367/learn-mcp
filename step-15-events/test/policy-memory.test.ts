import { describe, expect, it } from "vitest";
import { testVector, testEmbedder } from "../src/embedding";
import { rankInMemory, type MemoryPassage } from "../src/policy-queries";

// The ranking rule the database search also uses, checked without a database.
// The cross-company guarantee in the real database is tested in
// db/tests/policy-search.test.ts against Postgres row-level security.

function passage(document: string, line: number, content: string): MemoryPassage {
  return { document, line, content, similarity: 0, embedding: testVector(content) };
}

describe("ranking: a company only ever sees its own passages", () => {
  const acme = [
    passage("discounts", 2, "Sales reps may give a discount of up to 10% off list price."),
    passage("returns", 2, "Unopened products can be returned within 30 days."),
  ];
  const globex = [passage("discounts", 2, "Sales reps may give a discount of up to 15% off list price.")];

  it("searches only the passages it is given", () => {
    const query = testVector("Can a rep give a discount of 15%?");
    const hits = rankInMemory(globex, query, testEmbedder.minSimilarity);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => globex.some((g) => g.content === h.content))).toBe(true);
    expect(hits.some((h) => acme.some((a) => a.content === h.content))).toBe(false);
  });

  it("returns at most three passages, best first, each with document, line and similarity", () => {
    const many = Array.from({ length: 6 }, (_, i) => passage("rules", i + 1, `Rule ${i + 1} about discounts and orders.`));
    const hits = rankInMemory(many, testVector("discounts and orders"), testEmbedder.minSimilarity);
    expect(hits).toHaveLength(3);
    expect(hits[0].similarity).toBeGreaterThanOrEqual(hits[1].similarity);
    expect(hits[0]).toEqual(expect.objectContaining({ document: "rules", line: expect.any(Number) }));
  });

  it("abstains: returns nothing when no passage clears the floor", () => {
    const hits = rankInMemory(acme, testVector("Do you sell vaccine refrigerators?"), testEmbedder.minSimilarity);
    expect(hits).toEqual([]);
  });
});
