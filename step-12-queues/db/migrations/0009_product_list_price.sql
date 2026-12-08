-- 0009: the current price of each product (step 6, for create_order).
--
-- Step 5's design keeps unit_price on each order line as a copy on purpose,
-- and copies the product's CURRENT price into it when an order is created.
-- The products table had no price column, so this migration adds list_price.
--
-- Backfill: each product gets the unit price from its most recent sale in the
-- same company, so the demo data can be ordered. A product with no sales stays
-- NULL, and create_order refuses to sell it until someone sets a price. Only
-- the owner role changes list_price. The connector role can read it, not write it.

alter table sales.products
  add column list_price numeric(10,2)
  check (list_price is null or list_price >= 0);

-- Each company's prices come from its own sales, so the backfill runs once per
-- company with that company set (row-level security applies to the owner too).
do $$
declare
  org_loop text;
begin
  for org_loop in select distinct org_id from sales.products loop
    perform set_config('app.tenant_id', org_loop, true);
    update sales.products p
       set list_price = latest.unit_price
      from (
        select distinct on (oi.product_id)
               oi.product_id, oi.unit_price
          from sales.order_items oi
          join sales.orders o on o.org_id = oi.org_id and o.id = oi.order_id
         where oi.org_id = org_loop
         order by oi.product_id, o.order_date desc, o.id desc
      ) latest
     where p.org_id = org_loop
       and p.id = latest.product_id;
  end loop;
end $$;
