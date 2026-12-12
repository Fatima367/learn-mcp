#!/usr/bin/env bash
# check-secrets.sh: fails if a tracked file holds something that looks like a real secret.
# It scans files git would commit (or, outside a git repo, every file except node_modules).
# Placeholders (<placeholder>, REPLACE_..., test-only-...) and *.example files are allowed.
#
# WHAT THIS CANNOT CATCH: a secret with a format we have no pattern for, a secret that is
# split across lines or encoded, or anything already in git history. Rotate a secret that
# was ever committed, even if this check then passes.
set -u
cd "$(dirname "$0")/.." || exit 2

if git rev-parse --git-dir >/dev/null 2>&1; then
  FILES=$(git ls-files --cached --others --exclude-standard)
else
  FILES=$(find . -type f -not -path './node_modules/*' -not -path './.wrangler/*' | sed 's|^\./||')
fi
[ -n "$FILES" ] || { echo "FATAL: no files to scan."; exit 2; }

# Patterns: a DB URL with a password, an Anthropic key, a Cloudflare API token, a
# long Better Auth or request secret assigned to a value, a bearer token literal.
PATTERNS=(
  'postgres(ql)?://[^:/[:space:]]+:[^@[:space:]<]{6,}@'
  'sk-ant-[A-Za-z0-9_-]{20,}'
  'cfut_[A-Za-z0-9_-]{20,}'
  '(BETTER_AUTH_SECRET|REQUEST_STATE_SECRET|ANTHROPIC_API_KEY|STAGING_MCP_TOKEN)[[:space:]]*[:=][[:space:]]*["'\'']?[A-Za-z0-9_+/=-]{24,}'
  'Bearer [A-Za-z0-9._-]{30,}'
)

FOUND=0
for f in $FILES; do
  case "$f" in
    *.example|*README.md|*.lock|package-lock.json|*.png|*.jpg|*.zip|*.wasm) continue ;;
  esac
  [ -f "$f" ] || continue
  for p in "${PATTERNS[@]}"; do
    if grep -qE -- "$p" "$f" 2>/dev/null; then
      # a placeholder on the same line is not a secret
      # Reviewed allowlist: local-only database URL, throwaway test/CLI secrets, and placeholders.
      if grep -E -- "$p" "$f" | grep -vqE '<placeholder>|REPLACE_|test-only-|localhost|test-secret|placeholder'; then
        echo "FAIL secret-like value in $f (pattern: $p)"
        FOUND=$((FOUND + 1))
      fi
    fi
  done
done
if [ "$FOUND" -gt 0 ]; then echo "check-secrets FAILED: $FOUND match(es). Remove them and rotate the secret."; exit 1; fi
echo "check-secrets passed: no secret-like values in tracked files."
