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

python3 - "$ENVNAME" <<'PY' || exit 1
import json, sys
env = sys.argv[1]
cfg = json.load(open("wrangler.jsonc"))
# production lives at the top level and under env.production; check the block that will deploy
block = cfg if env == "production" else cfg.get("env", {}).get(env)
if block is None:
    print(f"guard: wrangler.jsonc has no env.{env} block"); sys.exit(1)
bad = [k for k, v in json.dumps(block).split('"') and [(0, json.dumps(block))] if "REPLACE_" in v]
if bad:
    print(f"guard: wrangler.jsonc still has REPLACE_ placeholders for '{env}'. Paste the real IDs first.")
    sys.exit(1)
print(f"guard: '{env}' config has no placeholders.")
PY
echo "guard: ok for $ENVNAME"
