# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

cc-server is a WebSocket JSON-RPC server that wraps the Claude Code CLI (`claude --input-format stream-json --output-format stream-json`) into a remote-controllable service. Any client (web, mobile, TUI) connects via WebSocket, manages CC instances, sends messages, and receives streaming responses. Includes a built-in web console at the HTTP root.

Design spec: `../docs/superpowers/specs/2026-04-26-claude-code-server-design.md`

## Commands

```bash
npm start           # Run server (tsx src/index.ts)
npm run dev         # Dev mode with watch
npm test            # Run all tests (vitest run)
npm run test:watch  # Vitest in watch mode
npm run typecheck   # tsc --noEmit
```

Run a single test file:
```bash
npx vitest run tests/unit/project/scanner.test.ts
```

Run tests matching a pattern:
```bash
npx vitest run -t "crashed instance"
```

## Architecture

```
index.ts
  -> bootstrap.ts          (wires everything, starts gateway)
     -> config.ts           (TOML config from ~/.config/cc-server/config.toml)
     -> db/client.ts        (better-sqlite3, WAL mode, FK on)
     -> gateway/server.ts   (http.createServer + WebSocketServer on same port; serves web/ static + ws)
     -> gateway/jsonrpc.ts  (Router with method registration, RpcError class)
     -> wiring.ts           (19 RPC method registrations, pure glue)
     -> session/manager.ts  (CC instance lifecycle: create/kill/send, crash auto-restart, subscriber routing)
     -> lock/manager.ts     (per-instance advisory locks with TTL, session.send requires lock)
     -> project/scanner.ts  (reads ~/.claude/projects/*.jsonl for history/transcripts)
     -> runai/bridge.ts     (MCP client to local runai binary, auto-reconnect)
     -> metric/parser.ts    (parses CC stream events into MetricSnapshot)
  -> shutdown.ts            (ordered teardown: locks -> sessions -> runai -> gateway -> db)
```

### Module Boundaries

**gateway** owns WebSocket lifecycle, clientId handshake (`?clientId=` query param), 30s grace timer on disconnect, and HTTP static file serving for `web/`.

**session** owns CC child processes. `SdkProcess` spawns `claude` with stream-json I/O, line-buffers stdout into typed messages. `SessionManager` holds the in-memory instance map + subscribers map (also persisted in `subscriptions` table). Crash detection uses `CrashTracker` (sliding window, configurable burst limit).

**project** reads CC's on-disk session files (`~/.claude/projects/<encoded-path>/*.jsonl`). Five files with clear responsibilities:
- `scanner.ts` - orchestrator, exposes `list()`, `history()`, `listAllSessions()`, `transcript()`, `transcriptStructured()`
- `decode.ts` - directory name to cwd path (FS-probing greedy match, handles CC's lossy `-` encoding)
- `jsonl-reader.ts` - streaming metadata extraction (cwd, preview, timestamps, message count)
- `transcript-parser.ts` - raw JSONL to structured `ChatMessage[]` (user/assistant/tool_use/thinking, system-text filtering)
- `types.ts` - `ProjectMeta`, `SessionMeta`, `SessionPreview`, `ChatMessage`, `TranscriptEntry`

**lock** uses a `locks` SQLite table with TTL-based expiry scanner. `session.send` requires the caller to hold the lock (error 4030).

**runai** bridges to the local `runai` binary via `@modelcontextprotocol/sdk` StdioClientTransport. Monitors liveness, broadcasts `system.alert` on death, auto-restarts after configurable delay.

### RPC Envelope

All RPC results are wrapped: `{ok: true, data: <payload>}` or `{ok: false, reason: string, ...extra}`. JSON-RPC errors use standard codes (-32600/-32601/-32602/-32603) plus custom 4030 for lock violations.

### Broadcast Events

Notifications pushed to subscribed clients (no `id` field):
- `session.lifecycle` - instance status changes
- `stream.delta` / `stream.complete` - CC output chunks
- `lock.changed` - lock acquired/released
- `metric.update` - periodic metric snapshots
- `system.alert` - runai bridge health changes (level/source/message)

### Web Console (`web/`)

Single-page vanilla JS app, split into ES modules under `web/js/`. Gateway serves these as static files on the same port. Modules: `client.js` (RPC client with envelope unwrap), `ui.js`, `history.js`, `instances.js`, `transcript.js`, `runai.js`, `raw.js`, `events.js`, `main.js`.

### Database

SQLite via better-sqlite3, WAL mode, 4 tables: `instances`, `locks`, `subscriptions`, `metric_cache`. Schema in `src/db/schema.ts`. Locks and subscriptions are cleared on every startup (no way to distinguish graceful vs hard crash).

### Config

TOML at `~/.config/cc-server/config.toml` (override via `CC_SERVER_CONFIG` env var). Falls back to `DEFAULT_CONFIG` in `src/config.ts` if file missing. Key sections: `listen`, `lock`, `client`, `restart`, `paths`.

## Testing

Tests use vitest (10s timeout). Fixtures in `tests/fixtures/`:
- `projects-sample/` - fake project directories with `.jsonl` files
- `fake-claude/` - shell scripts simulating `claude` CLI (`claude-normal.sh` exits 0, `claude-crash.sh` exits 1)

Integration tests start real gateway instances on port 0 (OS-assigned). Session tests use the fake-claude binary via config override.

## RPC Methods

Full reference (params, results, errors, broadcast events): `RPC.md`.

system: `ping`, `status`
project: `list`, `history`, `sessions_all`, `transcript`, `transcript_structured`
lock: `acquire`, `release`, `heartbeat`
session: `list`, `create`, `send`, `kill`, `subscribe`, `unsubscribe`
runai: `tools`, `call`
metric: `snapshot`
