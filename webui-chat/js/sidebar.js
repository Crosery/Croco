const PARTIAL_LIMIT = 5; // sessions shown when a group is in 'partial' state

function lastSeg(path) {
  if (!path) return '?';
  const cleaned = path.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned || '?';
}

// Compact label: keep last two segments so /tmp and /private/tmp don't
// collapse, but long paths like /Users/crosery/work_file/AI-Crosery don't
// take an entire sidebar row. Full path is still in hover title.
function displayPath(path) {
  if (!path) return '?';
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  if (parts.length === 1) return '/' + parts[0];
  return parts.slice(-2).join('/');
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  const d = Math.floor(h / 24);
  return d + 'd';
}

export class Sidebar {
  constructor({ client, instanceListEl, historyListEl, onSelectInstance, onSelectHistory }) {
    this.client = client;
    this.instanceListEl = instanceListEl;
    this.historyListEl = historyListEl;
    this.onSelectInstance = onSelectInstance;
    this.onSelectHistory = onSelectHistory;
    this.activeId = null;
    // group cwd -> 'collapsed' | 'partial' | 'full'. default = collapsed
    // (only header shown). partial = 5 latest. full = all items.
    this.groupState = new Map();
    // cache of sessions_all so toggling a group doesn't trigger an RPC
    this.cachedSessions = null;
  }

  setActive(id) {
    this.activeId = id;
    for (const li of this.instanceListEl.querySelectorAll('li')) {
      li.classList.toggle('active', li.dataset.id === id);
    }
  }

  // look up the firstUserPreview for an instance's sessionId from the
  // history cache. returns null for brand-new instances that haven't yet
  // produced a jsonl entry visible to project.sessions_all.
  previewFor(sessionId) {
    if (!this.cachedSessions || !sessionId) return null;
    const hit = this.cachedSessions.find((s) => s.sessionId === sessionId);
    return hit?.firstUserPreview || null;
  }

  async refreshInstances() {
    const list = await this.client.call('session.list', {});
    this.instanceListEl.innerHTML = '';
    if (!list || list.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '无活跃对话';
      this.instanceListEl.appendChild(li);
      return;
    }
    // group instances by cwd just like history; instance groups always
    // expanded (no chevron) since the count is small
    const groups = new Map();
    for (const inst of list) {
      const key = inst.cwd || '?';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(inst);
    }
    const sortedGroups = [...groups.entries()]
      .map(([cwd, items]) => ({
        cwd,
        items: items.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0)),
        newest: items[0]?.lastActiveAt || 0,
      }))
      .sort((a, b) => b.newest - a.newest);

    const frag = document.createDocumentFragment();
    for (const g of sortedGroups) {
      const header = document.createElement('li');
      header.className = 'group-header inst-group';
      const path = document.createElement('span');
      path.className = 'group-path';
      path.textContent = displayPath(g.cwd);
      path.title = g.cwd;
      const count = document.createElement('span');
      count.className = 'group-count';
      count.textContent = String(g.items.length);
      header.appendChild(path);
      header.appendChild(count);
      frag.appendChild(header);

      for (const inst of g.items) {
        const li = document.createElement('li');
        li.dataset.id = inst.id;
        if (inst.id === this.activeId) li.classList.add('active');
        const dot = document.createElement('span');
        dot.className = 'badge' + (inst.status !== 'active' ? ' dead' : '');
        const name = document.createElement('span');
        name.className = 'name';
        // pull preview from history cache by sessionId; brand-new instances
        // (no jsonl yet) fall back to a short instance id label
        const preview = this.previewFor(inst.sessionId);
        if (preview) {
          name.textContent = preview;
          name.classList.remove('placeholder');
        } else {
          name.textContent = '新对话';
          name.classList.add('placeholder');
        }
        name.title = `${inst.cwd}\n${inst.id}\nsession ${inst.sessionId}\nmodel ${inst.model}`;
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = relTime(inst.lastActiveAt);
        li.appendChild(dot);
        li.appendChild(name);
        li.appendChild(meta);
        li.addEventListener('click', () => this.onSelectInstance(inst));
        frag.appendChild(li);
      }
    }
    this.instanceListEl.appendChild(frag);
  }

  // fetch sessions from server (only when needed), then render. toggling a
  // group state only re-renders from cache — no RPC roundtrip.
  async refreshHistory(force = false) {
    if (force || !this.cachedSessions) {
      this.cachedSessions = await this.client.call('project.sessions_all', { limit: 200 });
    }
    this.renderHistory();
  }

  renderHistory() {
    const sessions = this.cachedSessions || [];
    if (sessions.length === 0) {
      this.historyListEl.innerHTML = '';
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '无历史';
      this.historyListEl.appendChild(li);
      return;
    }
    // group by cwd, sort within + across, build all DOM in a fragment to
    // skip 24+ separate reflows
    const groups = new Map();
    for (const s of sessions) {
      const key = s.cwd || '?';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    const sortedGroups = [...groups.entries()]
      .map(([cwd, items]) => {
        items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
        return { cwd, items, newest: items[0]?.mtime || 0 };
      })
      .sort((a, b) => b.newest - a.newest);

    const frag = document.createDocumentFragment();
    for (const g of sortedGroups) this.renderGroup(g, frag);
    this.historyListEl.replaceChildren(frag);
  }

  // Tree-like group: header collapses by default. click cycles
  //   collapsed (only header) -> partial (5 latest) -> stays partial.
  // 'show more N' button promotes partial -> full (all items).
  // '收起' button demotes full -> partial (back to 5).
  renderGroup({ cwd, items }, parent) {
    const state = this.groupState.get(cwd) || 'collapsed';

    const header = document.createElement('li');
    header.className = 'group-header state-' + state;
    const chev = document.createElement('span');
    chev.className = 'group-chev';
    chev.textContent = state === 'collapsed' ? '›' : '▾';
    const path = document.createElement('span');
    path.className = 'group-path';
    path.textContent = displayPath(cwd);
    path.title = cwd;
    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = String(items.length);
    header.appendChild(chev);
    header.appendChild(path);
    header.appendChild(count);
    header.addEventListener('click', () => {
      const cur = this.groupState.get(cwd) || 'collapsed';
      this.groupState.set(cwd, cur === 'collapsed' ? 'partial' : 'collapsed');
      this.renderHistory();
    });
    parent.appendChild(header);

    if (state === 'collapsed') return;

    const visible = state === 'full' ? items : items.slice(0, PARTIAL_LIMIT);
    for (const s of visible) this.appendHistoryItem(s, parent);

    if (state === 'partial' && items.length > PARTIAL_LIMIT) {
      const more = document.createElement('li');
      more.className = 'group-more';
      more.textContent = `show more ${items.length - PARTIAL_LIMIT}`;
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        this.groupState.set(cwd, 'full');
        this.renderHistory();
      });
      parent.appendChild(more);
    } else if (state === 'full' && items.length > PARTIAL_LIMIT) {
      const less = document.createElement('li');
      less.className = 'group-more';
      less.textContent = '收起';
      less.addEventListener('click', (e) => {
        e.stopPropagation();
        this.groupState.set(cwd, 'partial');
        this.renderHistory();
      });
      parent.appendChild(less);
    }
  }

  appendHistoryItem(s, parent) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = (s.firstUserPreview || s.sessionId.slice(0, 8)).slice(0, 80);
    name.title = (s.cwd || '') + '\nsession ' + s.sessionId;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = relTime(s.mtime);
    li.appendChild(name);
    li.appendChild(meta);
    li.addEventListener('click', () => this.onSelectHistory(s));
    parent.appendChild(li);
  }
}
