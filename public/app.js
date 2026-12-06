'use strict';
// 控制台会话过期时回登录页（登录页本身不走这里）
// 注意：new-api 的 PAT 失效也会让 /api/guard/* 返回 401，不能把它当成控制台会话过期，
// 否则打开设置时会跳 /login；登录未启用时 /login 又会 302 回首页，表现为“一点设置就刷新”。
(function () {
  const raw = window.fetch.bind(window);
  window.fetch = function (input, init) {
    return raw(input, init).then(function (res) {
      if (res && res.status === 401 && location.pathname !== '/login') {
        let clone = null;
        try { clone = res.clone(); } catch (e) { return res; }
        return clone.json().then(function (body) {
          if (body && (body.login || body.error === 'unauthorized')) {
            const next = location.pathname + location.search;
            location.replace('/login?next=' + encodeURIComponent(next));
          }
          return res;
        }).catch(function () { return res; });
      }
      return res;
    });
  };
})();
const DEFAULT_REFRESH_SECONDS = 30;
const REFRESH_STORAGE_KEY = 'opencode-dashboard-refresh-seconds';
let refreshSeconds = DEFAULT_REFRESH_SECONDS;
try {
  const saved = Number(localStorage.getItem(REFRESH_STORAGE_KEY));
  if (Number.isFinite(saved) && saved >= 15 && saved <= 3600) refreshSeconds = Math.round(saved);
} catch (e) {}
let state = { usage: null, partial: null };
let guardStatus = null;
let guardChannels = [];
let guardOpen = false;
let guardPatClearPending = false;
let guardBusy = false;
let deleteBusy = false;
let editingIndex = -1;
let pendingCardRows = new Map();
let cardSignature = '';
let tableSignature = '';
let refreshSeq = 0;
let activeController = null;
let toastTimer = null;

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad2 = (n) => (n < 10 ? '0' : '') + n;

function fmtPct(n){ const r = Math.round((Number(n) || 0) * 10) / 10; return (Number.isInteger(r) ? r : r.toFixed(1)) + '%'; }
function fmtLatency(ms){ return Number.isFinite(Number(ms)) ? Math.max(0, Math.round(Number(ms))) + ' ms' : '-'; }
function fmtChecked(ms){ if (!ms) return '-'; return new Date(Number(ms)).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }); }
function fmtResetFull(iso){
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  return d.toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
}
function shortReset(iso){
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  const diff = d.getTime() - Date.now();
  if (diff <= 0) return '即将';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return Math.max(1, minutes) + '分';
  const hours = Math.floor(diff / 3600000);
  if (hours < 24) return hours + '小时';
  return Math.floor(diff / 86400000) + '天';
}
function remainingClass(pct){ return pct >= 50 ? 'green' : pct >= 20 ? 'amber' : 'red'; }
function healthClass(s){ return ({ healthy:'ok', warning:'warn', critical:'bad', error:'bad', disabled:'off' })[s] || 'off'; }
function healthLabel(health){ return health && health.label ? health.label : '未知'; }

function toast(message, isError){
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('err', !!isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 2800);
}

const WINDOW_DEFS = [['rolling', '5 小时', '5 小时窗口'], ['weekly', '本周', '本周窗口'], ['monthly', '本月', '本月窗口']];

function computeAggregate(rows, total){
  const agg = { rolling: 0, weekly: 0, monthly: 0, okAccounts: 0, totalAccounts: total, health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0 } };
  for (const row of rows){
    if (!row) continue;
    if (row.health && Object.prototype.hasOwnProperty.call(agg.health, row.health.state)) agg.health[row.health.state] += 1;
    if (row.kind !== 'ok') continue;
    agg.okAccounts += 1;
    for (const [key] of WINDOW_DEFS) if (row.usage && row.usage[key] && row.usage[key].status === 'ok') agg[key] += (100 - row.usage[key].percent);
  }
  return agg;
}

function renderAggCards(agg){
  const wrap = $('#aggCards'); wrap.innerHTML = '';
  for (const [key, , label] of WINDOW_DEFS){
    const total = Number(agg[key]) || 0, max = (agg.okAccounts || 0) * 100, width = max ? Math.min(100, total / max * 100) : 0;
    const div = el('div', 'agg');
    div.innerHTML = '<div class="k"><span>' + label + '</span></div>'
      + '<div class="v">' + fmtPct(total) + '<span class="suffix">合计剩余</span></div>'
      + '<div class="bar"><i style="width:' + width + '%"></i></div>';
    wrap.appendChild(div);
  }
}

function renderHealthCards(health){
  const defs = [
    ['正常', health.healthy || 0, '远程接口可用，三个窗口均正常', 'ok'],
    ['需关注', health.warning || 0, '有窗口剩余低于 20%', 'warn'],
    ['严重', health.critical || 0, '窗口限流或剩余低于 10%', 'bad'],
    ['异常', health.error || 0, 'Key、订阅权限或网络检查失败', 'bad'],
    ['停用', health.disabled || 0, '主动跳过远程检查', 'off']
  ];
  const wrap = $('#healthCards'); wrap.innerHTML = '';
  for (const [label, value, note, cls] of defs){
    const node = el('div', 'stat health-stat ' + cls, '<div class="k">' + label + '</div><div class="v">' + value + '</div>');
    node.title = note;
    wrap.appendChild(node);
  }
}

function windowName(key){ return ({ rolling: '5 小时', weekly: '本周', monthly: '本月' })[key] || key; }

function quotaLimit(){
  const value = guardStatus && Number(guardStatus.disableAtPercent);
  return Number.isFinite(value) ? value : 1;
}

function renderGuardBadge(g){
  if (!g) return '';
  const guardOn = g.enabled !== undefined ? !!g.enabled : !!(guardStatus && guardStatus.enabled);
  const channel = '渠道 #' + g.channelId;
  if (g.bound === false) return guardOn ? '<div class="acct-guard warn">未绑定渠道</div>' : '';
  if (g.phase === 'disabled_by_guard'){
    const reason = Array.isArray(g.reason) && g.reason.length ? ' · ' + g.reason.map(windowName).join('/') + ' 用完' : '';
    return '<div class="acct-guard bad" title="守卫已禁用该渠道">' + esc(channel) + ' · 已禁用' + esc(reason) + '</div>';
  }
  if (g.planned && g.planned.action && guardOn){
    const action = g.planned.action === 'disable' ? '将禁用' : '将恢复';
    const blocked = g.planned.blocked === 'cooldown' ? ' · 冷却中'
      : g.planned.blocked === 'streak' ? ' · 等待下一轮'
      : g.planned.blocked === 'autoRestoreOff' ? ' · 自动恢复已关'
      : g.planned.blocked === 'retry' ? ' · 等待重试' : '';
    return '<div class="acct-guard warn">' + esc(channel) + ' · ' + action + esc(blocked) + '</div>';
  }
  if (g.phase === 'manual_override') return '<div class="acct-guard warn">' + esc(channel) + ' · 人工接管</div>';
  if (g.phase === 'external') return '<div class="acct-guard">' + esc(channel) + ' · 外部禁用</div>';
  return '';
}

function renderGuardFooter(a){
  const g = a.guard;
  if (!g) return '';
  if (g.bound === false) return '<div class="acct-foot"><div class="acct-guard warn">未绑定渠道</div></div>';
  const channel = '渠道 #' + esc(g.channelId);
  let badge = renderGuardBadge(g);
  if (!badge) badge = '<div class="acct-guard ok">' + channel + ' · 正常</div>';
  const status = Number(g.status);
  const disabled = status === 2 || status === 3 || (!Number.isFinite(status) && (g.phase === 'disabled_by_guard' || g.phase === 'external'));
  const mk = (action, label, cls, title) => '<button class="acct-action ' + cls + '" type="button" data-index="' + a.index + '" data-action="' + action + '" title="' + esc(title) + '">' + label + '</button>';
  let actions = '';
  if (!disabled){
    actions = mk('disable', '禁用', 'disable', '手动禁用渠道 #' + g.channelId);
  } else {
    actions = mk('enable', '启用', 'enable', '立即启用渠道 #' + g.channelId);
    if (g.adopted) actions += mk('release', '放弃接管', 'release', '放弃接管，保持禁用');
    else if (status === 2 && g.phase === 'external') actions += mk('adopt', '接管', 'adopt', '接管外部禁用，额度恢复后自动启用');
  }
  return '<div class="acct-foot">' + badge + actions + '</div>';
}

function renderAccount(a){
  const h = a.health || {};
  const limit = a.guard && Number.isFinite(Number(a.guard.disableAtPercent)) ? Number(a.guard.disableAtPercent) : quotaLimit();
  const role = a.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '';
  let body;
  if (a.kind === 'disabled'){
    body = '<div class="acct-note">此 Key 已停用，未调用远程接口。</div>';
  } else if (a.kind === 'error'){
    body = '<div class="acct-note badge-err">' + esc(h.message || a.error || '远程检查失败') + '</div>';
  } else {
    const rows = [['rolling','5 小时'],['weekly','本周'],['monthly','本月']].map(([key, label]) => {
      const win = a.usage[key];
      const remain = Math.max(0, Math.min(100, 100 - win.percent));
      const limited = win.status === 'rate-limited';
      const empty = limited || remain <= limit;
      return '<div class="win' + (limited ? ' limited' : '') + (empty ? ' zero' : '') + '" title="' + esc(label + '窗口重置 ' + fmtResetFull(win.resetsAt)) + '">'
        + '<span class="win-lab">' + label + '</span>'
        + '<span class="wbar"><i class="' + (limited ? 'red' : remainingClass(remain)) + '" style="width:' + remain + '%"></i></span>'
        + '<span class="win-val">' + fmtPct(remain) + '</span>'
        + '<span class="win-rst">' + (limited ? '限流' : esc(shortReset(win.resetsAt))) + '</span>'
        + '</div>';
    }).join('');
    body = '<div class="wins">' + rows + '</div>';
  }

  const external = !!(a.guard && a.guard.phase === 'external');
  const adopted = !!(a.guard && a.guard.adopted);
  const cardAlert = external || adopted || (a.kind === 'ok' && ['rolling','weekly','monthly'].some((key) => {
    const win = a.usage[key];
    return win.status === 'rate-limited' || (100 - win.percent) <= limit;
  }));
  const card = el('article', 'acct acct-' + (h.state || 'disabled') + (cardAlert ? ' noquota' : ''));
  card.dataset.index = a.index;
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(a.index + 1) + '</span>'
    + '<div class="nm-wrap"><button class="nm-btn" type="button" data-index="' + a.index + '" title="重命名" aria-label="重命名 ' + esc(a.label) + '">' + esc(a.label) + '</button></div>'
    + '<button class="acct-refresh" type="button" data-index="' + a.index + '" title="单独刷新此账户" aria-label="单独刷新 ' + esc(a.label) + '">'
    + '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 6.2A5.4 5.4 0 1 0 13.6 9.4"/><path d="M13.4 2.8v3.6H9.8"/></svg>'
    + '</button>'
    + '<span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(a.keyHint) + '</span>' + role + (adopted ? '<span class="adopt-tag" title="守卫已接管，额度恢复后自动启用">已接管</span>' : '') + '<span class="nm-hint">重命名</span></div>'
    + body
    + renderGuardFooter(a);
  return card;
}

function monitorRow(a){
  const h = a.health || {};
  const statusCode = a.statusCode == null ? '-' : String(a.statusCode);
  const tr = document.createElement('tr');
  tr.dataset.index = a.index;
  tr.innerHTML = '<td class="t-sess"><div class="tt"><span>' + esc(a.label) + '</span><span class="pp">' + esc(a.keyHint) + '</span></div></td>'
    + '<td><span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span></td>'
    + '<td class="monitor-message">' + esc(h.message || '-') + '</td>'
    + '<td class="num tok">' + esc(fmtLatency(a.latencyMs)) + '</td>'
    + '<td>' + esc(statusCode) + '</td>';
  return tr;
}

function renderMonitor(accounts, health, fetchedAt){
  renderHealthCards(health);
  $('#monitorMeta').textContent = '本轮远程检查：' + fmtChecked(fetchedAt);
  const body = $('#monitorBody'); body.innerHTML = '';
  const empty = $('#monitorEmpty');
  if (!accounts.length){
    empty.hidden = false;
    empty.textContent = '添加 Key 后，会显示每个 Key 的远程检查结果。';
    tableSignature = '';
    return;
  }
  empty.hidden = true;
  const frag = document.createDocumentFragment();
  for (const a of accounts) frag.appendChild(monitorRow(a));
  body.appendChild(frag);
  tableSignature = accounts.map((a) => a.index + ':' + a.fingerprint).join('|');
}

function placeholderCard(meta){
  const role = meta.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '';
  const card = el('article', 'acct acct-loading');
  card.dataset.index = meta.index;
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(meta.index + 1) + '</span>'
    + '<div class="nm-wrap"><span class="nm-static" title="' + esc(meta.label) + '">' + esc(meta.label) + '</span></div>'
    + '<span class="health-tag off">检查中</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(meta.keyHint) + '</span>' + role + '</div>'
    + '<div class="acct-note">正在读取远程额度…</div>';
  return card;
}

function placeholderRow(meta){
  const tr = document.createElement('tr');
  tr.dataset.index = meta.index;
  tr.dataset.loading = '1';
  tr.innerHTML = '<td class="t-sess"><div class="tt"><span>' + esc(meta.label) + '</span><span class="pp">' + esc(meta.keyHint) + '</span></div></td>'
    + '<td><span class="health-tag off">检查中</span></td>'
    + '<td class="monitor-message">正在读取远程额度…</td>'
    + '<td class="num tok">-</td><td>-</td>';
  return tr;
}

function ensureCards(meta){
  const wrap = $('#accountCards');
  const sig = meta.map((m) => m.index + ':' + m.fingerprint).join('|');
  if (!meta.length){
    wrap.innerHTML = '';
    wrap.appendChild(el('div', 'empty', '尚未配置 Go API Key。添加后，面板会对每个 Key 独立进行远程额度与健康检查。'));
    cardSignature = '';
    return;
  }
  if (cardSignature === sig && wrap.querySelectorAll('.acct').length === meta.length) return;
  wrap.innerHTML = '';
  for (const m of meta) wrap.appendChild(placeholderCard(m));
  cardSignature = sig;
}

function ensureTable(meta){
  const body = $('#monitorBody');
  const empty = $('#monitorEmpty');
  if (!meta.length){
    body.innerHTML = '';
    empty.hidden = false;
    empty.textContent = '添加 Key 后，会显示每个 Key 的远程检查结果。';
    tableSignature = '';
    return;
  }
  empty.hidden = true;
  const sig = meta.map((m) => m.index + ':' + m.fingerprint).join('|');
  if (tableSignature === sig && body.querySelectorAll('tr').length === meta.length) return;
  body.innerHTML = '';
  for (const m of meta) body.appendChild(placeholderRow(m));
  tableSignature = sig;
}

function replaceCard(row){
  if (editingIndex === row.index){ pendingCardRows.set(row.index, row); return; }
  const wrap = $('#accountCards');
  const empty = wrap.querySelector('.empty');
  if (empty) empty.remove();
  const card = renderAccount(row);
  const old = wrap.querySelector('.acct[data-index="' + row.index + '"]');
  if (old){ old.replaceWith(card); return; }
  const next = [...wrap.querySelectorAll('.acct')].find((node) => Number(node.dataset.index) > row.index);
  wrap.insertBefore(card, next || null);
}

function replaceRow(row){
  const body = $('#monitorBody');
  const empty = $('#monitorEmpty');
  if (empty) empty.hidden = true;
  const tr = monitorRow(row);
  const old = body.querySelector('tr[data-index="' + row.index + '"]');
  if (old){ old.replaceWith(tr); return; }
  const next = [...body.querySelectorAll('tr')].find((node) => Number(node.dataset.index) > row.index);
  body.insertBefore(tr, next || null);
}

function startStream(payload){
  const meta = payload.accounts || [];
  const total = Number(payload.total) || meta.length;
  state.partial = { startedAt: payload.startedAt || Date.now(), total, meta, rows: new Array(total), received: 0 };
  ensureCards(meta);
  ensureTable(meta);
  document.querySelectorAll('#accountCards .acct:not(.acct-loading)').forEach((node) => node.classList.add('checking'));
  $('#quotaMeta').textContent = total ? ('正在检查 0/' + total + ' …') : '';
  $('#monitorMeta').textContent = total ? '正在检查…' : '';
}

function applyAccount(row){
  const p = state.partial;
  if (!p) return;
  const idx = Number(row.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= p.total) return;
  if (!p.rows[idx]) p.received += 1;
  p.rows[idx] = row;
  if (p.meta[idx]){ p.meta[idx].label = row.label; p.meta[idx].keyHint = row.keyHint; }
  replaceCard(row);
  replaceRow(row);
  $('#quotaMeta').textContent = '正在检查 ' + p.received + '/' + p.total + ' …';
  $('#monitorMeta').textContent = '正在检查 ' + p.received + '/' + p.total;
}

function finishStream(payload){
  const p = state.partial;
  const accounts = payload.accounts || (p ? p.rows.filter(Boolean) : []);
  const aggregate = payload.aggregate || computeAggregate(accounts, accounts.length);
  const usage = { fetchedAt: payload.fetchedAt || Date.now(), accounts, aggregate };
  state.usage = usage;
  for (const row of accounts){
    const card = document.querySelector('.acct[data-index="' + row.index + '"]');
    if (!card || card.classList.contains('acct-loading')) replaceCard(row);
    const tr = document.querySelector('#monitorBody tr[data-index="' + row.index + '"]');
    if (!tr || tr.dataset.loading === '1') replaceRow(row);
  }
  document.querySelectorAll('#accountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
  renderAggCards(aggregate);
  $('#quotaMeta').textContent = accounts.length ? (accounts.length + ' 个 Key，更新于 ' + new Date(usage.fetchedAt).toLocaleTimeString('zh-CN')) : '';
  renderMonitor(accounts, aggregate.health, usage.fetchedAt);
  state.partial = null;
  for (const [idx, row] of [...pendingCardRows]){
    if (idx === editingIndex) continue;
    pendingCardRows.delete(idx);
    replaceCard(row);
  }
}

/* ---------- rename in place ---------- */
const cardsEl = $('#accountCards');
cardsEl.addEventListener('click', (e) => {
  const actionBtn = e.target.closest('.acct-action');
  if (actionBtn){ e.preventDefault(); e.stopPropagation(); manualChannel(Number(actionBtn.dataset.index), actionBtn.dataset.action, actionBtn); return; }
  const refresh = e.target.closest('.acct-refresh');
  if (refresh){ e.preventDefault(); refreshOne(Number(refresh.dataset.index), refresh); return; }
  const btn = e.target.closest('.nm-btn');
  if (!btn) return;
  beginRename(Number(btn.dataset.index));
});

function applySingleRow(row){
  if (state.usage && Array.isArray(state.usage.accounts)){
    const at = state.usage.accounts.findIndex((a) => a.index === row.index);
    if (at >= 0) state.usage.accounts[at] = row;
    const aggregate = computeAggregate(state.usage.accounts, state.usage.accounts.length);
    state.usage.aggregate = aggregate;
    renderAggCards(aggregate);
    renderHealthCards(aggregate.health);
  }
  replaceCard(row);
  replaceRow(row);
}

async function manualChannel(index, action, btn){
  if (!btn || btn.disabled) return;
  const acct = findAccount(index);
  const g = acct && acct.guard;
  if (!acct || !g || g.bound === false || !g.channelId){ toast('该账户尚未绑定渠道', true); return; }
  const verbs = { disable: '禁用', enable: '启用', adopt: '接管', release: '放弃接管' };
  const verb = verbs[action] || action;
  if (action === 'disable' && !window.confirm('确定要手动禁用渠道 #' + g.channelId + '（' + acct.label + '）吗？')) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    let result;
    if (action === 'adopt') result = await guardPost('/api/guard/adopt', { fingerprint: acct.fingerprint });
    else if (action === 'release') result = await guardPost('/api/guard/release', { fingerprint: acct.fingerprint });
    else result = await guardPost('/api/guard/action', { fingerprint: acct.fingerprint, action });
    if (action === 'adopt') toast('已接管渠道 #' + g.channelId + '，额度恢复后自动启用');
    else if (action === 'release') toast('已放弃接管渠道 #' + g.channelId + '，保持禁用');
    else toast((result && result.changed ? '已' : '已提交：') + verb + '渠道 #' + g.channelId);
    await loadGuardStatus();
    await refreshAll();
  } catch (e) {
    toast(verb + '失败：' + e.message, true);
  } finally {
    if (btn.isConnected){ btn.disabled = false; btn.textContent = old; }
  }
}

async function refreshOne(index, btn){
  if (state.partial){ toast('正在整轮检查，稍后再单独刷新'); return; }
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('spinning');
  try {
    const res = await fetch('/api/monitor/account?index=' + encodeURIComponent(index), { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.row) throw new Error(data.error || ('HTTP ' + res.status));
    applySingleRow(data.row);
  } catch (e) {
    toast('单独刷新失败：' + e.message, true);
  } finally {
    if (btn.isConnected){ btn.disabled = false; btn.classList.remove('spinning'); }
  }
}

function findAccount(index){
  if (state.partial && state.partial.rows[index]) return state.partial.rows[index];
  return ((state.usage && state.usage.accounts) || []).find((a) => a.index === index);
}
function normalizeLabel(v){ return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 60); }

function applyAccountLabel(acct, label){
  acct.label = label;
  const card = cardsEl.querySelector('.acct[data-index="' + acct.index + '"]');
  if (card){
    const btn = card.querySelector('.nm-btn');
    if (btn){ btn.textContent = label; btn.setAttribute('aria-label', '重命名 ' + label); }
  }
  const cell = document.querySelector('#monitorBody tr[data-index="' + acct.index + '"] .tt > span:first-child');
  if (cell) cell.textContent = label;
}

function applyPendingCard(index){
  const row = pendingCardRows.get(index);
  if (!row) return;
  pendingCardRows.delete(index);
  replaceCard(row);
}

function beginRename(index){
  if (editingIndex !== -1) return;
  const acct = findAccount(index);
  if (!acct) return;
  const card = cardsEl.querySelector('.acct[data-index="' + index + '"]');
  const btn = card && card.querySelector('.nm-btn');
  if (!btn) return;

  editingIndex = index;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'nm-input';
  input.maxLength = 60;
  input.value = acct.label;
  input.spellcheck = false;
  input.setAttribute('aria-label', '账户名称');
  btn.hidden = true;
  btn.after(input);
  input.focus();
  input.select();

  let settled = false;
  const finish = (commit) => {
    if (settled) return;
    settled = true;
    const value = input.value;
    input.remove();
    btn.hidden = false;
    editingIndex = -1;
    const label = normalizeLabel(value);
    if (commit && label !== acct.label) commitRename(acct, label);
    applyPendingCard(index);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter'){ e.preventDefault(); finish(true); }
    else if (e.key === 'Escape'){ e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

async function commitRename(acct, label){
  const previous = acct.label;
  applyAccountLabel(acct, label || ('Account ' + (acct.index + 1)));
  try {
    const res = await fetch('/api/accounts', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, label, keyHint: acct.keyHint })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    applyAccountLabel(acct, data.account.label);
    toast('已重命名为「' + data.account.label + '」');
  } catch (err) {
    applyAccountLabel(acct, previous);
    toast('重命名失败：' + err.message, true);
  }
}

/* ---------- data ---------- */
function parseSse(raw){
  let event = 'message', data = '';
  for (const line of raw.split('\n')){
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return null;
  try { return { event, data: JSON.parse(data) }; } catch (e) { return null; }
}

async function loadUsage(signal, seq){
  const res = await fetch('/api/monitor/stream', { cache: 'no-store', signal });
  if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  while (true){
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0){
      const raw = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (seq !== refreshSeq) return false;
      const evt = parseSse(raw);
      if (!evt) continue;
      if (evt.event === 'start') startStream(evt.data);
      else if (evt.event === 'account') applyAccount(evt.data);
      else if (evt.event === 'done'){ finishStream(evt.data); sawDone = true; }
      else if (evt.event === 'error') throw new Error(evt.data && evt.data.message ? evt.data.message : '远程检查失败');
    }
  }
  return sawDone;
}

async function loadHealth(){
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    const h = await r.json();
    $('#paths').textContent = '账户文件：' + h.accountsFile + ' · 数据来源：远程 OpenCode 额度接口';
  } catch (e) {}
}
let countdownTimer = null, refreshTimer = null, remain = refreshSeconds;
function startCountdown(){
  clearInterval(countdownTimer);
  remain = refreshSeconds;
  $('#countdown').textContent = remain + 's';
  countdownTimer = setInterval(() => {
    remain -= 1;
    if (remain <= 0) remain = refreshSeconds;
    $('#countdown').textContent = remain + 's';
  }, 1000);
}
function scheduleRefreshTimer(){
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(refreshAll, refreshSeconds * 1000);
}
function applyRefreshSeconds(seconds, persist){
  const n = Math.round(Number(seconds));
  if (!Number.isFinite(n) || n < 15 || n > 3600) return false;
  refreshSeconds = n;
  if (persist !== false){
    try { localStorage.setItem(REFRESH_STORAGE_KEY, String(n)); } catch (e) {}
  }
  scheduleRefreshTimer();
  startCountdown();
  return true;
}
async function refreshAll(){
  const seq = ++refreshSeq;
  if (activeController) activeController.abort();
  const controller = new AbortController();
  activeController = controller;
  const dot = $('#liveDot'), text = $('#liveText');
  dot.className = 'dot';
  text.textContent = '正在检查…';
  let ok = false;
  try {
    ok = await loadUsage(controller.signal, seq);
  } catch (e) {
    if (e.name === 'AbortError' || seq !== refreshSeq) return;
    console.error('monitor', e);
    ok = false;
  }
  if (seq !== refreshSeq) return;
  if (ok){
    dot.className = 'dot on';
    text.textContent = '远程在线 ' + new Date().toLocaleTimeString('zh-CN');
  } else {
    dot.className = 'dot err';
    text.textContent = '远程检查失败';
    document.querySelectorAll('#accountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
    if (!state.usage && !state.partial){
      const wrap = $('#accountCards');
      if (wrap && !wrap.querySelector('.acct')) wrap.innerHTML = '<div class="empty">远程检查失败，稍后自动重试或点击「刷新」。</div>';
    }
  }
  if (activeController === controller) activeController = null;
  startCountdown();
  scheduleRefreshTimer();
}
$('#refreshBtn').addEventListener('click', refreshAll);
loadHealth();
$('#countdown').textContent = refreshSeconds + 's';
refreshAll();

/* ---------- add-key modal ---------- */
const mask = $('#modalMask');
const formMsg = $('#formMsg');
function setMsg(text, kind){ formMsg.textContent = text || ''; formMsg.className = 'form-msg' + (kind ? ' ' + kind : ''); }
async function loadExisting(){
  const list = $('#existingList');
  try {
    const r = await fetch('/api/accounts', { cache: 'no-store' });
    const d = await r.json();
    const accts = d.accounts || [];
    $('#existingCount').textContent = '(' + accts.length + ')';
    list.innerHTML = '';
    if (!accts.length) { list.appendChild(el('div', 'ex-empty', '还没有 Key，添加后会显示在这里。')); return; }
    for (const a of accts){
      const row = el('div', 'ex-item');
      const role = a.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '<span class="role-tag">主账户</span>';
      row.innerHTML = '<span class="idx">' + pad2(a.index + 1) + '</span><span class="nm" title="' + esc(a.label) + '">' + esc(a.label) + '</span>' + (a.enabled ? '' : '<span class="role-tag">停用</span>') + role + '<span class="kh">' + esc(a.keyHint) + '</span>'
        + '<button class="btn ex-del" type="button" title="从账户池删除该 Key">删除</button>';
      row.querySelector('.ex-del').addEventListener('click', (e) => deleteAccount(a, e.currentTarget));
      list.appendChild(row);
    }
  } catch (e) {
    list.innerHTML = '<div class="ex-empty">读取 Key 列表失败：' + esc(e.message) + '</div>';
  }
}

async function deleteAccount(acct, btn){
  if (deleteBusy) return;
  const label = acct.label || ('Account ' + (acct.index + 1));
  const message = '确定删除「' + label + '」（' + (acct.keyHint || '') + '）？\n\n'
    + '该 Key 会从账户文件移除；如已绑定 new-api 渠道，绑定也会一并解除（渠道当前状态不变）。'
    + '\n\n此操作不可撤销。';
  if (!window.confirm(message)) return;
  deleteBusy = true;
  document.querySelectorAll('#existingList .ex-del').forEach((b) => { b.disabled = true; });
  if (btn) btn.textContent = '删除中…';
  try {
    const res = await fetch('/api/accounts', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, keyHint: acct.keyHint })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    let msg = '已删除「' + ((data.account && data.account.label) || label) + '」';
    if (data.binding) msg += '，已解绑渠道 #' + data.binding.channelId;
    if (data.account && Number.isInteger(data.account.remaining)) msg += '，账户池剩余 ' + data.account.remaining + ' 个 Key';
    if (data.bindingError) toast(msg + '；解绑失败：' + data.bindingError, true);
    else toast(msg);
    showRestartBanner('已删除 Key。若 OpenCode 正在运行，请重启它以同步账户池。');
    await loadExisting();
    await loadGuardStatus();
    if (guardOpen) renderGuardBindings();
    refreshAll();
  } catch (err) {
    toast('删除失败：' + err.message, true);
  } finally {
    deleteBusy = false;
    document.querySelectorAll('#existingList .ex-del').forEach((b) => { b.disabled = false; });
    if (btn && btn.isConnected) btn.textContent = '删除';
  }
}
function openModal(){
  mask.hidden = false;
  setMsg('');
  $('#accKey').value = '';
  $('#accLabel').value = '';
  $('#accRole').value = 'primary';
  $('#accKey').type = 'password';
  $('#toggleKey').textContent = '显示';
  loadExisting();
  setTimeout(() => $('#accKey').focus(), 50);
}
function closeModal(){ mask.hidden = true; }
async function saveAccount(){
  const apiKey = $('#accKey').value.trim(), label = $('#accLabel').value.trim(), role = $('#accRole').value;
  if (!apiKey) { setMsg('请先粘贴 API Key。', 'err'); $('#accKey').focus(); return; }
  if (/\s/.test(apiKey)) { setMsg('API Key 不应包含空格，请检查。', 'err'); return; }
  const btn = $('#saveBtn'), old = btn.textContent;
  btn.disabled = true; btn.textContent = '保存中…'; setMsg('');
  try {
    const r = await fetch('/api/accounts', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ apiKey, label, role }) });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
    setMsg('已保存：' + d.account.label + ' · 将立即远程检查', 'ok');
    $('#accKey').value = ''; $('#accLabel').value = ''; $('#accRole').value = 'primary';
    await loadExisting();
    showRestartBanner();
    refreshAll();
  } catch (e) { setMsg('保存失败：' + e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = old; }
}
function showRestartBanner(text){
  const b = $('#restartBanner');
  b.hidden = false;
  $('#restartText').textContent = text || '已添加 Key。面板已开始远程检查；若需让 OpenCode 使用该 Key 轮换，请重启 OpenCode。';
}
$('#bannerClose').addEventListener('click', () => { $('#restartBanner').hidden = true; });
$('#addBtn').addEventListener('click', openModal);
$('#modalClose').addEventListener('click', closeModal);
mask.addEventListener('click', (e) => { if (e.target === mask) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !mask.hidden) closeModal(); });
$('#toggleKey').addEventListener('click', () => {
  const key = $('#accKey');
  if (key.type === 'password') { key.type = 'text'; $('#toggleKey').textContent = '隐藏'; }
  else { key.type = 'password'; $('#toggleKey').textContent = '显示'; }
});
$('#saveBtn').addEventListener('click', saveAccount);
$('#accKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAccount(); });
/* ---------- new-api channel guard ---------- */
const GUARD_ACTION_LABELS = {
  disable: '已禁用', enable: '已恢复', 'plan-disable': '将禁用', 'plan-enable': '将恢复',
  override: '人工接管', rearm: '重新接管', external: '外部禁用',
  'manual-disable': '手动禁用', 'manual-enable': '手动恢复', adopt: '接管', release: '放弃接管', error: '执行失败'
};

function guardMsg(id, text, kind){
  const node = $(id); if (!node) return;
  node.textContent = text || '';
  node.className = 'fhint' + (kind ? ' ' + kind : '');
}

async function guardFetch(path, opts){
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function guardPost(path, body){
  return guardFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
}

function updateGuardDot(){
  const dot = $('#guardDot'); if (!dot) return;
  dot.className = 'guard-dot';
  if (!guardStatus){ dot.title = '渠道联动状态读取中'; return; }
  const conn = guardStatus.connection || {};
  const tested = Number(conn.testedAt) > 0;
  const testFailed = guardStatus.configured && tested && conn.ok === false;
  if (guardStatus.lastError || testFailed) dot.classList.add('bad');
  else if (!guardStatus.configured || !guardStatus.enabled) { /* neutral */ }
  else if (guardStatus.dryRun) dot.classList.add('dry');
  else dot.classList.add('ok');
  dot.title = !guardStatus.configured ? '渠道联动未配置'
    : guardStatus.lastError ? ('渠道联动错误：' + guardStatus.lastError)
    : testFailed ? ('渠道联动连接失败：' + (conn.message || '未知错误'))
    : !guardStatus.enabled ? '渠道联动已暂停'
    : guardStatus.dryRun ? '渠道联动演练中'
    : '渠道联动运行中';
}

async function loadGuardStatus(){
  try {
    const previousLimit = guardStatus ? Number(guardStatus.disableAtPercent) : 1;
    guardStatus = await guardFetch('/api/guard/status', { cache: 'no-store' });
    updateGuardDot();
    if (guardStatus && Number(guardStatus.disableAtPercent) !== previousLimit){
      const rows = (state.partial && state.partial.rows) || (state.usage && state.usage.accounts) || [];
      for (const row of rows) if (row) replaceCard(row);
    }
    if (guardOpen) renderGuardMeta();
    return guardStatus;
  } catch (e) {
    updateGuardDot();
    return null;
  }
}

function fillGuardForm(){
  const s = guardStatus || {};
  if ($('#guardBaseUrl')) $('#guardBaseUrl').value = s.baseUrl || '';
  if ($('#guardEnabled')) $('#guardEnabled').checked = !!s.enabled;
  if ($('#guardAutoRestore')) $('#guardAutoRestore').checked = s.autoRestore !== false;
  if ($('#guardDryRun')) $('#guardDryRun').checked = s.dryRun !== false;
  if ($('#guardDisableAt')) $('#guardDisableAt').value = s.disableAtPercent != null ? s.disableAtPercent : 1;
  if ($('#guardRestoreAt')) $('#guardRestoreAt').value = s.restoreAtPercent != null ? s.restoreAtPercent : 2;
  if ($('#guardChecks')) $('#guardChecks').value = s.restoreChecks != null ? s.restoreChecks : 2;
  if ($('#guardCooldown')) $('#guardCooldown').value = s.cooldownMinutes != null ? s.cooldownMinutes : 5;
  if ($('#guardInterval')) $('#guardInterval').value = Math.round(((s.checkIntervalMs || 60000) / 1000));
  if ($('#pageRefreshSeconds')) $('#pageRefreshSeconds').value = refreshSeconds;
}

function renderGuardMeta(){
  const s = guardStatus || {};
  const conn = $('#guardConn');
  if (conn){
    const ok = s.connection && s.connection.ok;
    conn.className = 'conn' + (ok ? ' ok' : (s.configured ? ' bad' : ''));
    conn.textContent = ok ? ('已连接 · ' + (s.connection.channelCount || 0) + ' 个渠道')
      : (s.configured ? ((s.connection && s.connection.message) || '未测试') : '未配置');
    conn.title = conn.textContent;
  }
  const patState = $('#guardPatState');
  if (patState){
    if (guardPatClearPending){ patState.textContent = '保存后清除 PAT'; patState.className = 'fhint bad'; }
    else if (s.patSet){ patState.textContent = '已保存 ' + s.patMasked; patState.className = 'fhint'; }
    else { patState.textContent = '尚未保存'; patState.className = 'fhint'; }
  }
  const policy = $('#guardPolicyState');
  if (policy){
    policy.className = 'conn' + (s.enabled ? (s.dryRun ? ' warn' : ' ok') : '');
    policy.textContent = s.enabled ? (s.dryRun ? '演练中' : '运行中') : '未启用';
  }
  const last = $('#guardLastCheck');
  if (last) last.textContent = s.lastCheckAt ? ('检查于 ' + new Date(s.lastCheckAt).toLocaleTimeString('zh-CN')) : '';
  syncGuardBulkActions();
  if (s.stateMismatch) guardMsg('#guardTestMsg', '状态与服务地址不匹配，请重新保存配置并绑定渠道。', 'bad');
  renderGuardLog(s.actions || []);
}

function renderGuardLog(actions){
  const wrap = $('#guardLog'); if (!wrap) return;
  if (!actions.length){ wrap.innerHTML = '<div class="fhint">还没有动作记录。</div>'; return; }
  const rows = actions.slice(0, 30).map((a) => {
    const time = new Date(a.at).toLocaleTimeString('zh-CN');
    const label = GUARD_ACTION_LABELS[a.action] || a.action;
    const name = (a.label || a.channelName || '未知账户') + (a.channelId ? ' #' + a.channelId : '');
    const reason = Array.isArray(a.reason) && a.reason.length ? a.reason.map(windowName).join('/') + ' 用完' : '';
    const right = a.message || reason || (a.dryRun ? '演练' : '');
    return '<div class="log-row' + (a.ok === false ? ' err' : '') + '">'
      + '<span class="t">' + esc(time) + '</span>'
      + '<span class="a">' + esc(label + ' · ' + name) + '</span>'
      + '<span class="r">' + esc(right) + '</span></div>';
  }).join('');
  wrap.innerHTML = rows;
}

async function loadGuardChannels(force){
  const data = await guardFetch('/api/guard/channels' + (force ? '?force=1' : ''), { cache: 'no-store' });
  guardChannels = data.channels || [];
  return guardChannels;
}

async function openGuard(){
  if (mask && !mask.hidden) closeModal();
  $('#drawerMask').hidden = false;
  guardOpen = true;
  guardPatClearPending = false;
  if ($('#guardPat')) $('#guardPat').value = '';
  if ($('#guardAutomatchWarn')) $('#guardAutomatchWarn').hidden = true;
  guardMsg('#guardAutomatchMsg', '');
  guardMsg('#guardTestMsg', '');
  await loadGuardStatus();
  fillGuardForm();
  renderGuardMeta();
  if (!(guardStatus && guardStatus.configured)){
    guardChannels = [];
    renderGuardBindings();
    guardMsg('#guardAutomatchMsg', '保存 new-api 地址和 PAT 后即可刷新并绑定渠道。', '');
    return;
  }
  try {
    await loadGuardChannels(false);
    renderGuardBindings();
  } catch (e) {
    renderGuardBindings();
    guardMsg('#guardTestMsg', e.message, 'bad');
  }
}
function closeGuard(){ $('#drawerMask').hidden = true; guardOpen = false; }

function syncGuardBulkActions(){
  const btn = $('#guardUnbindAll'); if (!btn) return;
  const count = ((guardStatus && guardStatus.bindings) || []).length;
  btn.disabled = count === 0;
  btn.title = count ? ('解除全部 ' + count + ' 个账户的渠道绑定') : '当前没有渠道绑定';
  btn.textContent = count ? '一键解绑 (' + count + ')' : '一键解绑';
}

function renderGuardBindings(){
  const wrap = $('#guardBindings'); if (!wrap) return;
  const s = guardStatus || {};
  const accounts = s.accounts || [];
  const bindings = s.bindings || [];
  syncGuardBulkActions();
  const byFp = new Map(bindings.map((b) => [b.fingerprint, b]));
  const channelById = new Map(guardChannels.map((c) => [c.id, c]));
  if (!accounts.length){ wrap.innerHTML = '<div class="fhint">还没有账户。</div>'; return; }
  const used = new Set();
  const rows = [];
  for (const account of accounts){
    const binding = byFp.get(account.fingerprint);
    used.add(account.fingerprint);
    const state = binding && binding.state ? binding.state : null;
    const channel = binding ? channelById.get(binding.channelId) : null;
    let stateText = '未绑定', stateCls = '';
    if (binding){
      if (binding.accountExists === false){ stateText = '账户不存在'; stateCls = 'bad'; }
      else if (!channel && guardChannels.length){ stateText = '绑定失效'; stateCls = 'bad'; }
      else if (state && state.phase === 'disabled_by_guard'){ stateText = '已禁用'; stateCls = 'bad'; }
      else if (state && state.phase === 'manual_override'){ stateText = '人工接管'; stateCls = 'warn'; }
      else if (state && state.phase === 'external'){ stateText = '外部禁用'; stateCls = ''; }
      else if (state && state.planned && state.planned.action === 'disable'){ stateText = '将禁用'; stateCls = 'warn'; }
      else if (state && state.planned && state.planned.action === 'enable'){ stateText = '将恢复'; stateCls = 'warn'; }
      else { stateText = '正常'; stateCls = 'ok'; }
    }
    const list = guardChannels.length ? guardChannels : (binding && binding.channel ? [binding.channel] : []);
    const options = ['<option value="">选择渠道…</option>'];
    for (const ch of list){
      options.push('<option value="' + ch.id + '"' + (binding && binding.channelId === ch.id ? ' selected' : '') + '>#' + ch.id + ' ' + esc(ch.name || '') + '</option>');
    }
    if (binding && !list.some((c) => c.id === binding.channelId)){
      options.push('<option value="' + binding.channelId + '" selected>#' + binding.channelId + ' ' + esc(binding.name || '') + '（已失效）</option>');
    }
    const row = document.createElement('div');
    row.className = 'bind-row';
    row.innerHTML = '<div class="bind-acc"><span class="idx">' + pad2(account.index + 1) + '</span><span class="nm" title="' + esc(account.label) + '">' + esc(account.label) + '</span><span class="kh">' + esc(account.keyHint) + '</span></div>'
      + '<div class="bind-sel"><select class="input">' + options.join('') + '</select></div>'
      + '<div class="bind-status"><span class="bind-state ' + stateCls + '">' + stateText + '</span>' + (binding ? '<button class="btn bind-x" type="button">解绑</button>' : '') + '</div>';
    const select = row.querySelector('select');
    if (!guardChannels.length) select.disabled = true;
    select.addEventListener('change', () => {
      const value = Number(select.value);
      if (value) bindGuardChannel(account.fingerprint, value, select);
    });
    const unbind = row.querySelector('.bind-x');
    if (unbind) unbind.addEventListener('click', () => unbindGuardChannel(account.fingerprint));
    rows.push(row);
  }
  for (const binding of bindings){
    if (used.has(binding.fingerprint)) continue;
    const row = document.createElement('div');
    row.className = 'bind-row';
    row.innerHTML = '<div class="bind-acc"><span class="nm">账户已移除</span><span class="kh">' + esc(binding.keyHint || '') + '</span></div>'
      + '<div class="bind-sel"><select class="input" disabled><option>#' + binding.channelId + ' ' + esc(binding.name || '') + '</option></select></div>'
      + '<div class="bind-status"><span class="bind-state bad">孤立绑定</span><button class="btn bind-x" type="button">解绑</button></div>';
    row.querySelector('.bind-x').addEventListener('click', () => unbindGuardChannel(binding.fingerprint));
    rows.push(row);
  }
  wrap.innerHTML = '';
  for (const row of rows) wrap.appendChild(row);
}

async function bindGuardChannel(fingerprint, channelId, select){
  if (guardBusy) return;
  guardBusy = true;
  if (select) select.disabled = true;
  try {
    await guardPost('/api/guard/bind', { fingerprint, channelId });
    toast('已绑定渠道 #' + channelId);
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
    refreshAll();
  } catch (e) {
    toast('绑定失败：' + e.message, true);
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
  } finally { guardBusy = false; }
}

async function unbindGuardChannel(fingerprint){
  if (guardBusy) return;
  const binding = ((guardStatus && guardStatus.bindings) || []).find((b) => b.fingerprint === fingerprint);
  const warn = binding && binding.state && binding.state.phase === 'disabled_by_guard'
    ? '该渠道当前由守卫禁用，解绑后不会自动恢复。确定解绑？'
    : '解绑后该渠道不会再被自动管理，确定？';
  if (!window.confirm(warn)) return;
  guardBusy = true;
  try {
    await guardPost('/api/guard/unbind', { fingerprint });
    toast('已解绑');
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
    refreshAll();
  } catch (e) { toast('解绑失败：' + e.message, true); }
  finally { guardBusy = false; }
}

async function unbindAllGuardChannels(){
  if (guardBusy) return;
  const bindings = (guardStatus && guardStatus.bindings) || [];
  if (!bindings.length){ toast('当前没有渠道绑定', true); return; }
  const disabled = bindings.filter((b) => b.state && b.state.phase === 'disabled_by_guard').length;
  const warn = '确定解除全部 ' + bindings.length + ' 个账户的渠道绑定？'
    + (disabled ? '\n\n其中 ' + disabled + ' 个渠道正由守卫禁用，解绑后会保持禁用。' : '')
    + '\n\n解绑后守卫不再自动禁用或恢复这些渠道。';
  if (!window.confirm(warn)) return;
  const btn = $('#guardUnbindAll');
  guardBusy = true;
  if (btn){ btn.disabled = true; btn.textContent = '解绑中…'; }
  try {
    const result = await guardPost('/api/guard/unbind-all', {});
    toast(result.count ? ('已解绑 ' + result.count + ' 个账户的渠道') : '当前没有渠道绑定');
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
    refreshAll();
  } catch (e) {
    toast('一键解绑失败：' + e.message, true);
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
  } finally {
    guardBusy = false;
    syncGuardBulkActions();
  }
}

async function saveGuardConnection(){
  const btn = $('#guardSaveTest');
  const baseUrl = $('#guardBaseUrl').value.trim();
  const pat = $('#guardPat').value.trim();
  if (!baseUrl){ guardMsg('#guardTestMsg', '请填写面板地址。', 'bad'); return; }
  if (!pat && !guardPatClearPending && !(guardStatus && guardStatus.patSet)){ guardMsg('#guardTestMsg', '请填写 PAT。', 'bad'); return; }
  const body = { baseUrl };
  if (guardPatClearPending) body.clearPat = true;
  if (pat) body.pat = pat;
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '保存中…';
  guardMsg('#guardTestMsg', '');
  try {
    const saved = await guardPost('/api/guard/config', body);
    guardPatClearPending = false;
    $('#guardPat').value = '';
    if (saved.clearedBindings) toast('地址已更换，原有绑定已清空，请重新绑定。', true);
    if (!saved.config || !saved.config.patSet){
      await loadGuardStatus();
      fillGuardForm();
      renderGuardMeta();
      guardMsg('#guardTestMsg', 'PAT 已清除，联动已关闭。', 'bad');
      toast('PAT 已清除，联动已关闭', true);
      return;
    }
    btn.textContent = '测试中…';
    const tested = await guardPost('/api/guard/test', {});
    await loadGuardStatus();
    fillGuardForm();
    renderGuardMeta();
    guardMsg('#guardTestMsg', '连接成功 · ' + (tested.connection.channelCount || 0) + ' 个渠道', 'ok');
    toast('new-api 连接成功');
    try {
      await loadGuardChannels(true);
      renderGuardBindings();
    } catch (e) { guardMsg('#guardTestMsg', e.message, 'bad'); }
    refreshAll();
  } catch (e) {
    guardMsg('#guardTestMsg', e.message, 'bad');
    toast('保存失败：' + e.message, true);
    await loadGuardStatus();
    renderGuardMeta();
  } finally { btn.disabled = false; btn.textContent = old; }
}

async function saveGuardPolicy(){
  const btn = $('#guardSavePolicy');
  const body = {
    enabled: $('#guardEnabled').checked,
    autoRestore: $('#guardAutoRestore').checked,
    dryRun: $('#guardDryRun').checked,
    disableAtPercent: Number($('#guardDisableAt').value),
    restoreAtPercent: Number($('#guardRestoreAt').value),
    restoreChecks: Number($('#guardChecks').value),
    cooldownMinutes: Number($('#guardCooldown').value)
  };
  if (body.restoreAtPercent <= body.disableAtPercent){ guardMsg('#guardPolicyMsg', '恢复阈值必须大于禁用阈值。', 'bad'); return; }
  const intervalSec = Number($('#guardInterval').value);
  if (!Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 600){ guardMsg('#guardPolicyMsg', '巡检周期应在 15–600 秒之间。', 'bad'); return; }
  const pageRefreshSec = Number($('#pageRefreshSeconds').value);
  if (!Number.isFinite(pageRefreshSec) || pageRefreshSec < 15 || pageRefreshSec > 3600){ guardMsg('#guardPolicyMsg', '页面刷新周期应在 15–3600 秒之间。', 'bad'); return; }
  body.checkIntervalMs = Math.round(intervalSec * 1000);
  const old = btn.textContent;
  btn.disabled = true;
  try {
    const saved = await guardPost('/api/guard/config', body);
    await loadGuardStatus();
    renderGuardMeta();
    const s = saved.config || guardStatus || {};
    if ($('#guardEnabled')) $('#guardEnabled').checked = !!s.enabled;
    if (body.enabled && !s.enabled){
      guardMsg('#guardPolicyMsg', '已保存，但尚未配置连接，联动保持关闭。', 'bad');
    } else {
      guardMsg('#guardPolicyMsg', s.enabled ? (s.dryRun ? '已保存 · 演练模式，不会修改渠道' : '已保存 · 自动运行') : '已保存 · 未启用', 'ok');
    }
    applyRefreshSeconds(pageRefreshSec);
    toast('策略已保存');
    refreshAll();
  } catch (e) {
    guardMsg('#guardPolicyMsg', e.message, 'bad');
    toast('保存失败：' + e.message, true);
  } finally { btn.disabled = false; btn.textContent = old; }
}

async function adoptAllExternal(){
  const btn = $('#guardAdoptAll'); if (!btn || btn.disabled) return;
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '接管中…';
  try {
    const r = await guardPost('/api/guard/adopt', {});
    toast(r.adopted ? ('已接管 ' + r.adopted + ' 个外部禁用渠道，额度恢复后自动启用') : '没有可接管的外部禁用渠道');
    await loadGuardStatus();
    renderGuardMeta();
    renderGuardBindings();
    await refreshAll();
  } catch (e) {
    toast('接管失败：' + e.message, true);
  } finally { if (btn.isConnected){ btn.disabled = false; btn.textContent = old; } }
}

async function refreshGuardChannels(){
  const btn = $('#guardRefreshChannels');
  const old = btn.textContent;
  btn.disabled = true;
  try {
    await loadGuardChannels(true);
    renderGuardBindings();
    guardMsg('#guardAutomatchMsg', '渠道已刷新 · ' + guardChannels.length + ' 个', 'ok');
  } catch (e) {
    guardMsg('#guardAutomatchMsg', e.message, 'bad');
  } finally { btn.disabled = false; btn.textContent = old; }
}

async function runAutomatch(){
  const btn = $('#guardAutomatchYes');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '匹配中…';
  guardMsg('#guardAutomatchMsg', '正在逐个查询渠道，请稍候…', '');
  try {
    const data = await guardPost('/api/guard/automatch', {});
    const items = data.items || [];
    let bound = 0, failed = 0, manual = 0;
    for (const item of items){
      if (item.status === 'unique'){
        try { await guardPost('/api/guard/bind', { fingerprint: item.fingerprint, channelId: item.matches[0].id }); bound++; }
        catch (e) { failed++; }
      } else if (item.status !== 'bound') {
        manual++;
      }
    }
    await loadGuardStatus();
    renderGuardMeta();
    try { await loadGuardChannels(false); } catch (e) {}
    renderGuardBindings();
    guardMsg('#guardAutomatchMsg', '匹配完成：新绑定 ' + bound + ' 个' + (manual ? '，' + manual + ' 个需手动' : '') + (failed ? '，失败 ' + failed + ' 个' : '') + '。', failed ? 'bad' : 'ok');
    toast('自动匹配完成');
    refreshAll();
  } catch (e) {
    guardMsg('#guardAutomatchMsg', '匹配失败：' + e.message, 'bad');
  } finally {
    btn.disabled = false; btn.textContent = old;
    $('#guardAutomatchWarn').hidden = true;
  }
}

$('#settingsBtn').addEventListener('click', openGuard);
$('#drawerClose').addEventListener('click', closeGuard);
$('#drawerMask').addEventListener('click', (e) => { if (e.target === $('#drawerMask')) closeGuard(); });
$('#guardSaveTest').addEventListener('click', saveGuardConnection);
$('#guardSavePolicy').addEventListener('click', saveGuardPolicy);
$('#guardAutomatch').addEventListener('click', () => {
  const warn = $('#guardAutomatchWarn');
  if (warn) warn.hidden = false;
  guardMsg('#guardAutomatchMsg', '');
});
$('#guardAutomatchYes').addEventListener('click', runAutomatch);
$('#guardAutomatchNo').addEventListener('click', () => {
  const warn = $('#guardAutomatchWarn');
  if (warn) warn.hidden = true;
  guardMsg('#guardAutomatchMsg', '已取消', '');
});
$('#guardRefreshChannels').addEventListener('click', refreshGuardChannels);
$('#guardAdoptAll')?.addEventListener('click', adoptAllExternal);
$('#guardUnbindAll')?.addEventListener('click', unbindAllGuardChannels);
$('#guardCheckNow').addEventListener('click', async () => {
  const btn = $('#guardCheckNow');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '检查中…';
  try {
    const data = await guardPost('/api/guard/check', {});
    await loadGuardStatus();
    renderGuardMeta();
    await refreshAll();
    const result = data.result || {};
    if (result.skipped) toast('未执行：' + ({ disabled: '联动未启用', unconfigured: '未配置连接', busy: '正在检查', mismatch: '地址状态不匹配' }[result.skipped] || result.skipped), true);
    else toast('检查完成：' + (result.checked || 0) + ' 个渠道，' + (result.actions || 0) + ' 个动作');
  } catch (e) {
    toast('检查失败：' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});
loadGuardStatus();
setInterval(loadGuardStatus, 30000);

// 退出登录（仅在服务端启用了登录时显示）
(function () {
  const btn = $('#logoutBtn');
  if (!btn) return;
  fetch('/api/session', { cache: 'no-store' })
    .then(function (res) { if (res.ok) btn.hidden = false; })
    .catch(function () {});
  btn.addEventListener('click', async function () {
    btn.disabled = true;
    try { await fetch('/api/logout', { method: 'POST' }); } catch (e) {}
    location.replace('/login');
  });
})();
