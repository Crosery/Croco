// markdown + sanitize + code highlight, all from CDN ESM (no build step).
import { marked } from 'https://cdn.jsdelivr.net/npm/marked@13.0.3/+esm';
import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3.1.6/+esm';
import hljs from 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/+esm';

// inject highlight.js github-dark theme
const themeLink = document.createElement('link');
themeLink.rel = 'stylesheet';
themeLink.href = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/styles/github-dark.min.css';
document.head.appendChild(themeLink);

marked.setOptions({
  gfm: true,
  breaks: false,
  headerIds: false,
  mangle: false,
});

// Allow cc-jump: / cc-jump-session: / cc-create: as link protocols so the
// concierge can emit clickable [打开](cc-jump:<id>) / [新建](cc-create:<cwd>)
// markdown without DOMPurify stripping the href as an unknown scheme.
const ALLOWED_URI_REGEX = /^(?:(?:https?|ftp|mailto|tel|data|cc-jump|cc-jump-session|cc-create):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

export function renderMarkdown(text) {
  const raw = marked.parse(text || '');
  return DOMPurify.sanitize(raw, {
    ADD_ATTR: ['target'],
    ALLOWED_URI_REGEXP: ALLOWED_URI_REGEX,
  });
}

// scan an element's <pre><code> blocks; highlight + add copy button
export function enhanceCodeBlocks(el) {
  for (const pre of el.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if (!code) continue;
    try { hljs.highlightElement(code); } catch {}

    if (pre.querySelector('.copy-btn')) continue;
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.type = 'button';
    btn.textContent = '复制';
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent || '');
        btn.textContent = '已复制';
        setTimeout(() => (btn.textContent = '复制'), 1200);
      } catch {
        btn.textContent = '失败';
      }
    });
    pre.appendChild(btn);
  }
}
