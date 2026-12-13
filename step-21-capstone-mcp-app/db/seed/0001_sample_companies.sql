-- Sample data for two companies: "harbour" (Harbour Supply) and "northfield" (Northfield Tools).
-- Run as the table owner, once per environment, after 0001_stockroom.sql. Idempotent: it
-- clears these two companies' rows first, so it can be run again. The company IDs must match
-- the organisation IDs created in Better Auth (D1), or the signed-in users will see nothing.
--
-- The owner is subject to row-level security, so each block sets the company it inserts for.

begin;
select set_config('app.tenant_id', 'harbour', true);
delete from stock_movements where org_id = 'harbour';
delete from purchase_order_lines where org_id = 'harbour';
delete from purchase_orders where org_id = 'harbour';
delete from documents where org_id = 'harbour';
delete from products where org_id = 'harbour';
delete from suppliers where org_id = 'harbour';
delete from locations where org_id = 'harbour';
delete from import_jobs where org_id = 'harbour';

insert into locations (org_id, id, name) values ('harbour', '11111111-0000-4000-8000-000000000001', 'Main stockroom');
insert into suppliers (org_id, id, name, email, lead_time_days, terms) values
  ('harbour', '11111111-0000-4000-8000-000000000101', 'Harbour Glove Co', 'orders@harbourglove.example', 5,
   'Net 30 days. Minimum order 10 cases. Unopened goods may be returned within 14 days.'),
  ('harbour', '11111111-0000-4000-8000-000000000102', 'Coastal Safety Ltd', 'sales@coastalsafety.example', 10,
   'Net 45 days. Safety footwear returnable unworn within 30 days. Respirator filters are not returnable once opened.');
insert into products (org_id, id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty) values
  ('harbour', '11111111-0000-4000-8000-000000001001', 'HS-100', 'Work gloves, cut level 3', 'pair', '11111111-0000-4000-8000-000000000101', 4.50, 20, 50),
  ('harbour', '11111111-0000-4000-8000-000000001002', 'HS-200', 'Safety boots, size 9', 'pair', '11111111-0000-4000-8000-000000000102', 38.00, 5, 10),
  ('harbour', '11111111-0000-4000-8000-000000001003', 'HS-300', 'Hi-vis vest, class 2', 'each', '11111111-0000-4000-8000-000000000101', 6.20, 15, 40),
  ('harbour', '11111111-0000-4000-8000-000000001004', 'HS-400', 'Respirator filter P2', 'pack', '11111111-0000-4000-8000-000000000102', 9.75, 30, 60);
insert into stock_movements (org_id, product_id, location_id, qty_change, reason, idempotency_key, actor_id) values
  ('harbour', '11111111-0000-4000-8000-000000001001', '11111111-0000-4000-8000-000000000001', 12, 'receipt', 'seed:HS-100:receipt', 'mgr-harbour'),
  ('harbour', '11111111-0000-4000-8000-000000001002', '11111111-0000-4000-8000-000000000001', 20, 'receipt', 'seed:HS-200:receipt', 'mgr-harbour'),
  ('harbour', '11111111-0000-4000-8000-000000001003', '11111111-0000-4000-8000-000000000001', 30, 'receipt', 'seed:HS-300:receipt', 'mgr-harbour'),
  ('harbour', '11111111-0000-4000-8000-000000001004', '11111111-0000-4000-8000-000000000001', 35, 'receipt', 'seed:HS-400:receipt', 'mgr-harbour');
insert into documents (org_id, id, title, kind, supplier_id) values
  ('harbour', '11111111-0000-4000-8000-000000002001', 'Harbour Glove Co terms', 'supplier_terms', '11111111-0000-4000-8000-000000000101'),
  ('harbour', '11111111-0000-4000-8000-000000002002', 'Coastal Safety Ltd terms', 'supplier_terms', '11111111-0000-4000-8000-000000000102');
insert into purchase_orders (org_id, id, supplier_id, status, created_by, approved_by, approved_at) values
  ('harbour', '11111111-0000-4000-8000-000000003001', '11111111-0000-4000-8000-000000000101', 'draft', 'staff-harbour', null, null),
  ('harbour', '11111111-0000-4000-8000-000000003002', '11111111-0000-4000-8000-000000000102', 'submitted', 'staff-harbour', null, null),
  ('harbour', '11111111-0000-4000-8000-000000003003', '11111111-0000-4000-8000-000000000101', 'approved', 'staff-harbour', 'mgr-harbour', now());
insert into purchase_order_lines (org_id, po_id, product_id, qty, unit_cost) values
  ('harbour', '11111111-0000-4000-8000-000000003001', '11111111-0000-4000-8000-000000001001', 50, 4.50),
  ('harbour', '11111111-0000-4000-8000-000000003002', '11111111-0000-4000-8000-000000001002', 10, 38.00),
  ('harbour', '11111111-0000-4000-8000-000000003002', '11111111-0000-4000-8000-000000001004', 20, 9.75),
  ('harbour', '11111111-0000-4000-8000-000000003003', '11111111-0000-4000-8000-000000001003', 40, 6.20);
commit;

begin;
select set_config('app.tenant_id', 'northfield', true);
delete from stock_movements where org_id = 'northfield';
delete from purchase_order_lines where org_id = 'northfield';
delete from purchase_orders where org_id = 'northfield';
delete from documents where org_id = 'northfield';
delete from products where org_id = 'northfield';
delete from suppliers where org_id = 'northfield';
delete from locations where org_id = 'northfield';
delete from import_jobs where org_id = 'northfield';

insert into locations (org_id, id, name) values ('northfield', '22222222-0000-4000-8000-000000000001', 'Main stockroom');
insert into suppliers (org_id, id, name, email, lead_time_days, terms) values
  ('northfield', '22222222-0000-4000-8000-000000000101', 'Northfield Tool Wholesale', 'trade@nftool.example', 7,
   'Net 30 days. Power tools returnable within 21 days if unused and boxed.');
insert into products (org_id, id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty) values
  ('northfield', '22222222-0000-4000-8000-000000001001', 'NT-10', 'Cordless drill 18V', 'each', '22222222-0000-4000-8000-000000000101', 89.00, 4, 6),
  ('northfield', '22222222-0000-4000-8000-000000001002', 'NT-20', 'Tape measure 8m', 'each', '22222222-0000-4000-8000-000000000101', 7.40, 10, 20);
insert into stock_movements (org_id, product_id, location_id, qty_change, reason, idempotency_key, actor_id) values
  ('northfield', '22222222-0000-4000-8000-000000001001', '22222222-0000-4000-8000-000000000001', 3, 'receipt', 'seed:NT-10:receipt', 'mgr-northfield'),
  ('northfield', '22222222-0000-4000-8000-000000001002', '22222222-0000-4000-8000-000000000001', 25, 'receipt', 'seed:NT-20:receipt', 'mgr-northfield');
insert into purchase_orders (org_id, id, supplier_id, status, created_by) values
  ('northfield', '22222222-0000-4000-8000-000000003001', '22222222-0000-4000-8000-000000000101', 'draft', 'staff-northfield');
insert into purchase_order_lines (org_id, po_id, product_id, qty, unit_cost) values
  ('northfield', '22222222-0000-4000-8000-000000003001', '22222222-0000-4000-8000-000000001001', 6, 89.00);
commit;
