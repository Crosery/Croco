#!/bin/sh
# Fake claude that emits one init message then exits with code 1 immediately
SESSION_ID="${SESSION_ID:-crash-session}"
echo "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$SESSION_ID\",\"model\":\"claude-fake\",\"cwd\":\"$PWD\"}"
exit 1
