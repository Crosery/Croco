// 入口：实例化 client，wire 各 tab，处理连接状态、tab 切换、事件分发。

import { CcClient } from './client.js';
import { $, bindModal, setupTabs, activateTab, toast } from './ui.js';
import { initEvents } from './events.js';
import { initHistory } from './history.js';
import { initInstances } from './instances.js';
import { initRunai } from './runai.js';
import { initRaw } from './raw.js';

const client = new CcClient();

let history;
let instances;
let runai;

bindModal();
setupTabs();
initEvents(client);

// 同源 ws 默认地址
if (location.protocol.startsWith('http')) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  $('ws-url').value = `${proto}//${location.host}`;
}

instances = initInstances(client);
history = initHistory(client, {
  onResume: (session) => {
    instances.prefillResume(session);
    activateTab('instances');
  },
});
runai = initRunai(client);
initRaw(client);

client.onStatus((s) => {
  const dot = $('status-dot');
  const txt = $('status-text');
  dot.className = 'status-dot ' + s;
  const map = { open: '已连接', closed: '已断开', connecting: '连接中', error: '错误' };
  txt.textContent = map[s] || s;
  $('connect-btn').disabled = s === 'open' || s === 'connecting';
  $('disconnect-btn').disabled = s !== 'open';
  if (s === 'open') {
    $('client-id').textContent = client.clientId;
    refreshStatus();
    history.refresh();
    instances.refresh();
  }
});

// 广播事件分发到对应 tab
client.onNotification((method, params) => {
  if (method === 'stream.delta' || method === 'stream.complete') {
    instances.handleStream(method, params);
  } else if (method === 'session.lifecycle' || method === 'lock.changed') {
    instances.refresh();
  }
});

$('connect-btn').onclick = async () => {
  try { await client.connect($('ws-url').value.trim()); }
  catch (e) { toast('连接失败: ' + (e.message || e), 'err'); }
};
$('disconnect-btn').onclick = () => client.disconnect();
$('refresh-status').onclick = refreshStatus;

async function refreshStatus() {
  try {
    const s = await client.call('system.status');
    $('status-info').textContent = `pid=${s.pid} uptime=${s.uptime.toFixed(1)}s`;
    $('status-info').title = `db: ${s.db}`;
  } catch { /* ignore */ }
}

// 自动连接
window.addEventListener('load', () => {
  setTimeout(() => $('connect-btn').click(), 100);
});
