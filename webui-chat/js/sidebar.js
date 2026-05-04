const PARTIAL_LIMIT = 5;

function lastSeg(path) {
  if (!path) return '?';
  const cleaned = path.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned || '?';
}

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
  return Math.floor(h / 24) + 'd';
}

// Sidebar: a single conversation list grouped by cwd. each entry represents
// either a saved session on disk or a live ephemeral instance with no jsonl
// yet. on click the parent decides whether to attach an existing live
// instance or spawn a new one resuming from the saved sessionId.
export class Sidebar {
  constructor({ client, listEl, onSelectConversation }) {
    this.client = client;
    this.listEl = listEl;
    this.onSelectConversation = onSelectConversation;
    this.activeInstanceId = null;
    this.activeSessionId = null;
    this.groupState = new Map();
    this.cachedSessions = null;
    this.cachedInstances = null;
  }

  setActive(instanceId, sessionId) {
    this.activeInstanceId = instanceId || null;
    this.activeSessionId = sessionId || null;
    this.renderHistory();
  }

  previewFor(sessionId) {
    if (!this.cachedSessions || !sessionId) return null;
    const hit = this.cachedSessions.find((s) => s.sessionId === sessionId);
    return hit?.firstUserPreview || null;
  }

  // refresh both data sources, then render. force=true bypasses cache.
  async refreshAll(force = false) {
    const [sessions, instances] = await Promise.all([
      force || !this.cachedSessions
        ? this.client.call('project.sessions_all', { limit: 200 })
        : Promise.resolve(this.cachedSessions),
      this.client.call('session.list', {}),
    ]);
    this.cachedSessions = sessions || [];
    this.cachedInstances = instances || [];
    this.renderHistory();
  }

  // back-compat for outside callers — both refresh paths now go through
  // the unified loader since the two lists share state
  async refreshInstances() { await this.refreshAll(false); }
  async refreshHistory(force = false) { await this.refreshAll(force); }

  renderHistory() {
    const sessions = this.cachedSessions || [];
    const instances = this.cachedInstances || [];

    // index live instances by sessionId so we can mark sessions as active
    // and detect "fresh" instances whose sessionId hasn't yet appeared on
    // disk
    const liveBySession = new Map();
    for (const inst of instances) {
      if (inst.sessionId) liveBySession.set(inst.sessionId, inst);
    }

    // build conversation entries: every saved session + every live
    // instance whose sessionId isn't already on disk (synthetic "新对话")
    const entries = [];
    const seenSession = new Set();
    for (const s of sessions) {
      seenSession.add(s.sessionId);
      const live = liveBySession.get(s.sessionId);
      entries.push({
        kind: live ? 'live' : 'saved',
        cwd: s.cwd,
        sessionId: s.sessionId,
        instanceId: live?.id || null,
        instance: live || null,
        firstUserPreview: s.firstUserPreview,
        mtime: live ? Math.max(s.mtime || 0, live.lastActiveAt || 0) : (s.mtime || 0),
      });
    }
    for (const inst of instances) {
      if (inst.sessionId && seenSession.has(inst.sessionId)) continue;
      entries.push({
        kind: 'fresh',
        cwd: inst.cwd,
        sessionId: inst.sessionId,
        instanceId: inst.id,
        instance: inst,
        firstUserPreview: null,
        mtime: inst.lastActiveAt || inst.createdAt || 0,
      });
    }

    // group by cwd, sort within (newest first), sort groups by their newest
    const groups = new Map();
    for (const e of entries) {
      const key = e.cwd || '?';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    const sortedGroups = [...groups.entries()]
      .map(([cwd, items]) => {
        items.sort((a, b) => b.mtime - a.mtime);
        return { cwd, items, newest: items[0]?.mtime || 0 };
      })
      .sort((a, b) => b.newest - a.newest);

    this.listEl.innerHTML = '';
    if (sortedGroups.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '无会话';
      this.listEl.appendChild(li);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const g of sortedGroups) this.renderGroup(g, frag);
    this.listEl.appendChild(frag);
  }

  renderGroup({ cwd, items }, parent) {
    const liveCount = items.filter((it) => it.kind !== 'saved').length;
    const state = this.groupState.get(cwd) || (liveCount > 0 ? 'partial' : 'collapsed');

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
    if (liveCount > 0) {
      const liveDot = document.createElement('span');
      liveDot.className = 'group-live-dot';
      liveDot.title = liveCount + ' 个实例运行中';
      header.appendChild(chev);
      header.appendChild(path);
      header.appendChild(liveDot);
      header.appendChild(count);
    } else {
      header.appendChild(chev);
      header.appendChild(path);
      header.appendChild(count);
    }
    header.addEventListener('click', () => {
      const cur = this.groupState.get(cwd) || (liveCount > 0 ? 'partial' : 'collapsed');
      this.groupState.set(cwd, cur === 'collapsed' ? 'partial' : 'collapsed');
      this.renderHistory();
    });
    parent.appendChild(header);

    if (state === 'collapsed') return;

    const visible = state === 'full' ? items : items.slice(0, PARTIAL_LIMIT);
    for (const e of visible) this.appendEntry(e, parent);

    if (state === 'partial' && items.length > PARTIAL_LIMIT) {
      const more = document.createElement('li');
      more.className = 'group-more';
      more.textContent = `show more ${items.length - PARTIAL_LIMIT}`;
      more.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.groupState.set(cwd, 'full');
        this.renderHistory();
      });
      parent.appendChild(more);
    } else if (state === 'full' && items.length > PARTIAL_LIMIT) {
      const less = document.createElement('li');
      less.className = 'group-more';
      less.textContent = '收起';
      less.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.groupState.set(cwd, 'partial');
        this.renderHistory();
      });
      parent.appendChild(less);
    }
  }

  appendEntry(entry, parent) {
    const li = document.createElement('li');
    li.dataset.sessionId = entry.sessionId || '';
    if (entry.instanceId) li.dataset.instanceId = entry.instanceId;
    const isActive =
      (this.activeInstanceId && this.activeInstanceId === entry.instanceId) ||
      (this.activeSessionId && this.activeSessionId === entry.sessionId);
    if (isActive) li.classList.add('active');

    if (entry.kind !== 'saved') {
      // live instance — green dot
      const dot = document.createElement('span');
      dot.className = 'badge';
      li.appendChild(dot);
    } else {
      // saved session — neutral spacer to keep grid alignment
      const spacer = document.createElement('span');
      spacer.className = 'badge ghost';
      li.appendChild(spacer);
    }

    const name = document.createElement('span');
    name.className = 'name';
    if (entry.firstUserPreview) {
      name.textContent = entry.firstUserPreview.slice(0, 80);
    } else if (entry.kind === 'fresh') {
      name.textContent = '新对话';
      name.classList.add('placeholder');
    } else {
      name.textContent = entry.sessionId.slice(0, 8);
      name.classList.add('placeholder');
    }
    name.title = `${entry.cwd}\nsession ${entry.sessionId}` + (entry.instance ? `\n${entry.instance.model}\nlive ${entry.instance.id}` : '');

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = relTime(entry.mtime);

    li.appendChild(name);
    li.appendChild(meta);
    li.addEventListener('click', () => this.onSelectConversation(entry));
    parent.appendChild(li);
  }
}
