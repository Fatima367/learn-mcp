# Release checklist: Stockroom Inventory

## Before you release

- [ ] CI is green on the commit, including the secret scan, the architecture check, the tests and the Stockroom SQL tests.
- [ ] The evaluation on staging meets the baseline (`evals/baseline.json`, set after the first good run).
- [ ] Migrations are backward compatible: expand, then migrate, then contract. Old and new code run side by side during a rollout.
- [ ] A new tool or screen has a scope in `TOOL_SCOPES`, a title, an annotation and a test.

## Versioning

Semantic versions. Patch for a fix, minor for a new tool or screen, major for a change that breaks a client (a renamed or removed tool, or a changed argument). Set `version` in `package.json`, add the entry to `CHANGELOG.md`, tag the commit `vX.Y.Z` in GitHub Desktop, then push.

## Rollout

1. Deploy to staging (`npm run deploy:staging`), run the evaluation, and the manual prompts that matter.
2. Production: a manual approval in the `production` environment in GitHub. Then `npm run deploy:production`.
3. For a gradual rollout, use `npx wrangler versions upload` and `npx wrangler versions deploy <new>@10 <old>@90`, then 50, then 100, watching between steps (see the step 18 notes).

## Rollback

`npx wrangler rollback <previous-version-id> --env production -m "reason"`. This reverts code and configuration, not data. A migration that changed data needs its own reviewed reverse migration.

## What to watch for 15 minutes after each step

- Error rate per tool (`audit_tool_call`, `outcome = error`).
- Any new refusal that should not happen (a role or scope problem).
- Search: a sudden rise in abstains (the index or the threshold may be wrong).
- Database latency in the traces.
