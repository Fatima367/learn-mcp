-- 0005: Third normal form (3NF).
--
-- Rule: no transitive dependencies. Every non-key column depends on the key
-- and nothing but the key. A transitive dependency runs through another
-- non-key column: order_id -> customer_email -> customer_name is one.
--
-- What breaks it:
--   * customer_name and customer_city depend on customer_email, not on the
--     order. They move to customers_3nf, one row per customer.
--   * category depends on product_name, not on the line. It moves to
--     products_3nf, one row per product.
--
-- Two copies are kept on purpose, and each is explained in NOTES.md:
--   * unit_price on order_lines_3nf is the price charged for that line. A
--     product's list price can change later, and that must not rewrite
--     history.
--   * city_at_order on orders_3nf is the city the order was delivered to.
--     Customers move, and an old order must keep the city it was sent to.
--     customers_3nf.city holds the customer's most recent city.

create table staging.customers_3nf (
  email text primary key,
  name  text not null,
  city  text not null
);

create table staging.products_3nf (
  product_name text primary key,
  category     text not null
);

create table staging.orders_3nf (
  order_id       text primary key,
  order_date     date not null,
  customer_email text not null references staging.customers_3nf (email),
  city_at_order  text not null
);

create table staging.order_lines_3nf (
  order_id     text          not null references staging.orders_3nf (order_id),
  line_no      integer       not null,
  product_name text          not null references staging.products_3nf (product_name),
  unit_price   numeric(10,2) not null,
  quantity     integer       not null,
  primary key (order_id, line_no)
);

-- Customers: one row per email. Use the name and city from the latest order.
insert into staging.customers_3nf (email, name, city)
select distinct on (customer_email) customer_email, customer_name, customer_city
from staging.orders_2nf
order by customer_email, order_date desc, order_id desc;

insert into staging.products_3nf (product_name, category)
select distinct product_name, category
from staging.order_lines_2nf;

insert into staging.orders_3nf (order_id, order_date, customer_email, city_at_order)
select order_id, order_date, customer_email, customer_city
from staging.orders_2nf;

insert into staging.order_lines_3nf (order_id, line_no, product_name, unit_price, quantity)
select order_id, line_no, product_name, unit_price, quantity
from staging.order_lines_2nf;
