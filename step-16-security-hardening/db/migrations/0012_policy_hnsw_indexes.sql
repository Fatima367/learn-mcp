-- 0012: HNSW indexes for cosine search (step 8, prompt 8).
--
-- An HNSW index is an approximate nearest-neighbour graph. At a few hundred
-- passages the planner usually skips it and scans every row, which is exact
-- and fast enough. The index starts to matter when a table holds thousands of
-- passages per company or the scan takes tens of milliseconds. The search sets
-- hnsw.iterative_scan (src/policy-queries.ts) so a company-filtered search still
-- returns three rows from an index scan.
--
-- vector_cosine_ops matches the <=> operator the search uses (cosine distance).

create index policy_passages_embedding_hnsw
  on sales.policy_passages using hnsw (embedding vector_cosine_ops);

create index products_description_embedding_hnsw
  on sales.products using hnsw (description_embedding vector_cosine_ops);
