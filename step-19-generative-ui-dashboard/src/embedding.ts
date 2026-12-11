// src/embedding.ts
//
// Turns text into embeddings: lists of numbers where texts with similar meaning
// get similar lists. Search by meaning compares a question's embedding with the
// embeddings of the policy passages (see src/policy-queries.ts).
//
// The question and the passages MUST use the same model. Two models draw their
// own maps, so their numbers mean different things; a question embedded with one
// model and passages embedded with another would compare apples with oranges.
// Every stored embedding records its model name, and search reads only rows
// from its own model.
//
// Three embedders, one shape:
//   bindingEmbedder     the Worker's AI binding (production, `wrangler dev`)
//   restEmbedder        the Workers AI REST API, from a script on your machine
//                       (npm run embed, npm run eval:retrieval with the real model)
//   testEmbedder        deterministic, no network (unit tests and CI, EMBEDDER=test)
//
// Every vector is checked: it must have exactly EMBEDDING_DIMENSIONS finite
// numbers, or the call throws. A wrong size would otherwise be stored or searched
// silently, and the column type vector(1024) would refuse it at the database.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

// Texts per model call. Small batches keep every request well inside Workers AI limits.
const BATCH_SIZE = 16;

// Lowest cosine similarity a passage needs to count as a match. Each embedder
// has its own scale, so each has its own floor. The Workers AI value is a
// provisional starting point: tune it with the retrieval question set (see NOTES.md).
export const WORKERS_AI_MIN_SIMILARITY = 0.5;
// The test embedder only shares words. Tuned on evals/retrieval.json: answerable
// questions score at least 0.44, off-topic ones at most 0.20, so 0.25 sits in the gap.
export const TEST_MIN_SIMILARITY = 0.25;

export type Embedder = {
  model: string;
  minSimilarity: number;
  embed: (texts: string[]) => Promise<number[][]>;
};

// The part of the Workers AI binding this code uses. The binding's own type is
// generic, so a narrow shape keeps the tests and the scripts simple.
export type AiBinding = {
  run: (model: string, input: { text: string[] }) => Promise<unknown>;
};

/**
 * Returns the vectors from a model response, or throws. Accepts the binding's
 * shape ({ data }) and the REST API's shape ({ result: { data } }).
 */
export function checkVectors(raw: unknown, expectedCount: number): number[][] {
  const body =
    typeof raw === "object" && raw !== null && "result" in raw ? (raw as { result: unknown }).result : raw;
  const data = typeof body === "object" && body !== null ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error("The embedding model returned no vectors.");
  if (data.length !== expectedCount) {
    throw new Error(`The embedding model returned ${data.length} vectors for ${expectedCount} texts.`);
  }
  data.forEach((vector, index) => {
    const valid =
      Array.isArray(vector) &&
      vector.length === EMBEDDING_DIMENSIONS &&
      vector.every((n) => typeof n === "number" && Number.isFinite(n));
    if (!valid) {
      throw new Error(`Vector ${index} does not have ${EMBEDDING_DIMENSIONS} finite numbers.`);
    }
  });
  return data as number[][];
}

function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The Worker's own AI binding. This is what production uses. */
export function bindingEmbedder(ai: AiBinding): Embedder {
  return {
    model: EMBEDDING_MODEL,
    minSimilarity: WORKERS_AI_MIN_SIMILARITY,
    embed: async (texts) => {
      const out: number[][] = [];
      for (const batch of batches(texts, BATCH_SIZE)) {
        const raw = await ai.run(EMBEDDING_MODEL, { text: batch });
        out.push(...checkVectors(raw, batch.length));
      }
      return out;
    },
  };
}

/**
 * The same model through the Workers AI REST API, for scripts that run on your
 * machine. The token is a Workers AI-only API token (see NOTES.md). It is never
 * logged, and error messages never include it.
 */
export function restEmbedder(options: {
  accountId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Embedder {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}` +
    `/ai/run/${EMBEDDING_MODEL}`;
  const doFetch = options.fetchImpl ?? fetch;
  return {
    model: EMBEDDING_MODEL,
    minSimilarity: WORKERS_AI_MIN_SIMILARITY,
    embed: async (texts) => {
      const out: number[][] = [];
      for (const batch of batches(texts, BATCH_SIZE)) {
        const res = await doFetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        if (!res.ok) throw new Error(`Workers AI request failed with status ${res.status}.`);
        out.push(...checkVectors(await res.json(), batch.length));
      }
      return out;
    },
  };
}

/**
 * Reads WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for the REST embedder.
 * Named variables, not CLOUDFLARE_API_TOKEN: Wrangler reads that one for deploys.
 * Errors name the missing variable, never its value.
 */
export function restEmbedderFromEnv(env: Record<string, string | undefined>): Embedder {
  const apiToken = env.WORKERS_AI_API_TOKEN;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  if (!apiToken) throw new Error("WORKERS_AI_API_TOKEN is not set. Put it in .env.embed (see NOTES.md).");
  if (!accountId) throw new Error("CLOUDFLARE_ACCOUNT_ID is not set. Put it in .env.embed (see NOTES.md).");
  return restEmbedder({ accountId, apiToken });
}

// --- The deterministic test embedder -----------------------------------------
// It hashes each word (after dropping stop words and trimming common endings)
// into one of 1,024 slots and normalizes the result. Texts that share words
// score high; texts that share none score zero. It is NOT a meaning model, so it
// cannot show that "PO" means "purchase order". It exists so tests and CI are
// fast, offline and repeatable. The real model is measured with the real run.

const STOP_WORDS = new Set([
  "a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "at", "by", "with", "as", "is", "are",
  "be", "it", "its", "this", "that", "we", "our", "us", "you", "your", "i", "my", "do", "does", "can",
  "if", "any", "not", "no", "so", "what", "how", "when", "who", "which", "there", "they", "their",
]);

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

// FNV-1a: a small, fixed hash, so the same word always lands in the same slot.
function hashWord(word: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9%]+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w))
    .map(stem);
  for (const word of words) {
    const slot = hashWord(word, 2166136261) % EMBEDDING_DIMENSIONS;
    const sign = hashWord(word, 97) & 1 ? 1 : -1;
    vector[slot] += sign;
  }
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0)) || 1;
  return vector.map((x) => x / length);
}

export const testEmbedder: Embedder = {
  model: "test:word-hash-1024",
  minSimilarity: TEST_MIN_SIMILARITY,
  embed: async (texts) => texts.map(testVector),
};

/** Picks the embedder for this environment: the test one when EMBEDDER=test, else the AI binding. */
export function embedderFor(env: { EMBEDDER?: string; AI?: unknown }): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder;
  if (env.EMBEDDER !== undefined) throw new Error(`Unknown EMBEDDER setting "${env.EMBEDDER}".`);
  if (!env.AI) throw new Error("The AI binding is missing. Add the ai binding to wrangler.jsonc.");
  return bindingEmbedder(env.AI as AiBinding);
}

/** Cosine similarity: 1 means the same direction (same meaning), 0 means unrelated. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denominator = Math.sqrt(na) * Math.sqrt(nb);
  return denominator === 0 ? 0 : dot / denominator;
}
