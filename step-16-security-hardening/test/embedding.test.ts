import { describe, expect, it } from "vitest";
import {
  checkVectors,
  cosineSimilarity,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  embedderFor,
  restEmbedder,
  testEmbedder,
  testVector,
} from "../src/embedding";

const vector = (fill = 0.5) => new Array<number>(EMBEDDING_DIMENSIONS).fill(fill);

describe("embedding: every vector must have 1,024 numbers", () => {
  it("accepts the binding shape and the REST shape", () => {
    expect(checkVectors({ shape: [1, EMBEDDING_DIMENSIONS], data: [vector()] }, 1)).toHaveLength(1);
    expect(checkVectors({ result: { data: [vector()] } }, 1)).toHaveLength(1);
  });

  it("throws when a vector has the wrong length", () => {
    expect(() => checkVectors({ data: [[0.1, 0.2, 0.3]] }, 1)).toThrow(/does not have 1024/);
  });

  it("throws when a value is not a finite number", () => {
    const bad = vector();
    bad[7] = Number.NaN;
    expect(() => checkVectors({ data: [bad] }, 1)).toThrow(/finite numbers/);
  });

  it("throws when the count differs from the texts sent", () => {
    expect(() => checkVectors({ data: [vector()] }, 2)).toThrow(/1 vectors for 2 texts/);
  });
});

describe("embedding: the deterministic test embedder", () => {
  it("returns 1,024 numbers, the same every time", () => {
    const a = testVector("Discounts up to 10% off list price");
    const b = testVector("Discounts up to 10% off list price");
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
  });

  it("scores texts that share words above texts that share none", () => {
    const q = testVector("Can a rep give a discount above 10%?");
    const related = testVector("A discount above 10% needs approval.");
    const unrelated = testVector("Do you sell vaccine refrigerators?");
    expect(cosineSimilarity(q, related)).toBeGreaterThan(cosineSimilarity(q, unrelated));
    expect(cosineSimilarity(q, unrelated)).toBeLessThan(testEmbedder.minSimilarity);
  });

  it("is selected by EMBEDDER=test and refused for an unknown value", () => {
    expect(embedderFor({ EMBEDDER: "test" }).model).toBe(testEmbedder.model);
    expect(() => embedderFor({ EMBEDDER: "maybe" })).toThrow(/Unknown EMBEDDER/);
  });

  it("fails loudly when no AI binding and no test embedder are configured", () => {
    expect(() => embedderFor({})).toThrow(/AI binding is missing/);
  });
});

describe("embedding: the REST embedder (used by npm run embed)", () => {
  it("calls the bge-m3 model for the account and sends the texts", async () => {
    let seenUrl = "";
    let seenBody = "";
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seenUrl = url;
      seenBody = String(init.body);
      return new Response(JSON.stringify({ result: { data: [vector()] } }), { status: 200 });
    }) as unknown as typeof fetch;
    const embedder = restEmbedder({ accountId: "acct123", apiToken: "tok-not-printed", fetchImpl: fakeFetch });
    const out = await embedder.embed(["one rule"]);
    expect(out).toHaveLength(1);
    expect(seenUrl).toContain("/accounts/acct123/ai/run/" + EMBEDDING_MODEL);
    expect(JSON.parse(seenBody)).toEqual({ text: ["one rule"] });
  });

  it("reports a failed request without echoing the token", async () => {
    const fakeFetch = (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch;
    const embedder = restEmbedder({ accountId: "acct123", apiToken: "secret-token-value", fetchImpl: fakeFetch });
    const err = await embedder.embed(["x"]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("403");
    expect((err as Error).message).not.toContain("secret-token-value");
  });
});
