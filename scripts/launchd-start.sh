#!/bin/bash
# launchd wrapper for cc-server. launchd does not source ~/.zshrc, so fnm
# isn't on PATH and `node` resolves to nothing. This script sources fnm,
# pins the node version that was active when we set this up, then exec's
# `npm start` which runs tsx src/index.ts.
#
# stdout/stderr are wired up by the plist to ~/Library/Logs/cc-server/.
# launchd KeepAlive=true keeps us alive across crashes.

set -e

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

# fnm shell init (same as ~/.zshrc).
eval "$(fnm env --shell bash)"

# Use the version cc-server was developed against; falls through to whatever
# fnm.default points at if v24.14.1 ever gets pruned.
fnm use v24.14.1 2>/dev/null || fnm use default

cd /Users/crosery/work_file/AI-Crosery/cc-server
exec npm start
