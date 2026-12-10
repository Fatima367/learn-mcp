-- 0003: First normal form (1NF).
--
-- Rule: every cell holds one value. Rows have no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name and category hold several
-- values separated by "; " in 4 rows (ids of the bundle rows). Those cells are
-- split so each product gets its own row.
--
-- Decisions made here, stated plainly:
--   * A bundle recorded one price for several products. We share that price
--     across its products in proportion to each product's average single-sale
--     price, and the last rounding cent goes to the first product, so the
--     totals match the original row exactly.
--   * The category cell of a bundle row is ignored. It does not line up with
--     the products (ORD-1067 has three products and two categories). Each
--     product takes its category from its single-product rows instead.
--   * A product can appear twice in one order, so line_no numbers the lines.
--     The key of a line is (order_id, line_no).

create table staging.flat_sales_1nf (
  order_id       text          not null,
  line_no        integer       not null,
  order_date     date          not null,
  customer_name  text          not null,
  customer_email text          not null,
  customer_city  text          not null,
  product_name   text          not null,
  category       text          not null,
  unit_price     numeric(10,2) not null,
  quantity       integer       not null,
  primary key (order_id, line_no)
);

insert into staging.flat_sales_1nf
  (order_id, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
with
list_weight as (
  select product_name, avg(unit_price) as weight
  from staging.flat_sales
  where product_name not like '%; %'
  group by product_name
),
product_category as (
  select product_name, max(category) as category
  from staging.flat_sales
  where product_name not like '%; %'
  group by product_name
),
split as (
  select f.id, f.order_id, f.order_date, f.customer_name, f.customer_email,
         f.customer_city, f.unit_price, f.quantity,
         trim(p.name) as product_name, p.pos
  from staging.flat_sales f
  cross join lateral unnest(string_to_array(f.product_name, '; ')) with ordinality as p(name, pos)
),
weighted as (
  select s.*,
         w.weight,
         count(*)      over (partition by s.id) as products_in_cell,
         sum(w.weight) over (partition by s.id) as total_weight
  from split s
  join list_weight w on w.product_name = s.product_name
),
shared as (
  select x.*,
         case when x.products_in_cell = 1
              then x.unit_price
              else round(x.unit_price * x.weight / x.total_weight, 2)
         end as share
  from weighted x
),
settled as (
  select y.*,
         sum(y.share) over (partition by y.id) as shares_total
  from shared y
)
select
  st.order_id,
  row_number() over (partition by st.order_id order by st.id, st.pos) as line_no,
  st.order_date,
  st.customer_name,
  st.customer_email,
  st.customer_city,
  st.product_name,
  pc.category,
  case when st.pos = 1 then st.share + (st.unit_price - st.shares_total) else st.share end as unit_price,
  st.quantity
from settled st
join product_category pc on pc.product_name = st.product_name;
