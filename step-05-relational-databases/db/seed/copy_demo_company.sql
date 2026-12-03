-- Copies the demo company 'demo-stockroom' into the company $1.
-- $1 is the org_id of the signed-in user's company, as stored in D1.
-- Safe to run twice: every insert skips rows that already exist.
-- Each statement is separated by a line that reads exactly: -- @@

insert into sales.categories (org_id, name)
select $1::text, c.name
from sales.categories c
where c.org_id = 'demo-stockroom'
on conflict (org_id, name) do nothing;
-- @@
insert into sales.products (org_id, name, category_id)
select $1::text, p.name, tc.id
from sales.products p
join sales.categories c  on c.org_id = 'demo-stockroom' and c.id = p.category_id
join sales.categories tc on tc.org_id = $1::text and tc.name = c.name
where p.org_id = 'demo-stockroom'
on conflict (org_id, name) do nothing;
-- @@
insert into sales.customers (org_id, name, email, city)
select $1::text, c.name, c.email, c.city
from sales.customers c
where c.org_id = 'demo-stockroom'
on conflict (org_id, email) do nothing;
-- @@
insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
select $1::text, o.order_number, tc.id, o.order_date, o.city_at_order
from sales.orders o
join sales.customers c  on c.org_id = 'demo-stockroom' and c.id = o.customer_id
join sales.customers tc on tc.org_id = $1::text and tc.email = c.email
where o.org_id = 'demo-stockroom'
on conflict (org_id, order_number) do nothing;
-- @@
insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
select $1::text, tso.id, i.line_no, tp.id, i.quantity, i.unit_price
from sales.order_items i
join sales.orders so    on so.org_id = 'demo-stockroom' and so.id = i.order_id
join sales.orders tso   on tso.org_id = $1::text and tso.order_number = so.order_number
join sales.products p   on p.org_id = 'demo-stockroom' and p.id = i.product_id
join sales.products tp  on tp.org_id = $1::text and tp.name = p.name
where i.org_id = 'demo-stockroom'
on conflict (org_id, order_id, line_no) do nothing;
