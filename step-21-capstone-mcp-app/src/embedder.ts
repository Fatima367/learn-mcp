// src/embedder.ts: turns text into 1024-number vectors for search by meaning.
//
// Production (EMBEDDER unset): bge-m3 on Workers AI, through the AI binding.
// Tests (EMBEDDER="test", set only in the test config): a deterministic word-hashing
// embedder. It has no network, and two texts that share words are close, so the
// retrieval tests are reproducible. It is NOT a model of meaning; the real model's
// score threshold must be measured on staging (NOTES.md, known limits).

export const DIMENSIONS = 1024;
const MODEL = "@cf/baai/bge-m3";

const STOP = new Set(["the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "be", "by", "with", "at", "it", "this", "that", "from", "our", "we", "you", "your", "what", "how", "do", "does", "can", "if"]);

function hashWord(w: string): number {
  let h = 2166136261;
  for (let i = 0; i < w.length; i++) { h ^= w.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Light stemming, so "return", "returns" and "returned" count as one word in test mode.
export function stem(w: string): string {
  for (const suffix of ["ing", "ed", "es", "ly", "s"]) {
    if (w.length > suffix.length + 3 && w.endsWith(suffix)) return w.slice(0, -suffix.length);
  }
  return w;
}

/** Deterministic test vector: stemmed, hashed words, normalised to unit length. */
export function testEmbed(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (STOP.has(raw)) continue;
    const w = stem(raw);
    const h = hashWord(w);
    v[h % DIMENSIONS] += (h & 1) ? 1 : -1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

export type AiBinding = { run(model: string, input: { text: string[] }): Promise<{ data: number[][] }> };

export async function embed(texts: string[], env: { EMBEDDER?: string; AI?: AiBinding }): Promise<number[][]> {
  if (env.EMBEDDER === "test") return texts.map(testEmbed);
  if (!env.AI) throw new Error("The AI binding is not configured for search.");
  const out = await env.AI.run(MODEL, { text: texts });
  return out.data;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
