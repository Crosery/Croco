<div align="center">

<img src="assets/logo.png" alt="Croco" width="240" />

# Croco

### 把 Claude Code CLI 包成一个能远程控制的服务

<p>一台 mac 跑 claude，浏览器、手机、调试台同时连进来看进度、接着聊、切模型、串场。</p>

<p><b>English intro:</b> Croco wraps the local <code>claude</code> CLI into a single WebSocket JSON-RPC service. Any number of clients connect to that endpoint and present the same live conversation as a chat UI, a raw debug console, or an Android app — token-level streaming, advisory locks, auto-resume across restarts.</p>

<p>
  <a href="#快速开始"><b>快速开始</b></a>
  &nbsp;·&nbsp;
  <a href="#架构一览"><b>架构</b></a>
  &nbsp;·&nbsp;
  <a href="#解决的痛点"><b>解决的痛点</b></a>
  &nbsp;·&nbsp;
  <a href="RPC.md"><b>RPC 协议</b></a>
  &nbsp;·&nbsp;
  <a href="CLAUDE.md"><b>给 AI CLI 看的入口</b></a>
</p>

<sub>Claude Code CLI · WebSocket JSON-RPC · 一 server 多 client · token-level streaming</sub>

</div>

---

## 一句话

`Croco` 把本机 `claude` CLI 包了一层 WebSocket JSON-RPC 网关，配三个第一方客户端：网页聊天、原始 RPC 调试台、安卓 APK。

一处跑，多处同步看；切设备不丢上下文；token 流式回放；崩了重启会自己把活跃会话拉回来。

不是 Web IDE。是把你本机那个 claude CLI 装上轮子。

---

## 解决的痛点

| 你以前 | Croco 怎么解 |
|---|---|
| `claude` CLI 只能坐在装它的那台机器上敲 | WebSocket 网关，任意能连到这台 mac 的客户端都能把它当后端 |
| 想躺着用手机看进度只能 ssh tail | 安卓 APK 是 WebView 套同一份 webui-chat，跟桌面 UI 完全同步 |
| 切设备就丢上下文 | 持久化的 sessionId + auto-resume，关 server 30 分钟内重启会把活跃实例自动复活 |
| 输出只有 message 级，看不到打字过程 | 用 cli `--include-partial-messages` 拿 token-level `stream_event`，每个 content block 实时增量 |
| 多端同时连容易踩对方写状态 | 每个 instance 一把 advisory lock，30s TTL + heartbeat，多 client 只读浏览不打架 |
| 历史会话散落在 jsonl，要看得 cat | 直接读 `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`，结构化 transcript + 跨会话搜索 |

---

## 核心特性

- **一份代码、三个客户端** — webui-chat 网页 / console 原始 RPC 调试 / android WebView APK，全部对同一个 RPC 契约写
- **Token-level streaming** — `assistant` / `thinking` / `tool_use` 按 content block 逐 delta 推送，不等 message_stop
- **Auto-resume 活跃实例** — server 重启后扫 db，复活 30 分钟内有过活动的 instance，client 端按 sessionId 续命
- **Advisory lock** — `session.send` 必须持锁；多客户端同 instance 浏览不会互踢
- **JSONL live watcher** — `~/.claude/projects` 任何 jsonl 改动都会广播 `transcript.changed`，外部终端开的同一会话也能实时同步到 webui
- **runai MCP bridge** — 内置 `@modelcontextprotocol/sdk` 桥接 runai，跨进程死亡自动重启
- **跨语言对接** — 协议是 JSON-RPC，任何语言写 client 都行，安卓那个就是 WebView 不写一行 Kotlin 业务
- **零 emoji** — 任何产出物都禁用

---

<div align="center">

## 架构一览

<img src="assets/architecture.png" alt="Croco architecture" width="100%" />

</div>

三个客户端通过 WebSocket 连进 Croco，Croco 以 stream-json 模式 spawn 本地 `claude` CLI，token 级 stream 实时回放给所有订阅者；CLI 写入的 jsonl 由 jsonl-watcher 监听后广播 `transcript.changed` 让所有 client 同步。模块边界详见 [`CLAUDE.md`](CLAUDE.md) 与 [`src/CLAUDE.md`](src/CLAUDE.md)。

---

## 快速开始

### 1. 准备

- macOS / Linux
- Node 24+
- 已经装好的 [`claude` CLI](https://docs.claude.com/en/docs/claude-code/setup)
- 可选：[`runai`](https://github.com/Crosery/runai) 用于 MCP skills 管理

### 2. 克隆 + 装依赖

```bash
git clone <这个仓库地址> ~/work_file/croco
cd ~/work_file/croco
npm install
```

### 3. 配 `~/.config/cc-server/config.toml`

最小配置：

```toml
[listen]
address = "0.0.0.0"
port = 7777

[paths]
claude_binary = "/Users/you/.bun/bin/claude"   # which claude 给你的绝对路径
```

完整字段见 [`src/CLAUDE.md`](src/CLAUDE.md) 的 Config 段。

### 4. 启动

```bash
npm start              # tsx src/index.ts，前台跑
npm run dev            # 同上 + watch 重启
```

启动后浏览器打开 `http://<这台机器>:7777/` 就是 webui-chat；`/console` 是原始 RPC 调试台。

### 5. 开机自启（macOS launchd）

```bash
cp scripts/cn.crosery.cc-server.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/cn.crosery.cc-server.plist
```

`scripts/launchd-start.sh` 已经把 `~/.bun/bin` 加进 PATH，并 `fnm use` 锁住 node 版本。日志在 `~/Library/Logs/cc-server/`。

### 6. 安卓客户端

```bash
cd clients/android
./gradlew installDebug          # 接好 USB / wifi adb 的设备
```

第一次启动会用 `data.DEFAULT_SERVER_URL` 直连默认地址；webui 设置面板里能改。

---

## 项目结构

```
croco/
├── README.md / CLAUDE.md / RPC.md
├── src/                       服务端 TypeScript
│   ├── gateway/server.ts       WS + 可选静态托管
│   ├── wiring.ts               RPC 路由总装
│   ├── session/manager.ts      CC 子进程池 + 生命周期 + 订阅广播
│   ├── session/sdk-process.ts  spawn claude 的四个必备 flag
│   ├── project/scanner.ts      历史 session 扫描
│   ├── project/jsonl-reader.ts 流式元数据 + fast 模式
│   ├── project/jsonl-watcher.ts fs.watch 实时广播
│   ├── project/transcript-parser.ts jsonl → 结构化 ChatMessage[]
│   ├── project/skill-meta.ts   slash_commands / skills 富化
│   ├── lock/manager.ts         advisory lock + TTL
│   ├── runai/bridge.ts         MCP StdioClientTransport
│   └── metric/parser.ts        usage / cost / duration
├── tests/                     vitest 17 文件 / 83 用例 / ~3s
├── clients/
│   ├── webui-chat/            生产网页聊天 UI（vanilla JS ESM, 无构建）
│   ├── console/               原始 RPC 调试 tabs
│   └── android/               Kotlin Compose WebView 壳
├── scripts/
│   ├── cn.crosery.cc-server.plist  launchd agent
│   └── launchd-start.sh            fnm + PATH 修正 + npm start
└── assets/                    README 用的素材
```

---

## RPC 速查

```
system:  ping, status
project: list, history, sessions_all, transcript, transcript_structured
lock:    acquire, release, heartbeat
session: list, create, send, kill, subscribe, unsubscribe, system_info
runai:   tools, call
metric:  snapshot
```

完整 params / results / 错误码 / 广播事件载荷见 [`RPC.md`](RPC.md)。

广播事件 7 个：`session.lifecycle` / `stream.delta` / `stream.complete` / `lock.changed` / `metric.update` / `system.alert` / `transcript.changed`。

---

## 客户端

| 客户端 | 形态 | 主要场景 |
|---|---|---|
| `clients/webui-chat/` | 网页 ESM 无构建，Croco 直接静态托管 | 主力 UI，桌面 + 手机浏览器 + Android WebView 共用 |
| `clients/console/` | 网页 raw RPC tabs | 协议联调，看每条原始 JSON-RPC 来回 |
| `clients/android/` | Kotlin + Compose + WebView | 同一份 webui-chat 套 APK 壳，启动直进会话 |

webui-chat 是 vanilla JS ESM，import marked / DOMPurify / highlight.js 走 CDN runtime，不需要 bundler。

---

## 设计原则

1. **协议解耦** — gateway 对 client 一无所知；`bootstrap.ts` 用 `staticRoutes` 表注入静态托管路径，`[serve] static = "off"` 就退回纯 ws server
2. **客户端共生** — 安卓 = WebView + 一份 webui-chat，UI 改动 0 Kotlin 同步
3. **状态可恢复** — 会话状态在 jsonl + db，server 进程是无状态壳，重启不丢
4. **多 client 并存** — advisory lock 设计成 read-friendly：浏览不抢锁，写 / send 才需要持锁
5. **token-level 流式** — 用 cli 的 `--include-partial-messages` 而不是自己切 message
6. **零 emoji** — 任何产出物（UI 文案、commit、文档）都不出现

---

## 致谢与出处

- [`claude` CLI](https://docs.claude.com/en/docs/claude-code/) — Anthropic 的官方 Claude Code 命令行
- [`@modelcontextprotocol/sdk`](https://modelcontextprotocol.io/) — MCP 协议 SDK
- 网页端 markdown 走 [marked](https://marked.js.org/) + [DOMPurify](https://github.com/cure53/DOMPurify) + [highlight.js](https://highlightjs.org/) CDN runtime

<div align="center">
<sub>logo 是「橙橙蓝蓝搭子双核」OC 系列里的 cc 抱抱版</sub>
</div>
