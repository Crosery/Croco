#!/bin/bash
# Stop hook — refuse to let claude end its turn if it touched code without
# updating the matching CLAUDE.md doc. Rules table below; extend as new
# top-level dirs appear (e.g. clients/android/).
#
# Hook contract (Claude Code):
#   stdin  = JSON event payload, includes hook_event_name and stop_hook_active
#   stdout = JSON decision; {"decision":"block","reason":"..."} blocks Stop
#            and feeds reason back into the model's next turn
#   exit 0 with no JSON = silently allow
#
# stop_hook_active is set when this hook itself triggered the previous block,
# letting us avoid infinite loops if the model can't satisfy the rule.

set -u

# read stdin (we don't need it but draining it avoids EPIPE warnings)
INPUT="$(cat || true)"

# avoid loop: if Stop is already inside a hook-induced retry, allow this time
if echo "$INPUT" | grep -q '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi

cd "$(dirname "$0")/../.." || exit 0

# Require git for the diff; if the repo isn't a git tree, no-op.
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  exit 0
fi

# Files changed since HEAD (tracked) plus untracked-non-ignored files.
CHANGED="$(
  git diff --name-only HEAD 2>/dev/null
  git ls-files --others --exclude-standard 2>/dev/null
)"

# (codeRegex, docPath) — code matches this regex but doc isn't in CHANGED.
RULES=(
  "^src/.*\\.(ts|js)$|src/CLAUDE.md"
  "^clients/webui-chat/.*\\.(js|css|html)$|clients/webui-chat/CLAUDE.md"
  "^clients/console/.*\\.(js|css|html)$|clients/console/CLAUDE.md"
)

NEED=""
for rule in "${RULES[@]}"; do
  re="${rule%|*}"
  doc="${rule##*|}"
  if echo "$CHANGED" | grep -qE "$re"; then
    if ! echo "$CHANGED" | grep -qx "$doc"; then
      NEED="$NEED  - $doc (because $re changed)\n"
    fi
  fi
done

if [ -z "$NEED" ]; then
  exit 0
fi

REASON="代码改动了但对应 CLAUDE.md 没同步：\n$NEED\n请按你刚才改的内容更新这些文档（保持事实陈述、无 emoji、无可能/应该），然后再结束当前回合。"

# Emit a block decision. Use python for JSON encoding to keep newlines clean.
python3 -c "
import json, sys
print(json.dumps({'decision': 'block', 'reason': sys.argv[1]}))
" "$(printf '%b' "$REASON")"
