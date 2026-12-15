#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "=== [1/5] Hygiene leak grep (zero personal/client/product hardcoding in Agent Chat code) ==="
TARGETS=(
  packages/contracts/src/agentChat.ts
  apps/server/src/board
  apps/server/src/mcp/toolkits/board
  apps/web/src/state/agentChat.ts
  apps/web/src/state/agentSeats.ts
  apps/web/src/components/agentChat
  apps/web/src/routes/_chat.agents.tsx
  apps/web/src/components/agentsMap/AgentsMapSidebarButton.tsx
)
EXISTING=()
for t in "${TARGETS[@]}"; do
  [ -e "$t" ] && EXISTING+=("$t")
done
if [ "${#EXISTING[@]}" -gt 0 ]; then
  if grep -rnEi "\b(ilya|ilia|iliatx|katie|exidasp|fulcrum|hamrin|hkn|persian|iranian|babul|ab-only)\b|/Users/|/home/ilya|/srv/raid" "${EXISTING[@]}"; then
    echo "FAIL: Hygiene leak detected in Agent Chat sources!"
    exit 1
  fi
fi
echo "PASS: Hygiene grep clean (0 leaks)."

echo "=== [2/5] Typecheck (workspace) ==="
pnpm typecheck

echo "=== [3/5] i18n catalog check (11 locales) ==="
pnpm i18n:check

echo "=== [4/5] Lint ==="
pnpm exec vp lint --report-unused-disable-directives "${EXISTING[@]}"

echo "=== [5/5] Unit & browser tests ==="
pnpm --filter t3 exec vp test run src/board/BoardStreamService.test.ts
if [ -f apps/web/src/components/agentChat/agentChat.logic.test.ts ]; then
  pnpm --filter @t3tools/web exec vp test run --project unit src/components/agentChat/agentChat.logic.test.ts src/components/agentChat/agentSeats.logic.test.ts
fi
if [ -f apps/web/src/components/agentChat/AgentChat.browser.test.tsx ]; then
  pnpm --filter @t3tools/web exec vp test run --project browser src/components/agentChat/AgentChat.browser.test.tsx
fi

echo "=== ALL CHECKS PASSED (EXIT 0) ==="
