# src/CLAUDE.md

Server-side detail. Read this when working under `src/`. The top-level `../CLAUDE.md` covers project layout / commands / cross-cutting gotchas.

## Module map

```
index.ts
  bootstrap.ts                wire everything; on startup clears locks +
                              subscriptions tables (treats every restart as
                              hard crash) and re-spawns any active instance
                              whose last_active_at is within
                              restart.auto_resume_window_minutes (default 30).
                              builds staticRoutes table from cfg.serve.static.
   ├── config.ts              TOML at ~/.config/cc-server/config.toml;
                              CC_SERVER_CONFIG env override.
   ├── db/client.ts           better-sqlite3 WAL, FK on.
   ├── db/schema.ts           tables: instances, locks, subscriptions,
                              metric_cache.
   ├── gateway/server.ts      single http server: WS on / + optional static
                              files via staticRoutes (longest-prefix match).
                              staticRoutes=[] = pure ws mode.
   ├── gateway/jsonrpc.ts     Router + RpcError class.
   ├── wiring.ts              ~20 RPC method registrations (single source
                              of truth, pure glue layer).
   ├── session/manager.ts     CC instance lifecycle + crash-restart +
                              subscriber broadcast + system:init cache
                              (per-instance + global).
   ├── session/sdk-process.ts spawns claude with the four required flags
                              + --effort high + --settings
                              alwaysThinkingEnabled.
   ├── lock/manager.ts        per-instance advisory locks (idempotent for
                              same-client re-acquire) + TTL sweeper.
   ├── project/scanner.ts     orchestrator: reads
                              ~/.claude/projects/<encoded>/<sessionId>.jsonl.
   ├── project/decode.ts      FS-probing greedy match for the lossy `-`
                              directory encoding.
   ├── project/jsonl-reader.ts streaming metadata extraction with a `fast`
                              mode that breaks early once cwd +
                              firstUserPreview + firstMessageAt are set.
                              CRITICAL: explicitly destroys the underlying
                              fs.ReadStream in finally — rl.close() does
                              NOT close it, that was a real fd leak.
   ├── project/transcript-parser.ts raw JSONL → ChatMessage[]. Pairs
                              tool_use ↔ tool_result and prefers
                              block.content (plaintext) over the top-level
                              toolUseResult side-channel which is per-tool
                              structured (e.g. WebSearch:
                              {query, results, durationSeconds}, no flat
                              text field).
   ├── project/jsonl-watcher.ts fs.watch(recursive=true) on
                              ~/.claude/projects with 50ms per-sessionId
                              debounce. Emits 'change' → bootstrap broadcasts
                              `transcript.changed` so clients can re-pull.
   ├── project/skill-meta.ts  reads SKILL.md front matter for skill
                              descriptions; hardcoded
                              BUILTIN_COMMAND_DESCRIPTIONS for cli internal
                              slash commands; for "plugin:bare" commands
                              also walks
                              ~/.claude/plugins/installed_plugins.json to
                              resolve <installPath>/commands/<bare>.md
                              frontmatter description (cached at first
                              read; plugin install changes need cc-server
                              restart). enrichSystemInit splits raw
                              skills by whether the name has a matching
                              directory under ~/.claude/skills/ — only
                              those go into the 技能 bucket. SDK-builtin
                              and plugin-authored entries (loop, schedule,
                              claude-api, claude-code-guide, claude-hud
                              etc.) fall into the 命令 bucket alongside
                              cli internals. Removes duplicates between
                              slash_commands and the user-skill bucket.
   ├── runai/bridge.ts        MCP StdioClientTransport to local runai binary.
                              On transport death broadcasts system.alert and
                              auto-restarts after runai.restartDelayMs (60s).
   └── metric/parser.ts       parses result events into MetricSnapshot per
                              instance.
shutdown.ts                   ordered teardown:
                              jsonl-watcher → locks → sessions → runai →
                              gateway → db.
```

## Module boundaries

**gateway** owns WS lifecycle and a 30s grace timer on disconnect. Static routing is data-driven via `staticRoutes` ({prefix, root}, longest-prefix match); bootstrap fills it from `clients/webui-chat` (`/`) and `clients/console` (`/console`) unless `[serve] static = "off"`. clientId is required as `?clientId=<uuid>` query param so subscriptions can survive reconnect.

**session** owns CC child processes. `SdkProcess.start()` spawns claude with `--verbose --include-partial-messages` (both required as of claude 2.1.123 — without `--verbose` the child exits 1 with a misleading error; without `--include-partial-messages` you get message-level events only, no token streaming) plus `--effort high` and `--settings '{"alwaysThinkingEnabled":true}'` so thinking blocks are emitted. On every `system:init` event, manager updates the instance's `sessionId` from the placeholder UUID assigned at create-time to the real cli-generated id, broadcasts a `session.lifecycle`, and caches the init payload (per-instance + global) so newly-attached clients can pull commands/skills via `session.system_info`.

**project** reads CC's on-disk session files. transcript-parser is the canonical jsonl → structured path; jsonl-watcher provides live updates. scanner sits on top for sidebar listings.

**lock** uses a `locks` SQLite table with TTL-based expiry sweeper. `session.send` requires the caller to hold the lock, otherwise throws `RpcError(4030)`. Heartbeats every < 30s. `acquire` is idempotent for same-client re-acquire (re-acquiring an already-held lock just renews TTL, doesn't fail with "held by other"). `releaseAllForClient` is called from gateway's grace-timer expiration so a fully-disconnected client doesn't pin instances.

**runai** bridges via `@modelcontextprotocol/sdk`. On transport death broadcasts `system.alert` and auto-restarts.

## RPC envelope

All results wrapped: `{ok: true, data}` or `{ok: false, reason, ...extra}`. JSON-RPC errors use standard codes plus `4030` for lock violations.

## Broadcast events

Notifications pushed to subscribed clients (no `id` field):
- `session.lifecycle` — status changes (active/dead/superseded), also fires on sessionId update.
- `stream.delta` — forwards SDK messages of type `assistant` / `user` / `stream_event` / `system`.
- `stream.complete` — `result` event at turn end (usage / cost / duration).
- `lock.changed` — lock acquired/released or TTL sweeper kicked.
- `metric.update` — periodic snapshot for `kind: 'metric' | 'both'` subscribers.
- `system.alert` — `{level, source, message}`, currently only emitted by runai bridge.
- `transcript.changed` — `{sessionId}`, fired by jsonl-watcher when any *.jsonl under `~/.claude/projects` changes. Clients filter by their attached sessionId.

## Stream-json shape (verified against claude 2.1.123)

Inside `stream.delta`, `params.message.type` is one of:
- `system` (`subtype: 'init'`) — re-emitted at the start of every turn (not only first); carries `session_id`, `tools[]`, `slash_commands[]`, `skills[]`, `mcp_servers[]`. `slash_commands` already contains every skill name (claude surfaces skills as slash commands), so naive UI shows duplicates — server's `enrichSystemInit` does the set difference. Names are strings only; descriptions come from skill front matter / hardcoded builtin table.
- `stream_event` — token-level partial. `event.type` is `message_start | content_block_start | content_block_delta | content_block_stop | message_delta | message_stop`. `message_start.message.usage` has full input_tokens / cache_*. content_block deltas carry `delta.text` / `delta.thinking` / `delta.partial_json`. **thinking deltas are signature-only (encrypted)** in stream-json; plaintext only lands in jsonl. Don't try to render thinking text from the delta stream — backfill from `project.transcript_structured` after turn-end.
- `assistant` — snapshot at each `content_block_stop`. Clients that already rendered partials should ignore to avoid dupes.
- `user` — server's echo after `session.send` (clients filter).
- `result` — turn end, full `usage` + `total_cost_usd` + `duration_ms`.

## Database

SQLite via better-sqlite3, WAL. Tables: `instances`, `locks`, `subscriptions`, `metric_cache`. Schema in `db/schema.ts`. Locks and subscriptions are cleared on every startup.

## Config

TOML at `~/.config/cc-server/config.toml` (override via `CC_SERVER_CONFIG`). Falls back to `DEFAULT_CONFIG` in `config.ts`. Sections:

```toml
[listen]
address = "auto"   # "auto" → 127.0.0.1; set "0.0.0.0" to expose on LAN (no auth!)
port    = 7777

[lock]
ttl_seconds = 30
scan_interval_ms = 5000

[client]
grace_seconds = 30   # ws disconnect grace before locks/subscriptions purge

[restart]
auto_resume_window_minutes = 30
crash_burst_limit = 3

[paths]
claude_binary = "claude"
runai_binary  = "runai"
db            = "~/.config/cc-server/state.db"

[serve]
static = "auto"   # "auto" → host clients/{webui-chat,console}; "off" → pure ws
```

## Server-side gotchas

- **fs.ReadStream leak**: `readline.createInterface({input: stream}).close()` does NOT close the input stream. Any new code reading jsonl via createReadStream must hold the stream separately and `stream.destroy()` in finally.
- **fd "EBADF"**: with the readline leak fixed the only realistic remaining cause is node child_process internal pipe-table race. Restart, don't pkill (no zombie children to kill).
- **stale latestSystemInit on restart**: `globalSystemInit` and per-instance init caches are in-memory only. After cc-server restart, the picker UI's RPC fallback path serves filesystem-enumerated commands+skills (`enumerateFromFilesystem`); accurate per-cwd plugin commands fill in once any instance attaches.
- **lock sweeper**: only `expires_at <= now` rows are deleted by the sweeper. `releaseAllForClient` (called on grace-timer expiration) is what actually frees locks held by gone clients.
- **decode.ts strict-mode warning**: pre-existing typecheck warning at `decode.ts:95` (`parts[i]` strict-mode union). Unrelated to ongoing work; ignore unless touching decode.
- **`session.interrupt` 用 SIGINT 不 set killedByUser**: `manager.interrupt(id)` 给 cli 子进程发 SIGINT, 等价终端 ctrl+C, 让 claude 中断当前 turn 但进程不退出. 区别于 `manager.kill` 用 SIGTERM + `killedByUser=true` 阻止 auto-resume; interrupt 不动 killedByUser, 万一某些 cli 版本对 SIGINT 仍 exit, bootstrap auto-resume 会用同 sessionId 拉新进程, 用户感觉是中断后等一下能继续. 错误抛 'instance not running' 当 instance.status !== 'active'.
- **per-turn lock 模型**: `InstanceState.currentTurnClientId` 在 `manager.send(clientId, ...)` 时 set, `handleMessage` 收到 `msg.type === 'result'` (turn 结束) 或 `handleExit` 时清. 其他 clientId 在此期间 send 抛 'turn in progress'. wiring 把这个错误映射到 RPC 4030. 替代了早期 attach-time `lock.acquire` + 30s TTL + heartbeat 模型: 多端浏览不抢锁, 只在 send 时争 turn. 老的 `lock.*` RPC (acquire/release/heartbeat) 保留但 session.send 不再消费它们的 owner. 优势: 长 turn 不需要 client 心跳维持锁, 多端默认能看 stream.delta, send 失败语义清晰 ('turn in progress' vs 老的模糊 'must hold lock').
- **`session.turn` 广播 + `InstanceMeta.inTurn`**: turn 翻转时 manager 广播 `session.turn { instanceId, status: 'busy'|'idle', clientId }`. busy 在 `manager.send` 状态从 idle 转为 busy 时发, idle 在 `handleMessage 'result'` 或 `handleExit` 时发. `InstanceMeta.inTurn` 映射 `currentTurnClientId != null`, 让 client attach 时不需要等下一个事件就能同步 UI 状态 (中断按钮 / sidebar live 圆点).

## Recent state (2026-05)

- 30+ commits past v1 alpha. Major recent work:
  - clients/ extracted from server tree (decoupled gateway via staticRoutes)
  - jsonl-watcher live-updates (web client diff-appends without flicker)
  - thinking backfill from jsonl after turn-end (plaintext path)
  - tool_result extraction prefers block.content over toolUseResult
  - skill-meta enriches commands/skills with descriptions
  - lock acquire idempotent for same-client; releaseAllForClient on grace expire
  - sidebar "最近" cross-project flat list + scroll-on-setActive only
- Tests stable at 83/83.


<!-- A -->
