// Slash command + skill popover. Triggered when the textarea content starts
// with '/'. Filters items by what's typed after the slash. Keyboard nav:
//   ArrowUp / ArrowDown : move highlight
//   Enter / Tab         : select highlighted (insert into textarea)
//   Esc                 : close

export class SlashPopover {
  constructor({ input, anchor, getSystemInfo, onPick }) {
    this.input = input;
    this.anchor = anchor; // element above which the popover positions
    this.getSystemInfo = getSystemInfo;
    this.onPick = onPick;
    this.el = null;
    this.items = [];
    this.cursor = 0;

    // track IME composition so we don't try to match while the user is
    // mid-input on a Chinese/Japanese/Korean IME — value is filled with
    // pinyin/garbage during composition and the popover would dance.
    this.composing = false;
    input.addEventListener('compositionstart', () => { this.composing = true; });
    input.addEventListener('compositionend', () => {
      this.composing = false;
      this.onInput();
    });
    input.addEventListener('input', () => this.onInput());
    input.addEventListener('keydown', (e) => this.onKeyDown(e));
    document.addEventListener('pointerdown', (e) => {
      if (!this.el || !this.el.classList.contains('open')) return;
      if (this.el.contains(e.target) || e.target === this.input) return;
      this.close();
    });
  }

  onInput() {
    if (this.composing) return;
    const v = this.input.value;
    if (!v.startsWith('/')) { this.close(); return; }
    const query = v.slice(1).trim().toLowerCase();
    this.refilter(query);
  }

  // Opened by the slash button — works regardless of textarea content / IME
  // state. If the textarea isn't already starting with '/', prepend one and
  // move caret after it so the user can immediately type to filter.
  open() {
    const cur = this.input.value;
    if (!cur.startsWith('/')) {
      this.input.value = '/' + cur;
      this.input.setSelectionRange(1, 1);
    }
    this.input.focus();
    const query = this.input.value.slice(1).trim().toLowerCase();
    this.refilter(query);
  }

  refilter(query) {
    const info = this.getSystemInfo() || {};
    // chat.systemInfo (post-enrichSystemInit) has `commands` + `skills` as
    // NamedItem[] {name, description}. Older callers used `slash_commands`
    // as plain string[]; tolerate both shapes.
    const toEntry = (x, kind) => {
      if (!x) return null;
      if (typeof x === 'string') return { name: x, description: null, kind };
      if (typeof x === 'object' && typeof x.name === 'string') {
        return { name: x.name, description: x.description ?? null, kind };
      }
      return null;
    };
    const cmdList = info.commands || info.slash_commands || [];
    const skillList = info.skills || [];
    const cmds = cmdList.map(x => toEntry(x, 'cmd')).filter(Boolean);
    const skills = skillList.map(x => toEntry(x, 'skill')).filter(Boolean);
    const all = [...cmds, ...skills];
    const q = (query || '').toLowerCase();
    this.items = q
      ? all.filter(it => it.name.toLowerCase().includes(q))
      : all;
    if (this.items.length === 0) { this.close(); return; }
    this.cursor = 0;
    this.render();
  }

  render() {
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'slash-popover';
      this.input.parentElement?.appendChild(this.el);
    }
    const groups = { cmd: [], skill: [] };
    for (const it of this.items) groups[it.kind].push(it);

    const html = [];
    let idx = 0;
    if (groups.cmd.length) {
      html.push('<div class="sp-section">命令</div>');
      for (const it of groups.cmd) {
        html.push(`<div class="sp-item${idx === this.cursor ? ' active' : ''}" data-idx="${idx}">/${escape(it.name)}</div>`);
        idx++;
      }
    }
    if (groups.skill.length) {
      html.push('<div class="sp-section">skill</div>');
      for (const it of groups.skill) {
        html.push(`<div class="sp-item${idx === this.cursor ? ' active' : ''}" data-idx="${idx}">/${escape(it.name)}</div>`);
        idx++;
      }
    }
    this.el.innerHTML = html.join('');
    for (const node of this.el.querySelectorAll('.sp-item')) {
      node.addEventListener('mouseenter', () => {
        this.cursor = Number(node.dataset.idx);
        this.render();
      });
      // pointerup fires reliably for both mouse and touch — on Android
      // WebView the synthetic click that follows a tap was getting eaten
      // (likely by the input losing focus + popover re-render race), so
      // we commit on the pointer release directly.
      node.addEventListener('pointerup', (e) => {
        e.preventDefault();
        this.cursor = Number(node.dataset.idx);
        this.select();
      });
      // fallback for environments that fire click but not pointerup
      node.addEventListener('click', (e) => {
        e.preventDefault();
        this.cursor = Number(node.dataset.idx);
        this.select();
      });
    }
    this.el.classList.add('open');
    // scroll active into view
    const active = this.el.querySelector('.sp-item.active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  onKeyDown(e) {
    if (!this.el || !this.el.classList.contains('open')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.cursor = (this.cursor + 1) % this.items.length;
      this.render();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.cursor = (this.cursor - 1 + this.items.length) % this.items.length;
      this.render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      this.select();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    }
  }

  select() {
    const it = this.items[this.cursor];
    if (!it) return;
    // strip the leading "/<query>" the user typed in the textarea — they're
    // moving from the in-textarea slash hint into a chip, the textarea text
    // becomes whatever they typed AFTER the command name.
    const cur = this.input.value;
    const m = cur.match(/^\s*\/[\w\-:]*\s?/);
    if (m) this.input.value = cur.slice(m[0].length);
    if (this.onPick) this.onPick(it.name);
    this.input.focus();
    this.close();
  }

  close() {
    if (this.el) {
      this.el.classList.remove('open');
      this.el.innerHTML = '';
    }
  }
}

function escape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
