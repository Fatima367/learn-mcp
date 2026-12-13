-- 0002: search by meaning (step 21 extra). Needs the pgvector extension, which
-- Neon provides. Kept apart from 0001 so the core schema can be tested without it.
--
-- passages: pieces of supplier terms, return rules and product sheets, each with a
-- 1024-dimension embedding (bge-m3 on Workers AI). Row-level security works as in 0001.

create extension if not exists vector;

create table passages (
  org_id       text        not null,
  id           uuid        not null default gen_random_uuid(),
  document_id  uuid        not null,
  position     int         not null check (position >= 0),
  text         text        not null check (length(text) between 1 and 4000),
  embedding    vector(1024) not null,
  primary key (org_id, id),
  unique (org_id, document_id, position),
  foreign key (org_id, document_id) references documents (org_id, id) on delete cascade
);

create index passages_embedding_idx on passages using hnsw (embedding vector_cosine_ops);

alter table passages enable row level security;
alter table passages force row level security;
create policy tenant_isolation on passages for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on passages from public;
