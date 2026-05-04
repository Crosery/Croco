const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function lastSeg(path) {
  if (!path) return '?';
  const cleaned = path.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned || '?';
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'now';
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
    // group key (cwd) -> bool: whether the user clicked "show more"
    this.groupExpanded = new Map();
  }

  setActive(id) {
    this.activeId = id;
    for (const li of this.instanceListEl.querySelectorAll('li')) {
      li.classList.toggle('active', li.dataset.id === id);
    }
  }

  async refreshInstances() {
    const list = await this.client.call('session.list', {});
    this.instanceListEl.innerHTML = '';
    if (!list || list.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '无活跃实例';
      this.instanceListEl.appendChild(li);
      return;
    }
    for (const inst of list) {
      const li = document.createElement('li');
      li.dataset.id = inst.id;
      if (inst.id === this.activeId) li.classList.add('active');
      const dot = document.createElement('span');
      dot.className = 'badge' + (inst.status !== 'active' ? ' dead' : '');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = lastSeg(inst.cwd);
      name.title = inst.cwd + '\n' + inst.id;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = inst.model.replace('claude-', '').replace(/-202\d+/, '');
      li.appendChild(dot);
      li.appendChild(name);
      li.appendChild(meta);
      li.addEventListener('click', () => this.onSelectInstance(inst));
      this.instanceListEl.appendChild(li);
    }
  }

  async refreshHistory() {
    // pull a wide net so grouping has enough data; server supports limit/offset
    const sessions = await this.client.call('project.sessions_all', { limit: 200 });
    this.historyListEl.innerHTML = '';
    if (!sessions || sessions.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '无历史';
      this.historyListEl.appendChild(li);
      return;
    }

    // group by cwd
    const groups = new Map();
    for (const s of sessions) {
      const key = s.cwd || '?';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    // sort each group by mtime desc, sort groups by their newest session mtime desc
    const sortedGroups = [...groups.entries()]
      .map(([cwd, items]) => {
        items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
        return { cwd, items, newest: items[0]?.mtime || 0 };
      })
      .sort((a, b) => b.newest - a.newest);

    const now = Date.now();
    for (const g of sortedGroups) {
      this.renderGroup(g, now);
    }
  }

  renderGroup({ cwd, items }, now) {
    const recent = items.filter((s) => s.mtime && now - s.mtime <= SEVEN_DAYS_MS);
    const older = items.filter((s) => !s.mtime || now - s.mtime > SEVEN_DAYS_MS);
    const expanded = this.groupExpanded.get(cwd) === true;

    // group header
    const header = document.createElement('li');
    header.className = 'group-header';
    const path = document.createElement('span');
    path.className = 'group-path';
    path.textContent = lastSeg(cwd);
    path.title = cwd;
    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = String(items.length);
    header.appendChild(path);
    header.appendChild(count);
    this.historyListEl.appendChild(header);

    // recent (last 7 days) — always shown
    const visible = expanded ? items : recent;
    if (visible.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'group-empty';
      empty.textContent = '7 天内无记录';
      this.historyListEl.appendChild(empty);
    } else {
      for (const s of visible) this.appendHistoryItem(s);
    }

    // show more / collapse toggle
    const hidden = items.length - visible.length;
    if (hidden > 0 || expanded) {
      const more = document.createElement('li');
      more.className = 'group-more';
      more.textContent = expanded ? '收起' : `显示更多 ${hidden}`;
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        this.groupExpanded.set(cwd, !expanded);
        this.refreshHistory();
      });
      this.historyListEl.appendChild(more);
    }
  }

  appendHistoryItem(s) {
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
    this.historyListEl.appendChild(li);
  }
}
