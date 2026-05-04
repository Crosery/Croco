// Slash command + skill popover. Triggered when the textarea content starts
// with '/'. Filters items by what's typed after the slash. Keyboard nav:
//   ArrowUp / ArrowDown : move highlight
//   Enter / Tab         : select highlighted (insert into textarea)
//   Esc                 : close

export class SlashPopover {
  constructor({ input, anchor, getSystemInfo }) {
    this.input = input;
    this.anchor = anchor; // element above which the popover positions
    this.getSystemInfo = getSystemInfo;
    this.el = null;
    this.items = [];
    this.cursor = 0;

    input.addEventListener('input', () => this.onInput());
    input.addEventListener('keydown', (e) => this.onKeyDown(e));
    document.addEventListener('click', (e) => {
      if (this.el && !this.el.contains(e.target) && e.target !== this.input) this.close();
    });
  }

  onInput() {
    const v = this.input.value;
    if (!v.startsWith('/')) { this.close(); return; }
    const query = v.slice(1).trim().toLowerCase();
    this.refilter(query);
  }

  refilter(query) {
    const info = this.getSystemInfo() || { slash_commands: [], skills: [] };
    const cmds = (info.slash_commands || []).map(name => ({ name, kind: 'cmd' }));
    const skills = (info.skills || []).map(name => ({ name, kind: 'skill' }));
    const all = [...cmds, ...skills];
    this.items = query
      ? all.filter(it => it.name.toLowerCase().includes(query))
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
      node.addEventListener('mousedown', (e) => {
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
    this.input.value = '/' + it.name + ' ';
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
