const PARTIAL_LIMIT = 5;

function lastSeg(path) {
  if (!path) return '?';
  const cleaned = path.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned || '?';
}

function displayPath(path) {
  if (!path) return '?';
  const home = path.match(/^\/Users\/[^/]+/);
  if (home) return '~' + path.slice(home[0].length);
  return path;
}

// "今天"=hh:mm  "昨天"=昨天  其他=YYYY/M/D
function shortTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (ts >= today.getTime()) {
    return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
  }
  return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}

// returns time-bucket label for grouping inside one cwd group
function timeBucket(ts) {
  if (!ts) return '更早';
  const now = Date.now();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  if (ts >= today.getTime()) return '今天';
  if (ts >= yesterday.getTime()) return '昨天';
  if (now - ts < 7 * 24 * 60 * 60 * 1000) return '7 天内';
  return '更早';
}

const BUCKET_ORDER = ['今天', '昨天', '7 天内', '更早'];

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
  async refreshInstances() { await this.refreshAll(false); }
  async refreshHistory(force = false) { await this.refreshAll(force); }

  renderHistory() {
    const sessions = this.cachedSessions || [];
    const instances = this.cachedInstances || [];

    const liveBySession = new Map();
    for (const inst of instances) if (inst.sessionId) liveBySession.set(inst.sessionId, inst);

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
        kind: 'fresh', cwd: inst.cwd, sessionId: inst.sessionId,
        instanceId: inst.id, instance: inst,
        firstUserPreview: null,
        mtime: inst.lastActiveAt || inst.createdAt || 0,
      });
    }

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
    const liveCount = items.filter((e) => e.kind !== 'saved').length;
    const state = this.groupState.get(cwd) || (liveCount > 0 ? 'partial' : 'collapsed');

    const header = document.createElement('li');
    header.className = 'group-header state-' + state;

    const titleRow = document.createElement('div');
    titleRow.className = 'group-title-row';
    const chev = document.createElement('span');
    chev.className = 'group-chev';
    chev.textContent = state === 'collapsed' ? '›' : '▾';
    const title = document.createElement('span');
    title.className = 'group-title';
    title.textContent = lastSeg(cwd);
    if (liveCount > 0) {
      const live = document.createElement('span');
      live.className = 'group-live';
      live.title = liveCount + ' 个实例运行中';
      title.appendChild(live);
    }
    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = items.length + ' 个任务';
    titleRow.appendChild(chev);
    titleRow.appendChild(title);
    titleRow.appendChild(count);
    header.appendChild(titleRow);

    const sub = document.createElement('div');
    sub.className = 'group-sub';
    sub.textContent = displayPath(cwd);
    sub.title = cwd;
    header.appendChild(sub);

    header.addEventListener('click', () => {
      const cur = this.groupState.get(cwd) || (liveCount > 0 ? 'partial' : 'collapsed');
      this.groupState.set(cwd, cur === 'collapsed' ? 'partial' : 'collapsed');
      this.renderHistory();
    });
    parent.appendChild(header);

    if (state === 'collapsed') return;

    const visible = state === 'full' ? items : items.slice(0, PARTIAL_LIMIT);

    // bucket visible items by time
    const buckets = new Map();
    for (const e of visible) {
      const b = timeBucket(e.mtime);
      if (!buckets.has(b)) buckets.set(b, []);
      buckets.get(b).push(e);
    }
    for (const label of BUCKET_ORDER) {
      const arr = buckets.get(label);
      if (!arr || arr.length === 0) continue;
      const bucketLabel = document.createElement('li');
      bucketLabel.className = 'time-bucket';
      bucketLabel.textContent = label;
      parent.appendChild(bucketLabel);
      for (const e of arr) this.appendEntry(e, parent);
    }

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
    li.className = 'conv-item';
    li.dataset.sessionId = entry.sessionId || '';
    if (entry.instanceId) li.dataset.instanceId = entry.instanceId;
    const isActive =
      (this.activeInstanceId && this.activeInstanceId === entry.instanceId) ||
      (this.activeSessionId && this.activeSessionId === entry.sessionId);
    if (isActive) li.classList.add('active');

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
    meta.textContent = shortTime(entry.mtime);

    li.appendChild(name);
    li.appendChild(meta);
    li.addEventListener('click', () => this.onSelectConversation(entry));
    parent.appendChild(li);
  }
}
