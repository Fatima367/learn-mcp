-- 0007: Move the staging data into the sales tables for one demo company,
-- 'demo-stockroom'. Every row gets that org_id.
--
-- The seed script (db/seed-company.mjs) copies this demo company into a real
-- company, so a signed-in account can see the data.

insert into sales.categories (org_id, name)
select 'demo-stockroom', category
from (select distinct category from staging.products_3nf) c
order by category;

insert into sales.products (org_id, name, category_id)
select 'demo-stockroom', p.product_name, c.id
from staging.products_3nf p
join sales.categories c on c.org_id = 'demo-stockroom' and c.name = p.category
order by p.product_name;

insert into sales.customers (org_id, name, email, city)
select 'demo-stockroom', name, email, city
from staging.customers_3nf
order by email;

insert into sales.orders (org_id, order_number, customer_id, order_date, city_at_order)
select 'demo-stockroom', o.order_id, c.id, o.order_date, o.city_at_order
from staging.orders_3nf o
join sales.customers c on c.org_id = 'demo-stockroom' and c.email = o.customer_email
order by o.order_id;

insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
select 'demo-stockroom', so.id, l.line_no, sp.id, l.quantity, l.unit_price
from staging.order_lines_3nf l
join sales.orders so on so.org_id = 'demo-stockroom' and so.order_number = l.order_id
join sales.products sp on sp.org_id = 'demo-stockroom' and sp.name = l.product_name;
