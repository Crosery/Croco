// Button-triggered dropdown picker. Used for the "命令" and "技能" buttons in
// the composer bar — click button, dropdown opens above the bar listing
// available items, click an item to inject `/name ` at the start of the
// textarea.

export class Picker {
  constructor({ button, input, label, getItems, onPick, category }) {
    this.button = button;
    this.input = input;
    this.label = label;
    this.getItems = getItems;
    this.onPick = onPick;
    // 'cmd' | 'skill' — drives the right-side tag rendered per item:
    //   cmd  + name has ':'  → 插件
    //   cmd  + bare name     → 系统
    //   skill                → 技能
    this.category = category || 'cmd';
    this.dropdown = null;

    button.addEventListener('click', (e) => {
      e.preventDefault();
      this.toggle();
    });
    document.addEventListener('pointerdown', (e) => {
      if (!this.dropdown || this.dropdown.hidden) return;
      if (this.dropdown.contains(e.target) || e.target === this.button) return;
      this.close();
    });
  }

  toggle() {
    if (this.dropdown && !this.dropdown.hidden) this.close();
    else this.open();
  }

  open() {
    if (!this.dropdown) {
      this.dropdown = document.createElement('div');
      this.dropdown.className = 'picker-dropdown';
      // append to button's parent so absolute positioning is anchored locally
      this.button.parentElement?.appendChild(this.dropdown);
    }
    this.render();
    this.dropdown.hidden = false;
  }

  render() {
    const items = this.getItems();
    // null = no data at all yet (cc-server has never seen system:init from
    // any instance). show a hint so the user knows attaching + sending a
    // message once will populate it.
    if (items === null || items === undefined) {
      this.dropdown.innerHTML = `<div class="picker-empty">cc-server 还没拿到任何会话的命令快照<br>开一个会话发一条消息后再点</div>`;
      return;
    }
    if (items.length === 0) {
      this.dropdown.innerHTML = `<div class="picker-empty">暂无${this.label}</div>`;
      return;
    }
    this.dropdown.innerHTML = '';
    for (const it of items) {
      // accept both {name, description} objects and bare strings — the live
      // stream path may temporarily push strings before the enriched server
      // data arrives.
      const name = typeof it === 'string' ? it : it.name;
      const description = typeof it === 'string' ? null : it.description;
      const row = document.createElement('div');
      row.className = 'picker-item';
      row.title = description ? `/${name}\n${description}` : '/' + name;
      // Header: name on the left + category tag on the right.
      const head = document.createElement('div');
      head.className = 'picker-head';
      const nameEl = document.createElement('div');
      nameEl.className = 'picker-name';
      nameEl.textContent = '/' + name;
      head.appendChild(nameEl);
      const tagText = this.category === 'skill'
        ? '技能'
        : (name.includes(':') ? '插件' : '系统');
      const tagClass = this.category === 'skill'
        ? 'picker-tag picker-tag-skill'
        : (name.includes(':') ? 'picker-tag picker-tag-plugin' : 'picker-tag picker-tag-system');
      const tagEl = document.createElement('span');
      tagEl.className = tagClass;
      tagEl.textContent = tagText;
      head.appendChild(tagEl);
      row.appendChild(head);
      if (description) {
        const desc = document.createElement('div');
        desc.className = 'picker-desc';
        desc.textContent = description;
        row.appendChild(desc);
      }
      // click — fires only on a real tap (down + up at same place), so a
      // touch-drag scrolling the dropdown does NOT immediately select an item.
      // The document-level pointerdown handler skips closing when e.target
      // sits inside the dropdown, so click survives long enough to fire.
      row.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.onPick) this.onPick(name);
        this.input?.focus();
        this.close();
      });
      this.dropdown.appendChild(row);
    }
  }

  // Replace any existing leading `/...` chunk; keep what the user has typed
  // so the prefix swap doesn't blow away in-flight content.
  inject(name) {
    const cur = this.input.value;
    let next;
    const m = cur.match(/^\s*\/[\w-]*\s?/);
    if (m) next = '/' + name + ' ' + cur.slice(m[0].length);
    else next = '/' + name + ' ' + cur;
    this.input.value = next;
    this.input.focus();
    const caret = ('/' + name + ' ').length;
    this.input.setSelectionRange(caret, caret);
    this.input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  close() {
    if (this.dropdown) this.dropdown.hidden = true;
  }

  // Called by chat.js enable/disableComposer to gate the buttons by attach state.
  setEnabled(on) {
    this.button.disabled = !on;
  }
}
