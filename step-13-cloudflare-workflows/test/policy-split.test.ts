import { describe, expect, it } from "vitest";
import { MAX_DOCUMENT_CHARS, MAX_PASSAGES, MAX_PASSAGE_CHARS, splitRules } from "../src/policy-split";

describe("splitRules: one passage per numbered rule", () => {
  it("records the line where each rule starts, counting the heading", () => {
    const text = "# Discounts\n1. Up to 10% off.\n2. Above 10% needs approval.\n\n# Returns\n1. Thirty days.";
    const result = splitRules(text);
    expect(result).toEqual({
      ok: true,
      passages: [
        { line: 2, content: "Up to 10% off." },
        { line: 3, content: "Above 10% needs approval." },
        { line: 6, content: "Thirty days." },
      ],
    });
  });

  it("joins unnumbered lines onto the rule above them", () => {
    const text = "1. Refunds are given within\n14 days of delivery.\n2. Chilled goods are excluded.";
    const result = splitRules(text);
    expect(result.ok && result.passages).toEqual([
      { line: 1, content: "Refunds are given within 14 days of delivery." },
      { line: 3, content: "Chilled goods are excluded." },
    ]);
  });

  it("refuses text with no numbered rule", () => {
    const result = splitRules("Just a paragraph of text.");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("No numbered rules");
  });

  it("refuses a document over the size limit, before splitting it", () => {
    const result = splitRules("1. " + "x".repeat(MAX_DOCUMENT_CHARS));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(`limit is ${MAX_DOCUMENT_CHARS}`);
  });

  it("refuses more rules than the limit", () => {
    const text = Array.from({ length: MAX_PASSAGES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    const result = splitRules(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(`limit is ${MAX_PASSAGES}`);
  });

  it("refuses one rule longer than the passage limit and names its line", () => {
    const result = splitRules(`# Head\n1. ok\n2. ${"y".repeat(MAX_PASSAGE_CHARS + 1)}`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("line 3");
  });
});
