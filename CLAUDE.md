# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

cc-server wraps the Claude Code CLI (`claude --input-format stream-json --output-format stream-json --verbose --include-partial-messages`) into a remote-controllable WebSocket JSON-RPC service. Any client connects via WS, manages CC instances, sends messages, and receives token-level streaming responses.

Two reference clients ship with the server (same gateway, different routes):
- `webui-chat/` mounted at `/` — production chat UI (deepseek-style, dark + light)
- `web/` mounted at `/console/` — debug console with raw RPC tabs

Design spec: `../docs/superpowers/specs/2026-04-26-claude-code-server-design.md`. RPC contract: `RPC.md`.

## Commands

```bash
npm start           # tsx src/index.ts
npm run dev         # watch mode
npm test            # vitest run (17 files, 83 tests, ~3s)
npm run typecheck   # tsc --noEmit
npx vitest run tests/unit/project/scanner.test.ts   # single file
npx vitest run -t "crashed instance"                 # by pattern
```

## Architecture

```
index.ts
  -> bootstrap.ts          wires everything; on startup clears locks + subscriptions
                           tables (treats every restart as hard crash) and re-spawns
                           any active instance whose last_active_at is within
                           restart.auto_resume_window_minutes (default 30)
     -> config.ts          TOML at ~/.config/cc-server/config.toml; CC_SERVER_CONFIG env override
     -> db/client.ts       better-sqlite3 WAL, FK on
     -> gateway/server.ts  single http server: WS on / + static files for both webui-chat and web/
     -> gateway/jsonrpc.ts Router + RpcError class
     -> wiring.ts          19 RPC method registrations (single source of truth, pure glue)
     -> session/manager.ts CC instance lifecycle + crash-restart + subscriber broadcast
     -> session/sdk-process.ts spawns claude with the four required flags above
     -> lock/manager.ts    per-instance advisory locks with TTL sweeper
     -> project/scanner.ts reads ~/.claude/projects/<encoded>/<sessionId>.jsonl
     -> runai/bridge.ts    MCP StdioClientTransport to local runai binary
     -> metric/parser.ts   parses result events into MetricSnapshot per instance
  -> shutdown.ts           ordered teardown: locks -> sessions -> runai -> gateway -> db
```

### Module boundaries

**gateway** owns WS lifecycle and a 30s grace timer on disconnect. Static routing: `/` serves `webui-chat/`; `/console` and `/console/*` serve `web/`. clientId is required as `?clientId=<uuid>` query param so subscriptions can survive reconnect.

**session** owns CC child processes. `SdkProcess.start()` spawns claude with `--verbose --include-partial-messages` (both required as of claude 2.1.123 — without `--verbose` the child exits 1 with a misleading error; without `--include-partial-messages` you get message-level events only, no token streaming). On every `system:init` event, manager updates the instance's `sessionId` from the placeholder UUID assigned at create-time to the real cli-generated id and broadcasts a `session.lifecycle` so clients can re-pull state.

**project** reads CC's on-disk session files. Five files: `scanner.ts` (orchestrator), `decode.ts` (FS-probing greedy match for the lossy `-` directory encoding), `jsonl-reader.ts` (streaming metadata extraction with a `fast` mode that breaks early once cwd + firstUserPreview + firstMessageAt are populated — `messageCount` is unreliable on the fast path), `transcript-parser.ts` (raw JSONL → `ChatMessage[]`), `types.ts`.

**lock** uses a `locks` SQLite table with TTL-based expiry sweeper. `session.send` requires the caller to hold the lock, otherwise throws `RpcError(4030)`. Heartbeats every < 30s (the default TTL).

**runai** bridges via `@modelcontextprotocol/sdk`. On transport death broadcasts `system.alert` and auto-restarts after `runai.restartDelayMs` (60s default).

### RPC envelope

All results wrapped: `{ok: true, data}` or `{ok: false, reason, ...extra}`. JSON-RPC errors use standard codes plus `4030` for lock violations.

### Broadcast events

Notifications pushed to subscribed clients (no `id` field):
- `session.lifecycle` — status changes (active/dead/superseded), also fires on sessionId update
- `stream.delta` — forwards SDK messages of type `assistant` / `user` / `stream_event` / `system`
- `stream.complete` — `result` event at turn end (usage / cost / duration)
- `lock.changed` — lock acquired/released or TTL sweeper kicked
- `metric.update` — periodic snapshot for `kind: 'metric' | 'both'` subscribers
- `system.alert` — `{level, source, message}`, currently only emitted by runai bridge

### Stream-json shape (verified against claude 2.1.123)

Inside `stream.delta`, `params.message.type` is one of:
- `system` (`subtype: 'init'`) — re-emitted at the start of every turn (not only first); carries `session_id`, `tools[]`, `slash_commands[]`, `skills[]`, `mcp_servers[]`. Clients should cache once.
- `stream_event` — token-level partial. `event.type` is `message_start | content_block_start | content_block_delta | content_block_stop | message_delta | message_stop`. `message_start.message.usage` already has full input_tokens / cache_*. content_block deltas carry `delta.text` / `delta.thinking` / `delta.partial_json`.
- `assistant` — snapshot at each `content_block_stop`. Clients that already rendered partials should ignore to avoid dupes.
- `user` — server's echo after `session.send` (clients filter, they already rendered locally).
- `result` — turn end, full `usage` + `total_cost_usd` + `duration_ms`.

### Database

SQLite via better-sqlite3, WAL. Tables: `instances`, `locks`, `subscriptions`, `metric_cache`. Schema in `src/db/schema.ts`. Locks and subscriptions are cleared on every startup (no graceful vs hard crash distinction available).

### Config

TOML at `~/.config/cc-server/config.toml` (override via `CC_SERVER_CONFIG`). Falls back to `DEFAULT_CONFIG` in `src/config.ts`. Key sections: `listen` / `lock` / `client` / `restart` / `paths`.

## Testing

vitest (10s timeout). Fixtures in `tests/fixtures/`:
- `projects-sample/` — fake project dirs with `.jsonl`
- `fake-claude/` — shell scripts simulating `claude` CLI (`claude-normal.sh` exits 0, `claude-crash.sh` exits 1)

Integration tests start real gateway instances on port 0. Session tests use fake-claude via config override. End-to-end browser smokes use playwright (no test file in repo — write ad-hoc to `~/work_file/design-gateway-mcp/` where playwright is installed, then delete).

## webui-chat reference client

Vanilla JS ESM, no build pipeline. Files under `webui-chat/`:
- `index.html` two-column shell: sidebar + chat
- `css/app.css` dark + light dual-theme using `[data-theme]` attribute, tokens taken from chat.deepseek.com computed styles (extracted via `agent-browser eval`, not eyeballed)
- `js/client.js` JSON-RPC client with envelope unwrap and reconnect-friendly clientId persisted in localStorage
- `js/sidebar.js` single conversation list grouped by cwd. `tokenicode`-style: each entry is either a saved jsonl session, a live instance attached to a saved session (green dot), or a fresh live instance with no jsonl yet ("新对话"). Click handler unified — saved entries auto-spawn an instance with `resumeFromSessionId`, live entries attach directly. Cached `cachedSessions` + `cachedInstances` so toggling a group is a 2ms DOM op (no RPC).
- `js/chat.js` ChatSession owns one attached instance. `attach()` pulls fresh InstanceMeta via `session.list` (the create-time sessionId is a placeholder until cli init), renders existing transcript via `project.transcript_structured`, then pulls last `usage` from raw transcript so the ctx pill shows immediately.
- `js/messages.js` token-level rendering: `handleStreamEvent` dispatches `content_block_start/delta/stop`, text blocks rerender markdown every requestAnimationFrame (marked + DOMPurify + highlight.js, all CDN ESM), thinking blocks default `open: true` with `max-height` scroll
- `js/renderer.js` markdown helpers (load CDN ESM at top, no build step)
- `js/slash-popover.js` `/` triggers a popover listing `slash_commands` + `skills` from cached `system:init`
- `js/main.js` boot + glue + theme toggle + cmd+J shortcut + model dropdown change → kill old + create new + resumeFromSessionId

## Common gotchas

- **sessionId placeholder**: `session.create` returns an InstanceMeta whose `sessionId === id` until the cli child emits `system:init` with the real `session_id`. Never key off the create-time sessionId for transcript lookups; either wait for `session.lifecycle` or re-pull via `session.list`.
- **EBADF on spawn**: usually means zombie claude children have exhausted system fds. `pkill -9 -f "claude --input-format"` to clear, then restart server. Auto-resume on startup will re-spawn anything that was active in the last 30 minutes — set DB rows to `status='dead'` first if you want a clean slate.
- **`/tmp` vs `/private/tmp`**: macOS symlink, but cc-server treats them as separate cwds since the strings differ. The sidebar's `displayPath` shows the full path so they don't collapse to the same label.
- **claude binary path**: configurable via `paths.claude_binary` (default just `claude`, found via PATH). If `which claude` doesn't resolve in the environment cc-server runs in, spawn will fail with ENOENT.

## RPC methods

Full reference (params, results, errors, broadcast events, claude stream-json shape table): `RPC.md`.

```
system:  ping, status
project: list, history, sessions_all, transcript, transcript_structured
lock:    acquire, release, heartbeat
session: list, create, send, kill, subscribe, unsubscribe
runai:   tools, call
metric:  snapshot
```

## Recent state (2026-05)

- 22+ commits past v1 alpha. webui-chat client built from scratch, sidebar later refactored to a single tokenicode-style conversation list.
- Tests stable at 83/83. One pre-existing typecheck warning in `src/project/decode.ts:95` (`parts[i]` strict-mode union) — unrelated to ongoing work.
