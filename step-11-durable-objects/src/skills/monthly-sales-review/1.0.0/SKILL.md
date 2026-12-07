---
name: monthly-sales-review
description: Review one calendar month of sales for this company, with totals, the top products and customers, a chart and a short summary with recommendations. Use when the user asks for a monthly sales review, a month-end summary, or how a month went.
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

## Rules

- Amounts are in the currency the company stores. Do not convert, and do not assume a currency.
- Use YYYY-MM-DD dates. Do not guess a date the user did not give.
- If a tool returns an error, say so and skip that step. Do not fill the gap with an estimate.
