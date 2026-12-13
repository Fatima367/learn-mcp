#!/usr/bin/env bash
# check-architecture.sh: searches the Worker source for architecture rules.
#
# Each rule names a pattern that must appear ONLY in the files its rule allows.
# A match in any other file fails the check and prints the rule id, file and line.
# The rules are PROPOSED (see ARCHITECTURE.md); the owner decides each one.
#
# It FAILS, not passes, when a folder it needs is missing or a search itself errors.
#
# WHAT THIS CANNOT CATCH:
#   - Code that reaches the same effect by an indirect route: a re-export, a variable
#     holding a module name, a dynamic import(), or a key built by string
#     concatenation across lines.
#   - Whether a tool input schema has a tenant field. This was rule R8, dropped
#     because a grep also matches OUTPUT schemas (which legitimately return IDs).
#     test/mcp-two-users.test.ts checks the real tool inputs instead.
#   - What SQL does at runtime (row-level security, grants, search_path). That is
#     tested in db/tests/, not here.
#   - Comments and strings that merely mention a pattern (they can trigger a
#     false positive; add the file to the rule's allowed list if that is correct).
#   - Anything under test/, db/tests/ or node_modules/ (not scanned on purpose).
#   - Logic errors: a correct-looking call in the wrong branch passes.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || { echo "FATAL: cannot enter $ROOT"; exit 2; }

for d in src widgets; do
  if [ ! -d "$d" ]; then
    echo "FATAL: folder '$d' is missing, so the check cannot run. Failing."
    exit 2
  fi
done

FAILED=0
COUNT_RULES=0

# rule ID ~ DESCRIPTION ~ REGEX ~ SCOPE (space list) ~ ALLOWED FILES (space list, may be empty)
# Separator is ~ because the regexes themselves contain |.
RULES=(
"R1~Only db.ts and auth.ts import a database driver~from [\"'](pg|kysely|kysely-d1)[\"']~src~src/db.ts src/auth.ts"
"R2~Only db.ts sets the tenant for a transaction (app.tenant_id)~set_config\\(\\s*['\"]app\\.tenant_id~src~src/db.ts"
"R3~Only db.ts opens or ends a transaction~\\bBEGIN\\b|\\bCOMMIT\\b|\\bROLLBACK\\b|\\.begin\\(~src~src/db.ts"
"R4a~KV keys are never literal strings in calls (env.NOTES.get/put/delete/list)~NOTES\\.(get|put|delete|list)\\(\\s*['\"\`]~src~"
"R4b~The literal prefix 'org:' appears only in tenant.ts~['\"\`]org:~src~src/tenant.ts"
"R5~Durable Object names are never built inline in getByName or idFromName~(getByName|idFromName)\\(\\s*['\"\`]~src~"
"R6~Secrets are read from env only in auth.ts and confirm.ts~env\\.(BETTER_AUTH_SECRET|REQUEST_STATE_SECRET)~src~src/auth.ts src/confirm.ts"
"R7~Widgets never import from src (the browser bundle stays separate)~from [\"'](\\.\\./)+src/~widgets~"
)

for rule in "${RULES[@]}"; do
  IFS='~' read -r ID DESC PAT SCOPE ALLOWED <<< "$rule"
  COUNT_RULES=$((COUNT_RULES + 1))

  # Build the file list in the scope (skip generated bundles, which are not hand-written).
  FILES=()
  for s in $SCOPE; do
    if [[ "$s" == *'*'* ]]; then
      for f in $s; do [ -f "$f" ] && FILES+=("$f"); done
    elif [ -d "$s" ]; then
      while IFS= read -r f; do FILES+=("$f"); done < <(find "$s" -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.mjs' \) ! -name '*generated*' ! -name 'worker-configuration.d.ts' | sort)
    elif [ -f "$s" ]; then
      FILES+=("$s")
    else
      echo "FATAL: rule $ID scope '$s' is missing. Failing."
      exit 2
    fi
  done
  if [ "${#FILES[@]}" -eq 0 ]; then
    echo "FATAL: rule $ID found no files to search. Failing."
    exit 2
  fi

  # grep: 0 = match, 1 = no match, 2 = error (a search that errors must fail the check).
  OUT="$(grep -nE -- "$PAT" "${FILES[@]}" 2>/dev/null)"
  STATUS=$?
  if [ "$STATUS" -eq 2 ]; then
    echo "FATAL: rule $ID search errored (grep exit 2). Failing."
    exit 2
  fi

  while IFS= read -r line; do
    [ -z "$line" ] && continue
    FILE="${line%%:*}"
    REST="${line#*:}"
    LNO="${REST%%:*}"
    TEXT="${REST#*:}"
    ok=0
    for a in $ALLOWED; do [ "$FILE" = "$a" ] && ok=1; done
    if [ "$ok" -eq 0 ]; then
      echo "FAIL [$ID] $FILE:$LNO  $DESC"
      echo "      > $(printf '%s' "$TEXT" | cut -c1-160)"
      FAILED=$((FAILED + 1))
    fi
  done <<< "$OUT"
done

echo
if [ "$FAILED" -gt 0 ]; then
  echo "architecture check FAILED: $FAILED violation(s) across $COUNT_RULES rule(s)."
  exit 1
fi
echo "architecture check passed: $COUNT_RULES rule(s), 0 violations."
