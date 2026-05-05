# CLAUDE.md

Top-level guidance for Claude Code when entering this repo. The project is split into a server (WS RPC) and several clients (web, console, future Android). This file is the routing index — drill down via the per-directory CLAUDE.md files for module-specific detail.

## What This Is

cc-server wraps the Claude Code CLI (`claude --input-format stream-json --output-format stream-json --verbose --include-partial-messages`) into a remote-controllable WebSocket JSON-RPC service. Any client connects via WS, manages CC instances, sends user messages, and receives token-level streaming responses.

Server and clients are decoupled at the protocol layer. The gateway has zero hardcoded knowledge of any client; bootstrap.ts builds a `staticRoutes` table from `clients/*` and passes it in. Set `[serve] static = "off"` in config.toml to run the gateway as a pure-ws RPC server with no HTTP file hosting — clients in that mode are hosted elsewhere (any static host, an Android app, etc.) and connect explicitly to `ws://host:port/`.

## Routing — drill into the right CLAUDE.md

| Working in… | Read |
|---|---|
| `src/` (server backend) | `@src/CLAUDE.md` |
| `clients/webui-chat/` (web chat UI) | `@clients/webui-chat/CLAUDE.md` |
| `clients/console/` (raw RPC debug) | `@clients/console/CLAUDE.md` |
| `clients/android/` (Kotlin Compose app) | `@clients/android/CLAUDE.md` |
| RPC contract (params / results / events) | `RPC.md` |
| Original design spec | `../docs/superpowers/specs/2026-04-26-claude-code-server-design.md` |

Claude Code auto-loads the nearest CLAUDE.md when cwd is inside a sub-tree, plus this top-level one. The `@path` references above also let you import sibling docs explicitly.

## Doc-sync hook

`.claude/hooks/sync-docs.sh` is wired as a Stop hook in `.claude/settings.json`. It blocks turn-end if you change code in `src/` or `clients/<x>/` without also updating the matching `CLAUDE.md`. Rules table is in the script header. Bypass on rare occasion: pass `stop_hook_active=true` in the event (the hook itself sets it on retry to avoid loops).

## Repo layout

```
cc-server/
├── src/                       server: WS gateway + claude session manager + jsonl scanner
├── tests/                     vitest, 17 files / 83 tests / ~3s
├── clients/
│   ├── webui-chat/            production web UI, vanilla JS ESM, no build
│   ├── console/               raw RPC tabs for debugging
│   └── android/               Kotlin Compose app, single-module gradle
├── .claude/
│   ├── settings.json          Stop hook config (sync-docs)
│   └── hooks/sync-docs.sh     blocks turn-end if code changed but CLAUDE.md didn't
├── RPC.md                     wire protocol contract
├── CLAUDE.md                  this file (routing index)
└── package.json
```

## Commands

```bash
npm start           # tsx src/index.ts
npm run dev         # watch mode
npm test            # vitest run
npm run typecheck   # tsc --noEmit
npx vitest run tests/unit/project/scanner.test.ts   # single file
npx vitest run -t "crashed instance"                 # by pattern
```

## High-level architecture (1-line each)

```
index.ts → bootstrap.ts → gateway/server.ts (WS + optional static)
                       → session/manager.ts (claude child lifecycle)
                       → project/{scanner, jsonl-watcher} (~/.claude/projects/)
                       → lock/manager.ts (advisory locks)
                       → runai/bridge.ts (MCP)
                       → metric/parser.ts (usage/cost snapshots)
        → shutdown.ts (ordered teardown)
```

Module internals, ts file boundaries, sqlite schema, config keys, broadcast event details, stream-json shape, common server-side gotchas — see `@src/CLAUDE.md`.

Web client architecture (file-by-file, transcript diff append, picker dropdowns, jsonl live-update, thinking backfill, IME handling) — see `@clients/webui-chat/CLAUDE.md`.

## Testing

vitest (10s timeout). Fixtures in `tests/fixtures/`:
- `projects-sample/` — fake project dirs with `.jsonl`
- `fake-claude/` — shell scripts simulating `claude` CLI (`claude-normal.sh` exits 0, `claude-crash.sh` exits 1)

Integration tests start real gateway instances on port 0. Session tests use fake-claude via config override. End-to-end browser smokes use playwright (no test file in repo — write ad-hoc to `~/work_file/design-gateway-mcp/` where playwright is installed, then delete).

## Cross-cutting gotchas

- **sessionId placeholder**: `session.create` returns an InstanceMeta whose `sessionId === id` until the cli child emits `system:init` with the real `session_id`. Never key off the create-time sessionId for transcript lookups; either wait for `session.lifecycle` or re-pull via `session.list`.
- **EBADF on spawn**: not fd exhaustion; usually a node child_process pipe-table race. Restart cc-server. Watch for cc-server's own fd leak — historically jsonl-reader didn't close its underlying ReadStream on the fast-break path; that's fixed but the pattern is easy to reintroduce.
- **`/tmp` vs `/private/tmp`**: macOS symlink, but cc-server treats them as separate cwds since the strings differ. The sidebar's `displayPath` shows the full path so they don't collapse to the same label.
- **claude binary path**: configurable via `paths.claude_binary` (default just `claude`, found via PATH). If `which claude` doesn't resolve in the environment cc-server runs in, spawn will fail with ENOENT.
- **thinking content is encrypted in stream-json**: claude only sends signature for thinking blocks over stdout; plaintext is in jsonl. Web client backfills from `project.transcript_structured` after turn-end. Don't expect to render thinking from `stream.delta` deltas.
- **tool_result has two sources per row** in jsonl: top-level `toolUseResult` (structured per-tool object, no flat text field for many tools like WebSearch) and the `tool_result` block's own `content` (string plaintext). Always prefer block.content; the top-level is a fallback only.

## RPC quick map

```
system:  ping, status
project: list, history, sessions_all, transcript, transcript_structured
lock:    acquire, release, heartbeat
session: list, create, send, kill, subscribe, unsubscribe, system_info
runai:   tools, call
metric:  snapshot
```

Full params/results/error codes/broadcast event shapes → `RPC.md`.
