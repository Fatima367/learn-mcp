-- 0006: The company tables, in the sales schema (created in 0001).
--
-- Every table has org_id, the company from step 4. Each primary key and each
-- foreign key includes org_id. So a row can only point at a row from the
-- same company: an order_item in company A cannot reference a product in
-- company B, because no such pair of (org_id, product_id) exists. The
-- database refuses it, even if the application has a bug.
--
-- Constraint kinds used:
--   NOT NULL  every column is required
--   CHECK     a rule about the value (quantities, prices, dates, emails)
--   UNIQUE    no two rows in one company share the same name or number
--   PRIMARY KEY, FOREIGN KEY  identity and links, always including org_id

create table sales.categories (
  org_id text   not null,
  id     bigint generated always as identity,
  name   text   not null check (length(trim(name)) > 0),
  primary key (org_id, id),
  unique (org_id, name)
);

create table sales.customers (
  org_id text   not null,
  id     bigint generated always as identity,
  name   text   not null check (length(trim(name)) > 0),
  email  text   not null check (email like '%@%'),
  city   text   not null check (length(trim(city)) > 0),
  primary key (org_id, id),
  unique (org_id, email)
);

create table sales.products (
  org_id      text   not null,
  id          bigint generated always as identity,
  name        text   not null check (length(trim(name)) > 0),
  category_id bigint not null,
  primary key (org_id, id),
  unique (org_id, name),
  foreign key (org_id, category_id) references sales.categories (org_id, id)
);

create table sales.orders (
  org_id        text    not null,
  id            bigint  generated always as identity,
  order_number  text    not null check (length(trim(order_number)) > 0),
  customer_id   bigint  not null,
  order_date    date    not null check (order_date >= date '2020-01-01'),
  city_at_order text    not null check (length(trim(city_at_order)) > 0),
  primary key (org_id, id),
  unique (org_id, order_number),
  foreign key (org_id, customer_id) references sales.customers (org_id, id)
);

create table sales.order_items (
  org_id     text          not null,
  order_id   bigint        not null,
  line_no    integer       not null check (line_no > 0),
  product_id bigint        not null,
  quantity   integer       not null check (quantity > 0),
  -- unit_price is a copy on purpose: the price charged on this line.
  -- Changing products.list_price later must not change past orders.
  unit_price numeric(10,2) not null check (unit_price >= 0),
  primary key (org_id, order_id, line_no),
  foreign key (org_id, order_id) references sales.orders (org_id, id),
  foreign key (org_id, product_id) references sales.products (org_id, id)
);
