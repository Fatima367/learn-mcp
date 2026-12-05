// src/policy-split.ts
//
// Splits a policy document into one passage per numbered rule. A rule is the
// unit an answer cites, so each passage is one rule with the line number where
// that rule starts. Headings and blank lines separate rules. Lines that follow
// a rule without a number are part of that rule, so a rule can run over lines.
//
// Limits keep a single upload small enough to embed in one request and to read
// in one answer. Each limit has a clear message, so the admin knows what to change.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 100;
export const MAX_PASSAGE_CHARS = 1_000;

export type Passage = { line: number; content: string };

export type SplitResult = { ok: true; passages: Passage[] } | { ok: false; message: string };

const RULE_LINE = /^(\d{1,3})[.)]\s+(.+)$/;

export function splitRules(text: string): SplitResult {
  if (text.length > MAX_DOCUMENT_CHARS) {
    return {
      ok: false,
      message:
        `This document is ${text.length} characters. The limit is ${MAX_DOCUMENT_CHARS}. ` +
        "Split it into smaller documents, one topic each.",
    };
  }

  const passages: Passage[] = [];
  let current: Passage | undefined;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    const rule = RULE_LINE.exec(line);
    if (rule) {
      current = { line: index + 1, content: rule[2].trim() };
      passages.push(current);
      return;
    }
    if (line === "" || line.startsWith("#")) {
      current = undefined;
      return;
    }
    if (current) current.content = `${current.content} ${line}`;
  });

  if (passages.length === 0) {
    return {
      ok: false,
      message: "No numbered rules found. Number each rule on its own line, for example: 1. Discounts up to 10%.",
    };
  }
  if (passages.length > MAX_PASSAGES) {
    return {
      ok: false,
      message: `This document has ${passages.length} rules. The limit is ${MAX_PASSAGES}. Split it into smaller documents.`,
    };
  }
  const longest = passages.find((p) => p.content.length > MAX_PASSAGE_CHARS);
  if (longest) {
    return {
      ok: false,
      message: `Rule on line ${longest.line} is longer than ${MAX_PASSAGE_CHARS} characters. Shorten it or split it into two rules.`,
    };
  }
  return { ok: true, passages };
}
