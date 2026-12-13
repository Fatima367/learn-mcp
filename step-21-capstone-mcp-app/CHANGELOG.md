# Changelog

## 0.21.0 — step 21: Stockroom Inventory

- Business data in 3NF (suppliers, products, locations, stock movements, purchase orders and their lines, documents, import jobs), each table with forced row-level security. Stock on hand is computed from the movements.
- Tools for products, stock, suppliers, purchase orders and key numbers, each with a title, an annotation, a scope and a role check. Manager-only: create_product, update_reorder_rule, approve_purchase_order, cancel_purchase_order (typed confirmation), import_stock_csv, add_document.
- Four screens: stock table, reorder form, purchase-order card, KPI dashboard.
- Extra: search by meaning with citations and abstaining (pgvector in production; ranking rules tested in code).
- Extra: stock-count CSV import, with formula-injection refusal and idempotent rows. Capped at 200 rows per call; the queued import is not built.
- Extra: weekly reorder review as a skill (`skill://stockroom/weekly-reorder-review`) and a text fallback (`get_weekly_review`).
- A creator cannot approve their own purchase order (code and database).
- Sample data for two companies (Harbour Supply, Northfield Tools).
- 27 business SQL tests, 22 tool tests, and the Worker suite.
- Sales-era code and documents removed.
