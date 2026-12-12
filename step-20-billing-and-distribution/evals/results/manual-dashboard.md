# Manual dashboard run (step 20)

Record one row per prompt per client. Use the staging server. Write PASS only when you saw the right widget open and the numbers match the data for the company. Write FAIL and a short note otherwise.

Set the staging connector in each client first. Sign in as a manager (for the KPI, forecast and dashboard prompts) and as a staff member (for orders and policy prompts).

| # | Prompt | Expected tool | Expected widget | claude.ai | ChatGPT | Note |
|---|---|---|---|---|---|---|
| 1 | How did we do last month? | get_kpis | Key numbers | | | |
| 2 | Are we up on last quarter? | get_kpis | Key numbers | | | |
| 3 | How is this year going so far? | get_kpis | Key numbers | | | |
| 4 | What were our sales over the last 30 days? | get_kpis | Key numbers | | | |
| 5 | What will next quarter look like? | forecast_sales | Dashboard (forecast) | | | |
| 6 | Show me the sales forecast for the next six months. | forecast_sales | Dashboard (forecast) | | | |
| 7 | Which products grew fastest since last month? | compare_periods | Comparison table | | | |
| 8 | Which customers fell off compared with the month before? | compare_periods | Comparison table | | | |
| 9 | Give me the full picture for last quarter. | build_dashboard | Dashboard | | | |
| 10 | How are we doing, and where is it heading? | build_dashboard | Dashboard | | | |
| 11 | Who are my top customers this year? | get_sales_summary | Sales chart | | | |
| 12 | Show me Cedar Ridge Foods' orders from October. | list_orders | Orders table | | | |
| 13 | I need to enter a new order for a customer. | show_order_form | Order form | | | |
| 14 | What drafts and imports are still pending? | build_dashboard | Dashboard (imports) | | | |
| 15 | Start March's sales report. | start_sales_report | none | | | |
| 16 | What does our returns policy say about damaged goods? | search_sales_policy | none | | | |
| 17 | Are we on target this quarter? | get_kpis | Key numbers | | | |
| 18 | Which products sold the most last month? | get_sales_summary | Sales chart | | | |
| 19 | Show me last month's revenue, month by month. | get_sales_summary | Sales chart | | | |
| 20 | How many orders did we take last month? | get_kpis | Key numbers | | | |

## Also check, in each client

- [ ] Two companies: sign in as the other company's user and ask prompt 1. The numbers must differ from the first company's.
- [ ] Dark theme: the KPI cards, bars and tables stay readable.
- [ ] Phone width: the dashboard panels stack, and the tables scroll sideways inside their own box.
- [ ] The forecast bars are striped, and the note says it is a rough guide.

## Summary

| Client | Passed | Failed | Date | Tester |
|---|---|---|---|---|
| claude.ai | / 20 | | | |
| ChatGPT | / 20 | | | |
