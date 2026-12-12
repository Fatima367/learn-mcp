# Billing walkthrough (test mode)

Record each step on staging with Stripe test mode. Write PASS or FAIL, the time, and a note.

| # | Step | Client | Time | PASS/FAIL | Note |
|---|---|---|---|---|---|
| 1 | Ask "What plan are we on?" (expect Free, with usage) | claude.ai | | | |
| 2 | Ask for a 12-month report on Free (expect a refusal that explains the limit) | claude.ai | | | |
| 3 | Ask to upgrade to Pro (Stripe test checkout opens outside the chat) | claude.ai | | | |
| 4 | Pay with 4242 4242 4242 4242 | Stripe test | | | |
| 5 | Worker log shows stripe_webhook result "applied" | Cloudflare | | | |
| 6 | Ask "What plan are we on?" again (expect Pro) | claude.ai | | | |
| 7 | A member asks to upgrade (expect a refusal) | claude.ai | | | |
| 8 | Repeat the plan check (expect Free, no upgrade wording or link) | ChatGPT (free listing) | | | |
| 9 | Replay the same Stripe event (Worker log shows "duplicate", plan unchanged) | Stripe test | | | |
