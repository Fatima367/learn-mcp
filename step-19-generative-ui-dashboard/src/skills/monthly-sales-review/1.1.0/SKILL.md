---
name: monthly-sales-review
description: Review sales for this company, a month or a named period, and answer plain-language questions about sales with the right dashboard views. Use for a monthly sales review, a month-end summary, how the company is doing, what changed, what is forecast, or a picture of several numbers at once. Pick the views with the intent table below.
---

# Monthly sales review

Use this skill when the user asks how a month went, for a monthly review, or for a month-end summary. Follow the steps in order. Every number in your answer must come from a tool result in this conversation.

## 1. Pin the month

- If the user names a month, use it. Otherwise use the last complete calendar month before today. Say which month you chose.
- Turn it into fromDate (the first day) and toDate (the last day), both YYYY-MM-DD.
- For a comparison, also work out the previous month the same way.

## 2. Pull the totals and the breakdown

- Call get_sales_summary with groupBy "product", the month's fromDate and toDate, and limit 10. The result has the whole-month totals, and the chart opens.
- Call get_sales_summary with groupBy "customer", the same dates, and limit 5 for the top customers.
- If the user asked for a comparison, call get_sales_summary with groupBy "month" over both months.
- Use only the totals from get_sales_summary. list_orders totals cover one page, not the whole month.

## 3. Look at individual orders only when they matter

- Call list_orders with the month's dates and limit 10 when the user asks about specific orders, large orders or returns. The orders table opens.

## 4. Compare with the company playbook when it is loaded

- If the company-playbook skill is also loaded, compare the month's revenue with the sales target it gives, and say where the target came from.
- If the playbook has no target, say so. Never invent a target.

## 5. Write the summary

- Keep it to 120 to 200 words, under three headings: Totals, What drove it, Recommendations.
- Totals: orders, units and revenue for the month, and the change from the previous month if you compared.
- What drove it: the top three products and the top two customers, with each one's share of revenue, calculated from the results.
- Recommendations: two or three, each tied to a number above, for example a product whose revenue fell or a customer who makes up a large share. No generic advice.
- Say what is missing: no sales that month, a list that was cut short, or a tool that returned an error.

## 6. Widgets

- The chart and the orders table open by themselves in hosts that support them. Refer to them ("the chart above") rather than repeating every value.

## 7. Plain-language questions: choose the views

For questions that are not a single month review, pick the tools from this table. Use one tool when one view answers the question. Use build_dashboard when the question needs several views at once.

| What the user asks | Call | What opens |
|---|---|---|
| How did we do last month, or last quarter? | get_kpis with the named period | Key numbers, with change against the period before |
| What will next quarter look like? | forecast_sales | Dashboard with a forecast chart (striped bars are the estimate) |
| Who are my top customers this year? | get_sales_summary, groupBy "customer", the year's dates | Sales chart |
| Show Cedar Ridge's October orders | list_orders with the customer and the dates | Orders table |
| Start a new order | show_order_form | Order form |
| What is pending: drafts and imports? | view_draft, then build_dashboard with recent_imports | Dashboard, imports table |
| Build March's report | start_sales_report, then get_report_status | Report task card |
| Which products grew fastest? | compare_periods, groupBy "product" | Comparison table |
| What does our returns policy say? | search_sales_policy | No widget: answer in text |
| Are we on target this quarter? | get_company_settings, then get_kpis with last_quarter | Key numbers |
| The full picture for last quarter | build_dashboard with kpis, revenue_trend, forecast, top_products, top_customers | Dashboard |

Rules for this section:
- Choose the period from the named list (last_month, last_quarter, this_year, last_30_days). Never invent dates for these tools.
- A forecast is an estimate. Say so, and never present a forecast figure as an actual one.
- Use search_sales_policy for policy questions, and do not draw a chart for them.
- If a panel comes back empty, say so and skip it. Do not fill it with an estimate.

## Rules

- Amounts are in the currency the company stores. Do not convert, and do not assume a currency.
- Use YYYY-MM-DD dates. Do not guess a date the user did not give.
- If a tool returns an error, say so and skip that step. Do not fill the gap with an estimate.
