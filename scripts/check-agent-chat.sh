#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/node_modules/.bin:$PATH"
targets=(
  packages/contracts/src/agentChat.ts
  apps/server/src/board
  apps/server/src/guard/Guard.ts
  apps/server/src/mcp/toolkits/board
  apps/web/src/state/agent{Chat,Seats}.ts
  apps/web/src/state/agentChatActions.logic.ts
  apps/web/src/agentProfileStore.ts
  apps/web/src/components/agentChat
  apps/web/src/routes/_chat.agents.tsx
  apps/web/src/components/agentsMap/AgentsMapSidebarButton.tsx
)
# Keep host-specific names outside the repository. Never echo matched values.
patterns=(-e '/(home|Users)/[^/[:space:]]+/' -e '([[:digit:]]{1,3}\.){3}[[:digit:]]{1,3}:[[:digit:]]+')
if [[ -n ${T3_PRIVATE_PATTERNS:-} ]]; then
  patterns+=(-f "$T3_PRIVATE_PATTERNS")
fi
if grep -rEil "${patterns[@]}" -- "${targets[@]}"; then
  echo 'Private path or address found.' >&2
  exit 1
else
  status=$?
  if [[ $status != 1 ]]; then exit "$status"; fi
fi
effect-tsgo tsrs --noEmit -p apps/server/tsconfig.json
effect-tsgo tsrs --noEmit -p apps/web/tsconfig.json
vp run i18n:check
effect-tsgo vp lint --report-unused-disable-directives "${targets[@]}"
vp test run apps/server/src/board/ apps/server/src/guard/Guard.test.ts \
  apps/web/src/agentProfileStore.test.ts apps/web/src/state/agentChat*.test.* \
  apps/web/src/components/agentChat/ apps/web/src/components/agentsMap/AgentsMapSidebarButton.browser.test.tsx
