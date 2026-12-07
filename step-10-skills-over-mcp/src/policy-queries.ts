// src/policy-queries.ts
//
// The SQL behind search by meaning. Each function takes a Queryable: a
// connection that is already inside forTenant (src/db.ts), so the company is
// set for the transaction and row-level security filters every row. Nothing
// here takes a company ID as input. The one exception is the write helper,
// which is handed the verified company by its caller and still runs under the
// same policies (WITH CHECK refuses any other company's rows).

import type { Embedder } from "./embedding";
import { cosineSimilarity, EMBEDDING_DIMENSIONS } from "./embedding";
import type { Queryable } from "./sales-queries";

export const TOP_K = 3;
export const PRODUCT_TOP_K = 5;

export type PolicyHit = { document: string; line: number; content: string; similarity: number };
export type ProductHit = { name: string; category: string; description: string; similarity: number };

/** pgvector reads a vector from text like "[0.1,0.2,...]". */
export function toVectorLiteral(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) throw new Error(`Expected ${EMBEDDING_DIMENSIONS} numbers.`);
  return `[${vector.join(",")}]`;
}

/**
 * The three nearest passages whose similarity is at least minSimilarity. The
 * model filter means a question is only compared with passages from the same
 * model. The iterative-scan setting makes the HNSW index keep looking until the
 * company filter has three rows (pgvector 0.8 and later; earlier versions ignore it).
 */
export async function searchPolicyPassages(
  db: Queryable,
  query: number[],
  model: string,
  minSimilarity: number,
): Promise<PolicyHit[]> {
  await db.query("select set_config('hnsw.iterative_scan', 'relaxed_order', true)");
  const result = await db.query(
    `select d.name as document, p.line, p.content,
            1 - (p.embedding <=> $1::vector) as similarity
       from sales.policy_passages p
       join sales.policy_documents d on d.org_id = p.org_id and d.id = p.document_id
      where p.embedding_model = $2
        and 1 - (p.embedding <=> $1::vector) >= $3
      order by p.embedding <=> $1::vector
      limit ${TOP_K}`,
    [toVectorLiteral(query), model, minSimilarity],
  );
  return result.rows.map((row) => ({
    document: String(row.document),
    line: Number(row.line),
    content: String(row.content),
    similarity: Number(row.similarity),
  }));
}

export async function searchProducts(
  db: Queryable,
  query: number[],
  model: string,
  minSimilarity: number,
): Promise<ProductHit[]> {
  await db.query("select set_config('hnsw.iterative_scan', 'relaxed_order', true)");
  const result = await db.query(
    `select p.name, c.name as category, p.description,
            1 - (p.description_embedding <=> $1::vector) as similarity
       from sales.products p
       join sales.categories c on c.org_id = p.org_id and c.id = p.category_id
      where p.description_embedding_model = $2
        and 1 - (p.description_embedding <=> $1::vector) >= $3
      order by p.description_embedding <=> $1::vector
      limit ${PRODUCT_TOP_K}`,
    [toVectorLiteral(query), model, minSimilarity],
  );
  return result.rows.map((row) => ({
    name: String(row.name),
    category: String(row.category),
    description: String(row.description),
    similarity: Number(row.similarity),
  }));
}

/**
 * Replaces one document for the company: its old passages and the document row
 * go, then the new ones are written. Runs inside the caller's transaction, so
 * either the whole new version lands or none of it does.
 * Passages are deleted before the document, so no cascade has to run.
 */
export async function replacePolicyDocument(
  db: Queryable,
  orgId: string,
  name: string,
  passages: { line: number; content: string }[],
  vectors: number[][],
  model: string,
): Promise<{ replaced: boolean }> {
  if (passages.length !== vectors.length) throw new Error("Each passage needs exactly one vector.");
  await db.query(
    `delete from sales.policy_passages
      where org_id = $1
        and document_id in (select id from sales.policy_documents where org_id = $1 and name = $2)`,
    [orgId, name],
  );
  const removed = await db.query(
    "delete from sales.policy_documents where org_id = $1 and name = $2 returning id",
    [orgId, name],
  );
  const created = await db.query(
    "insert into sales.policy_documents (org_id, name) values ($1, $2) returning id",
    [orgId, name],
  );
  const documentId = created.rows[0].id;

  const values: unknown[] = [];
  const rows = passages.map((passage, i) => {
    // Six values per row: org_id, document_id, line, content, embedding, embedding_model.
    const b = i * 6;
    values.push(orgId, documentId, passage.line, passage.content, toVectorLiteral(vectors[i]), model);
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}::vector, $${b + 6})`;
  });
  await db.query(
    `insert into sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     values ${rows.join(", ")}`,
    values,
  );
  return { replaced: removed.rows.length > 0 };
}

/**
 * Embeds every product description that has no embedding yet, or whose embedding
 * came from another model. Returns how many were embedded.
 */
export async function embedProductDescriptions(db: Queryable, embedder: Embedder): Promise<number> {
  const pending = await db.query(
    `select id, description from sales.products
      where description is not null
        and (description_embedding is null or description_embedding_model is distinct from $1)`,
    [embedder.model],
  );
  if (pending.rows.length === 0) return 0;
  const vectors = await embedder.embed(pending.rows.map((r) => String(r.description)));
  for (let i = 0; i < pending.rows.length; i++) {
    await db.query(
      `update sales.products set description_embedding = $1::vector, description_embedding_model = $2 where id = $3`,
      [toVectorLiteral(vectors[i]), embedder.model, pending.rows[i].id],
    );
  }
  return pending.rows.length;
}

export type MemoryPassage = PolicyHit & { embedding: number[] };

/**
 * The same ranking as searchPolicyPassages, computed in memory. The retrieval
 * eval and the unit tests use it, so they measure the ranking rule without a
 * database. The SQL is tested separately against a real database.
 */
export function rankInMemory(
  passages: MemoryPassage[],
  query: number[],
  minSimilarity: number,
): PolicyHit[] {
  return passages
    .map((p) => ({ ...p, similarity: cosineSimilarity(query, p.embedding) }))
    .filter((p) => p.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, TOP_K)
    .map(({ embedding: _ignored, ...hit }) => hit);
}
