#!/usr/bin/env bash
# guard-env.sh <dev|staging|production>
# Runs before every deploy and migration. It FAILS (exit 1) when:
#   - the environment name is not one of the three,
#   - wrangler.jsonc still has a REPLACE_ placeholder for that environment
#     (a deploy would reach the wrong or a missing resource),
#   - production is requested without ALLOW_PRODUCTION=1 (set by the GitHub
#     production job after a human approves; never set it by hand locally).
set -u
ENVNAME="${1:-}"
case "$ENVNAME" in
  dev|staging|production) ;;
  *) echo "guard: unknown environment '$ENVNAME' (use dev, staging or production)"; exit 1 ;;
esac

if [ "$ENVNAME" = "production" ] && [ "${ALLOW_PRODUCTION:-}" != "1" ]; then
  echo "guard: refusing to touch production without ALLOW_PRODUCTION=1 (CI sets it after manual approval)."
  exit 1
fi

node - "$ENVNAME" << 'JS' || exit 1
const fs = require("node:fs");
const env = process.argv[2];
const cfg = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8"));
// production lives at the top level and under env.production; check the block that will deploy
const block = env === "production" ? cfg : cfg.env?.[env];
if (!block) {
  console.error(`guard: wrangler.jsonc has no env.${env} block`);
  process.exit(1);
}
const bad = JSON.stringify(block).includes("REPLACE_");
if (bad) {
  console.error(`guard: wrangler.jsonc still has REPLACE_ placeholders for '${env}'. Paste the real IDs first.`);
  process.exit(1);
}
console.log(`guard: '${env}' config has no placeholders.`);
JS
echo "guard: ok for $ENVNAME"
