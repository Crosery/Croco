# clients/webui-chat/CLAUDE.md

Web chat client. Vanilla JS ESM, no build pipeline. Connects to cc-server over WS using the RPC contract in `../../RPC.md`.

## What it is

Production chat UI: deepseek-style two-column layout (sidebar + chat), dark + light theme via `[data-theme]` attribute. **Default is light**; `localStorage['cc-theme']='dark'` switches to dark and persists. The dark/light toggle button in main.js writes to localStorage. A one-shot migration (`cc-theme-default-v` key, bumped to `'2'`) clears stale `cc-theme='dark'` left over from the previous default — bump that version string anytime the project default flips again. Tokens extracted from chat.deepseek.com computed styles (not eyeballed). Imports marked + DOMPurify + highlight.js as CDN ESM at runtime.

## File layout

```
clients/webui-chat/
├── index.html        two-column shell: sidebar + chat. composer inside chat,
                      with two picker buttons (命令 / 技能) above the model
                      selector + send.
├── css/app.css       dark + light dual-theme tokens; .messages grid-template-
                      columns: 1fr (full-width); user msg right-pinned with
                      tokenicode-style 16px corners + 6px tail.
└── js/
    ├── main.js          boot, glue, theme toggle, cmd+J shortcut, model dropdown
                         change → kill old + create new + resumeFromSessionId.
                         Wires Sidebar, ChatSession, Picker x2, SlashPopover.
    ├── client.js        JSON-RPC client. Envelope unwrap, reconnect-friendly
                         clientId persisted in localStorage, notification
                         listener registry.
    ├── chat.js          ChatSession owns one attached instance. Lifecycle:
                         attach → pull session.list (real sessionId after
                         system:init lands) → render transcript_structured →
                         pull last usage → subscribe → pull session.system_info
                         (cached enriched commands+skills) → enable composer.
                         applyTranscriptDiff() for live updates: id-based
                         strict-prefix check, append-only fast path,
                         backfillToolResults / backfillThinking on tail.
    ├── messages.js      DOM rendering. handleStreamEvent dispatches
                         content_block_start/delta/stop. Text blocks rerender
                         markdown each rAF (incomplete fenced code is fine —
                         marked tolerates trailing ```). thinking blocks
                         created empty during stream (encrypted), filled by
                         backfillThinking() from jsonl plaintext after
                         turn-end. tool blocks render input + later get
                         backfilled toolResultContent from
                         transcript-parser's pairing.
    ├── sidebar.js       Conversation list grouped by cwd, plus "最近" flat
                         list (top-7 by mtime) above the cwd-grouped tree.
                         Scroll-into-view on setActive only (not on
                         renderHistory triggered by group toggle / watcher).
                         Auto-expand cwd group only when active session is
                         NOT already shown in 最近.
    ├── renderer.js      markdown helpers (load CDN ESM at top, no build).
    ├── picker.js        Generic button-triggered dropdown. Used by both 命令
                         and 技能 buttons. Items are {name, description}
                         objects; renders name + desc two-line card. Selecting
                         an item calls the constructor's `onPick(name)`
                         callback (in main.js → ChipManager.add). Items
                         use `click`; the document-level closer uses
                         `pointerdown` so taps outside close before any click.
    ├── slash-popover.js Typing '/' in textarea opens an inline popover
                         filtering commands+skills. Selecting strips the
                         leading "/<query>" the user typed and calls
                         `onPick(name)` so the entry lands as a chip, not
                         as inline textarea text. Composition events
                         tracked so IME input doesn't fire spurious matches.
    ├── cmd-tray.js      (legacy/unused; the persistent chip tray was
                         replaced by Picker buttons. Safe to delete in a
                         future cleanup pass.)
    └── (settings modal lives directly in main.js openSettings/closeSettings,
         no separate file. Triggered by sidebar-foot 设置 button. Contains
         theme radio (light/dark) and an Android-only "更换服务器地址" button
         that calls window.AndroidBridge.openSettings() — the cc-android
         WebView wrap exposes that bridge to pop the native SettingsScreen.)
```

## Key behaviours and where they live

| Behaviour | File / function |
|---|---|
| Live transcript updates from external claude (terminal) | `chat.js applyTranscriptDiff` ← `transcript.changed` notification ← server's jsonl-watcher |
| Diff-append (no full repaint, no scroll thrash) | `chat.js applyTranscriptDiff` id-based prefix check |
| Thinking shown but encrypted in stream-json | `chat.js backfillThinkingFromTranscript` reads jsonl after turn-end |
| Tool result backfill | `chat.js backfillToolResults` ← `messages.js renderToolUse` |
| WebSearch / WebFetch / Read result extraction | server-side `transcript-parser.extractToolResultText`; client just renders the string |
| Picker dropdown w/ descriptions | `picker.js render` + `chat.systemInfo.{commands,skills}` (objects) |
| Picker works with no instance attached | `main.js refreshGlobalSystemInfo` calls `session.system_info` with no instanceId → server returns global cache or filesystem-enumerated fallback |
| Picker buttons enable rule | `chat.js enableComposer / disableComposer` toggle input/send AND `cmdPickerBtn`/`skillPickerBtn` together. Only `disableComposer('busy')` (turn in flight) disables the pickers — detach / dead / no-instance paths keep them enabled so the global `getItems` fallback is reachable. Earlier code unconditionally disabled pickers in `disableComposer` and never re-enabled them, leaving them grey after the first model swap. |
| Picker contents on every turn | `chat.js onDelta` for `system:init` does NOT derive `commands`/`skills` itself — cli reports loop/schedule/claude-api as `skills`, but those belong in 命令, not 技能. Only the server's `enrichSystemInit` (skill-meta.ts) can do the split because it walks `~/.claude/skills/`. So `onDelta` calls `session.system_info(instanceId)` async on every system:init and overwrites `chat.systemInfo` with the enriched result; previous `commands`/`skills` arrays are preserved until the RPC lands so the picker doesn't flicker. The earlier `slash_commands minus skills` shortcut put SDK skills into 技能 column, very visible in the concierge instance whose bootstrap turn fires immediately. |
| Lock heartbeat | `chat.js startHeartbeat` every 15s |
| Reconnect-friendly clientId | `client.js` persists in localStorage; gateway grace-window matches on reconnect |
| WS auto-reconnect | `client.js openSocket / scheduleReconnect`: onclose triggers exponential backoff 1/2/4/8/16/30s capped at 30s. Pending RPC handlers reject with `'disconnected'` so the UI doesn't hang. `visibilitychange` cancels the pending timer and tries immediately when the tab/WebView returns to foreground (resets `reconnectAttempt` to 0). Status flow exposes `connecting / open / closed / reconnecting` for the dot indicator. |
| Mid-stream reconnect recovery | `chat.js reattach` snapshots `busy || view.streamBlocks.size > 0` BEFORE rebuilding server state. When set, the ws dropped mid-turn (canonical Android trigger: backgrounding while output was streaming) — cli kept running, wrote message_stop / result to jsonl, but stream.complete will never arrive on the new socket. Without recovery: `busy=true` mutes `onTranscriptChanged` forever and the partial DOM block is duplicated by the diff path's tail-append. Fix: force `busy=false`, `view.endTurnStatus(null)`, and full `renderTranscript` repaint from jsonl on the streaming branch (idle reconnects keep the cheap `applyTranscriptDiff` path so scroll position is preserved). |
| Re-attach after reconnect | `main.js` `onStatus` watches for the transition `(closed|reconnecting|...) → open`; when it fires it calls `sidebar.refreshAll(true)` and `chat.reattach()` (NOT `chat.attach`). `reattach` rebuilds server-side state — `lock.acquire` + restart heartbeat + `session.subscribe` + `session.system_info` — and runs `applyTranscriptDiff` to append anything new from jsonl without touching the existing DOM. The full `attach` path does `view.clear()` + full re-render, which flickered the screen on every reconnect (background → foreground triggered this every time). With no active instance, just refreshes global picker fallback. |
| Restore last-attached on reload | `main.js LAST_ATTACH_KEY = 'cc-last-attached'` localStorage entry written on every `chat.onAttach` (concierge instances skipped via `isConcierge`). On boot, after ws + sidebar refresh, `restoreLastAttach` resolves the entry against `session.list`; if the instance is gone but the sessionId is still on disk (`project.sessions_all`), it spins up a fresh instance with `resumeFromSessionId` so the conversation continues. `session.lifecycle dead` for the persisted instanceId clears the entry. This is what makes Android background-kill survive — when the WebView is destroyed and reloads from URL, the user lands back in the same conversation instead of the empty 'pick a session' state. |
| Resume saved session uses original model | `main.js readLastModelFromTranscript` reverse-scans for last assistant `message.model` before `session.create`. cli writes the model without cc-server's `[1m]` suffix even when the session was spawned with the 1M variant, so the helper checks the dropdown: if the `<base>[1m]` form is currently selected, it returns that instead of the stripped jsonl value. Without this the ctx pill shoots to 100% on a long resume because `modelMaxContext` would fall back to 200k. |
| Ctx pill sanity guard | `chat.js updateContext` ignores any `usage` payload where `input + cache_read + cache_creation > max * 1.5` (logically impossible: that triple is everything fed to the model this turn, and max is the window). When that hits, it `console.warn`s the full usage + model and keeps the previous pill value. Real-life trigger seen: Android ctx pill briefly showed `2065k / 1000k · 100%` with no jsonl record matching — origin still unknown, the guard catches it without misleading the user, and the warn lets us trace upstream next time. The pill also shows `>100%` instead of clamping to `100%` so out-of-window values are visually distinct from "context full". |
| Model swap placeholder guard | `main.js modelSelect change` refreshes `oldInst` from `session.list` before swap. If `sessionId === id` (cli `system:init` hasn't landed yet) it spawns the new instance WITHOUT `resumeFromSessionId` and shows '未恢复上下文' notice. Without the guard, claude CLI received the cc-server internal id as a session id, errored `No conversation found with session ID: <id>`, and crash-restarted 3× before `markDead`. |
| Concierge cross-session links | `main.js` handles three href schemes on `#messages` clicks: `cc-jump:<instanceId>` → `jumpToInstance` (attach live), `cc-jump-session:<sessionId>` → `jumpToSession` (attach live or `session.create` with `resumeFromSessionId`), `cc-create:<cwd>` → `createAtCwd` (`session.create` at that cwd using composer's currently selected model). The persona in `CONCIERGE_PERSONA` instructs the model to emit these links; `renderer.js` `ALLOWED_URI_REGEX` whitelists the schemes so DOMPurify keeps them. |
| Tool / thinking detail default | Settings modal radio "工具 / 思考详情" persists `localStorage['cc-detail-default']` as `collapsed` (default) or `expanded`. `messages.js` `detailDefaultOpen()` reads it and is consulted at every `<details>` creation site (streaming `openBlock` thinking + tool, streaming `closeBlock` thinking finalize, transcript-replay `renderThinking` + `renderToolUse`). On radio change, `main.js` calls `view.applyDetailDefaultToAll()` to flip every existing `details.msg.tool, details.msg.thinking` immediately. |

## ws connection

```js
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/?clientId=...`;
```

This means **the client connects to whoever served the HTML**. With `[serve] static = "auto"` (default) cc-server itself serves the HTML, so the URL is right by construction. With `[serve] static = "off"` (pure ws server mode) the HTML lives elsewhere; that host needs to either be on the same origin as cc-server or the client config needs explicit ws URL injection (not yet wired).

## Mobile layout (≤640px)

`css/app.css` tail block ` @media (max-width: 640px)`:
- `#app` collapses to one column; sidebar becomes a fixed left drawer (82vw, max 320px) with `transform:translateX(-100%)` default → `.open` slides in.
- `#sidebar-backdrop` overlay (`inset:0`, `rgba(0,0,0,.42)`) appears beside `.sidebar.open`. Tapping it closes the drawer.
- `chat-head` reserves 56px on the left for `#btn-sidebar-toggle` (44×44 hamburger), with `padding: 6px 10px 6px 56px` to keep header compact. `chat-title` shrinks to `--t-md`; `chat-meta` (cwd path) is hidden on mobile because the path is too long for the narrow header.
- Composer textarea forced to `font-size:16px` (this also kills iOS auto-zoom but is harmless on Android). Buttons and picker items get `min-height:40-56px` for touch targets.

`js/main.js` near the top wires the drawer: tap the hamburger toggles `.open` on sidebar + backdrop; tapping the backdrop or any conversation item under `#history-list` auto-closes (via `matchMedia('(max-width:640px)')`). The handler is short and self-contained, lives in an immediately-invoked block before `dom`/`client` setup so the rest of the code is unchanged.

The `cc-android` WebView client is the consumer of this layout — the same HTML/CSS/JS bundle is what the Android app loads, so any sidebar/composer/picker change here ships to both ends with no Android-side work.

## Performance notes

- Long transcripts use `static-load` class to suppress per-msg fade-in animation (otherwise visible waterfall on attach).
- Message-level virtualization not implemented; with thousands of messages DOM gets big. Acceptable for current usage — revisit if it gets sluggish.
- Markdown re-render throttled to one per `requestAnimationFrame` per text block during streaming.
- jsonl watcher debounce 50ms server-side + 50ms client throttle; transcript fetch + diff renders ~10-50ms typical.

## Gotchas

- **systemInfo arrives mid-turn**: cc-server caches `system:init` per-instance + globally. attach calls `session.system_info` to pull the cache; if cache empty (cc-server just started) the RPC falls back to filesystem-enumerated commands+skills so the picker isn't blank.
- **pointerdown for the document-level closer, click for items**: the document closer uses pointerdown so taps outside the dropdown close it before any click leaks through. Picker / slash-popover items themselves use **click**, not pointerdown — on mobile, pointerdown fires the moment a finger touches down and would select an item before the user could swipe-scroll the list. Click only fires on a real "down + up at the same place," so dragging to scroll passes through cleanly. The document closer skips when `e.target` is inside the dropdown, so the click survives.
- **crypto.randomUUID needs secure context**: HTTP-over-LAN (`http://192.168.x.x:7777/`) is not a secure context, so `crypto.randomUUID` is undefined and throws. `client.js` exports `generateUuidV4()` that falls back to `crypto.getRandomValues` (which IS available in any context) when `randomUUID` is missing. Don't reintroduce a bare `crypto.randomUUID()` call anywhere or the cc-android WebView client breaks at boot with `Uncaught TypeError: crypto.randomUUID is not a function`.
- **IME composition for slash-popover**: `compositionstart` / `compositionend` events track Chinese/JP/KR IME state so the popover doesn't dance on pinyin half-input.
- **don't listen for `transcript.changed` on busy turns**: `chat.js onTranscriptChanged` skips reload when `this.busy` is true; otherwise own stream rendering fights jsonl-driven repaint.
- **lock 模型从 attach-time 改成 per-turn**：早期模型是 `lock.acquire` on attach + `lock.heartbeat` 续期 + `lock.release` on detach，多端同时 attach 同 instance 抢锁，移动 + 桌面正常浏览天天报错。现在 server 内部 `InstanceState.currentTurnClientId` 在 `manager.send(clientId,...)` 时 set，cli 'result' 事件 / process exit 时清。其他 client send 时 server 抛 4030 'turn in progress'。客户端 `chat.attach` / `chat.reattach` 不再 `lock.acquire`，`detach` 不再 `lock.release`，`startHeartbeat` 已 noop。多端浏览 0 摩擦，只有真同时 send 才会撞锁。`lock.*` RPC 保留为 noop 兼容老 client。
- **`session.turn` broadcast + `InstanceMeta.inTurn` 让多端 UI 实时同步**：旧切回会话时 `chat.busy = false`、按钮显示发送、jsonl 又落后于 stream → 用户看到内容暂时消失 + 不能中断。修法：(a) `session.list` / `InstanceMeta` 加 `inTurn: boolean`（map 自 `currentTurnClientId != null`）；(b) `chat.attach` 看 instance.inTurn，true 则进 busy 状态（disableComposer 'busy' + beginTurnStatus '远程进行中'）；(c) server 在 turn 翻转时 broadcast `session.turn { instanceId, status: 'busy'|'idle', clientId }`，chat / sidebar 都监听。
- **sidebar 圆点区分自己 vs 别人**：`session.turn busy` 带 `clientId`，`main.js` 比对 `client.clientId` 决定 mine。`sidebar.publishTurnState(id, busy, mine)` toggle 两个 class：`in-turn`（绿，自己 send 的 turn）、`in-turn-other`（黄，别的 client 或本地 cli 占用）。`cachedInstances` 上同步 `inTurn` + `inTurnByMine` 让 setActive 触发的 renderHistory 用 fresh 值。`appendEntry` 渲染时 attach 路径默认走 `in-turn-other`（attach 瞬间收到 server 的 inTurn=true 但不知谁占用，按"别人"处理；自己刚 send 走 publishTurnState 路径会即时转绿）。
- **lastMessages cache invariants**: synced after attach (initial render), after onComplete + backfill (streaming-rendered turn merged), after applyTranscriptDiff. Never set during streaming itself.
- **`restoreLastAttach` must not pass `includeAll`**: cc-server retains dead instance rows in db indefinitely. With `includeAll: true` the first `find(i => i.id === last.instanceId)` happily matches a tombstone whose id is the persisted one — attach succeeds, but the next `session.send` raises `instance not running` from `manager.ts:134`. Active-only forces the id branch to miss and the sessionId branch to pick up the auto-resumed live instance bootstrap created on cc-server restart (same sessionId, new id). Symptom seen on Android after enabling launchd autostart: WebView reloads from cached URL, picks up dead localStorage entry, send fails on first try.
- **`jumpToInstance` does the opposite — must keep `includeAll`, then status-check**: concierge persona snapshots an instance id at brief time; minutes later the cli child can be reaped and the row marked dead. Active-only `session.list` would just say "找不到实例" and dead-end; `includeAll` lets us see the tombstone, read its `sessionId`, and fall through to `jumpToSession(sessionId)` which already handles "no live instance → resume from jsonl" via `session.create + resumeFromSessionId`. So the two helpers diverge: `restoreLastAttach` skips `includeAll` (it has the sessionId from localStorage already), `jumpToInstance` keeps it (the sessionId is what it needs to *recover*).
- **`session.send` 4030 retry**: `chat.js sendMessage` catches RpcError 4030 / messages matching `must hold lock|holds the lock`, calls `lock.acquire` (idempotent for same clientId), and resends once. The lock can be lost without the heartbeat noticing: cc-server restart wipes the locks table; the TTL sweeper reaps an idle lock; another client took it. Without this retry the user saw a red error after every cc-server restart even though the actual fix (one acquire round-trip) is automatic. If the retry's `lock.acquire` itself fails, surface a clearer "锁被其他客户端持有" message instead of the raw rpc error.
- **`btn-concierge-open` 每次都开新管家实例**: sidebar header 机器人按钮调 `openConcierge()`，逻辑就是 `chat.detach()` + `clearLastAttach()` + `view.showEmpty(...)`。不 attach `conciergeSet` 里的旧 instance、不立刻 `session.create`——把 chat.instance 留 null，等用户输入消息时 submit 自然走 `isConciergeBoot=!chat.instance` 路径，注入 `CONCIERGE_PERSONA + fetchConciergeBrief()` 通过 `<cc-concierge>` wrap 一起送进 cli。这条路径必经 `quickStartIfNeeded` 创建新实例，所以每次点机器人都是全新管家，cli 看到 persona 能产 cc-jump/cc-jump-session/cc-create 链接。早期实现走过两条死路：(a) 直接 `quickStartIfNeeded` 立即 create+attach 让 chat.instance 提前 set，submit 时 isConciergeBoot=false persona 不注入，得到的是普通空 sonnet 实例；(b) attach `conciergeSet` 里旧 active instance，attach 路径同样跳过 persona 注入。两个错误都让用户看到一个"会聊但没跳转能力"的实例。
- **mid-stream reconnect must NOT call `view.renderTranscript`**: `chat.reattach` used to call `view.renderTranscript(jsonl)` on the streaming branch, which `view.clear()`s every message and rebuilds from jsonl. Two things go wrong simultaneously: (1) jsonl lags behind the live stream — cli only writes after `content_block_stop`, so the in-flight tail is missing; (2) the new ws subscriber can't replay stream events that fired before reconnect, so the dropped delta never comes back. User-visible symptom: "model 输出到一半全部被清掉，不再回来". Use `view.dropStreamingBlocks()` instead — it removes only the `streaming` class blocks (whose content was partial anyway) and keeps every completed message + scroll position. Then `applyTranscriptDiff` appends whatever cli has flushed. The user sees the in-flight assistant blink out and reappear from disk; not the whole transcript.
- **session model 用 `cc-session-models` localStorage map 而不是 jsonl-scan**：cli 写 `message.model` 时会丢掉 cc-server 的 `[1m]` 后缀。`readLastModelFromTranscript` 早期用 dropdown 当前选项推断 `[1m]`，但只有当 dropdown 还选着 `[1m]` 变种时才能保留——切到其他会话再切回来 dropdown 已经变了，于是把 1M 长上下文会话静默降级到 200k。修法：`persistLastAttach` 每次 attach 时把 `instance.model`（带 `[1m]`）按 `sessionId` 记到 `cc-session-models` map（LRU 100 条）。`readLastModelFromTranscript` 优先查这个 map，命中即用；没命中才回退到 jsonl-scan。所有 attach 都记，包括 concierge——切回管家也走 resume，准确优先于挑剔。
- **本地终端起的新会话靠 `transcript.changed` 自动现身**：cc-server `session.lifecycle` 只针对自家 spawn 的 instance；用户在终端直接跑 `claude` 起的会话不通过 cc-server，但 `~/.claude/projects/<encoded>/<newSid>.jsonl` 文件落地时 jsonl-watcher 会广播 `transcript.changed`。`main.js` 监听这个事件，比对 `sidebar.cachedSessions` 里有没有该 sessionId，没有就 `refreshAll(true)` 拉新列表。3s throttle 防一个会话连续写入多次反复 refresh。已知 sessionId 的 transcript.changed 在这里 short-circuit，让 chat.js 自己的 diff 路径处理当前会话的内容更新。
- **`chat.attach` 并行 + `transcriptCache` 内存缓存消白屏**：旧版 attach 串行 6 个 RPC（list / transcript_structured / lock.acquire / session.subscribe / session.system_info / pullLastUsage），切会话时 `view.clear()` 立即清屏然后等 transcript RTT 才 render，移动端 webui 整段白屏。新版：(1) `transcriptCache: Map<sessionId, ChatMessage[]>` 切走时 `detach` 把 `lastMessages` snapshot 进去，切回时 cache hit 立刻渲染，无 RTT；(2) `session.list` refresh 只在 `instance.sessionId === instance.id`（placeholder）时才 await，其他情况 trust caller，少一个 RTT；(3) lock / subscribe / system_info / transcript_structured 全部 Promise 并行 fire，transcript 回来按 cache diff 决定 append-tail 还是全量重渲。结果：切回看过的会话立刻出，切新会话只等单 RPC 而非串行 6 个。
- **恢复历史会话用 `cacheKeySessionId` hint 跳过 cli resume 等待**：点 sidebar 历史会话时走 `session.create resumeFromSessionId`，cli 要读完 jsonl 重建 context（长 jsonl 几秒），server 立即 return 占位 InstanceMeta（`sessionId === id`）。旧版 attach 入口看到 placeholder，cache 用 `instance.sessionId` 查 miss → `view.clear` + `showEmpty('载入中...')`，然后等 cli system:init + list refresh + transcript RPC 才能 render，用户白屏几秒。修法：(a) `chat.attach(instance, cacheKeySessionId)` 接受可选 hint；(b) `onSelectConversation` 和 `jumpToSession` 在调 `session.create` 之前先 fire `transcript_structured` 用 entry.sessionId 拉到 messages 塞进 `chat.transcriptCache.set(entry.sessionId, messages)` 同步 `view.renderTranscript`，然后 attach 时把 entry.sessionId 当 hint 传进去，attach 内部 `cacheKey = hint || instance.sessionId` 命中预热的 cache，跳过 view.clear。cli 仍在后台 resume，等系统就绪自然激活 stream 和 composer。jsonl 已经在磁盘上，看历史完全不需要等 cli。
- **发送按钮在 turn 中变中断按钮**：手机端布局紧，没空间放独立 ESC 按钮。发送 / 中断同一个按钮 toggle：`chat.disableComposer('busy')` 不再 disable send，而是给它加 `is-interrupt` class（CSS 切红色）+ 文字改"中断"，input + pickers 仍然 disable。`main.js` 的 submit handler（form submit + Cmd/Ctrl+Enter）先看 `chat.busy`，true 时路由到 `chat.interrupt()` 而不是 `submit()`。`chat.interrupt` 调 `session.interrupt` RPC，server 给 cli 发 SIGINT。busy 状态由后续 `stream.complete` 或 `session.lifecycle` 自然 reset，不在 interrupt 内立即 reset 避免和 stream 事件打架。
- **visibility=visible 主动 close 重连**：Android WebView 在后台被系统冻结时底层 TCP 可能被静默回收，但 `WebSocket.readyState` 滞后报 OPEN。回前台后 `transcript.changed` 等事件不再到达，旧版基于 readyState 跳过重连，"退出软件重新进才同步"。`client.js` visibilitychange handler 改成不 trust readyState，主动 `ws.close(4000, 'visibility-resume')` 触发 onclose -> scheduleReconnect。真没断也只多一次秒级重连。
- **lock notice 静音**：heartbeat 成功且 `lockLost` 之前为 true 时不再 `appendNotice('lock 已恢复')`。lock 翻转属于内部状态，多端切换 / cc-server 重启时频繁触发，每次弹一条不可操作的 notice 是噪音。`lockLost` flag 仍维护用于 `sendMessage` 的 4030 retry 判断。

## Adding a new client

If you write a different client (Android, IDE plugin, etc.) connecting to the same cc-server, the protocol contract is in `../../RPC.md`. Notable client responsibilities:
- generate + persist a stable `clientId` (UUID); pass as `?clientId=<uuid>` query on ws connect
- send heartbeats < 30s for any held lock
- handle the 7 broadcast events listed in `../../src/CLAUDE.md`
- thinking is in jsonl, not in stream — call `project.transcript_structured` after `stream.complete` to surface plaintext
- tool results: prefer `toolResultContent` (server already pairs from `block.content`) over the raw `toolUseResult` side-channel
