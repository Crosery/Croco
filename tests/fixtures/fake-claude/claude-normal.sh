#!/bin/sh
# Fake claude that emits a minimal stream-json session and waits for stdin
# Args: --input-format stream-json --output-format stream-json [--model X] [--resume SID]
# Emits init system message, echoes any user input as assistant message, ends with result.

SESSION_ID="${SESSION_ID:-test-session-$(date +%s)}"

echo "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$SESSION_ID\",\"model\":\"claude-fake\",\"cwd\":\"$PWD\"}"

while IFS= read -r line; do
  # Emit a fake assistant response acknowledging the input (fixed string to avoid JSON escaping issues)
  echo "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}"
  echo "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SESSION_ID\",\"duration_ms\":1}"
done
