# Release checklist

Use this for every release to staging and production. Tick each box and keep the notes with the release tag.

## 1. Before you release

- [ ] The change is merged to `main` through a pull request, with the CI run green.
- [ ] `npm test` passes locally (311 tests or more) and `npm run check:architecture` passes.
- [ ] `npm run check:secrets` passes. No secret was added to a tracked file.
- [ ] **Migrations are backward compatible** (expand, then migrate, then contract). The old and new versions run side by side during a gradual rollout, so a column the old version still reads must not be removed in the same release.
- [ ] Any tool description change was checked with the evals (`npm run evals`). A reworded description can make the model stop choosing a tool.

## 2. Versioning

- [ ] Choose the bump: **patch** for a fix, **minor** for a new tool or widget, **major** for a change that breaks a client (a renamed or removed tool, or a changed argument).
- [ ] Set `version` in `package.json` to the new number.
- [ ] Add the entry to `CHANGELOG.md` under that version (see section 3).
- [ ] Commit, then tag the commit `vX.Y.Z` in GitHub Desktop (**History**, right-click the commit, **Create Tag**), then **Push origin**.

## 3. Changelog

Each entry says, in plain words: what a user can now do, what changed for an existing tool, and any action a user or admin must take. List breaking changes first.

## 4. Gradual rollout (production)

Staging gets the change first. Then production gets it in steps, watching between each one. These commands are the ones this wrangler version offers (check `npx wrangler versions --help`).

```powershell
# 1. Upload the new version without sending it any traffic yet
npx wrangler versions upload --env production --message "v0.18.0"

# 2. Note the new version id, then send it 10% of traffic and keep the old one at 90%
npx wrangler versions list --env production
npx wrangler versions deploy <new-id>@10 <old-id>@90 --env production -m "v0.18.0 at 10%"

# 3. Watch for 15 minutes (section 6). If it is clean, go to 50%, then 100%
npx wrangler versions deploy <new-id>@50 <old-id>@50 --env production -m "v0.18.0 at 50%"
npx wrangler versions deploy <new-id>@100 --env production -m "v0.18.0 at 100%"
```

- [ ] Staging ran the same steps first, with the evals green.
- [ ] Production: stage 10%, watch 15 minutes, stage 50%, watch 15 minutes, then 100%.
- [ ] Each stage is written in the release notes with its time.

## 5. Rollback

Roll back at the first sign of trouble. Do not wait to be sure.

```powershell
npx wrangler versions list --env production               # find the last good version id
npx wrangler rollback <good-version-id> --env production -m "rollback: <reason>"
```

- [ ] Rollback restores the **code and config** only. It does **not** undo database changes. If the release changed data, reverse it with a separate, reviewed migration (never by hand on production).
- [ ] After a rollback, check the logs (section 6) for 15 minutes to confirm the errors have stopped.
- [ ] Open an issue with the reason, the time, and the version ids, and add it to the changelog.

## 6. What to watch after each release

Open the Cloudflare dashboard, **Workers & Pages**, the Worker, then **Observability**. See `OBSERVABILITY.md` for the field names.

| Where | Watch for | Act if |
|---|---|---|
| Logs, `event = audit_tool_call` | `outcome = error` count per tool | It rises above the level before the release. |
| Logs | `outcome = refused` for a tool that should work | Users are refused for a role they hold. Check scopes and tenant rules. |
| Logs | `durationMs` for each tool | The slow tail gets slower (compare with the last release). |
| Logs | a new `errorType` or `code` you have not seen | A new code shows up for the first time. Roll back if it repeats. |
| Traces | The span for database, queue or workflow calls | One span is much longer than before, or missing entirely. |
| Metrics | Requests, errors and CPU | Error rate or CPU jumps after a stage. |
| Queues | Backlog on `learn-mcp-step-18-order-imports` and its `-dlq` | Backlog grows or the DLQ fills. |
| Workflow | Failed or stuck `SalesReportWorkflow` runs | Any run stuck past its normal time. |
| Evals | `npm run evals` on staging after the release | The gate blocks. Do not promote production. |

## 7. Close the release

- [ ] The 15-minute watch after 100% is clean.
- [ ] The manual test plan (`MANUAL-TEST-PLAN.md`) is run for the release in all three clients, or the skipped items are listed.
- [ ] The release notes say where the change was verified and who signed it off.
