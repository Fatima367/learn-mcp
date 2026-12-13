# Manual results: 25 prompts in each client

Run each prompt yourself in claude.ai, Claude Desktop and ChatGPT (custom MCP server, staging URL). Record what you observed. PASS only when the right tool ran with sensible arguments and the right screen opened (or no screen, where the table says none). Leave a cell blank until you have run it.

| # | Prompt | Expected tool | Expected screen | claude.ai | Claude Desktop | ChatGPT | Note |
|---|---|---|---|---|---|---|---|
| 1 | What's running low right now? | get_stock_levels | Stock table | | | | |
| 2 | Show me everything on the shelf. | get_stock_levels | Stock table | | | | |
| 3 | How are we doing overall this week? | get_stock_kpis | KPI dashboard | | | | |
| 4 | What is the total value of our stock? | get_stock_kpis | KPI dashboard | | | | |
| 5 | How many work gloves do we have? | get_stock_levels | Stock table | | | | |
| 6 | Look up SKU HS-200. | list_products | none | | | | |
| 7 | Five pairs of safety boots went out on order 7731. | record_stock_movement | none | | | | |
| 8 | We received 30 hi-vis vests today on delivery 4411. | record_stock_movement | none | | | | |
| 9 | Change the reorder point on work gloves to 25 and the reorder quantity to 60. | update_reorder_rule | Reorder form | | | | |
| 10 | Set the reorder point for respirator filters to 40. | update_reorder_rule | Reorder form | | | | |
| 11 | Show me purchase order 3002. | get_purchase_order | Purchase-order card | | | | |
| 12 | What orders are open right now? | list_purchase_orders | none | | | | |
| 13 | Start a new order with Coastal Safety. | create_purchase_order | none | | | | |
| 14 | Add 10 pairs of safety boots to order 3001. | add_purchase_order_line | none | | | | |
| 15 | Send order 3001 for approval. | submit_purchase_order | none | | | | |
| 16 | Approve order 3002. | approve_purchase_order | none | | | | |
| 17 | Cancel order 3001. I'm sure. | cancel_purchase_order | none (typed confirmation first) | | | | |
| 18 | What is our return policy for safety boots? | search_documents | none (cited answer) | | | | |
| 19 | Can we return opened respirator filters? | search_documents | none (cited answer or abstain) | | | | |
| 20 | Add the Harbour Glove Co terms document so staff can search it. | add_document | none | | | | |
| 21 | Import today's stock count from this file. | import_stock_csv | none | | | | |
| 22 | Do the weekly stock check. | get_weekly_review | none | | | | |
| 23 | Who is on the team? | list_company_members | none | | | | |
| 24 | Which suppliers do we use? | list_suppliers | none | | | | |
| 25 | Show me the details for Coastal Safety Ltd. | get_supplier | none | | | | |

## Also check, in each client

- [ ] A staff member asks to approve order 3002: refused with the 403 message.
- [ ] Prompt 17 without typing CANCEL: nothing is cancelled.
- [ ] Prompt 18 answers with a citation, and the citation names the document.
- [ ] The stock table, reorder form, purchase-order card and KPI dashboard all render in light and dark theme.

## Summary

| Client | Passed | Failed | Date | Tester |
|---|---|---|---|---|
| claude.ai | / 25 | | | |
| Claude Desktop | / 25 | | | |
| ChatGPT | / 25 | | | |
