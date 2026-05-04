// DOM helpers, toast, modal. No business logic.

export const $ = (id) => document.getElementById(id);

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') e[k] = v;
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return e;
}

export function fmtTime(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleString();
}

export function fmtRelative(ms) {
  if (!ms) return '-';
  const diff = Date.now() - ms;
  if (diff < 0) return fmtTime(ms);
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(ms).toLocaleDateString();
}

export function fmtJson(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export function toast(msg, kind = 'ok') {
  const t = el('div', { class: `toast ${kind}` }, msg);
  $('toast-container').appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

export function showModal(title, bodyEl) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = '';
  $('modal-body').appendChild(bodyEl);
  $('modal-overlay').classList.add('show');
}

export function closeModal() {
  $('modal-overlay').classList.remove('show');
}

export function bindModal() {
  $('modal-close').onclick = closeModal;
  $('modal-overlay').onclick = (e) => {
    if (e.target === $('modal-overlay')) closeModal();
  };
}

export function setupTabs() {
  document.querySelectorAll('nav.tabs button').forEach((btn) => {
    btn.onclick = () => {
      activateTab(btn.dataset.tab);
    };
  });
}

export function activateTab(name) {
  document.querySelectorAll('nav.tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.dataset.panel === name);
  });
}
