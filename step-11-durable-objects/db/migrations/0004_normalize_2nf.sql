-- 0004: Second normal form (2NF).
--
-- Rule: every non-key column depends on the WHOLE key, not on part of it.
-- A partial dependency only exists when the key is composite. The line key
-- is (order_id, line_no), so a column that depends on order_id alone is a
-- partial dependency.
--
-- What breaks it in staging.flat_sales_1nf: order_date, customer_name,
-- customer_email and customer_city depend only on order_id. They are repeated
-- on every line of the order. They move to orders_2nf, one row per order.
--
-- Left in the line table for now, and fixed in 3NF: category depends on
-- product_name, which is a non-key column, so that is a transitive
-- dependency (3NF). The customer's details depend on the email, which is also
-- a non-key column, so that is transitive too.

create table staging.orders_2nf (
  order_id       text primary key,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null
);

create table staging.order_lines_2nf (
  order_id     text          not null references staging.orders_2nf (order_id),
  line_no      integer       not null,
  product_name text          not null,
  category     text          not null,
  unit_price   numeric(10,2) not null,
  quantity     integer       not null,
  primary key (order_id, line_no)
);

insert into staging.orders_2nf
  (order_id, order_date, customer_name, customer_email, customer_city)
select distinct order_id, order_date, customer_name, customer_email, customer_city
from staging.flat_sales_1nf;

insert into staging.order_lines_2nf
  (order_id, line_no, product_name, category, unit_price, quantity)
select order_id, line_no, product_name, category, unit_price, quantity
from staging.flat_sales_1nf;
