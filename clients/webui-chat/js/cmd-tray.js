// Persistent command + skill chip tray. Sits above the textarea inside
// .composer and is always visible once systemInfo arrives. Click a chip to
// inject its `/name ` prefix at the start of the textarea — the user then
// fills in any args and submits normally.
//
// Built because the input-triggered popover was finicky on IMEs and required
// the user to know which commands existed. A flat scrollable chip list lets
// the user see and pick from everything at a glance.

export class CmdTray {
  constructor({ rootEl, input }) {
    this.root = rootEl;
    this.input = input;
    this.lastSig = '';
  }

  render(systemInfo) {
    const cmds = (systemInfo?.slash_commands || []).map((n) => ({ name: n, kind: 'cmd' }));
    const skills = (systemInfo?.skills || []).map((n) => ({ name: n, kind: 'skill' }));
    const items = [...cmds, ...skills];
    if (items.length === 0) {
      this.root.hidden = true;
      this.root.innerHTML = '';
      this.lastSig = '';
      return;
    }
    // skip re-render if the (cmd, skill) snapshot is identical — system:init
    // fires every turn but the lists rarely change, no need to thrash DOM.
    const sig = items.map((it) => it.kind + ':' + it.name).join('|');
    if (sig === this.lastSig) return;
    this.lastSig = sig;

    this.root.innerHTML = '';
    for (const it of items) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cmd-chip cmd-chip-' + it.kind;
      chip.textContent = '/' + it.name;
      chip.title = it.kind === 'skill' ? 'skill · ' + it.name : 'command · ' + it.name;
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        this.injectPrefix(it.name);
      });
      this.root.appendChild(chip);
    }
    this.root.hidden = false;
  }

  // Replace the leading '/...' chunk if there is one; otherwise prepend.
  // Keeps any non-prefix typing the user already started so clicking a chip
  // mid-message doesn't blow away their content.
  injectPrefix(name) {
    const cur = this.input.value;
    let next;
    const m = cur.match(/^\s*\/[\w-]*\s?/);
    if (m) {
      next = '/' + name + ' ' + cur.slice(m[0].length);
    } else if (cur.startsWith('/')) {
      next = '/' + name + ' ' + cur.replace(/^\/[^\s]*\s?/, '');
    } else {
      next = '/' + name + ' ' + cur;
    }
    this.input.value = next;
    this.input.focus();
    const caret = ('/' + name + ' ').length;
    this.input.setSelectionRange(caret, caret);
    this.input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  setEnabled(on) {
    for (const chip of this.root.querySelectorAll('.cmd-chip')) {
      chip.disabled = !on;
    }
  }
}
