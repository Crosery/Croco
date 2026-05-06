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
  constructor({ client, listEl, onSelectConversation, isHidden }) {
    this.client = client;
    this.listEl = listEl;
    this.onSelectConversation = onSelectConversation;
    // Optional predicate (instanceId, sessionId) -> bool. Items the
    // predicate matches are dropped from both the active-instance and
    // recent-history rows. Used to hide concierge bootstrap sessions.
    this.isHidden = isHidden || (() => false);
    this.activeInstanceId = null;
    this.activeSessionId = null;
    this.groupState = new Map();
    this.cachedSessions = null;
    this.cachedInstances = null;
  }

  setActive(instanceId, sessionId) {
    this.activeInstanceId = instanceId || null;
    this.activeSessionId = sessionId || null;
    // only this entrypoint should pull the active item into view; ordinary
    // re-renders (toggle group, watcher refresh, lifecycle update) must not
    // hijack the user's scroll position.
    this.shouldScrollActive = true;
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

  // server 广播 session.turn busy/idle 时调这个方法实时切换 sidebar 该会话条目
  // 的 live 状态. 不重 RPC, 直接改 DOM class. cachedSessions 上的 instance.inTurn
  // 同步更新, 避免下次重渲染又复原.
  // busy=true + mine=true  -> in-turn (绿, 自己占用)
  // busy=true + mine=false -> in-turn-other (黄, 别的 client / 本地 cli 占用)
  // busy=false             -> 两个 class 都清
  // sessionId 路径: instanceId 为 null 时 (jsonl-watcher 推断外部 cli, 没 cc-server
  // instance 关联), 用 sessionId 找 conv-item. mine 强制 false.
  publishTurnState(instanceId, busy, mine, sessionId) {
    if (!instanceId && !sessionId) return;
    // 改 cachedInstances 而不是 cachedSessions: renderHistory 里 entry.instance
    // 是从 cachedInstances 取的 (liveBySession), saved sessions 上根本没 instance
    // 字段. instanceId 路径下走这个 cache 同步; sessionId 路径下 cache 上若有
    // 关联 instance 也顺带更新.
    if (this.cachedInstances) {
      for (const inst of this.cachedInstances) {
        const match = (instanceId && inst.id === instanceId)
          || (sessionId && inst.sessionId === sessionId);
        if (match) {
          inst.inTurn = !!busy;
          inst.inTurnByMine = !!busy && !!mine;
        }
      }
    }
    if (!this.listEl) return;
    const selector = instanceId
      ? `.conv-item[data-instance-id="${instanceId}"]`
      : `.conv-item[data-session-id="${sessionId}"]`;
    const items = this.listEl.querySelectorAll(selector);
    items.forEach((el) => {
      el.classList.toggle('in-turn', !!busy && !!mine);
      el.classList.toggle('in-turn-other', !!busy && !mine);
    });
  }
  async refreshHistory(force = false) { await this.refreshAll(force); }

  renderHistory() {
    const allSessions = this.cachedSessions || [];
    const allInstances = this.cachedInstances || [];
    // Filter concierge / hidden entries before any rendering pass —
    // affects "最近" flat list, cwd-grouped tree, AND the active-instance
    // row, so the bootstrap session never leaks into the sidebar.
    const sessions = allSessions.filter(s => !this.isHidden(null, s.sessionId, s.cwd));
    const instances = allInstances.filter(i => !this.isHidden(i.id, i.sessionId, i.cwd));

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

    // "最近" section: cross-project flat list of the most recently active
    // conversations. lets the user jump straight to their current chat without
    // first guessing which project group it sits under. the same entries also
    // remain visible below in their cwd group, so this is purely additive.
    const RECENT_N = 7;
    const recentEntries = [...entries]
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, RECENT_N);
    // if the active session is already shown in the flat "最近" list, the
    // user can see it without expanding any group below — so suppress the
    // auto-expand-active-group behavior in that case.
    this.activeShownInRecent = !!this.activeSessionId
      && recentEntries.some((e) => e.sessionId === this.activeSessionId);
    if (recentEntries.length > 0) {
      const label = document.createElement('li');
      label.className = 'section-label-li';
      label.textContent = '最近';
      frag.appendChild(label);
      for (const e of recentEntries) this.appendEntry(e, frag, true);

      const sep = document.createElement('li');
      sep.className = 'section-label-li section-label-li-spaced';
      sep.textContent = '全部会话';
      frag.appendChild(sep);
    }

    for (const g of sortedGroups) this.renderGroup(g, frag);
    this.listEl.appendChild(frag);
    // scroll active into view ONLY when setActive triggered this re-render.
    // toggle-group / watcher / lifecycle re-renders must not hijack the user's
    // scroll position — that's what was making the focus "jump back up" when
    // they expanded a group below.
    if (this.activeSessionId && this.shouldScrollActive) {
      this.shouldScrollActive = false;
      requestAnimationFrame(() => {
        // prefer the active item inside a cwd group (the bottom occurrence)
        // over the one in 最近: scrolling to the recent-list copy doesn't
        // tell the user where the conversation actually lives in the tree.
        const els = this.listEl.querySelectorAll('.conv-item.active');
        const target = els[els.length - 1];
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        }
      });
    }
  }

  renderGroup({ cwd, items }, parent) {
    const liveCount = items.filter((e) => e.kind !== 'saved').length;
    // collapse by default; auto-expand the group containing the active
    // session ONLY IF that session isn't already visible in the "最近" flat
    // list (so the user can see their current chat without hunting). user's
    // explicit toggle (groupState) wins over both defaults.
    const containsActive = this.activeSessionId
      && !this.activeShownInRecent
      && items.some((it) => it.sessionId === this.activeSessionId);
    const state = this.groupState.get(cwd) || (containsActive ? 'partial' : 'collapsed');

    const header = document.createElement('li');
    header.className = 'group-header state-' + state;

    const titleRow = document.createElement('div');
    titleRow.className = 'group-title-row';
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
    titleRow.appendChild(title);
    titleRow.appendChild(count);
    header.appendChild(titleRow);

    const sub = document.createElement('div');
    sub.className = 'group-sub';
    sub.textContent = displayPath(cwd);
    sub.title = cwd;
    header.appendChild(sub);

    header.addEventListener('click', () => {
      const cur = this.groupState.get(cwd) || 'collapsed';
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

  appendEntry(entry, parent, showCwd = false) {
    const li = document.createElement('li');
    li.className = 'conv-item';
    li.dataset.sessionId = entry.sessionId || '';
    if (entry.instanceId) li.dataset.instanceId = entry.instanceId;
    const isActive =
      (this.activeInstanceId && this.activeInstanceId === entry.instanceId) ||
      (this.activeSessionId && this.activeSessionId === entry.sessionId);
    if (isActive) li.classList.add('active');
    if (entry.instance?.inTurn) {
      // 自己 send 的 turn (inTurnByMine) -> 绿; 别人占用 -> 黄
      // session.list 返回的 inTurn 不区分谁占用, attach 进入瞬间默认按 "别人"
      // 处理 (黄), 真自己刚 send 走 publishTurnState 路径会立即转绿.
      li.classList.add(entry.instance.inTurnByMine ? 'in-turn' : 'in-turn-other');
    }

    // 左侧状态指示器: 始终在 DOM 里, CSS 看 li.in-turn / li.in-turn-other 决定颜色 + 动画.
    const dot = document.createElement('span');
    dot.className = 'turn-dot';
    li.appendChild(dot);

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

    li.appendChild(name);

    // in the "最近" section the entry is shown cross-project, so tag it with
    // its cwd basename to let the user tell sessions apart at a glance.
    if (showCwd && entry.cwd) {
      const cwd = document.createElement('span');
      cwd.className = 'conv-cwd';
      cwd.textContent = lastSeg(entry.cwd);
      cwd.title = entry.cwd;
      li.appendChild(cwd);
    }

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = shortTime(entry.mtime);
    li.appendChild(meta);

    li.addEventListener('click', () => this.onSelectConversation(entry));
    parent.appendChild(li);
  }
}
