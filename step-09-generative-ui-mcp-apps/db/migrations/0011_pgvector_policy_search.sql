-- 0011: search by meaning (step 8). pgvector, policy passages, and one
-- description per sample product.
--
-- Every new table has org_id in its keys and FORCE row-level security with
-- USING and WITH CHECK, exactly like 0008. A passage can only point at a
-- document of the same company, the same way order lines point at products.
--
-- The embedding column is vector(1024): the bge-m3 model on Workers AI returns
-- 1,024 numbers. embedding_model records which model made each vector, so a
-- question is only ever compared with vectors from the same model.

create extension if not exists vector;

create table sales.policy_documents (
  org_id text   not null,
  id     bigint generated always as identity,
  name   text   not null check (name ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  primary key (org_id, id),
  unique (org_id, name)
);

create table sales.policy_passages (
  org_id          text         not null,
  id              bigint       generated always as identity,
  document_id     bigint       not null,
  line            integer      not null check (line > 0),
  content         text         not null check (length(trim(content)) > 0),
  embedding       vector(1024) not null,
  embedding_model text         not null check (length(trim(embedding_model)) > 0),
  primary key (org_id, id),
  unique (org_id, document_id, line),
  foreign key (org_id, document_id) references sales.policy_documents (org_id, id)
);

-- One description per sample product, a single plain sentence each. The
-- description is what find_products searches by meaning. Products with no
-- description in a company stay NULL and are simply not searched.
alter table sales.products
  add column description                text check (description is null or length(trim(description)) > 0),
  add column description_embedding      vector(1024),
  add column description_embedding_model text;

create temp table product_descriptions (name text primary key, description text not null) on commit drop;
insert into product_descriptions (name, description) values
  ('A5 Notebook (200 pages)', 'A5 notebook with 200 ruled pages for notes and meetings.'),
  ('Ballpoint Pen (box of 10)', 'A box of ten ballpoint pens for everyday writing at a desk.'),
  ('Desk Lamp LED', 'An adjustable LED desk lamp that gives task light on a desk or workbench.'),
  ('Ergonomic Chair Cushion', 'A padded seat cushion that supports the lower back during long hours in an office chair.'),
  ('Laptop Sleeve 14in', 'A padded sleeve that protects a 14-inch laptop when carried in a bag.'),
  ('Printer Paper A4 (ream)', 'A ream of A4 paper for printing and copying in an office.'),
  ('Stapler Heavy Duty', 'A heavy-duty stapler that binds thick stacks of paper together.'),
  ('USB-C Charging Cable', 'A USB-C cable for charging and syncing phones, tablets and laptops.'),
  ('Whiteboard Marker Set', 'A set of dry-erase markers for writing on whiteboards.'),
  ('Wireless Mouse', 'A battery-powered computer mouse that connects without a cable.');

-- FORCE row-level security applies to the owner too, so an UPDATE that does
-- not set the company first matches zero rows and reports success. Each
-- company's products are therefore updated inside that company's own context.
do $$
declare
  company text;
begin
  for company in select distinct org_id from sales.products loop
    perform set_config('app.tenant_id', company, true);
    update sales.products p
       set description = d.description
      from product_descriptions d
     where p.org_id = company
       and p.name = d.name;
  end loop;
end $$;

alter table sales.policy_documents enable row level security;
alter table sales.policy_documents force row level security;
alter table sales.policy_passages  enable row level security;
alter table sales.policy_passages  force row level security;

create policy tenant_isolation on sales.policy_documents for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
create policy tenant_isolation on sales.policy_passages for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales.policy_documents from public;
revoke all on sales.policy_passages from public;

-- The Worker's connector role reads passages and writes them only when an
-- admin replaces a document (delete the old version, insert the new one).
-- No update, no truncate.
grant select, insert, delete on sales.policy_documents to app_connector;
grant select, insert, delete on sales.policy_passages  to app_connector;
