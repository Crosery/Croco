import { CcClient } from './client.js';
import { Sidebar } from './sidebar.js';
import { MessageView } from './messages.js';
import { ChatSession } from './chat.js';
import { SlashPopover } from './slash-popover.js';

const $ = (id) => document.getElementById(id);

// theme: dark | light, persisted in localStorage. default = dark.
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('cc-theme', t);
  const btn = document.getElementById('btn-theme');
  if (btn) btn.textContent = t === 'dark' ? 'light' : 'dark';
}
function initTheme() {
  const saved = localStorage.getItem('cc-theme');
  applyTheme(saved === 'light' ? 'light' : 'dark');
}
function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}
initTheme();

const dom = {
  connDot: $('conn-dot'),
  connText: $('conn-text'),
  instanceList: $('instance-list'),
  historyList: $('history-list'),
  btnNew: $('btn-new'),
  chatTitle: $('chat-title'),
  chatMeta: $('chat-meta'),
  chatCtx: $('chat-ctx'),
  messages: $('messages'),
  input: $('input'),
  send: $('btn-send'),
  modelSelect: $('model-select'),
  composerForm: $('composer'),
};

const client = new CcClient();
const view = new MessageView(dom.messages);
const chat = new ChatSession({
  client,
  view,
  composer: { input: dom.input, send: dom.send, modelSelect: dom.modelSelect },
  headTitle: dom.chatTitle,
  headMeta: dom.chatMeta,
  headCtx: dom.chatCtx,
});
const sidebar = new Sidebar({
  client,
  instanceListEl: dom.instanceList,
  historyListEl: dom.historyList,
  onSelectInstance: async (inst) => {
    sidebar.setActive(inst.id);
    await chat.attach(inst);
  },
  onSelectHistory: async (s) => {
    await chat.detach();
    sidebar.setActive(null);
    dom.chatTitle.textContent = s.firstUserPreview || s.sessionId;
    dom.chatMeta.textContent = (s.cwd || '') + ' · ' + s.sessionId.slice(0, 8);
    view.clear();
    view.showEmpty('加载历史中...');
    try {
      const messages = await client.call('project.transcript_structured', { sessionId: s.sessionId });
      view.renderTranscript(messages);
      addResumeBar(s);
    } catch (e) {
      view.appendError('加载失败: ' + (e.message || JSON.stringify(e)));
    }
  },
});

// restore last picked model from storage
const savedModel = localStorage.getItem('cc-last-model');
if (savedModel && [...dom.modelSelect.options].some(o => o.value === savedModel)) {
  dom.modelSelect.value = savedModel;
}

client.onStatus((s) => {
  dom.connDot.className = 'status-dot ' + s;
  dom.connText.textContent = s;
  dom.modelSelect.disabled = s !== 'open';
  dom.btnNew.disabled = s !== 'open';
});

client.onNotification((method) => {
  if (method === 'session.lifecycle') sidebar.refreshInstances();
  // a turn just finished: jsonl now has a firstUserPreview for the new
  // sessionId; force-refresh history cache so the instance li can show
  // the conversation preview instead of the id fallback
  if (method === 'stream.complete') {
    sidebar.refreshHistory(true).then(() => sidebar.refreshInstances());
  }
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
  try {
    // detach + kill old first so the old child process releases its fds
    // before spawning the new one. avoids EBADF on heavy swap traffic
    // where zombies + new spawn race on a fd-tight system.
    await chat.detach();
    await client.call('session.kill', { instanceId: oldInst.id }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    const newInst = await client.call('session.create', {
      cwd: oldInst.cwd,
      model: newModel,
      resumeFromSessionId: oldInst.sessionId,
    });
    await sidebar.refreshInstances();
    sidebar.setActive(newInst.id);
    await chat.attach(newInst);
    view.appendNotice('已切换模型为 ' + shortModel(newModel) + ' 上下文已 resume');
  } catch (e) {
    view.appendError('切换模型失败: ' + (e.message || JSON.stringify(e)));
    dom.modelSelect.value = oldInst.model;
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
    await sidebar.refreshInstances();
    sidebar.setActive(inst.id);
    await chat.attach(inst);
  } catch (e) {
    view.appendError('创建失败: ' + (e.message || JSON.stringify(e)));
  }
});

dom.composerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submit();
});
dom.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submit();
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

function submit() {
  const text = dom.input.value.trim();
  if (!text) return;
  dom.input.value = '';
  chat.sendMessage(text);
}

function addResumeBar(historySession) {
  const bar = document.createElement('div');
  bar.className = 'resume-bar';
  const info = document.createElement('span');
  info.textContent = '只读历史 · ';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-resume';
  btn.textContent = '基于此会话继续';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '创建中...';
    const cwd = historySession.cwd || prompt('cwd - 绝对路径', '/tmp');
    if (!cwd) { btn.disabled = false; btn.textContent = '基于此会话继续'; return; }
    try {
      const inst = await client.call('session.create', {
        cwd,
        model: dom.modelSelect.value,
        resumeFromSessionId: historySession.sessionId,
      });
      await sidebar.refreshInstances();
      sidebar.setActive(inst.id);
      await chat.attach(inst);
    } catch (e) {
      view.appendError('resume failed: ' + (e.message || JSON.stringify(e)));
      btn.disabled = false;
      btn.textContent = '基于此会话继续';
    }
  });
  bar.appendChild(info);
  bar.appendChild(btn);
  view.root.appendChild(bar);
  view.scrollBottom();
}

function injectThemeToggle() {
  const foot = document.querySelector('.sidebar-foot');
  if (!foot || document.getElementById('btn-theme')) return;
  const btn = document.createElement('button');
  btn.id = 'btn-theme';
  btn.type = 'button';
  btn.className = 'btn-theme';
  btn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  btn.title = '切换主题';
  btn.addEventListener('click', toggleTheme);
  // place before console-link so margin-left:auto on console-link still pushes it right
  const link = foot.querySelector('.console-link');
  if (link) foot.insertBefore(btn, link);
  else foot.appendChild(btn);
}

// slash + skill popover wired to the textarea
const slash = new SlashPopover({
  input: dom.input,
  anchor: dom.input,
  getSystemInfo: () => chat.systemInfo,
});

async function boot() {
  injectThemeToggle();
  view.showEmpty('选择会话或新建实例开始对话');
  const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/`;
  try {
    await client.connect(wsUrl);
    await Promise.all([sidebar.refreshInstances(), sidebar.refreshHistory(true)]);
  } catch (e) {
    view.appendError('connect failed: ' + (e.message || e));
  }
}
boot();
