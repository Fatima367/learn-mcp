# Client: [Client name]

Fill in every bracketed item from the real conversation. Do not record feedback or test results you have not seen. A classmate may play the client; say so here.

**Role of the person interviewed:** [role]  **Business:** [type, size]  **Interview date:** [date]  **Who is playing the client (if a classmate):** [name, or "not applicable"]

## 1. Discovery notes (30-minute interview)

**How do you track stock today?** [answer in their words]

**How do you decide what to reorder, and when?** [answer]

**How are orders placed with suppliers, and how are they approved?** [answer]

**What goes wrong most often?** [answer]

**Who needs to see what? Who may approve, change or cancel orders?** [answer]

**Where are your supplier terms and return rules kept?** [answer]

**How many people use stock tools, and on what devices?** [answer]

**What would make you say this was worth paying for?** [answer]

**What is out of scope for you right now?** [answer]

## 2. One-page proposal

**Scope (what we will build for you).**
- [Stock levels and low-stock list]
- [Reorder rules, set by a manager]
- [Draft, submit and approve purchase orders, with the approval rule]
- [Answers from your supplier terms and return rules, with the source]
- [Weekly reorder review]
- [Stock count import from a file]

**Out of scope.**
- [Single sign-on, unless you ask for it later]
- [Delivery tracking with reminders]
- [Accounting or payment]
- [Anything else the interview ruled out]

**Timeline.** Trial on staging by [date]. Live by [date], once the acceptance tests pass.

**Price.** [price per month] per company, up to [N] users. Setup: [amount, or "none"].

**What you need to provide.** Your product list, your supplier list, your current stock count, your reorder rules, and your supplier terms and return policies as documents.

## 3. Price and the costs behind it

| Item | Monthly cost to us | Notes |
|---|---|---|
| Cloudflare Workers (paid plan minimum) | $5.00 | |
| Neon database (compute and storage) | [about $8.00] | depends on active hours; re-check the Neon price on the day |
| Workers AI (document search) | [about $0.00] | within the free allocation at this size |
| Support time | [hours a month] | |
| **Total cost to us** | [amount] | |
| **Price to the client** | [amount per month] | |

The price is set by support time, not hosting. Explain it this way to the client.

## 4. Notes from the live demo

**Date:** [date]  **Who attended:** [names and roles]  **Client's device:** [device and app]

**What they asked to see:** [list]

**What worked:** [their words]

**What did not work:** [their words]

**Changes they asked for:** [list]

**What they said about the price:** [their words]

**What happens next:** [agreed next step and date]

## 5. Acceptance tests (in the client's words)

Each test is marked after the client has tried the app themselves. Mark **passed** or **failed** and write what happened.

| # | Test, in the client's words | Result | What happened |
|---|---|---|---|
| 1 | [e.g. "When I ask what is running low, I see the products at or below their reorder point."] | [passed / failed / not yet tried] | |
| 2 | [e.g. "A staff member cannot approve an order, and a manager can, but not for an order they created."] | [passed / failed / not yet tried] | |
| 3 | [e.g. "When I ask about the return rule for a supplier, the answer names the document it came from."] | [passed / failed / not yet tried] | |
| 4 | [e.g. "I can create a weekly stock check and see proposed orders I can send for approval."] | [passed / failed / not yet tried] | |
| 5 | [e.g. "Nobody from another company can see our products or orders."] | [passed / failed / not yet tried] | |

**Signed off by the client:** [name, role, date]  (leave blank until they sign off)
