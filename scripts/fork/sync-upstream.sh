#!/usr/bin/env bash
# Merges the official project's newest commits into a side branch and tests the result.
# `main` is never touched. Writes a plain report and exits 0 when the update is ready,
# 1 when it is not, and 3 when there is nothing new.
set -euo pipefail

UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
BRANCH="update/upstream"
REPORT="${1:-${TMPDIR:-/tmp}/tx-update-report.md}"
LOGS="$(mktemp -d)"
cd "$(git rev-parse --show-toplevel)"

# Files a command writes: upstream's version is taken and the command runs again.
GENERATED='^(pnpm-lock\.yaml|apps/(web|mobile)/src/i18n/.*\.json)$'

finish() { # status, headline
  local code="$1"
  shift
  { printf '%s\n' "$@"; } >"$REPORT"
  cat "$REPORT"
  exit "$code"
}

[ -z "$(git status --porcelain)" ] || finish 1 "Not started: this copy has unsaved changes."
base="$(git rev-parse HEAD)"
git fetch --quiet --no-tags "$UPSTREAM_URL" main
upstream="$(git rev-parse FETCH_HEAD)"
count="$(git rev-list --count "$base..$upstream")"
[ "$count" -gt 0 ] || finish 3 "TX already has every official change."

git checkout --quiet -B "$BRANCH" "$base"
git config merge.ours.driver true
if ! git merge --no-ff --no-commit "$upstream" >"$LOGS/merge.log" 2>&1; then
  conflicts="$(git diff --name-only --diff-filter=U | grep -Ev "$GENERATED" || true)"
  if [ -n "$conflicts" ]; then
    git merge --abort
    git checkout --quiet --detach "$base"
    finish 1 "Not ready: $count official changes, but some touch the same lines as TX features." "" \
      "An agent has to merge these files by hand:" "$(printf '%s\n' "$conflicts" | sed 's/^/- /')"
  fi
  git diff --name-only --diff-filter=U | while read -r file; do
    git checkout --theirs -- "$file"
    git add -- "$file"
  done
fi

version="$(node -p 'require("./apps/server/package.json").version')"
sed -i.bak -E "s/(UPSTREAM_VERSION = \")[^\"]+/\1$version/" packages/shared/src/upstreamVersion.ts
rm packages/shared/src/upstreamVersion.ts.bak

export PATH="$PWD/node_modules/.bin:$PATH" CI=1
failed=()
step() { # name, command...
  local name="$1"
  shift
  printf '%s\n' "$name" >&2
  if ! "$@" >"$LOGS/step.log" 2>&1; then
    failed+=("$name")
    printf '\n### %s\n\n```\n%s\n```\n' "$name" "$(tail -40 "$LOGS/step.log")" >>"$LOGS/failures.md"
  fi
}

step "Install packages" pnpm install --no-frozen-lockfile
step "Write translations" vp run --filter @t3tools/web --filter @t3tools/mobile i18n:generate
step "Format translations" vp fmt apps/web/src/i18n apps/mobile/src/i18n
git add -A
git -c core.hooksPath=/dev/null commit --quiet -m "chore: merge official changes up to ${upstream:0:10}"

step "Types and lint" vp run check
step "Build" vp run build:desktop:bundle
step "Only the TX name shows" node scripts/brand/check.ts apps/server/dist apps/desktop/dist-electron
# The tests this fork adds or changes are the ones that prove its own features still work.
while read -r directory; do
  tests=()
  while read -r file; do [ -f "$file" ] && tests+=("${file#"$directory"/}"); done < <(
    git diff --name-only "$upstream...HEAD" -- "$directory" | grep -E '\.test\.tsx?$' | grep -v '\.browser\.' || true
  )
  [ "${#tests[@]}" -eq 0 ] || step "TX features in $directory" sh -c "cd '$directory' && vp test run ${tests[*]}"
done < <(printf '%s\n' apps/server apps/web apps/desktop packages/client-runtime packages/shared packages/contracts scripts)

if [ "${#failed[@]}" -gt 0 ]; then
  finish 1 "Not ready: $count official changes merged, but these checks failed:" "" \
    "$(printf -- '- %s\n' "${failed[@]}")" "$(cat "$LOGS/failures.md")"
fi
finish 0 "Ready: $count official changes, up to ${upstream:0:10} (official version $version)." "" \
  "Everything TX adds was tested on top of them. Merging this builds a new TX release, and the app then offers it as an update."
