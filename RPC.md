# cc-server RPC Reference

WebSocket JSON-RPC 2.0. Connect to `ws://<host>:<port>/?clientId=<uuid>`. The
`clientId` query param is required for reconnect-with-grace; the server keeps
subscriptions / locks tied to it for `client.grace_seconds` after disconnect.

All RPC results are wrapped:
- success: `{ "ok": true, "data": <payload> }`
- failure: `{ "ok": false, "reason": <string>, ...extra }`

JSON-RPC errors use standard codes (-32600 / -32601 / -32602 / -32603) plus
custom 4030 for lock violations.

Events (notifications, no `id`) are pushed to subscribed clients — see
**Broadcast Events** at the bottom.

---

## system

### `system.ping`
- params: none
- data: `"pong"` (string)

### `system.status`
- params: none
- data: `{ uptime: number, pid: number, db: string }`

---

## project

Reads from `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`. Read-only,
does not interact with running CC instances.

### `project.list`
- params: none
- data: `ProjectMeta[]`
- ProjectMeta: `{ projectId, cwd, cwdIsLossy, sessionCount, lastActiveAt }`
- `cwdIsLossy: true` means cwd was reverse-decoded from a lossy directory name
  and FS probing did not find a matching real directory. Treat as advisory.

### `project.history`
- params: `{ projectId: string, limit?: number, offset?: number }`
- data: `SessionMeta[]` (sessions inside one project)
- SessionMeta: `{ sessionId, projectId, fileSize, mtime, firstMessageAt, lastMessageAt, messageCount }`

### `project.sessions_all`
- params: `{ limit?: number, offset?: number }`
- data: `SessionPreview[]` — flat list across all projects, sorted by `mtime` desc
- SessionPreview = SessionMeta + `{ cwd, cwdIsLossy, firstUserPreview }`

### `project.transcript`
- params: `{ sessionId: string, since?: number }` (since = ms epoch, returns entries with `timestamp > since`)
- data: `TranscriptEntry[]`
- TranscriptEntry: `{ raw: unknown, timestamp: number | null }` — `raw` is the original JSONL line object

### `project.transcript_structured`
- params: `{ sessionId: string }`
- data: `ChatMessage[]`
- ChatMessage: `{ id, role: 'user'|'assistant', type: 'text'|'tool_use'|'thinking', content: string, images?: Array<{mediaType, data}>, toolName?, toolInput?, toolResultContent?, toolCompleted?, timestamp }`
  - `images` only present on user messages that included `{type:'image', source:{base64}}` content blocks (i.e. paste / file-upload from the web client). Web client reconstructs the content-block array to render thumbnails after a transcript reload.

---

## lock

Per-instance advisory locks with TTL. `session.send` requires the caller to
hold the lock (4030 otherwise). TTL configured in `[lock]` section
(`ttl_seconds`, default 30); a background sweeper expires stale locks every
`scan_interval_ms` (default 5000).

### `lock.acquire`
- params: `{ instanceId: string }`
- success data: `{ expiresAt: number }` (ms epoch)
- failure reason: `"lock held by other"` + `{ owner: string }`
- broadcasts: `lock.changed`

### `lock.release`
- params: `{ instanceId: string }`
- success data: `{}`
- failure reason: `"not lock owner"`
- broadcasts: `lock.changed`

### `lock.heartbeat`
- params: `{ instanceId: string }`
- success data: `{ expiresAt: number }`
- failure reasons: `"not lock owner"` / `"lock expired"` (with `expired: true`)
- Call before `expiresAt - now < ttl_seconds * 1000` to keep the lock alive.

---

## session

Manages CC instances (claude CLI child processes). State persisted in
`instances` SQLite table.

### `session.list`
- params: `{ includeAll?: boolean }` (default false = only active)
- data: `InstanceMeta[]`
- InstanceMeta: `{ id, sessionId, cwd, model, pid, status: 'active'|'dead'|'superseded', createdAt, lastActiveAt }`

### `session.create`
- params: `{ cwd: string, model: string, resumeFromSessionId?: string }`
- data: `InstanceMeta`
- Spawns `claude --input-format stream-json --output-format stream-json --verbose --model <model> [--resume <sid>]` in `cwd`.
- broadcasts: `session.lifecycle` with `status: 'active'`

### `session.send`
- params: `{ instanceId: string, content: string | ContentBlock[] }`
- ContentBlock: `{type:'text', text:string} | {type:'image', source:{type:'base64', media_type:string, data:string}}`
- data: `{}`
- error: `RpcError(-32602, "content must be a string or an array of content blocks")` for malformed content; `RpcError(4030, "must hold lock to send")` if caller is not the lock owner
- Writes one stream-json line `{type:'user', message:{role:'user', content}}` to the child's stdin. Plain string is shorthand for a single text block; array is forwarded verbatim and lets the cli pass image data through to the API.

### `session.kill`
- params: `{ instanceId: string }`
- data: `{}`
- broadcasts: `session.lifecycle` with `status: 'dead'`, `reason: 'killed'`

### `session.interrupt`
- params: `{ instanceId: string }`
- data: `{}`
- 给 cli 子进程发 SIGINT, 等价终端 ctrl+C, 让 claude 中断当前 turn 但进程不退出. 不 set killedByUser, 万一某些 cli 版本对 SIGINT 是 exit, 走普通进程 exit 路径 + bootstrap auto-resume 同 sessionId 拉新进程. 错误: 4040 instance not running.

## Lock 模型说明

per-turn lock: `session.send` 进入时 server 把 `currentTurnClientId` 设成 caller. cli 发出 `result` (turn 结束) 或进程退出时清掉. 其他 client 在此期间调 `session.send` 收到 RPC error 4030 'turn in progress'. 多端浏览不抢锁 (subscribe / transcript_structured 等只读 RPC 无锁), 只在真 send 时排队. `lock.acquire / release / heartbeat` 老 RPC 保留但 session.send 不再消费.

`InstanceMeta.inTurn: boolean` 字段映射 `currentTurnClientId != null`, 客户端 attach 时据此决定是否进 busy 状态.

## Broadcast: session.turn

`{ instanceId, status: 'busy' | 'idle', clientId: string | null }` — turn 翻转时所有订阅者收到. busy 时 clientId 是触发 turn 的 caller (用于本端区分自己 vs 别人), idle 时 clientId=null. claim 在 `session.send` 进入即广播, release 在 cli 'result' 或进程 exit 时. 客户端用法: chat 用来同步发送/中断按钮, sidebar 用来切 conv-item 的 live 圆点.

### `session.subscribe`
- params: `{ instanceId: string, kind?: 'stream'|'metric'|'both' }` (default `'both'`)
- data: `{}`
- After this call the client receives `stream.delta`, `stream.complete`, `metric.update` for `instanceId`. Persisted in `subscriptions` table; survives reconnect within grace.

### `session.unsubscribe`
- params: `{ instanceId: string }`
- data: `{}`

---

## runai

Bridges the local `runai` binary via MCP StdioClientTransport. Survives
`runai` crashes via auto-restart (after `paths.runai_binary`'s exit, server
waits `runai.restartDelayMs` (default 60000) and re-spawns).

### `runai.tools`
- params: none
- data: `Tool[]` (MCP tool definitions returned by runai's `tools/list`)
- failure reason: `"runai unavailable"` if bridge is dead

### `runai.call`
- params: `{ tool: string, args: unknown }`
- data: MCP `tools/call` result
- failure reason: `"runai unavailable"`

---

## metric

### `metric.snapshot`
- params: `{ instanceId: string }`
- data: `MetricSnapshot` — `{ model?, tokenBreakdown?: {input, output, cacheRead, cacheCreate}, speed?, durationMs? }` (fields populated as `result:success` events arrive from the SDK)
- failure reason: `"instance not found"`

---

## Broadcast Events

Notifications pushed to subscribers (no `id`, has `method` + `params`).

### `session.lifecycle`
- params: `{ instanceId, status: 'active'|'dead'|'superseded', reason?, ...extra }`
- Sent on create / restart / kill / dead.

### `stream.delta`
- params: `{ instanceId, message }` where `message` is the raw SDK event:
  - `type: 'user'` — server's echo of the user message just sent (clients usually filter this out, since they already rendered it locally)
  - `type: 'assistant'` — `message.content[]` contains `{type:'text'|'thinking'|'tool_use', ...}` blocks. Snapshot at each `content_block_stop`.
  - `type: 'stream_event'` — token-level partial event (see **claude stream-json shape** below). Use this for incremental rendering.
- Sent on every assistant / user / stream_event SDK message.

### `stream.complete`
- params: `{ instanceId, message }` where `message.type === 'result'`
  - `message.result` (string final text), `duration_ms`, `duration_api_ms`, `num_turns`, `total_cost_usd`, `usage`, `modelUsage`, `permission_denials[]`
- Sent at the end of every turn. Clients use this as the signal to unlock the composer.

### `lock.changed`
- params: `{ instanceId, owner: string|null }`
- Sent on lock.acquire / lock.release / TTL sweep.

### `metric.update`
- params: `{ instanceId, snapshot: MetricSnapshot }`
- Sent only to subscribers with `kind: 'metric'` or `'both'`. Fired on each `result:success` SDK event.

### `system.alert`
- params: `{ level: 'info'|'warn'|'error', source: string, message: string }`
- Currently emitted by the runai bridge on transport-level death / restart.

---

## claude stream-json shape (verified against claude 2.1.123)

The SDK message types observed inside `stream.delta` / `stream.complete`:

cc-server spawns claude with `--include-partial-messages` (since 2026-05-04), so
both message-level snapshots AND token-level partial events are forwarded.

| `msg.type` | when | key fields |
|---|---|---|
| `system` (`subtype: 'init'`) | **start of every turn**, not only first | `session_id`, `cwd`, `model`, `tools[]`, `mcp_servers[]`, `permissionMode` |
| `rate_limit_event` | occasional | `rate_limit_info.{status,resetsAt,rateLimitType}` |
| `stream_event` | many per turn (token-level) | `event.type`: `message_start` / `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop`. For `content_block_*`: `event.index` (block index), `event.content_block.type` (`text`/`thinking`/`tool_use`), `event.delta.{text,thinking,partial_json}` |
| `assistant` | snapshot at each `content_block_stop` | `message.content[]` with `{type:'text', text}` / `{type:'thinking', thinking, signature}` / `{type:'tool_use', name, input, id}`; `message.usage` |
| `user` | echoed back after `session.send` | mirror of what was sent |
| `result` (`subtype: 'success'\|'error'`) | end of turn | `result` (final text), `duration_ms`, `usage`, `total_cost_usd`, `num_turns`, `modelUsage`, `permission_denials[]` |

Notes:
- `system:init` is re-emitted at the start of every turn within the same child — do not treat it as "session start".
- `session_id` stays stable for the lifetime of one child; multi-turn context is preserved (verified empirically: turn 2 can reference turn 1's content).
- `assistant.message.content[]` may contain multiple block types in one message — render each block independently.
- For real-time token streaming: subscribe to `stream_event` and accumulate `content_block_delta.delta.{text,thinking}` into the bubble identified by `event.index`. Reset on `content_block_stop`. The `assistant` snapshot arrives right after `content_block_stop` — clients that already rendered partials should ignore the snapshot to avoid duplicates.

---

## Connection lifecycle

```
client ─── ws://host:port/?clientId=<uuid> ───→ server
       ←── (if uuid known and within grace) state restored ──
       ←── (else) fresh client state ───────────

on disconnect:
  server keeps subscriptions/locks for client.grace_seconds (default 30s)
  if reconnect with same clientId arrives → resume
  else → server expires the client (clears subs, releases locks via TTL)
```

Always send `clientId` as a stable per-browser UUID (e.g. localStorage). Without
it, every reconnect creates a fresh server-side client and previous
subscriptions / locks become orphaned (then expire by TTL/grace).

---

## See also

- `webui-chat/` — reference web client (chat-style)
- `web/` — reference debug console (served at `/console/`)
- `src/wiring.ts` — authoritative router registration
- `src/session/manager.ts` — broadcast payload sources
- `docs/superpowers/specs/2026-04-26-claude-code-server-design.md` — original spec
