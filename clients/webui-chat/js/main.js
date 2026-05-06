import { CcClient } from './client.js';
import { Sidebar } from './sidebar.js';
import { MessageView } from './messages.js';
import { ChatSession } from './chat.js';
import { SlashPopover } from './slash-popover.js';
import { Picker } from './picker.js';

const $ = (id) => document.getElementById(id);

// theme: dark | light, persisted in localStorage. default = dark.
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('cc-theme', t);
  const btn = document.getElementById('btn-theme');
  if (btn) btn.textContent = t === 'dark' ? 'light' : 'dark';
}
// One-shot migration: when the project switched the default from dark to
// light, existing browsers still had localStorage['cc-theme']='dark' from
// the old default and would never see the change. Bump this string to clear
// the stale value once per browser; users who explicitly want dark click the
// theme toggle, which writes 'dark' back into localStorage.
const THEME_DEFAULT_VERSION = '2';
if (localStorage.getItem('cc-theme-default-v') !== THEME_DEFAULT_VERSION) {
  localStorage.removeItem('cc-theme');
  localStorage.setItem('cc-theme-default-v', THEME_DEFAULT_VERSION);
}

function initTheme() {
  const saved = localStorage.getItem('cc-theme');
  applyTheme(saved === 'dark' ? 'dark' : 'light');
}
function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}
initTheme();

// Mobile drawer toggle (≤640px). Tied to #btn-sidebar-toggle and #sidebar-backdrop.
// Auto-closes after picking a conversation so the user lands directly in chat.
{
  const sb = document.querySelector('.sidebar');
  const bd = document.getElementById('sidebar-backdrop');
  const btn = document.getElementById('btn-sidebar-toggle');
  const closeDrawer = () => { sb?.classList.remove('open'); bd?.classList.remove('open'); };
  const openDrawer = () => { sb?.classList.add('open'); bd?.classList.add('open'); };
  btn?.addEventListener('click', () => {
    if (sb?.classList.contains('open')) closeDrawer(); else openDrawer();
  });
  bd?.addEventListener('click', closeDrawer);
  document.getElementById('history-list')?.addEventListener('click', (e) => {
    if (window.matchMedia('(max-width: 640px)').matches && e.target.closest('li.conv-item')) {
      closeDrawer();
    }
  });
}

const dom = {
  connDot: $('conn-dot'),
  connText: $('conn-text'),
  historyList: $('history-list'),
  btnNew: $('btn-new'),
  chatTitle: $('chat-title'),
  chatMeta: $('chat-meta'),
  chatCtx: $('chat-ctx'),
  messages: $('messages'),
  input: $('input'),
  send: $('btn-send'),
  modelSelect: $('model-select'),
  cmdPickerBtn: $('btn-cmd-picker'),
  skillPickerBtn: $('btn-skill-picker'),
  composerForm: $('composer'),
};

const client = new CcClient();
const view = new MessageView(dom.messages);
const chat = new ChatSession({
  client,
  view,
  composer: {
    input: dom.input,
    send: dom.send,
    modelSelect: dom.modelSelect,
    cmdPickerBtn: dom.cmdPickerBtn,
    skillPickerBtn: dom.skillPickerBtn,
  },
  headTitle: dom.chatTitle,
  headMeta: dom.chatMeta,
  headCtx: dom.chatCtx,
});
const sidebar = new Sidebar({
  client,
  listEl: dom.historyList,
  isHidden: (instanceId, sessionId, cwd) => isConciergeLoose(instanceId, sessionId, cwd),
  // unified entry handler: live entries attach directly, saved entries
  // auto-spawn an instance with resumeFromSessionId then attach. tokenicode-
  // style — user never sees the live/saved distinction explicitly.
  onSelectConversation: async (entry) => {
    if (entry.instance) {
      sidebar.setActive(entry.instanceId, entry.sessionId);
      await chat.attach(entry.instance);
      return;
    }
    // saved session — spawn fresh instance resuming from this sessionId.
    // 关键路径: cli resume 长 jsonl 要几秒, 但 jsonl 已经在磁盘上, 用户无需等
    // cli ready 就能看历史. 先 fire transcript_structured 塞 chat 的内存 cache,
    // 同时启动 session.create. 然后 chat.attach 时传 entry.sessionId 当 hint
    // 命中预热的 cache, 立刻 render 出来 — cli 仍在后台 resume, 之后 RPC 完成
    // 时 stream + composer 自然激活.
    await chat.detach();
    view.clear();
    view.showEmpty('恢复会话中...');

    const transcriptPrefetch = client
      .call('project.transcript_structured', { sessionId: entry.sessionId })
      .then((messages) => {
        if (messages?.length > 0) {
          chat.transcriptCache.set(entry.sessionId, messages);
          // attach 还没跑到, 这里直接渲染让用户立即看到历史 (attach 进来 cache hit 不会清屏)
          if (!chat.instance) view.renderTranscript(messages);
        }
        return messages;
      })
      .catch(() => null);

    try {
      const lastModel = await readLastModelFromTranscript(entry.sessionId);
      const model = lastModel || dom.modelSelect.value;
      // session.create 和 transcriptPrefetch 并行 — server 启动 cli + 等占位 InstanceMeta 返回
      const inst = await client.call('session.create', {
        cwd: entry.cwd,
        model,
        resumeFromSessionId: entry.sessionId,
      });
      await transcriptPrefetch;
      await sidebar.refreshAll(true);
      sidebar.setActive(inst.id, inst.sessionId);
      await chat.attach(inst, entry.sessionId);
    } catch (e) {
      view.appendError('恢复会话失败: ' + (e.message || JSON.stringify(e)));
    }
  },
});

// sessionId -> model 真实映射（保留 [1m] 等 cc-server 私有后缀）。每次 attach
// 时记录，切回该 sessionId 时优先用这里的值，不再依赖 readLastModelFromTranscript
// 的 [1m] 推断（推断要求 dropdown 当前也选 [1m]，切到别的会话再切回来就误判降级）。
// LRU 上限 100 条防 localStorage 撑爆。
const SESSION_MODEL_KEY = 'cc-session-models';
const SESSION_MODEL_MAX = 100;
function loadSessionModels() {
  try {
    const raw = localStorage.getItem(SESSION_MODEL_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}
function recordSessionModel(sessionId, model) {
  if (!sessionId || !model) return;
  try {
    const map = loadSessionModels();
    map[sessionId] = { model, t: Date.now() };
    const keys = Object.keys(map);
    if (keys.length > SESSION_MODEL_MAX) {
      keys.sort((a, b) => (map[a].t || 0) - (map[b].t || 0));
      const drop = keys.length - SESSION_MODEL_MAX;
      for (let i = 0; i < drop; i++) delete map[keys[i]];
    }
    localStorage.setItem(SESSION_MODEL_KEY, JSON.stringify(map));
  } catch { /* quota / private mode */ }
}
function getSessionModel(sessionId) {
  if (!sessionId) return null;
  try { return loadSessionModels()[sessionId]?.model || null; }
  catch { return null; }
}

// Resolve the model to use when resuming a saved session. Localstorage map
// is authoritative — it records exactly what the user picked + cli's
// `[1m]` 1M suffix that jsonl strips. Falls back to a jsonl reverse-scan
// for sessions never seen on this client (fresh install, switched browser).
//
// jsonl fallback rationale: cli writes `message.model` WITHOUT cc-server's
// `[1m]` suffix. So if a resumed session was started elsewhere with 1M and
// we have no localStorage record, we'd downgrade to 200k. Best-effort
// recovery: if the dropdown's current selection is the `[1m]` variant of
// the jsonl-recorded model, prefer that — usually means the user just
// switched conversations within the same project and intends to keep 1M.
async function readLastModelFromTranscript(sessionId) {
  const cached = getSessionModel(sessionId);
  if (cached) return cached;
  try {
    const entries = await client.call('project.transcript', { sessionId });
    if (!Array.isArray(entries)) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const r = entries[i]?.raw;
      if (r?.type === 'assistant' && typeof r.message?.model === 'string') {
        const jsonlModel = r.message.model;
        const oneMVariant = jsonlModel + '[1m]';
        const dropdownHasOneM = [...dom.modelSelect.options].some(o => o.value === oneMVariant);
        if (dropdownHasOneM && dom.modelSelect.value === oneMVariant) {
          return oneMVariant;
        }
        return jsonlModel;
      }
    }
  } catch { /* fresh session with no jsonl yet */ }
  return null;
}

// restore last picked model from storage
const savedModel = localStorage.getItem('cc-last-model');
if (savedModel && [...dom.modelSelect.options].some(o => o.value === savedModel)) {
  dom.modelSelect.value = savedModel;
}

// Re-attach on reconnect: when ws drops (background suspend, network swap,
// server restart) the server-side subscriber + lock are gone, so the client
// must re-run the attach flow. We watch for a transition into 'open' that
// follows a non-'open' state — that's a fresh socket — and replay attach for
// whichever instance was active before. sidebar refresh is debounced via
// refreshAll's own cache.
let lastConnStatus = null;
client.onStatus((s) => {
  dom.connDot.className = 'status-dot ' + s;
  dom.connText.textContent = s;
  dom.modelSelect.disabled = s !== 'open';
  dom.btnNew.disabled = s !== 'open';
  const wasDown = lastConnStatus !== null && lastConnStatus !== 'open' && lastConnStatus !== 'connecting';
  if (s === 'open' && wasDown) {
    sidebar.refreshAll(true).catch(() => {});
    if (chat.instance) {
      // Cheap reattach (lock + subscribe + diff-only transcript pull).
      // Avoids the view.clear + full re-render flicker that chat.attach
      // would cause on every ws reconnect.
      chat.reattach().catch((e) => {
        console.warn('reattach failed:', e?.message || e);
      });
    } else {
      refreshGlobalSystemInfo();
    }
  }
  lastConnStatus = s;
});

client.onNotification((method, params) => {
  if (method === 'session.lifecycle') sidebar.refreshAll(false);
  // a turn just finished: jsonl now has a firstUserPreview for the new
  // sessionId; force-refresh history cache so li can show preview
  if (method === 'stream.complete') sidebar.refreshAll(true);
  // server broadcast 'session.turn' busy/idle: sidebar 该会话条目 toggle
  // in-turn / in-turn-other class. busy 时比对 params.clientId === 自己 clientId
  // 决定颜色: 自己绿 (live), 别人 (其他设备 / 本地 cli) 黄 (被占用).
  // params.instanceId 可能是 null (jsonl-watcher 推断的外部 cli turn, 此时
  // 用 sessionId 索引 conv-item).
  if (method === 'session.turn') {
    const busy = params?.status === 'busy';
    const mine = busy && params?.clientId && params.clientId === client.clientId;
    sidebar.publishTurnState(params?.instanceId, busy, !!mine, params?.sessionId);
  }
});

// 本地终端跑 `claude` 起新会话时, cc-server 不会广播 session.lifecycle (那只
// 给自家 spawn 的 instance 用), 但 jsonl-watcher 会因为新 jsonl 文件出现广播
// transcript.changed. 检测到一个 sidebar cachedSessions 里没有的 sessionId 就
// 触发 refreshAll, 这样在 webui 上新会话能自动出现而不需要手动刷新.
// 已知 sessionId 的 transcript.changed 不在这里处理 (chat.js 内部有 diff 路径
// 负责更新当前会话的内容). 3s throttle 防止短时间多次写入触发多次 RPC.
let lastUnknownSidRefreshAt = 0;
client.onNotification((method, params) => {
  if (method !== 'transcript.changed') return;
  const sid = params?.sessionId;
  if (!sid) return;
  const known = (sidebar.cachedSessions || []).some((s) => s.sessionId === sid);
  if (known) return;
  const now = Date.now();
  if (now - lastUnknownSidRefreshAt < 3000) return;
  lastUnknownSidRefreshAt = now;
  sidebar.refreshAll(true);
});

// Model selector: changing it actually swaps the running instance.
// - no active instance: just remember the choice for next .create
// - active instance: spawn a new one with the new model + resume the current
//   sessionId so the conversation context follows, then kill the old one
//   and attach the new one
dom.modelSelect.addEventListener('change', async () => {
  const newModel = dom.modelSelect.value;
  localStorage.setItem('cc-last-model', newModel);
  if (!chat.instance) return;
  const oldInst = chat.instance;
  if (oldInst.model === newModel) return;
  // Refresh from session.list first — InstanceMeta carried in chat.instance
  // may have been built before the cli emitted system:init, so its sessionId
  // is still the placeholder (=== id). Passing that as --resume to claude
  // makes the new child exit 1 with "No conversation found with session ID",
  // which crash-restarts 3× before markDead. Pull the latest meta so we use
  // the real session_id when it's available.
  let resolvedOld = oldInst;
  try {
    const list = await client.call('session.list', { includeAll: true });
    const fresh = list.find((i) => i.id === oldInst.id);
    if (fresh) resolvedOld = fresh;
  } catch { /* keep oldInst */ }
  const isPlaceholder = resolvedOld.sessionId === resolvedOld.id;
  try {
    // detach + kill old first so the old child process releases its fds
    // before spawning the new one. avoids EBADF on heavy swap traffic
    // where zombies + new spawn race on a fd-tight system.
    await chat.detach();
    await client.call('session.kill', { instanceId: resolvedOld.id }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    const createParams = {
      cwd: resolvedOld.cwd,
      model: newModel,
    };
    if (!isPlaceholder) createParams.resumeFromSessionId = resolvedOld.sessionId;
    const newInst = await client.call('session.create', createParams);
    await sidebar.refreshAll(true);
    sidebar.setActive(newInst.id, newInst.sessionId);
    await chat.attach(newInst);
    if (isPlaceholder) {
      view.appendNotice('已切换模型为 ' + shortModel(newModel) + '（旧会话还没初始化，未恢复上下文）');
    } else {
      view.appendNotice('已切换模型为 ' + shortModel(newModel) + ' 上下文已 resume');
    }
  } catch (e) {
    view.appendError('切换模型失败: ' + (e.message || JSON.stringify(e)));
    dom.modelSelect.value = resolvedOld.model;
  }
});

function shortModel(m) {
  return m.replace('claude-', '').replace(/-202\d+/, '');
}

dom.btnNew.addEventListener('click', async () => {
  const cwd = prompt('工作目录 - 绝对路径', localStorage.getItem('cc-last-cwd') || '/tmp');
  if (!cwd) return;
  localStorage.setItem('cc-last-cwd', cwd);
  const model = dom.modelSelect.value;
  try {
    const inst = await client.call('session.create', { cwd, model });
    await sidebar.refreshAll(true);
    sidebar.setActive(inst.id, inst.sessionId);
    await chat.attach(inst);
  } catch (e) {
    view.appendError('创建失败: ' + (e.message || JSON.stringify(e)));
  }
});

dom.composerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  // turn 进行中时同一个按钮变成 "中断" 按钮 (chat.disableComposer('busy') 加了
  // is-interrupt class + 文字改成中断). 路由到 interrupt 而不是再发一次.
  if (chat.busy) chat.interrupt();
  else submit();
});
dom.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (chat.busy) chat.interrupt();
    else submit();
    return;
  }
  // Backspace at the very start of an empty selection deletes the last chip.
  // Skip while the IME is mid-composition so it doesn't eat composing input.
  if (e.key === 'Backspace'
      && dom.input.selectionStart === 0
      && dom.input.selectionEnd === 0
      && !slash.composing
      && !chips.isEmpty()) {
    e.preventDefault();
    chips.removeLast();
  }
});

// global cmd+j / ctrl+j → trigger new session button (matches the hint shown
// next to "新会话")
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'j' || e.key === 'J')) {
    e.preventDefault();
    if (!dom.btnNew.disabled) dom.btnNew.click();
  }
});

// Concierge mode: empty-state quick-ask spawns a sonnet 4.6 session at the
// user's home dir (so the cli can read ~/.claude/projects/... if asked) and
// the first message is preceded by a managed brief that gives the model
// situational awareness over the user's whole cc-server fleet.
const CONCIERGE_MODEL = 'claude-sonnet-4-6';
const CONCIERGE_CWD = '/Users/crosery';

// Track concierge instance + sessionIds across reloads so the sidebar can
// hide them. Bootstrap sessions feel ephemeral; treating them like first-
// class history clutters the recent list with "ask the concierge what I'm
// doing" nonsense.
const CONCIERGE_KEY = 'cc-concierge-ids';
function loadConciergeSet() {
  try {
    const raw = localStorage.getItem(CONCIERGE_KEY);
    if (!raw) return { ids: new Set(), sessions: new Set() };
    const j = JSON.parse(raw);
    return { ids: new Set(j.ids || []), sessions: new Set(j.sessions || []) };
  } catch { return { ids: new Set(), sessions: new Set() }; }
}
const conciergeSet = loadConciergeSet();
function persistConciergeSet() {
  try {
    localStorage.setItem(CONCIERGE_KEY, JSON.stringify({
      ids: [...conciergeSet.ids],
      sessions: [...conciergeSet.sessions],
    }));
  } catch { /* quota / private mode */ }
}
function registerConcierge(instanceId, sessionId) {
  if (instanceId) conciergeSet.ids.add(instanceId);
  if (sessionId) conciergeSet.sessions.add(sessionId);
  persistConciergeSet();
}
function isConcierge(instanceId, sessionId) {
  if (instanceId && conciergeSet.ids.has(instanceId)) return true;
  if (sessionId && conciergeSet.sessions.has(sessionId)) return true;
  return false;
}
// Looser variant for sidebar hiding — also catches sessions that were
// already running before conciergeSet existed. Picks up cwd === concierge
// home; user-visible filter so a few false positives are acceptable.
function isConciergeLoose(instanceId, sessionId, cwd) {
  if (isConcierge(instanceId, sessionId)) return true;
  if (cwd && cwd === CONCIERGE_CWD) return true;
  return false;
}

async function fetchConciergeBrief() {
  const safe = (p, fallback) => p.then(r => r ?? fallback).catch(() => fallback);
  const [projects, instances, recent] = await Promise.all([
    safe(client.call('project.list', {}), []),
    safe(client.call('session.list', { includeAll: false }), []),
    safe(client.call('project.sessions_all', { limit: 20 }), []),
  ]);

  // Cross-index sessions_all by sessionId so we can look up preview text
  // per active instance + render the recent flat list with the same rows.
  const previewBySessionId = new Map();
  for (const s of recent || []) {
    if (s.sessionId) previewBySessionId.set(s.sessionId, s);
  }

  const lines = [];
  lines.push(`# cc-server 当前快照`);
  lines.push('');
  lines.push(`**项目** (${projects.length})`);
  for (const p of projects.slice(0, 12)) {
    lines.push(`- \`${p.cwd}\` · ${p.sessionCount} 个会话`);
  }
  if (projects.length > 12) lines.push(`- … 还有 ${projects.length - 12} 个`);
  lines.push('');
  lines.push(`**活跃实例** (${instances.length}) — 完整 instance id 用于跳转链接`);
  if (instances.length === 0) {
    lines.push(`- 无`);
  } else {
    for (const i of instances) {
      const sess = previewBySessionId.get(i.sessionId);
      const prev = (sess?.firstUserPreview || '').slice(0, 80).replace(/\n/g, ' ');
      lines.push(`- id \`${i.id}\` · ${i.model} · cwd \`${i.cwd}\``);
      if (prev) lines.push(`  首句: ${prev}`);
    }
  }
  lines.push('');
  lines.push(`**最近会话** (含跨项目)`);
  for (const s of (recent || []).slice(0, 8)) {
    const prev = (s.firstUserPreview || '').slice(0, 80).replace(/\n/g, ' ');
    lines.push(`- sessionId \`${s.sessionId}\` · cwd \`${s.cwd}\``);
    if (prev) lines.push(`  ${prev}`);
  }
  return lines.join('\n');
}

const CONCIERGE_PERSONA = [
  '你是 cc-server 的会话管家 (concierge)。',
  '用户在和你聊它的所有 cc-server 会话 / 项目 / 任务。',
  '',
  '行为准则：',
  '1. 简短、直接、中文回答；',
  '2. 帮用户找项目 / 找历史会话 / 总结某个 cwd 上的对话；',
  '3. 用户问 "去哪个项目" / "继续上次那个" 时，列出候选 + 短摘要 + 让用户决策；',
  '4. 不要修改任何代码、不要写文件；只读和分析；',
  '5. 需要更深的内容（具体某次对话内容）时调 Read 工具读对应 jsonl: ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl；',
  '6. 不要重复下方快照原文，只在被问到时引用。',
  '',
  '快速跳转：',
  '当推荐用户打开某活跃实例或某历史会话时，必须给出可点击链接，用 markdown 格式：',
  '  - 活跃实例：`[打开](cc-jump:<完整 instance id>)`',
  '  - 历史会话：`[打开](cc-jump-session:<完整 sessionId>)`',
  '  - 在某 cwd 下新建实例：`[新建](cc-create:<完整 cwd 绝对路径>)`',
  '链接里的 id / cwd 直接从下面快照中复制，不要缩短不要拼接其他字符。新建实例使用用户当前选中的 model，不要在链接里附加 model 参数。',
  '当用户表达"在 X 路径下开个新会话 / 新实例 / 新窗口"或快照里没有合适的现成会话时，主动给出 cc-create 链接；不要催用户自己去 sidebar 操作。',
].join('\n');

// Sidebar 机器人按钮：每次点都开一个全新的管家实例。
//
// 实现：detach 当前 chat + 清 cc-last-attached + 渲染 empty 提示。chat.instance
// 由此变 null。用户下条消息进 submit() 时：
//   isConciergeBoot = !chat.instance = true
//   → 拼 CONCIERGE_PERSONA + fetchConciergeBrief() 进 cc-concierge wrap
//   → quickStartIfNeeded() 创建新 sonnet-4-6 实例
//   → 完整管家形态，能产 cc-jump / cc-jump-session / cc-create 链接
//
// 不去 attach conciergeSet 里现有的 active instance：那条路径只是普通 attach，
// 不会重新注入 persona，model 看不到当前快照，跳转 / 新建实例的能力随之丢失。
// 用户偏好"每次点都是新的"——每次都重走 boot 流程是最直接的实现。
async function openConcierge() {
  try {
    await chat.detach();
    clearLastAttach();
    view.showEmpty('问问管家：你的 cc-server 上现在都有哪些项目和会话');
  } catch (e) {
    view.appendError('打开管家失败: ' + (e.message || e));
  }
}

async function quickStartIfNeeded() {
  if (chat.instance) return true;
  try {
    const inst = await client.call('session.create', {
      cwd: CONCIERGE_CWD,
      model: CONCIERGE_MODEL,
    });
    registerConcierge(inst.id, inst.sessionId);
    await sidebar.refreshAll(true);
    sidebar.setActive(inst.id, inst.sessionId);
    await chat.attach(inst);
    // sessionId on the InstanceMeta returned by create is a placeholder
    // until cli emits system:init. After attach, chat.js refreshes it from
    // session.list — register that real id too so the eventual jsonl
    // entry is also hidden from the sidebar.
    if (chat.instance?.sessionId && chat.instance.sessionId !== inst.sessionId) {
      registerConcierge(chat.instance.id, chat.instance.sessionId);
    }
    return true;
  } catch (e) {
    view.appendError('快速建会话失败: ' + (e.message || JSON.stringify(e)));
    return false;
  }
}

async function submit() {
  const text = dom.input.value.trim();
  const cmdText = chips.cmdText();
  let combinedText = cmdText ? (text ? cmdText + ' ' + text : cmdText) : text;
  const hasImages = chips.hasImages();
  if (!combinedText && !hasImages) return;

  // Concierge bootstrap: if we're about to lazily create the first session,
  // prefix this turn with the persona + a snapshot brief so the model can
  // act as the cc-server manager. Only on the very first message — afterward
  // the same instance carries the context implicitly.
  const isConciergeBoot = !chat.instance;
  if (isConciergeBoot) {
    try {
      const brief = await fetchConciergeBrief();
      const ctx = `${CONCIERGE_PERSONA}\n\n---\n\n${brief}`;
      const userQ = combinedText || '请用一句话介绍你能做什么，然后问我需要帮什么';
      // <cc-concierge> wraps the persona+brief so the cli sees the full
      // bootstrap context but webui (live + replay) strips it back out
      // before rendering — see stripConciergeContext in messages.js and
      // the matching strip in transcript-parser.ts on the server side.
      combinedText = `<cc-concierge>\n${ctx}\n</cc-concierge>\n\n${userQ}`;
    } catch (e) {
      console.warn('concierge brief failed:', e);
    }
  }

  let content;
  if (hasImages) {
    content = [];
    if (combinedText) content.push({ type: 'text', text: combinedText });
    content.push(...chips.imageBlocks());
  } else {
    content = combinedText;
  }
  dom.input.value = '';
  chips.clear();
  if (!chat.instance) {
    const ok = await quickStartIfNeeded();
    if (!ok) return;
  }
  chat.sendMessage(content);
}

function injectSettingsButton() {
  // Settings entry lives in chat-head's right-end gear (#btn-settings-gear),
  // wired below. This function is now a noop kept to avoid touching boot();
  // delete on the next webui pass if nothing else calls it.
}
document.getElementById('btn-settings-gear')?.addEventListener('click', openSettings);

// Concierge history modal — only shows sessions registered as concierge
// (hidden from the main sidebar). Lets the user browse past chats with
// the manager without polluting "最近会话".
async function openConciergeHistory() {
  const modal = document.getElementById('concierge-history-modal');
  const list = document.getElementById('concierge-history-list');
  if (!modal || !list) return;
  modal.hidden = false;
  list.innerHTML = '<div class="concierge-history-empty">加载中…</div>';
  try {
    const all = await client.call('project.sessions_all', { limit: 200 });
    // Primary identity: explicitly registered concierge sessionIds.
    // Fallback for legacy sessions (created before localStorage tracking
    // landed): match on cwd. False-positive risk for genuine /Users/crosery
    // home sessions, but the user can ignore those rows.
    const own = (all || []).filter(s => {
      if (!s.sessionId) return false;
      if (conciergeSet.sessions.has(s.sessionId)) return true;
      return s.cwd === CONCIERGE_CWD;
    });
    if (own.length === 0) {
      list.innerHTML = '<div class="concierge-history-empty">暂无管家会话</div>';
      return;
    }
    own.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    list.innerHTML = '';
    for (const s of own) {
      const item = document.createElement('div');
      item.className = 'concierge-history-item';
      const when = document.createElement('div');
      when.className = 'concierge-history-when';
      const ts = s.mtime ? new Date(s.mtime).toLocaleString('zh-CN') : '?';
      when.textContent = `${ts} · ${s.messageCount || 0} 条`;
      const prev = document.createElement('div');
      prev.className = 'concierge-history-preview';
      prev.textContent = (s.firstUserPreview || '(无内容)').slice(0, 80);
      item.appendChild(when);
      item.appendChild(prev);
      item.addEventListener('click', async () => {
        modal.hidden = true;
        await jumpToSession(s.sessionId);
      });
      list.appendChild(item);
    }
  } catch (e) {
    list.innerHTML = `<div class="concierge-history-empty">加载失败: ${e.message || e}</div>`;
  }
}
document.getElementById('btn-concierge-open')?.addEventListener('click', openConcierge);
document.getElementById('btn-concierge-history')?.addEventListener('click', openConciergeHistory);
document.getElementById('btn-concierge-history-close')?.addEventListener('click', () => {
  const m = document.getElementById('concierge-history-modal');
  if (m) m.hidden = true;
});
document.getElementById('concierge-history-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'concierge-history-modal') {
    e.target.hidden = true;
  }
});

// Tailscale default — keep in sync with android/data/ServerUrlStore.kt
const TAILSCALE_DEFAULT_HOST = '100.103.251.118';
const TAILSCALE_DEFAULT_PORT = '7777';

function openSettings() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return;
  modal.hidden = false;
  const theme = document.documentElement.getAttribute('data-theme');
  document.querySelectorAll('input[name=theme]').forEach(r => {
    r.checked = (r.value === theme);
  });
  const detailMode = localStorage.getItem('cc-detail-default') === 'expanded' ? 'expanded' : 'collapsed';
  document.querySelectorAll('input[name=detail-default]').forEach(r => {
    r.checked = (r.value === detailMode);
  });
  const serverRow = document.getElementById('settings-server-row');
  const hasBridge = typeof window.AndroidBridge?.saveAndReload === 'function'
    || typeof window.AndroidBridge?.openSettings === 'function';
  if (serverRow) serverRow.hidden = !hasBridge;
  // Pre-fill with current host:port so the user edits in place.
  const [curHost, curPort] = (location.host || '').split(':');
  const hostInput = document.getElementById('settings-server-host');
  const portInput = document.getElementById('settings-server-port');
  if (hostInput) hostInput.value = curHost || TAILSCALE_DEFAULT_HOST;
  if (portInput) portInput.value = curPort || TAILSCALE_DEFAULT_PORT;
  const cur = document.getElementById('settings-server-current');
  if (cur) cur.textContent = '当前: ' + location.host;
}

function closeSettings() {
  const modal = document.getElementById('settings-modal');
  if (modal) modal.hidden = true;
}

document.getElementById('btn-settings-close')?.addEventListener('click', closeSettings);
document.getElementById('settings-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'settings-modal') closeSettings();
});
document.querySelectorAll('input[name=theme]').forEach(r => {
  r.addEventListener('change', () => { if (r.checked) applyTheme(r.value); });
});
document.querySelectorAll('input[name=detail-default]').forEach(r => {
  r.addEventListener('change', () => {
    if (!r.checked) return;
    const v = r.value === 'expanded' ? 'expanded' : 'collapsed';
    localStorage.setItem('cc-detail-default', v);
    view.applyDetailDefaultToAll();
  });
});
function settingsServerSave() {
  const host = document.getElementById('settings-server-host')?.value.trim();
  const port = document.getElementById('settings-server-port')?.value.trim();
  if (!host || !port) {
    view.appendError('host 和端口都要填');
    return;
  }
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) {
    view.appendError('端口要是 1-65535 的整数');
    return;
  }
  const url = `http://${host}:${port}`;
  if (typeof window.AndroidBridge?.saveAndReload === 'function') {
    closeSettings();
    window.AndroidBridge.saveAndReload(url);
  } else if (typeof window.AndroidBridge?.openSettings === 'function') {
    // Older APK without saveAndReload: fall back to opening native settings.
    closeSettings();
    window.AndroidBridge.openSettings();
  } else {
    view.appendError('当前环境不支持切换服务器（仅 Android 客户端可用）');
  }
}
document.getElementById('btn-settings-server-save')?.addEventListener('click', settingsServerSave);
document.getElementById('btn-settings-server-default')?.addEventListener('click', () => {
  const hostInput = document.getElementById('settings-server-host');
  const portInput = document.getElementById('settings-server-port');
  if (hostInput) hostInput.value = TAILSCALE_DEFAULT_HOST;
  if (portInput) portInput.value = TAILSCALE_DEFAULT_PORT;
});

// Open a temporary ws and run two RPCs: system.ping (handshake check) +
// system.status (server identity check, returns uptime+pid+db). Surfacing
// both gives the user a visible "yes the right cc-server is reachable"
// signal beyond bare ping.
async function settingsServerTest() {
  const host = document.getElementById('settings-server-host')?.value.trim();
  const port = document.getElementById('settings-server-port')?.value.trim();
  const result = document.getElementById('settings-server-test-result');
  if (!result) return;
  result.className = 'settings-test-result';
  if (!host || !port) {
    result.classList.add('fail');
    result.textContent = '先填 host 和端口';
    return;
  }
  result.classList.add('busy');
  result.textContent = '测试中…';

  const url = `ws://${host}:${port}/?clientId=test-${Date.now()}`;
  let ws;
  try { ws = new WebSocket(url); }
  catch (e) {
    result.classList.remove('busy');
    result.classList.add('fail');
    result.textContent = `连不上：URL 非法 (${e.message || e})`;
    return;
  }
  const t0 = performance.now();

  const outcome = await new Promise((resolve) => {
    const pending = new Map();
    let nextId = 1;
    const callRpc = (method, params) => new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
    const finish = (data) => { try { ws.close(); } catch {} resolve(data); };
    const timer = setTimeout(() => finish({ ok: false, reason: '4s 超时' }), 4000);
    ws.onopen = async () => {
      try {
        const ping = await callRpc('system.ping', {});
        if (!ping?.ok || ping?.data !== 'pong') {
          clearTimeout(timer);
          finish({ ok: false, reason: 'ping 没回 pong' });
          return;
        }
        const status = await callRpc('system.status', {});
        clearTimeout(timer);
        if (!status?.ok) {
          finish({ ok: false, reason: 'system.status 失败' });
          return;
        }
        finish({ ok: true, status: status.data, rttMs: Math.round(performance.now() - t0) });
      } catch (e) {
        clearTimeout(timer);
        finish({ ok: false, reason: e?.message || String(e) });
      }
    };
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.id != null && pending.has(msg.id)) {
          const res = pending.get(msg.id);
          pending.delete(msg.id);
          res(msg.result);
        }
      } catch { /* ignore */ }
    };
    ws.onerror = () => { clearTimeout(timer); finish({ ok: false, reason: 'ws 错误 (端口未开 / 防火墙 / 主机不可达)' }); };
  });

  result.classList.remove('busy');
  if (outcome.ok) {
    result.classList.add('ok');
    const s = outcome.status;
    const upMin = s?.uptime != null ? Math.round(s.uptime / 60) : null;
    const lines = [
      `连接成功  ·  ${outcome.rttMs} ms 往返`,
      `pid ${s?.pid ?? '?'}` + (upMin != null ? `  ·  uptime ${upMin} min` : ''),
      s?.db ? `db ${s.db}` : null,
    ].filter(Boolean);
    result.innerHTML = lines.map(l => `<div>${l}</div>`).join('');
  } else {
    result.classList.add('fail');
    result.innerHTML = `<div>连接失败</div><div>${outcome.reason}</div>`;
  }
}
document.getElementById('btn-settings-server-test')?.addEventListener('click', settingsServerTest);

// Concierge cross-session links: AI emits markdown like
//   [打开](cc-jump:<instanceId>)        → attach the live instance
//   [打开](cc-jump-session:<sessionId>) → resume the historical session
//   [新建](cc-create:<cwd>)             → spawn a new instance at that cwd
// The web client handles these href schemes itself instead of letting the
// browser navigate.
async function jumpToInstance(target) {
  try {
    // includeAll so we can detect a tombstoned id and recover via sessionId,
    // instead of attaching a dead row and surfacing 'instance not running'
    // on the next send. The concierge snapshot freezes ids at brief time;
    // by the time the user clicks the link 5 minutes later that instance
    // may have been reaped. Fall through to jumpToSession on the dead path.
    const list = await client.call('session.list', { includeAll: true });
    const inst = list.find(i => i.id === target)
      || list.find(i => i.id.startsWith(target));
    if (!inst) {
      view.appendError(`找不到实例 ${target}`);
      return;
    }
    if (inst.status !== 'active') {
      if (inst.sessionId) {
        await jumpToSession(inst.sessionId);
        return;
      }
      view.appendError(`实例 ${target} 已退出且无 sessionId 可恢复`);
      return;
    }
    sidebar.setActive(inst.id, inst.sessionId);
    await chat.attach(inst);
  } catch (e) {
    view.appendError('跳转失败: ' + (e.message || e));
  }
}

async function jumpToSession(sessionId) {
  // session.list might not have an instance for this sessionId (it's a
  // historical session, not currently active). Use create+resume to get a
  // fresh instance pointing at the same jsonl.
  try {
    const list = await client.call('session.list', { includeAll: true });
    const live = list.find(i => i.sessionId === sessionId);
    if (live) {
      sidebar.setActive(live.id, live.sessionId);
      await chat.attach(live);
      return;
    }
    // Need cwd to spawn — read it from project.sessions_all.
    const all = await client.call('project.sessions_all', { limit: 200 });
    const meta = (all || []).find(s => s.sessionId === sessionId);
    if (!meta) {
      view.appendError(`找不到会话 ${sessionId}`);
      return;
    }
    // 同 onSelectConversation: 用 sessionId 当 cache hint, attach 立即 render 历史
    const transcriptPrefetch = client
      .call('project.transcript_structured', { sessionId })
      .then((messages) => {
        if (messages?.length > 0) {
          chat.transcriptCache.set(sessionId, messages);
          if (!chat.instance) view.renderTranscript(messages);
        }
        return messages;
      })
      .catch(() => null);
    const inst = await client.call('session.create', {
      cwd: meta.cwd,
      model: dom.modelSelect.value,
      resumeFromSessionId: sessionId,
    });
    await transcriptPrefetch;
    await sidebar.refreshAll(true);
    sidebar.setActive(inst.id, inst.sessionId);
    await chat.attach(inst, sessionId);
  } catch (e) {
    view.appendError('跳转失败: ' + (e.message || e));
  }
}

async function createAtCwd(rawCwd) {
  // The href value is whatever the AI wrote after `cc-create:`. Markdown
  // renderers URL-encode raw paths (spaces → %20, etc.) so decode before
  // handing to session.create. Trim trailing slashes and obvious wrapping
  // chars defensively — the model occasionally pastes a path inside ``.
  let cwd = rawCwd || '';
  try { cwd = decodeURIComponent(cwd); } catch { /* not URI-encoded */ }
  cwd = cwd.trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/\/+$/, '') || '/';
  if (!cwd.startsWith('/')) {
    view.appendError(`新建失败：cwd 必须是绝对路径 (${cwd})`);
    return;
  }
  try {
    const inst = await client.call('session.create', {
      cwd,
      model: dom.modelSelect.value,
    });
    await sidebar.refreshAll(true);
    sidebar.setActive(inst.id, inst.sessionId);
    await chat.attach(inst);
  } catch (e) {
    view.appendError('新建实例失败: ' + (e.message || e));
  }
}

document.getElementById('messages')?.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a) return;
  const href = a.getAttribute('href') || '';
  if (href.startsWith('cc-jump-session:')) {
    e.preventDefault();
    jumpToSession(href.slice('cc-jump-session:'.length));
  } else if (href.startsWith('cc-jump:')) {
    e.preventDefault();
    jumpToInstance(href.slice('cc-jump:'.length));
  } else if (href.startsWith('cc-create:')) {
    e.preventDefault();
    createAtCwd(href.slice('cc-create:'.length));
  }
});

// chip manager — picker / slash-popover insert {type:'cmd', name} chips,
// paste / file input insert {type:'image', dataUrl, mediaType} chips. submit()
// concats cmd chips into "/n1 /n2 <user text>" then wraps everything plus
// image chips into the Anthropic content-block array (or plain string when
// no images). Backspace at textarea-start deletes the last chip.
class ChipManager {
  constructor(container) {
    this.container = container;
    this.list = [];
  }
  add(name) {
    if (!name) return;
    if (this.list.some(c => c.type === 'cmd' && c.name === name)) return;
    this.list.push({ type: 'cmd', name });
    this.render();
  }
  addImage({ dataUrl, mediaType }) {
    if (!dataUrl || !mediaType) return;
    this.list.push({ type: 'image', dataUrl, mediaType });
    this.render();
  }
  removeAt(idx) {
    this.list.splice(idx, 1);
    this.render();
  }
  removeLast() {
    if (this.list.length) { this.list.pop(); this.render(); }
  }
  clear() {
    if (!this.list.length) return;
    this.list = [];
    this.render();
  }
  cmdText() {
    return this.list.filter(c => c.type === 'cmd').map(c => '/' + c.name).join(' ');
  }
  hasImages() {
    return this.list.some(c => c.type === 'image');
  }
  imageBlocks() {
    return this.list
      .filter(c => c.type === 'image')
      .map(c => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: c.mediaType,
          data: c.dataUrl.split(',', 2)[1] || '',
        },
      }));
  }
  isEmpty() { return this.list.length === 0; }
  render() {
    this.container.innerHTML = '';
    this.container.hidden = this.list.length === 0;
    this.list.forEach((c, i) => {
      const chip = document.createElement('span');
      chip.className = 'chip chip-' + c.type;
      if (c.type === 'cmd') {
        const n = document.createElement('span');
        n.className = 'chip-name';
        n.textContent = '/' + c.name;
        chip.appendChild(n);
      } else {
        const img = document.createElement('img');
        img.className = 'chip-thumb';
        img.src = c.dataUrl;
        img.alt = '';
        chip.appendChild(img);
      }
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'chip-x';
      x.setAttribute('aria-label', '删除');
      x.textContent = '×';
      x.addEventListener('click', () => this.removeAt(i));
      chip.appendChild(x);
      this.container.appendChild(chip);
    });
  }
}
const chips = new ChipManager(document.getElementById('chips'));

// 5MB hard cap per image. Bigger files get rejected with a notice rather
// than silently failing once the JSON-RPC frame blows up.
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_OK_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

async function readImageAsDataUrl(file) {
  if (!IMAGE_OK_TYPES.has(file.type)) {
    view.appendError(`不支持的图片类型: ${file.type || '未知'}`);
    return null;
  }
  if (file.size > IMAGE_MAX_BYTES) {
    view.appendError(`图片过大 ${(file.size / 1024 / 1024).toFixed(1)} MB（上限 5 MB）`);
    return null;
  }
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function ingestImageFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    const dataUrl = await readImageAsDataUrl(file);
    if (dataUrl) chips.addImage({ dataUrl, mediaType: file.type });
  }
}

// + 图片 button → file input. Mobile + desktop: same path.
{
  const fileInput = document.getElementById('image-input');
  const btnImage = document.getElementById('btn-image');
  btnImage?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    if (fileInput.files) ingestImageFiles(fileInput.files);
    fileInput.value = '';
  });
}

// Desktop paste: textarea catches Ctrl+V image blobs.
dom.input.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const it of items) {
    if (it.kind === 'file') {
      const f = it.getAsFile();
      if (f && f.type.startsWith('image/')) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    ingestImageFiles(files);
  }
});

// slash + skill popover wired to the textarea
const slash = new SlashPopover({
  input: dom.input,
  anchor: dom.input,
  getSystemInfo: () => chat.systemInfo,
  onPick: (name) => chips.add(name),
});

// 命令 / 技能 buttons in the composer bar. each one opens a dropdown above
// the bar listing the available items; click an item adds a chip into the
// composer's chip strip rather than mutating the textarea. global fallback
// (`globalSystemInfo`) lets the picker show items even when no session is
// attached — the user can stage a chip before picking a session.
let globalSystemInfo = null;
const cmdPicker = new Picker({
  button: dom.cmdPickerBtn,
  input: dom.input,
  label: '命令',
  category: 'cmd',
  getItems: () => (chat.systemInfo?.commands ?? globalSystemInfo?.commands ?? null),
  onPick: (name) => chips.add(name),
});
const skillPicker = new Picker({
  button: dom.skillPickerBtn,
  input: dom.input,
  label: '技能',
  category: 'skill',
  getItems: () => (chat.systemInfo?.skills ?? globalSystemInfo?.skills ?? null),
  onPick: (name) => chips.add(name),
});

// always enable the buttons — the dropdown decides what to show based on
// data availability. attached session takes priority; otherwise the global
// last-seen init from cc-server fills in.
cmdPicker.setEnabled(true);
skillPicker.setEnabled(true);
chat.onSystemInfo = () => {};

// Persist the last-attached instance so a reload (Android WebView killed
// while the app was backgrounded; manual browser refresh; cc-server restart
// within the auto-resume window) lands the user back on the same conversation
// instead of the empty 'pick a session' state. Concierge instances are
// excluded — those are bootstrap chats, not durable workspaces, and silently
// re-entering one on every reload would feel wrong.
const LAST_ATTACH_KEY = 'cc-last-attached';
function persistLastAttach(instance) {
  if (!instance) return;
  // Always record sessionId -> model so切换/恢复用准确的 model（含 [1m]），
  // 即便是 concierge 实例也记录（切回管家也走 resume 路径，准确比挑剔重要）。
  recordSessionModel(instance.sessionId, instance.model);
  if (isConcierge(instance.id, instance.sessionId)) return;
  try {
    localStorage.setItem(LAST_ATTACH_KEY, JSON.stringify({
      instanceId: instance.id,
      sessionId: instance.sessionId,
      cwd: instance.cwd,
    }));
  } catch { /* quota / private mode */ }
}
function clearLastAttach() {
  try { localStorage.removeItem(LAST_ATTACH_KEY); } catch {}
}
function loadLastAttach() {
  try {
    const raw = localStorage.getItem(LAST_ATTACH_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

chat.onAttach = (instance) => persistLastAttach(instance);

// session.lifecycle 'dead' for the persisted instance: drop it so the next
// reload doesn't try to attach to a tombstone. session.list won't return it
// either, but we'd still hit the sessionId resume path otherwise.
client.onNotification((method, params) => {
  if (method !== 'session.lifecycle') return;
  if (params?.status !== 'dead') return;
  const last = loadLastAttach();
  if (last && last.instanceId === params.instanceId) clearLastAttach();
});

async function restoreLastAttach() {
  const last = loadLastAttach();
  if (!last) return false;
  try {
    // Active-only on purpose: includeAll would surface tombstoned dead rows
    // (cc-server keeps them in db indefinitely), and the first find by
    // last.instanceId would happily match a dead row whose id == the persisted
    // one — we'd then attach to a tombstone and the next session.send raises
    // 'instance not running'. With active-only, the id branch fails and the
    // sessionId branch picks up the auto-resumed live instance (same
    // sessionId, new id) created by bootstrap on cc-server restart.
    const list = await client.call('session.list', {});
    const live = list.find((i) => i.id === last.instanceId)
              || (last.sessionId && list.find((i) => i.sessionId === last.sessionId));
    if (live) {
      sidebar.setActive(live.id, live.sessionId);
      await chat.attach(live);
      return true;
    }
    // No live instance, but the on-disk session still exists: spin up a
    // fresh instance with --resume so the conversation continues.
    if (last.sessionId && last.cwd) {
      const all = await client.call('project.sessions_all', { limit: 200 }).catch(() => []);
      const meta = (all || []).find((s) => s.sessionId === last.sessionId);
      if (!meta) {
        clearLastAttach();
        return false;
      }
      const inst = await client.call('session.create', {
        cwd: last.cwd,
        model: dom.modelSelect.value,
        resumeFromSessionId: last.sessionId,
      });
      await sidebar.refreshAll(true);
      sidebar.setActive(inst.id, inst.sessionId);
      await chat.attach(inst);
      return true;
    }
  } catch (e) {
    console.warn('restoreLastAttach failed:', e?.message || e);
  }
  return false;
}

async function refreshGlobalSystemInfo() {
  try {
    const info = await client.call('session.system_info', {});
    if (info) {
      globalSystemInfo = { commands: info.commands || [], skills: info.skills || [] };
    }
  } catch { /* no instance ever ran — picker stays empty */ }
}

async function boot() {
  injectSettingsButton();
  // Leave the message area blank during boot. showEmpty was here to give
  // first-launch users a hint, but on a reload-with-saved-attach path it
  // flashes 'pick a session' for half a second before restore takes over.
  // Decide what to render after we know whether restore succeeded.
  const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/`;
  try {
    await client.connect(wsUrl);
    await sidebar.refreshAll(true);
    // populate the picker fallback so the buttons work before any attach
    refreshGlobalSystemInfo();
    const restored = await restoreLastAttach();
    if (!restored) view.showEmpty('选择会话或新建实例开始对话');
  } catch (e) {
    view.appendError('connect failed: ' + (e.message || e));
  }
}
boot();
