-- Copies the demo company 'demo-stockroom' into the company you pass in.
-- Row-level security applies to every role, so each block below is tagged with
-- the company it runs for:
--   -- @@ demo    the block runs with app.tenant_id = 'demo-stockroom'
--   -- @@ target  the block runs with app.tenant_id = the target company ($1)
-- The demo blocks copy the demo rows into temp tables; the target blocks insert
-- from those temp tables. Each statement runs under exactly one company.
-- Safe to run twice: every insert skips rows that already exist.

-- @@ demo
create temp table tmp_categories on commit preserve rows as
select c.name from sales.categories c where c.org_id = 'demo-stockroom';
-- @@ demo
create temp table tmp_products on commit preserve rows as
select p.name, c.name as category, p.list_price, p.description
  from sales.products p
  join sales.categories c on c.org_id = p.org_id and c.id = p.category_id
 where p.org_id = 'demo-stockroom';
-- @@ demo
create temp table tmp_customers on commit preserve rows as
select c.name, c.email, c.city from sales.customers c where c.org_id = 'demo-stockroom';
-- @@ demo
create temp table tmp_orders on commit preserve rows as
select o.order_number, c.email as customer_email, o.order_date, o.city_at_order
  from sales.orders o
  join sales.customers c on c.org_id = o.org_id and c.id = o.customer_id
 where o.org_id = 'demo-stockroom';
-- @@ demo
create temp table tmp_items on commit preserve rows as
select o.order_number, i.line_no, p.name as product_name, i.quantity, i.unit_price
  from sales.order_items i
  join sales.orders o   on o.org_id = i.org_id and o.id = i.order_id
  join sales.products p on p.org_id = i.org_id and p.id = i.product_id
 where i.org_id = 'demo-stockroom';
-- @@ target
insert into sales.categories (org_id, name)
select $1::text, t.name from tmp_categories t
on conflict (org_id, name) do nothing;
-- @@ target
insert into sales.products (org_id, name, category_id, list_price, description)
select $1::text, t.name, tc.id, t.list_price, t.description
  from tmp_products t
  join sales.categories tc on tc.org_id = $1::text and tc.name = t.category
on conflict (org_id, name) do nothing;
-- @@ target
insert into sales.customers (org_id, name, email, city)
select $1::text, t.name, t.email, t.city from tmp_customers t
on conflict (org_id, email) do nothing;
-- @@ target
insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
select $1::text, t.order_number, tc.id, t.order_date, t.city_at_order
  from tmp_orders t
  join sales.customers tc on tc.org_id = $1::text and tc.email = t.customer_email
on conflict (org_id, order_number) do nothing;
-- @@ target
insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
select $1::text, tso.id, t.line_no, tp.id, t.quantity, t.unit_price
  from tmp_items t
  join sales.orders tso   on tso.org_id = $1::text and tso.order_number = t.order_number
  join sales.products tp  on tp.org_id = $1::text and tp.name = t.product_name
on conflict (org_id, order_id, line_no) do nothing;
