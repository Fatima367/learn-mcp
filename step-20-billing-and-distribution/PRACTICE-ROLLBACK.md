# Practice rollback (staging only)

**Status: NOT YET RUN.** It needs your Cloudflare account and the staging Worker. Run it once before you rely on the production runbook, and record the result below.

The goal is to prove you can go from a bad version back to a good one in minutes, and to learn what a rollback does and does not change. Staging only: never practise on production.

## Steps

1. **Note the good version.** `npx wrangler versions list --env staging`. Write down the id of the version currently live. Call it `GOOD`.
2. **Make a harmless change.** Change one log message in `src/server.ts` (for example, add the word "practice" to a comment that is logged). This is a version you can recognise, and it does not touch data.
3. **Upload and deploy it to staging.**
   ```powershell
   npm run versions:upload:staging -- --message "practice rollback"
   npx wrangler versions list --env staging                 # find the new id, call it BAD
   npx wrangler versions deploy <BAD>@100 --env staging -m "practice: deploy BAD"
   ```
4. **Confirm BAD is live.** Call one tool through the staging `/mcp` URL and check the log line for the new version.
5. **Roll back.**
   ```powershell
   npx wrangler rollback <GOOD> --env staging -m "practice: roll back to GOOD"
   ```
6. **Confirm GOOD is live again.** Repeat step 4. The practice line must be gone from the logs.
7. **Time it.** Record the minutes from step 5 to step 6. The target is under 5 minutes.
8. **Undo the practice change** in the code and commit it, so the repo matches what is live.

## What a rollback does not do

- It does not undo database changes. If the bad version had run a migration, you must reverse it with a reviewed migration.
- It does not stop queued work. Messages already on a queue are processed by whichever version picks them up.
- Durable Object code changes take effect on the next request, so check `--durable-objects-code-update-mode` in `npx wrangler rollback --help` for the staged option.

## Result (fill in after running)

| Date | Tester | GOOD id | BAD id | Minutes to roll back | Problems found |
|---|---|---|---|---|---|
| | | | | | |
