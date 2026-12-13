// src/search-core.ts: search by meaning with citations, or abstaining.
//
// Production ranks in Postgres with pgvector (cosine distance on the HNSW index, see
// db/migrations/0002_search.sql). This module holds the same rules in code, so they can be
// tested without pgvector: how many passages come back, the score threshold below which the
// search abstains, and the citation each answer carries.

import { cosine } from "./embedder";

export const ABSTAIN_BELOW = 0.2; // measured for the test embedder; re-measure for bge-m3 on staging

export type Passage = { passageId: string; documentId: string; title: string; kind: string; position: number; text: string; embedding: number[] };
export type Hit = { passageId: string; documentId: string; title: string; kind: string; position: number; text: string; score: number };
export type SearchAnswer =
  | { answered: true; hits: Hit[] }
  | { answered: false; reason: string };

export function rankPassages(queryEmbedding: number[], passages: Passage[], opts: { limit?: number; minScore?: number } = {}): SearchAnswer {
  const limit = Math.min(Math.max(opts.limit ?? 3, 1), 10);
  const minScore = opts.minScore ?? ABSTAIN_BELOW;
  const scored: Hit[] = passages
    .map((p) => ({
      passageId: p.passageId, documentId: p.documentId, title: p.title, kind: p.kind,
      position: p.position, text: p.text, score: Math.round(cosine(queryEmbedding, p.embedding) * 1000) / 1000,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  const good = scored.filter((h) => h.score >= minScore);
  if (good.length === 0) {
    return { answered: false, reason: "No document in this company's files matches that question well enough. Ask a manager to add the document, or rephrase." };
  }
  return { answered: true, hits: good };
}
