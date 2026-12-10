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
// 手动刷新模式：页面不自动轮询；只有点击「刷新」或单卡 ↻ 才会请求远程接口。
let state = { usage: null, partial: null };
let ccState = { usage: null, partial: null };
let ccCardSignature = '';
let ccTableSignature = '';
let ccRefreshSeq = 0;
let ccActiveController = null;
let ccEditingIndex = -1;
let ccPendingCardRows = new Map();
let modalProvider = 'go';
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
  const agg = { rolling: 0, weekly: 0, monthly: 0, okAccounts: 0, totalAccounts: total, health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0, unknown: 0 } };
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

function renderHealthCards(health, selector){
  const defs = [
    ['正常', health.healthy || 0, '远程接口可用，三个窗口均正常', 'ok'],
    ['需关注', health.warning || 0, '有窗口剩余低于 20%', 'warn'],
    ['严重', health.critical || 0, '窗口限流或剩余低于 10%', 'bad'],
    ['异常', health.error || 0, 'Key、订阅权限或网络检查失败', 'bad'],
    ['停用', health.disabled || 0, '主动跳过远程检查', 'off']
  ];
  if (health.unknown) defs.splice(4, 0, ['待刷新', health.unknown, '尚未查询，点击「刷新」读取远程额度', 'off']);
  const wrap = $(selector || '#healthCards'); if (!wrap) return; wrap.innerHTML = '';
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

function renderGuardBadge(g, hasData){
  if (!g || g.bound === false) return '';
  const guardOn = g.enabled !== undefined ? !!g.enabled : !!(guardStatus && guardStatus.enabled);
  const channel = '渠道 #' + g.channelId;
  const status = Number(g.status);
  if (status === 1) return '<div class="acct-guard ok">' + esc(channel) + ' · 正常</div>';
  if (g.manualDisabled) return '<div class="acct-guard bad">' + esc(channel) + ' · 手动禁用</div>';
  if (hasData && g.planned && g.planned.action === 'enable' && guardOn){
    const blocked = g.planned.blocked === 'quota' ? ' · 等待额度恢复'
      : g.planned.blocked === 'no-data' ? ' · 无额度数据'
      : g.planned.blocked === 'confirm' ? ' · 待确认启用'
      : g.planned.blocked === 'autoRestoreOff' ? ' · 自动恢复已关'
      : g.planned.blocked === 'unchanged' ? ' · 启用未生效'
      : g.dryRun ? ' · 演练' : '';
    return '<div class="acct-guard warn">' + esc(channel) + ' · 将恢复' + esc(blocked) + '</div>';
  }
  if (status === 2 || status === 3) return '<div class="acct-guard bad">' + esc(channel) + ' · 已禁用</div>';
  if (g.phase === 'external' || g.phase === 'disabled_by_guard') return '<div class="acct-guard bad">' + esc(channel) + ' · 已禁用</div>';
  return '<div class="acct-guard">' + esc(channel) + ' · 待检查</div>';
}

function renderGuardFooter(a){
  const g = a.guard;
  // 账号本身停用时不显示渠道操作；绑定渠道的启用/禁用按钮保留，403 也可手动处理。
  if (!g || g.bound === false || a.kind === 'disabled') return '';
  const channel = '渠道 #' + esc(g.channelId);
  const hasData = a.kind === 'ok';
  let badge = renderGuardBadge(g, hasData);
  if (!badge) badge = '<div class="acct-guard ok">' + channel + ' · 正常</div>';
  const statusNum = Number(g.status);
  const known = g.status !== null && g.status !== undefined && Number.isFinite(statusNum);
  const isEnabled = known && statusNum === 1;
  const isDisabled = known && (statusNum === 2 || statusNum === 3);
  const mk = (action, label, cls, title, off) => '<button class="acct-action ' + cls + '" type="button" data-index="' + a.index + '" data-action="' + action + '" title="' + esc(title) + '"' + (off ? ' disabled' : '') + '>' + label + '</button>';
  const actions = mk('enable', '启用', 'enable', '启用渠道 #' + g.channelId, isEnabled)
    + mk('disable', '禁用', 'disable', '禁用渠道 #' + g.channelId, isDisabled);
  return '<div class="acct-foot">' + badge + actions + '</div>';
}

function renderAccount(a){
  const h = a.health || {};
  const limit = a.guard && Number.isFinite(Number(a.guard.disableAtPercent)) ? Number(a.guard.disableAtPercent) : quotaLimit();
  const role = a.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '';
  const accountDisabled = a.enabled === false || a.kind === 'disabled';
  const accountState = '<button class="acct-account-state ' + (accountDisabled ? 'off' : 'on') + '" type="button" data-index="' + a.index + '" title="' + (accountDisabled ? '点击启用该账户，恢复额度查询' : '点击停用该账户，停止额度查询') + '">'
    + (accountDisabled ? '账户停用' : '账户启用') + '</button>';
  let body;
  if (a.kind === 'disabled'){
    body = '<div class="acct-note">此 Key 已停用，未调用远程接口。</div>';
  } else if (a.kind === 'pending'){
    body = '<div class="acct-note">尚未查询，点击「刷新」读取远程额度。</div>';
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

  const guardStatusNum = (a.guard && a.guard.status !== null && a.guard.status !== undefined) ? Number(a.guard.status) : NaN;
  const channelDisabled = !!(a.guard && a.guard.bound !== false && (guardStatusNum === 2 || guardStatusNum === 3 || a.guard.phase === 'external' || a.guard.manualDisabled));
  const is403 = Number(a.statusCode) === 403 || (a.kind === 'error' && /403/.test(String(a.error || h.message || '')));
  const cardAlert = (is403 && channelDisabled) || (a.kind === 'ok' && ['rolling','weekly','monthly'].some((key) => {
    const win = a.usage[key];
    return win.status === 'rate-limited' || (100 - win.percent) <= limit;
  }));
  const card = el('article', 'acct acct-' + (h.state || 'disabled') + (cardAlert ? ' noquota' : ''));
  card.dataset.index = a.index;
  card.dataset.enabled = a.kind === 'disabled' || a.enabled === false ? '0' : '1';
  const refreshBtn = a.kind === 'disabled' ? ''
    : '<button class="acct-refresh" type="button" data-index="' + a.index + '" title="单独刷新此账户（只查这一个 Key）" aria-label="单独刷新 ' + esc(a.label) + '">'
      + '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 6.2A5.4 5.4 0 1 0 13.6 9.4"/><path d="M13.4 2.8v3.6H9.8"/></svg>'
      + '</button>';
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(a.index + 1) + '</span>'
    + '<div class="nm-wrap"><button class="nm-btn" type="button" data-index="' + a.index + '" title="重命名" aria-label="重命名 ' + esc(a.label) + '">' + esc(a.label) + '</button></div>'
    + refreshBtn
    + '<span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(a.keyHint) + '</span>' + role + accountState + '<span class="nm-hint">重命名</span></div>'
    + body
    + renderGuardFooter(a);
  return card;
}

function monitorRow(a){
  const h = a.health || {};
  const statusCode = a.statusCode == null ? '-' : String(a.statusCode);
  const latency = (a.kind === 'disabled' || a.kind === 'pending' || a.latencyMs == null) ? '-' : fmtLatency(a.latencyMs);
  const tr = document.createElement('tr');
  tr.dataset.index = a.index;
  tr.innerHTML = '<td class="t-sess"><div class="tt"><span>' + esc(a.label) + '</span><span class="pp">' + esc(a.keyHint) + '</span></div></td>'
    + '<td><span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span></td>'
    + '<td class="monitor-message">' + esc(h.message || '-') + '</td>'
    + '<td class="num tok">' + esc(latency) + '</td>'
    + '<td>' + esc(statusCode) + '</td>';
  return tr;
}

function renderMonitor(accounts, health, fetchedAt){
  renderHealthCards(health);
  $('#monitorMeta').textContent = fetchedAt ? ('上次远程检查：' + fmtChecked(fetchedAt)) : '尚未查询，点击「刷新」开始';
  const body = $('#monitorBody'); body.innerHTML = '';
  const empty = $('#monitorEmpty');
  if (!accounts.length){
    empty.hidden = false;
    empty.textContent = '添加 Key 后，点击「刷新」查看每个 Key 的远程检查结果。';
    tableSignature = '';
    return;
  }
  empty.hidden = true;
  const frag = document.createDocumentFragment();
  for (const a of accounts) frag.appendChild(monitorRow(a));
  body.appendChild(frag);
  tableSignature = accounts.map((a) => a.index + ':' + a.fingerprint + ':' + (a.kind === 'disabled' || a.enabled === false ? '0' : '1')).join('|');
}

function placeholderCard(meta){
  const role = meta.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '';
  const disabled = meta.enabled === false;
  const card = el('article', 'acct ' + (disabled ? 'acct-disabled' : 'acct-loading'));
  card.dataset.index = meta.index;
  card.dataset.enabled = disabled ? '0' : '1';
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(meta.index + 1) + '</span>'
    + '<div class="nm-wrap"><span class="nm-static" title="' + esc(meta.label) + '">' + esc(meta.label) + '</span></div>'
    + '<span class="health-tag off">' + (disabled ? '已停用' : '检查中') + '</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(meta.keyHint) + '</span>' + role + '</div>'
    + '<div class="acct-note">' + (disabled ? '此 Key 已停用，未调用远程接口。' : '正在读取远程额度…') + '</div>';
  return card;
}

function placeholderRow(meta){
  const disabled = meta.enabled === false;
  const tr = document.createElement('tr');
  tr.dataset.index = meta.index;
  tr.dataset.loading = '1';
  tr.innerHTML = '<td class="t-sess"><div class="tt"><span>' + esc(meta.label) + '</span><span class="pp">' + esc(meta.keyHint) + '</span></div></td>'
    + '<td><span class="health-tag off">' + (disabled ? '已停用' : '检查中') + '</span></td>'
    + '<td class="monitor-message">' + (disabled ? '此 Key 已停用，未调用远程接口。' : '正在读取远程额度…') + '</td>'
    + '<td class="num tok">-</td><td>-</td>';
  return tr;
}

function accountSig(meta){
  return meta.map((m) => m.index + ':' + m.fingerprint + ':' + (m.enabled === false ? '0' : '1')).join('|');
}

function ensureCards(meta){
  const wrap = $('#accountCards');
  const sig = accountSig(meta);
  if (!meta.length){
    wrap.innerHTML = '';
    wrap.appendChild(el('div', 'empty', '尚未配置 Go API Key。添加后点击「刷新」执行远程检查。'));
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
    empty.textContent = '添加 Key 后，点击「刷新」查看每个 Key 的远程检查结果。';
    tableSignature = '';
    return;
  }
  empty.hidden = true;
  const sig = accountSig(meta);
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
  document.querySelectorAll('#accountCards .acct:not(.acct-loading)[data-enabled="1"]').forEach((node) => node.classList.add('checking'));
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
    if (!card || card.classList.contains('acct-loading') || card.classList.contains('acct-disabled')) replaceCard(row);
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
  const accountState = e.target.closest('.acct-account-state');
  if (accountState){ e.preventDefault(); toggleAccount(Number(accountState.dataset.index), accountState); return; }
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
  if (action !== 'enable' && action !== 'disable') return;
  if (!btn || btn.disabled) return;
  const acct = findAccount(index);
  const g = acct && acct.guard;
  if (!acct || !g || g.bound === false || !g.channelId){ toast('该账户尚未绑定渠道', true); return; }
  const verb = action === 'disable' ? '禁用' : '启用';
  if (action === 'disable' && !window.confirm('确定要手动禁用渠道 #' + g.channelId + '（' + acct.label + '）吗？\n\n手动禁用后会保持禁用，额度恢复也不会自动启用。')) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    const result = await guardPost('/api/guard/action', { fingerprint: acct.fingerprint, action });
    toast((result && result.changed ? '已' : '已提交：') + verb + '渠道 #' + g.channelId);
    await loadGuardStatus();
    await loadSnapshot();
  } catch (e) {
    toast(verb + '失败：' + e.message, true);
  } finally {
    if (btn.isConnected){ btn.disabled = false; btn.textContent = old; }
  }
}

async function toggleAccount(index, btn){
  if (!btn || btn.disabled) return;
  if (state.partial){ toast('正在刷新，稍后再切换账户状态'); return; }
  const acct = findAccount(index);
  if (!acct) return;
  const enable = acct.enabled === false || acct.kind === 'disabled';
  if (!enable && !window.confirm('停用「' + acct.label + '」后，面板将不再请求该 Key 的额度。确定停用？')) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = enable ? '启用中…' : '停用中…';
  try {
    const res = await fetch('/api/accounts', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, keyHint: acct.keyHint, enabled: enable })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    toast((enable ? '已启用' : '已停用') + '账户「' + ((data.account && data.account.label) || acct.label) + '」'
      + (enable ? '，点「刷新」查询额度' : '，之后刷新不再请求该 Key'));
    await loadExisting();
    await loadGuardStatus();
    await loadSnapshot();
  } catch (e) {
    toast((enable ? '启用' : '停用') + '失败：' + e.message, true);
    if (btn.isConnected){ btn.disabled = false; btn.textContent = old; }
  }
}

async function refreshOne(index, btn){
  if (state.partial){ toast('正在整轮检查，稍后再单独刷新'); return; }
  const acct = findAccount(index);
  if (acct && (acct.enabled === false || acct.kind === 'disabled')){ toast('该账户已停用，不会请求远程接口'); return; }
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

async function loadUsage(signal, seq, fresh){
  const url = '/api/monitor/stream' + (fresh ? '?fresh=1' : '');
  const res = await fetch(url, { cache: 'no-store', signal });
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
    const parts = ['账户文件：' + h.accountsFile];
    if (h.ccAccountsFile) parts.push('Command Code 账户文件：' + h.ccAccountsFile);
    parts.push('数据来源：远程 OpenCode / Command Code 额度接口');
    $('#paths').textContent = parts.join(' · ');
  } catch (e) {}
}
function renderSnapshot(accounts, aggregate, fetchedAt){
  const agg = aggregate || computeAggregate(accounts, accounts.length);
  state.partial = null;
  state.usage = { fetchedAt: fetchedAt || 0, accounts, aggregate: agg };
  const wrap = $('#accountCards');
  wrap.innerHTML = '';
  if (!accounts.length){
    wrap.appendChild(el('div', 'empty', '尚未配置 Go API Key。添加后点击「刷新」执行远程检查。'));
    cardSignature = '';
    $('#quotaMeta').textContent = '';
  } else {
    for (const row of accounts) wrap.appendChild(renderAccount(row));
    cardSignature = accountSig(accounts);
    $('#quotaMeta').textContent = fetchedAt
      ? (accounts.length + ' 个 Key，上次更新于 ' + new Date(fetchedAt).toLocaleTimeString('zh-CN'))
      : (accounts.length + ' 个 Key · 尚未查询');
  }
  renderAggCards(agg);
  renderMonitor(accounts, agg.health, fetchedAt || 0);
  const dot = $('#liveDot'), text = $('#liveText');
  if (fetchedAt){
    dot.className = 'dot on';
    text.textContent = '上次更新 ' + new Date(fetchedAt).toLocaleTimeString('zh-CN');
  } else {
    dot.className = 'dot';
    text.textContent = '等待手动刷新';
  }
}

// 只读服务端上次快照：不触发任何远程请求；新账户先显示「尚未查询」。
async function loadSnapshot(){
  if (state.partial) return null; // 正在手动刷新时，别用旧快照覆盖进度
  try {
    const res = await fetch('/api/monitor/cache', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    if (state.partial) return null;
    renderSnapshot(data.accounts || [], data.aggregate || null, data.fetchedAt || 0);
    return data;
  } catch (e) {
    console.error('snapshot', e);
    return null;
  }
}

// 恢复候选的确认文案：列出账户、渠道和三个窗口的剩余额度。
function recoveryConfirmText(candidates){
  const lines = candidates.map((c) => {
    const remain = c.remaining
      ? ' · 剩余 5 小时 ' + fmtPct(c.remaining.rolling) + ' / 本周 ' + fmtPct(c.remaining.weekly) + ' / 本月 ' + fmtPct(c.remaining.monthly)
      : '';
    return '· ' + (c.label || ('账户 #' + c.channelId)) + '（渠道 #' + c.channelId + '）' + remain;
  });
  return '检测到 ' + candidates.length + ' 个已绑定渠道的额度已恢复：\n\n'
    + lines.join('\n') + '\n\n'
    + '点击「确定」立即启用这些渠道；点击「取消」保持禁用，下次检查会再次询问。\n'
    + '只想启用其中一部分时，请先取消，再在账户卡片上手动点「启用」。';
}

// 恢复检查分两步：先让服务端只判断可恢复的渠道（不修改 new-api），
// 用户确认后再提交指纹列表真正启用。刷新和「立即检查恢复」都走这里。
async function recoverChannels(){
  await loadGuardStatus();
  const s = guardStatus || {};
  if (!s.configured || !s.enabled) return { skipped: 'disabled' };
  if (s.confirmBeforeEnable !== true) return { skipped: 'server-outdated' };
  if (!((s.bindings || []).length)) return { skipped: 'no-bindings' };
  const planData = await guardPost('/api/guard/check', {});
  const plan = planData.result || {};
  let result = plan;
  if (!plan.skipped){
    const candidates = Array.isArray(plan.candidates) ? plan.candidates : [];
    if (candidates.length){
      if (window.confirm(recoveryConfirmText(candidates))){
        const data = await guardPost('/api/guard/check', { confirm: candidates.map((c) => c.fingerprint) });
        result = data.result || {};
      } else {
        result = { ...plan, actions: 0, declined: candidates.length };
      }
    }
  }
  await loadGuardStatus();
  await loadSnapshot();
  return result;
}

// 手动刷新后：只启用额度已恢复且用户确认过的绑定渠道，不会禁用任何渠道。
async function runRecoveryAfterRefresh(){
  try {
    const result = await recoverChannels();
    if (!result || result.skipped) {
      if (result && result.skipped === 'server-outdated') toast('面板服务端进程未重启，已跳过恢复检查；重启后才会弹窗确认', true);
      return;
    }
    if (result.actions > 0) toast('已恢复启用 ' + result.actions + ' 个渠道');
    else if (result.declined) toast('已保留 ' + result.declined + ' 个渠道为禁用状态');
  } catch (e) {
    console.error('recovery', e);
  }
}

// 手动刷新：强制实时查询启用的 Key；停用的 Key 由服务端直接跳过，不发请求。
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
    ok = await loadUsage(controller.signal, seq, true);
  } catch (e) {
    if (e.name === 'AbortError' || seq !== refreshSeq) return;
    console.error('monitor', e);
    ok = false;
  }
  if (seq !== refreshSeq) return;
  if (activeController === controller) activeController = null;
  if (ok){
    dot.className = 'dot on';
    text.textContent = '远程在线 ' + new Date().toLocaleTimeString('zh-CN');
    await runRecoveryAfterRefresh();
  } else {
    dot.className = 'dot err';
    text.textContent = '远程检查失败';
    state.partial = null;
    document.querySelectorAll('#accountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
    if (!state.usage && !state.partial){
      const wrap = $('#accountCards');
      if (wrap && !wrap.querySelector('.acct')) wrap.innerHTML = '<div class="empty">远程检查失败，点击「刷新」重试。</div>';
    }
  }
}
$('#refreshBtn').addEventListener('click', () => { refreshAll(); refreshCcAll(); });
loadHealth();
loadGuardStatus();
loadSnapshot();
loadCcSnapshot();

/* ---------- add-key modal ---------- */
const mask = $('#modalMask');
const formMsg = $('#formMsg');
function setMsg(text, kind){ formMsg.textContent = text || ''; formMsg.className = 'form-msg' + (kind ? ' ' + kind : ''); }
async function loadExisting(){
  const list = $('#existingList');
  const isCc = modalProvider === 'cc';
  try {
    const r = await fetch(isCc ? '/api/cc/accounts' : '/api/accounts', { cache: 'no-store' });
    const d = await r.json();
    const accts = d.accounts || [];
    $('#existingCount').textContent = '(' + accts.length + ')';
    list.innerHTML = '';
    if (!accts.length) { list.appendChild(el('div', 'ex-empty', isCc ? '还没有 Command Code Key，添加后会显示在这里。' : '还没有 Key，添加后会显示在这里。')); return; }
    for (const a of accts){
      const row = el('div', 'ex-item');
      const role = isCc ? '<span class="role-tag">Command Code</span>'
        : (a.role === 'overage_fallback' ? '<span class="role-tag overage">超额兜底</span>' : '<span class="role-tag">主账户</span>');
      row.innerHTML = '<span class="idx">' + pad2(a.index + 1) + '</span><span class="nm" title="' + esc(a.label) + '">' + esc(a.label) + '</span>' + (a.enabled ? '' : '<span class="role-tag">停用</span>') + role + '<span class="kh">' + esc(a.keyHint) + '</span>'
        + '<button class="btn ex-del" type="button" title="从账户池删除该 Key">删除</button>';
      row.querySelector('.ex-del').addEventListener('click', (e) => {
        if (isCc) deleteCcAccount(a, e.currentTarget);
        else deleteAccount(a, e.currentTarget);
      });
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
  setDeleteBusy(true);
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
    await loadSnapshot();
  } catch (err) {
    toast('删除失败：' + err.message, true);
  } finally {
    deleteBusy = false;
    setDeleteBusy(false);
    if (btn && btn.isConnected) btn.textContent = '删除';
  }
}

function setDeleteBusy(busy){
  document.querySelectorAll('#existingList .ex-del, #guardBindings .bind-del').forEach((b) => { b.disabled = busy; });
}
function openModal(){
  mask.hidden = false;
  $('#accKey').value = '';
  $('#accLabel').value = '';
  $('#accRole').value = 'primary';
  $('#accKey').type = 'password';
  $('#toggleKey').textContent = '显示';
  setModalProvider('go');
  setTimeout(() => $('#accKey').focus(), 50);
}
function closeModal(){ mask.hidden = true; }
async function saveAccount(){
  const apiKey = $('#accKey').value.trim(), label = $('#accLabel').value.trim(), role = $('#accRole').value;
  if (!apiKey) { setMsg('请先粘贴 API Key。', 'err'); $('#accKey').focus(); return; }
  if (/\s/.test(apiKey)) { setMsg('API Key 不应包含空格，请检查。', 'err'); return; }
  if (modalProvider === 'cc') return saveCcAccount(apiKey, label);
  const btn = $('#saveBtn'), old = btn.textContent;
  btn.disabled = true; btn.textContent = '保存中…'; setMsg('');
  try {
    const r = await fetch('/api/accounts', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ apiKey, label, role }) });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
    setMsg('已保存：' + d.account.label + ' · 点击「刷新」开始远程检查', 'ok');
    $('#accKey').value = ''; $('#accLabel').value = ''; $('#accRole').value = 'primary';
    await loadExisting();
    showRestartBanner();
    await loadSnapshot();
  } catch (e) { setMsg('保存失败：' + e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = old; }
}
function showRestartBanner(text){
  const b = $('#restartBanner');
  b.hidden = false;
  $('#restartText').textContent = text || '已添加 Key。点击「刷新」查看远程额度；若需让 OpenCode 使用该 Key 轮换，请重启 OpenCode。';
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
  'manual-disable': '手动禁用', 'manual-enable': '手动启用', adopt: '接管', release: '放弃接管', error: '执行失败'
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
  if (!guardStatus){ dot.title = '渠道恢复状态读取中'; return; }
  const conn = guardStatus.connection || {};
  const tested = Number(conn.testedAt) > 0;
  const testFailed = guardStatus.configured && tested && conn.ok === false;
  if (guardStatus.lastError || testFailed) dot.classList.add('bad');
  else if (!guardStatus.configured || !guardStatus.enabled) { /* neutral */ }
  else if (guardStatus.dryRun) dot.classList.add('dry');
  else dot.classList.add('ok');
  dot.title = !guardStatus.configured ? '渠道恢复未配置'
    : guardStatus.lastError ? ('渠道恢复错误：' + guardStatus.lastError)
    : testFailed ? ('new-api 连接失败：' + (conn.message || '未知错误'))
    : !guardStatus.enabled ? '渠道恢复已暂停'
    : guardStatus.dryRun ? '渠道恢复演练中'
    : '渠道恢复运行中';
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
  if ($('#guardRestoreAt')) $('#guardRestoreAt').value = s.restoreAtPercent != null ? s.restoreAtPercent : 2;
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
    policy.textContent = s.enabled ? (s.dryRun ? '演练中' : '恢复运行中') : '未启用';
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
  // 手动模式：打开设置只读本地缓存，不主动请求 new-api；需要时点「刷新渠道」。
  guardChannels = (guardStatus && guardStatus.channels) || [];
  renderGuardBindings();
  if (!guardChannels.length) guardMsg('#guardAutomatchMsg', '渠道列表尚未加载，点「刷新渠道」获取。', '');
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
      const status = Number(channel ? channel.status : (binding.channel ? binding.channel.status : NaN));
      if (binding.accountExists === false){ stateText = '账户不存在'; stateCls = 'bad'; }
      else if (!channel && guardChannels.length){ stateText = '绑定失效'; stateCls = 'bad'; }
      else if (status === 1){ stateText = '正常'; stateCls = 'ok'; }
      else if (state && state.planned && state.planned.action === 'enable'){
        stateText = state.planned.blocked === 'confirm' ? '待确认' : '将恢复';
        stateCls = 'warn';
      }
      else if (status === 2 || status === 3){ stateText = '已禁用'; stateCls = 'bad'; }
      else if (state && state.phase === 'disabled_by_guard'){ stateText = '已禁用'; stateCls = 'bad'; }
      else { stateText = '待检查'; }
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
      + '<div class="bind-status"><span class="bind-state ' + stateCls + '">' + stateText + '</span>' + (binding ? '<button class="btn bind-x" type="button">解绑</button>' : '') + '<button class="btn bind-x bind-del" type="button" title="从账户池删除该 Key">删除</button></div>';
    const select = row.querySelector('select');
    if (!guardChannels.length) select.disabled = true;
    select.addEventListener('change', () => {
      const value = Number(select.value);
      if (value) bindGuardChannel(account.fingerprint, value, select);
    });
    const unbind = row.querySelector('.bind-x:not(.bind-del)');
    if (unbind) unbind.addEventListener('click', () => unbindGuardChannel(account.fingerprint));
    const del = row.querySelector('.bind-del');
    if (del) del.addEventListener('click', () => deleteAccount(account, del));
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
    await loadSnapshot();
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
  const disabled = !!(binding && binding.channel && Number(binding.channel.status) === 2);
  const warn = disabled
    ? '该渠道当前处于禁用状态，解绑后不会再自动恢复。确定解绑？'
    : '解绑后该渠道不会再被自动恢复，确定？';
  if (!window.confirm(warn)) return;
  guardBusy = true;
  try {
    await guardPost('/api/guard/unbind', { fingerprint });
    toast('已解绑');
    await loadGuardStatus();
    renderGuardMeta();
    if (guardOpen) renderGuardBindings();
    await loadSnapshot();
  } catch (e) { toast('解绑失败：' + e.message, true); }
  finally { guardBusy = false; }
}

async function unbindAllGuardChannels(){
  if (guardBusy) return;
  const bindings = (guardStatus && guardStatus.bindings) || [];
  if (!bindings.length){ toast('当前没有渠道绑定', true); return; }
  const disabled = bindings.filter((b) => b.channel && Number(b.channel.status) === 2).length;
  const warn = '确定解除全部 ' + bindings.length + ' 个账户的渠道绑定？'
    + (disabled ? '\n\n其中 ' + disabled + ' 个渠道处于禁用状态，解绑后不会再自动恢复。' : '')
    + '\n\n解绑后不再自动恢复这些渠道。';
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
    await loadSnapshot();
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
      guardMsg('#guardTestMsg', 'PAT 已清除，恢复已关闭。', 'bad');
      toast('PAT 已清除，恢复已关闭', true);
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
    await loadSnapshot();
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
    restoreAtPercent: Number($('#guardRestoreAt').value)
  };
  if (!Number.isFinite(body.restoreAtPercent) || body.restoreAtPercent < 0 || body.restoreAtPercent > 100){ guardMsg('#guardPolicyMsg', '恢复阈值应在 0–100% 之间。', 'bad'); return; }
  const old = btn.textContent;
  btn.disabled = true;
  try {
    const saved = await guardPost('/api/guard/config', body);
    await loadGuardStatus();
    renderGuardMeta();
    const s = saved.config || guardStatus || {};
    if ($('#guardEnabled')) $('#guardEnabled').checked = !!s.enabled;
    if (body.enabled && !s.enabled){
      guardMsg('#guardPolicyMsg', '已保存，但尚未配置连接，恢复保持关闭。', 'bad');
    } else {
      guardMsg('#guardPolicyMsg', s.enabled ? (s.dryRun ? '已保存 · 演练模式，不会修改渠道' : '已保存 · 手动刷新时弹窗确认启用恢复的渠道') : '已保存 · 未启用', 'ok');
    }
    toast('策略已保存');
    await loadSnapshot();
  } catch (e) {
    guardMsg('#guardPolicyMsg', e.message, 'bad');
    toast('保存失败：' + e.message, true);
  } finally { btn.disabled = false; btn.textContent = old; }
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
    await loadSnapshot();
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
$('#guardUnbindAll')?.addEventListener('click', unbindAllGuardChannels);
$('#guardCheckNow').addEventListener('click', async () => {
  const btn = $('#guardCheckNow');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '检查中…';
  try {
    // 与顶部「刷新」一致：先列出可恢复渠道，确认后才真正启用。
    const result = await recoverChannels();
    if (result.skipped) toast('未执行：' + ({ disabled: '恢复未启用', unconfigured: '未配置连接', busy: '正在检查', mismatch: '地址状态不匹配', 'no-bindings': '还没有绑定渠道', 'server-outdated': '服务端未更新，请重启面板' }[result.skipped] || result.skipped), true);
    else if (result.actions > 0) toast('恢复检查完成：已启用 ' + result.actions + ' 个渠道');
    else if (result.declined) toast('已取消启用，保留 ' + result.declined + ' 个渠道为禁用状态');
    else toast('恢复检查完成：' + (result.checked || 0) + ' 个渠道，无需启用');
  } catch (e) {
    toast('检查失败：' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});

/* ---------- Command Code 额度 ---------- */
// 接口返回的 used / cap / monthlyCredits 是"点"，不是美元：
// GOAT 的 70 点 = 套餐页 $100 用量（5 小时 14 点 = $20，每周 35 点 = $50），
// 换成 $70 档模型（如 Qwen）时 70 点 = $70 用量。所以面板一律按「点」显示。
function fmtPoints(n){
  if (n == null || !Number.isFinite(Number(n))) return '--';
  return (Math.round(Number(n) * 10) / 10).toFixed(1) + ' 点';
}

function fmtMoney(n){
  if (n == null || !Number.isFinite(Number(n))) return '--';
  const v = Number(n);
  return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(2);
}

function computeCcAggregate(rows, total){
  const agg = { fiveHour: 0, weekly: 0, fiveHourCount: 0, weeklyCount: 0, monthlyRemaining: 0, withBalance: 0, okAccounts: 0, totalAccounts: total, health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0, unknown: 0 } };
  for (const row of rows){
    if (!row) continue;
    if (row.health && Object.prototype.hasOwnProperty.call(agg.health, row.health.state)) agg.health[row.health.state] += 1;
    if (row.kind !== 'ok') continue;
    agg.okAccounts += 1;
    const usage = row.usage || {};
    if (usage.fiveHour && usage.fiveHour.percentLeft != null){ agg.fiveHour += usage.fiveHour.percentLeft; agg.fiveHourCount += 1; }
    if (usage.weekly && usage.weekly.percentLeft != null){ agg.weekly += usage.weekly.percentLeft; agg.weeklyCount += 1; }
    if (usage.monthly && usage.monthly.remaining != null){
      agg.monthlyRemaining += usage.monthly.remaining;
      if (usage.monthly.remaining > 0) agg.withBalance += 1;
    }
  }
  agg.monthlyRemaining = Math.round(agg.monthlyRemaining * 100) / 100;
  return agg;
}

function renderCcAggCards(agg, accounts){
  const wrap = $('#ccAggCards'); if (!wrap) return;
  const ok = Number(agg.okAccounts) || 0;
  const none = ok === 0;
  wrap.innerHTML = '';
  const windowCard = (label, sum, count) => {
    // 服务端聚合的是「剩余百分比之和」，直接平均就是剩余口径。
    const avgLeft = count ? Math.max(0, Math.min(100, sum / count)) : 0;
    const div = el('div', 'agg');
    div.innerHTML = '<div class="k"><span>' + label + '</span></div>'
      + '<div class="v' + (none ? ' loading' : '') + '">' + (none ? '--' : fmtPct(avgLeft)) + '<span class="suffix">平均剩余</span></div>'
      + '<div class="bar"><i style="width:' + (none ? 0 : avgLeft) + '%"></i></div>';
    return div;
  };
  wrap.appendChild(windowCard('5 小时窗口', Number(agg.fiveHour) || 0, Number(agg.fiveHourCount) || 0));
  wrap.appendChild(windowCard('本周窗口', Number(agg.weekly) || 0, Number(agg.weeklyCount) || 0));

  let usedSum = 0, usedCount = 0;
  for (const row of (accounts || [])){
    if (!row || row.kind !== 'ok' || !row.usage || !row.usage.monthly) continue;
    const m = row.usage.monthly;
    const pool = Number(m.poolCredits);
    if (m.usedPercent != null){
      usedSum += Math.max(0, Math.min(100, m.usedPercent));
      usedCount += 1;
    } else if (m.remaining != null && pool > 0){
      usedSum += Math.max(0, Math.min(100, (1 - m.remaining / pool) * 100));
      usedCount += 1;
    }
  }
  const avgMonthUsed = usedCount ? usedSum / usedCount : null;
  const avgMonthLeft = avgMonthUsed == null ? null : Math.max(0, Math.min(100, 100 - avgMonthUsed));
  const total = Number(agg.monthlyRemaining) || 0;
  const withBalance = Number(agg.withBalance) || 0;
  const barWidth = avgMonthLeft != null ? avgMonthLeft : (ok ? Math.min(100, withBalance / ok * 100) : 0);
  const note = avgMonthLeft != null ? ('平均剩余 ' + fmtPct(avgMonthLeft)) : (withBalance + '/' + ok + ' 个账户有余额');
  const money = el('div', 'agg');
  money.innerHTML = '<div class="k"><span>月度信用余额</span><span class="note">' + note + '</span></div>'
    + '<div class="v' + (none ? ' loading' : '') + '">' + (none ? '--' : fmtPoints(total)) + '<span class="suffix">合计剩余</span></div>'
    + '<div class="bar"><i style="width:' + barWidth + '%"></i></div>';
  wrap.appendChild(money);
}

function ccWindowRow(label, win){
  if (!win){
    return '<div class="win"><span class="win-lab">' + label + '</span>'
      + '<span class="wbar"><i style="width:0"></i></span><span class="win-val">--</span><span class="win-rst"></span></div>';
  }
  const used = win.percentUsed;
  const left = win.percentLeft;
  const limited = win.exceeded === true;
  const width = left == null ? 0 : Math.max(0, Math.min(100, left));
  const barCls = limited ? 'red' : remainingClass(left == null ? 100 : left);
  const tip = label + '窗口：剩余 ' + (left == null ? '--' : fmtPct(left))
    + (used == null ? '' : '，已用 ' + fmtPct(used) + '（' + (Number(win.used) || 0).toFixed(2) + ' / ' + (Number(win.cap) || 0) + ' 点）')
    + (win.resetAt ? '，' + fmtResetFull(win.resetAt) + ' 重置' : '');
  const sub = used == null ? '' : '<i class="win-pct">已用 ' + fmtPct(used) + '</i>';
  return '<div class="win' + (limited ? ' limited' : '') + (left != null && left <= 0 ? ' zero' : '') + '" title="' + esc(tip) + '">'
    + '<span class="win-lab">' + label + '</span>'
    + '<span class="wbar"><i class="' + barCls + '" style="width:' + width + '%"></i></span>'
    + '<span class="win-val">' + (left == null ? '--' : fmtPct(left)) + sub + '</span>'
    + '<span class="win-rst">' + (limited ? '限流' : esc(shortReset(win.resetAt))) + '</span>'
    + '</div>';
}

function ccMonthlyRow(monthly){
  if (!monthly){
    return '<div class="win cc-win-money"><span class="win-lab">月度</span>'
      + '<span class="wbar"><i style="width:0"></i></span><span class="win-val">--</span><span class="win-rst"></span></div>';
  }
  const remaining = monthly.remaining;
  const pool = Number(monthly.poolCredits) > 0 ? Number(monthly.poolCredits) : null;
  const usedPct = monthly.usedPercent != null
    ? Math.max(0, Math.min(100, monthly.usedPercent))
    : ((remaining != null && pool) ? Math.max(0, Math.min(100, (1 - remaining / pool) * 100)) : null);
  const leftPct = usedPct == null ? null : Math.max(0, Math.min(100, 100 - usedPct));
  const spent = monthly.spent;
  const plan = monthly.planLabel || '';
  const rst = shortReset(monthly.periodEnd) || plan;
  const tip = '月度：剩余 ' + (leftPct == null ? '--' : fmtPct(leftPct))
    + '（' + fmtPoints(remaining)
    + (usedPct == null ? '' : '，已用 ' + fmtPct(usedPct) + (spent != null ? ' · ' + fmtPoints(spent) : ''))
    + (pool ? ' / 共 ' + fmtPoints(pool) : '') + '）'
    + (plan ? ' · 套餐 ' + plan : '')
    + (plan === 'GOAT' && pool ? ' · GOAT 70 点 = 套餐页 $100 用量' : '')
    + (monthly.poolSource === 'summary' ? ' · 月池按接口已花+剩余推算' : monthly.poolSource === 'plan-table' ? ' · 额度按套餐名估算' : '')
    + (monthly.periodEnd ? ' · 账期至 ' + fmtResetFull(monthly.periodEnd) : '');
  return '<div class="win cc-win-money' + (remaining != null && remaining <= 0 ? ' zero' : '') + '" title="' + esc(tip) + '">'
    + '<span class="win-lab">月度</span>'
    + '<span class="wbar"><i class="' + (leftPct == null ? '' : remainingClass(leftPct)) + '" style="width:' + (leftPct == null ? 0 : leftPct) + '%"></i></span>'
    + '<span class="win-val">' + fmtPoints(remaining) + '<i class="win-pct">已用 ' + (usedPct == null ? '--' : fmtPct(usedPct)) + '</i></span>'
    + '<span class="win-rst">' + esc(rst) + '</span>'
    + '</div>';
}

function renderCcAccount(a){
  const h = a.health || {};
  const accountDisabled = a.enabled === false || a.kind === 'disabled';
  const accountState = '<button class="acct-account-state ' + (accountDisabled ? 'off' : 'on') + '" type="button" data-index="' + a.index + '" title="'
    + (accountDisabled ? '点击启用该账户，恢复额度查询' : '点击停用该账户，停止额度查询') + '">'
    + (accountDisabled ? '账户停用' : '账户启用') + '</button>';
  const planLabelText = (a.usage && a.usage.monthly && a.usage.monthly.planLabel) ? a.usage.monthly.planLabel : '';
  const planTag = planLabelText ? '<span class="role-tag">' + esc(planLabelText) + '</span>' : '';
  let body;
  if (a.kind === 'disabled'){
    body = '<div class="acct-note">此 Key 已停用，未调用远程接口。</div>';
  } else if (a.kind === 'pending'){
    body = '<div class="acct-note">尚未查询，点击「刷新」读取 Command Code 额度。</div>';
  } else if (a.kind === 'error'){
    body = '<div class="acct-note badge-err">' + esc(h.message || a.error || '远程检查失败') + '</div>';
  } else {
    body = '<div class="wins">' + ccWindowRow('5 小时', a.usage && a.usage.fiveHour)
      + ccWindowRow('本周', a.usage && a.usage.weekly)
      + ccMonthlyRow(a.usage && a.usage.monthly) + '</div>';
  }
  const alert = h.state === 'critical' || h.state === 'error';
  const card = el('article', 'acct acct-' + (h.state || 'disabled') + (alert ? ' noquota' : ''));
  card.dataset.index = a.index;
  card.dataset.enabled = accountDisabled ? '0' : '1';
  const refreshBtn = accountDisabled ? ''
    : '<button class="acct-refresh" type="button" data-index="' + a.index + '" title="单独刷新此账户（只查这一个 Key）" aria-label="单独刷新 ' + esc(a.label) + '">'
      + '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 6.2A5.4 5.4 0 1 0 13.6 9.4"/><path d="M13.4 2.8v3.6H9.8"/></svg>'
      + '</button>';
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(a.index + 1) + '</span>'
    + '<div class="nm-wrap"><button class="nm-btn" type="button" data-index="' + a.index + '" title="重命名" aria-label="重命名 ' + esc(a.label) + '">' + esc(a.label) + '</button></div>'
    + refreshBtn
    + '<span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(a.keyHint) + '</span>' + planTag + accountState + '<span class="nm-hint">重命名</span></div>'
    + body;
  return card;
}

function ccPlaceholderCard(meta){
  const disabled = meta.enabled === false;
  const card = el('article', 'acct ' + (disabled ? 'acct-disabled' : 'acct-loading'));
  card.dataset.index = meta.index;
  card.dataset.enabled = disabled ? '0' : '1';
  card.innerHTML = '<div class="acct-head">'
    + '<span class="idx">' + pad2(meta.index + 1) + '</span>'
    + '<div class="nm-wrap"><span class="nm-static" title="' + esc(meta.label) + '">' + esc(meta.label) + '</span></div>'
    + '<span class="health-tag off">' + (disabled ? '已停用' : '检查中') + '</span>'
    + '</div>'
    + '<div class="acct-meta"><span class="keyhint">' + esc(meta.keyHint) + '</span></div>'
    + '<div class="acct-note">' + (disabled ? '此 Key 已停用，未调用远程接口。' : '正在读取 Command Code 额度…') + '</div>';
  return card;
}

function renderCcMonitor(accounts, health, fetchedAt){
  renderHealthCards(health, '#ccHealthCards');
  const meta = $('#ccMonitorMeta');
  if (meta) meta.textContent = fetchedAt ? ('上次远程检查：' + fmtChecked(fetchedAt)) : '尚未查询，点击「刷新」开始';
  const body = $('#ccMonitorBody'), empty = $('#ccMonitorEmpty');
  if (!body) return;
  body.innerHTML = '';
  if (!accounts.length){
    if (empty){ empty.hidden = false; empty.textContent = '添加 Command Code Key 后，点击「刷新」查看远程检查结果。'; }
    ccTableSignature = '';
    return;
  }
  if (empty) empty.hidden = true;
  const frag = document.createDocumentFragment();
  for (const a of accounts) frag.appendChild(monitorRow(a));
  body.appendChild(frag);
  ccTableSignature = accounts.map((a) => a.index + ':' + a.fingerprint + ':' + (a.kind === 'disabled' || a.enabled === false ? '0' : '1')).join('|');
}

function ccAccountSig(meta){
  return meta.map((m) => m.index + ':' + m.fingerprint + ':' + (m.enabled === false ? '0' : '1')).join('|');
}

function ensureCcCards(meta){
  const wrap = $('#ccAccountCards'); if (!wrap) return;
  const sig = ccAccountSig(meta);
  if (!meta.length){
    wrap.innerHTML = '';
    wrap.appendChild(el('div', 'empty', '还没有 Command Code Key。点右上角「＋ 添加 Key」并选择 Command Code 添加。'));
    ccCardSignature = '';
    return;
  }
  if (ccCardSignature === sig && wrap.querySelectorAll('.acct').length === meta.length) return;
  wrap.innerHTML = '';
  for (const m of meta) wrap.appendChild(ccPlaceholderCard(m));
  ccCardSignature = sig;
}

function ensureCcTable(meta){
  const body = $('#ccMonitorBody'), empty = $('#ccMonitorEmpty');
  if (!body) return;
  if (!meta.length){
    body.innerHTML = '';
    if (empty){ empty.hidden = false; empty.textContent = '添加 Command Code Key 后，点击「刷新」查看远程检查结果。'; }
    ccTableSignature = '';
    return;
  }
  if (empty) empty.hidden = true;
  const sig = ccAccountSig(meta);
  if (ccTableSignature === sig && body.querySelectorAll('tr').length === meta.length) return;
  body.innerHTML = '';
  for (const m of meta) body.appendChild(placeholderRow(m));
  ccTableSignature = sig;
}

function replaceCcCard(row){
  if (ccEditingIndex === row.index){ ccPendingCardRows.set(row.index, row); return; }
  const wrap = $('#ccAccountCards'); if (!wrap) return;
  const empty = wrap.querySelector('.empty');
  if (empty) empty.remove();
  const card = renderCcAccount(row);
  const old = wrap.querySelector('.acct[data-index="' + row.index + '"]');
  if (old){ old.replaceWith(card); return; }
  const next = [...wrap.querySelectorAll('.acct')].find((node) => Number(node.dataset.index) > row.index);
  wrap.insertBefore(card, next || null);
}

function replaceCcRow(row){
  const body = $('#ccMonitorBody'); if (!body) return;
  const empty = $('#ccMonitorEmpty');
  if (empty) empty.hidden = true;
  const tr = monitorRow(row);
  const old = body.querySelector('tr[data-index="' + row.index + '"]');
  if (old){ old.replaceWith(tr); return; }
  const next = [...body.querySelectorAll('tr')].find((node) => Number(node.dataset.index) > row.index);
  body.insertBefore(tr, next || null);
}

function ccStartStream(payload){
  const meta = payload.accounts || [];
  const total = Number(payload.total) || meta.length;
  ccState.partial = { startedAt: payload.startedAt || Date.now(), total, meta, rows: new Array(total), received: 0 };
  ensureCcCards(meta);
  ensureCcTable(meta);
  document.querySelectorAll('#ccAccountCards .acct:not(.acct-loading):not(.acct-disabled)').forEach((node) => node.classList.add('checking'));
  const q = $('#ccQuotaMeta'); if (q) q.textContent = total ? ('正在检查 0/' + total + ' …') : '';
  const m = $('#ccMonitorMeta'); if (m) m.textContent = total ? '正在检查…' : '';
}

function ccApplyAccount(row){
  const p = ccState.partial;
  if (!p) return;
  const idx = Number(row.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= p.total) return;
  if (!p.rows[idx]) p.received += 1;
  p.rows[idx] = row;
  if (p.meta[idx]){ p.meta[idx].label = row.label; p.meta[idx].keyHint = row.keyHint; }
  replaceCcCard(row);
  replaceCcRow(row);
  const q = $('#ccQuotaMeta'); if (q) q.textContent = '正在检查 ' + p.received + '/' + p.total + ' …';
  const m = $('#ccMonitorMeta'); if (m) m.textContent = '正在检查 ' + p.received + '/' + p.total;
}

function ccFinishStream(payload){
  const p = ccState.partial;
  const accounts = payload.accounts || (p ? p.rows.filter(Boolean) : []);
  const aggregate = payload.aggregate || computeCcAggregate(accounts, accounts.length);
  const usage = { fetchedAt: payload.fetchedAt || Date.now(), accounts, aggregate };
  ccState.usage = usage;
  for (const row of accounts){
    const card = document.querySelector('#ccAccountCards .acct[data-index="' + row.index + '"]');
    if (!card || card.classList.contains('acct-loading') || card.classList.contains('acct-disabled')) replaceCcCard(row);
    const tr = document.querySelector('#ccMonitorBody tr[data-index="' + row.index + '"]');
    if (!tr || tr.dataset.loading === '1') replaceCcRow(row);
  }
  document.querySelectorAll('#ccAccountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
  renderCcAggCards(aggregate, accounts);
  const q = $('#ccQuotaMeta');
  if (q) q.textContent = accounts.length ? (accounts.length + ' 个 Key，更新于 ' + new Date(usage.fetchedAt).toLocaleTimeString('zh-CN')) : '';
  renderCcMonitor(accounts, aggregate.health, usage.fetchedAt);
  ccState.partial = null;
  for (const [idx, row] of [...ccPendingCardRows]){
    if (idx === ccEditingIndex) continue;
    ccPendingCardRows.delete(idx);
    replaceCcCard(row);
  }
}

async function loadCcUsage(signal, seq, fresh){
  const url = '/api/cc/monitor/stream' + (fresh ? '?fresh=1' : '');
  const res = await fetch(url, { cache: 'no-store', signal });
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
      if (seq !== ccRefreshSeq) return false;
      const evt = parseSse(raw);
      if (!evt) continue;
      if (evt.event === 'start') ccStartStream(evt.data);
      else if (evt.event === 'account') ccApplyAccount(evt.data);
      else if (evt.event === 'done'){ ccFinishStream(evt.data); sawDone = true; }
      else if (evt.event === 'error') throw new Error(evt.data && evt.data.message ? evt.data.message : 'Command Code 远程检查失败');
    }
  }
  return sawDone;
}

function renderCcSnapshot(accounts, aggregate, fetchedAt){
  const agg = aggregate || computeCcAggregate(accounts, accounts.length);
  ccState.partial = null;
  ccState.usage = { fetchedAt: fetchedAt || 0, accounts, aggregate: agg };
  const wrap = $('#ccAccountCards');
  if (wrap){
    wrap.innerHTML = '';
    if (!accounts.length){
      wrap.appendChild(el('div', 'empty', '还没有 Command Code Key。点右上角「＋ 添加 Key」并选择 Command Code 添加。'));
      ccCardSignature = '';
    } else {
      for (const row of accounts) wrap.appendChild(renderCcAccount(row));
      ccCardSignature = ccAccountSig(accounts);
    }
  }
  const q = $('#ccQuotaMeta');
  if (q) q.textContent = accounts.length
    ? (accounts.length + ' 个 Key，' + (fetchedAt ? '上次更新于 ' + new Date(fetchedAt).toLocaleTimeString('zh-CN') : '尚未查询'))
    : '';
  renderCcAggCards(agg, accounts);
  renderCcMonitor(accounts, agg.health, fetchedAt || 0);
}

async function loadCcSnapshot(){
  if (ccState.partial) return null;
  try {
    const res = await fetch('/api/cc/monitor/cache', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    if (ccState.partial) return null;
    renderCcSnapshot(data.accounts || [], data.aggregate || null, data.fetchedAt || 0);
    return data;
  } catch (e) {
    console.error('cc snapshot', e);
    return null;
  }
}

async function refreshCcAll(){
  const seq = ++ccRefreshSeq;
  if (ccActiveController) ccActiveController.abort();
  const controller = new AbortController();
  ccActiveController = controller;
  try {
    const ok = await loadCcUsage(controller.signal, seq, true);
    if (seq !== ccRefreshSeq) return;
    if (!ok){
      ccState.partial = null;
      document.querySelectorAll('#ccAccountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
      const q = $('#ccQuotaMeta'); if (q) q.textContent = 'Command Code 刷新失败，点击「刷新」重试';
    }
  } catch (e) {
    if (e.name === 'AbortError' || seq !== ccRefreshSeq) return;
    console.error('cc monitor', e);
    ccState.partial = null;
    document.querySelectorAll('#ccAccountCards .acct.checking').forEach((node) => node.classList.remove('checking'));
    const q = $('#ccQuotaMeta'); if (q) q.textContent = 'Command Code 刷新失败：' + e.message;
  } finally {
    if (ccActiveController === controller) ccActiveController = null;
  }
}

function ccFindAccount(index){
  if (ccState.partial && ccState.partial.rows[index]) return ccState.partial.rows[index];
  return ((ccState.usage && ccState.usage.accounts) || []).find((a) => a.index === index);
}

function ccApplyLabel(acct, label){
  acct.label = label;
  const card = document.querySelector('#ccAccountCards .acct[data-index="' + acct.index + '"]');
  if (card){
    const btn = card.querySelector('.nm-btn');
    if (btn){ btn.textContent = label; btn.setAttribute('aria-label', '重命名 ' + label); }
  }
  const cell = document.querySelector('#ccMonitorBody tr[data-index="' + acct.index + '"] .tt > span:first-child');
  if (cell) cell.textContent = label;
}

function ccApplyPendingCard(index){
  const row = ccPendingCardRows.get(index);
  if (!row) return;
  ccPendingCardRows.delete(index);
  replaceCcCard(row);
}

async function ccCommitRename(acct, label){
  const previous = acct.label;
  ccApplyLabel(acct, label || ('Command Code ' + (acct.index + 1)));
  try {
    const res = await fetch('/api/cc/accounts', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, label, keyHint: acct.keyHint })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    ccApplyLabel(acct, data.account.label);
    toast('已重命名为「' + data.account.label + '」');
  } catch (err) {
    ccApplyLabel(acct, previous);
    toast('重命名失败：' + err.message, true);
  }
}

function ccBeginRename(index){
  if (ccEditingIndex !== -1) return;
  const acct = ccFindAccount(index);
  if (!acct) return;
  const card = document.querySelector('#ccAccountCards .acct[data-index="' + index + '"]');
  const btn = card && card.querySelector('.nm-btn');
  if (!btn) return;

  ccEditingIndex = index;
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
    ccEditingIndex = -1;
    const label = normalizeLabel(value);
    if (commit && label !== acct.label) ccCommitRename(acct, label);
    ccApplyPendingCard(index);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter'){ e.preventDefault(); finish(true); }
    else if (e.key === 'Escape'){ e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

async function ccToggleAccount(index, btn){
  if (!btn || btn.disabled) return;
  if (ccState.partial){ toast('正在刷新，稍后再切换账户状态'); return; }
  const acct = ccFindAccount(index);
  if (!acct) return;
  const enable = acct.enabled === false || acct.kind === 'disabled';
  if (!enable && !window.confirm('停用「' + acct.label + '」后，面板将不再请求该 Key 的 Command Code 额度。确定停用？')) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = enable ? '启用中…' : '停用中…';
  try {
    const res = await fetch('/api/cc/accounts', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, keyHint: acct.keyHint, enabled: enable })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    toast((enable ? '已启用' : '已停用') + ' Command Code 账户「' + ((data.account && data.account.label) || acct.label) + '」'
      + (enable ? '，点「刷新」查询额度' : '，之后刷新不再请求该 Key'));
    await loadExisting();
    await loadCcSnapshot();
  } catch (e) {
    toast((enable ? '启用' : '停用') + '失败：' + e.message, true);
    if (btn.isConnected){ btn.disabled = false; btn.textContent = old; }
  }
}

async function ccRefreshOne(index, btn){
  if (ccState.partial){ toast('正在整轮检查，稍后再单独刷新'); return; }
  const acct = ccFindAccount(index);
  if (acct && (acct.enabled === false || acct.kind === 'disabled')){ toast('该账户已停用，不会请求远程接口'); return; }
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('spinning');
  try {
    const res = await fetch('/api/cc/monitor/account?index=' + encodeURIComponent(index), { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.row) throw new Error(data.error || ('HTTP ' + res.status));
    if (ccState.usage && Array.isArray(ccState.usage.accounts)){
      const at = ccState.usage.accounts.findIndex((a) => a.index === data.row.index);
      if (at >= 0) ccState.usage.accounts[at] = data.row;
      const aggregate = computeCcAggregate(ccState.usage.accounts, ccState.usage.accounts.length);
      ccState.usage.aggregate = aggregate;
      renderCcAggCards(aggregate, ccState.usage.accounts);
      renderHealthCards(aggregate.health, '#ccHealthCards');
    }
    replaceCcCard(data.row);
    replaceCcRow(data.row);
  } catch (e) {
    toast('单独刷新失败：' + e.message, true);
  } finally {
    if (btn.isConnected){ btn.disabled = false; btn.classList.remove('spinning'); }
  }
}

const ccCardsEl = $('#ccAccountCards');
if (ccCardsEl){
  ccCardsEl.addEventListener('click', (e) => {
    const refresh = e.target.closest('.acct-refresh');
    if (refresh){ e.preventDefault(); ccRefreshOne(Number(refresh.dataset.index), refresh); return; }
    const accountState = e.target.closest('.acct-account-state');
    if (accountState){ e.preventDefault(); ccToggleAccount(Number(accountState.dataset.index), accountState); return; }
    const btn = e.target.closest('.nm-btn');
    if (!btn) return;
    ccBeginRename(Number(btn.dataset.index));
  });
}

async function saveCcAccount(apiKey, label){
  const btn = $('#saveBtn'), old = btn.textContent;
  btn.disabled = true; btn.textContent = '保存中…'; setMsg('');
  try {
    const r = await fetch('/api/cc/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey, label }) });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
    setMsg('已保存：' + d.account.label + ' · 点击「刷新」查询 Command Code 额度', 'ok');
    $('#accKey').value = ''; $('#accLabel').value = '';
    await loadExisting();
    await loadCcSnapshot();
  } catch (e) {
    setMsg('保存失败：' + e.message, 'err');
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

async function deleteCcAccount(acct, btn){
  if (deleteBusy) return;
  const label = acct.label || ('Command Code ' + (acct.index + 1));
  if (!window.confirm('确定删除「' + label + '」（' + (acct.keyHint || '') + '）？\n\n该 Key 会从 Command Code 账户文件移除。\n\n此操作不可撤销。')) return;
  deleteBusy = true;
  if (btn) btn.textContent = '删除中…';
  try {
    const res = await fetch('/api/cc/accounts', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: acct.index, keyHint: acct.keyHint })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    toast('已删除「' + ((data.account && data.account.label) || label) + '」');
    await loadExisting();
    await loadCcSnapshot();
  } catch (err) {
    toast('删除失败：' + err.message, true);
  } finally {
    deleteBusy = false;
    if (btn && btn.isConnected) btn.textContent = '删除';
  }
}

function setModalProvider(provider){
  modalProvider = provider === 'cc' ? 'cc' : 'go';
  const isCc = modalProvider === 'cc';
  document.querySelectorAll('#provTabs .prov-tab').forEach((tab) => {
    const on = tab.dataset.provider === modalProvider;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if ($('#modalTitle')) $('#modalTitle').textContent = isCc ? '添加 Command Code 账户' : '添加 Go 账户';
  if ($('#modalStepDesc')) $('#modalStepDesc').textContent = isCc
    ? '在 commandcode.ai 登录你的订阅账户，在 Studio 里生成 API Key 并复制。'
    : '在 opencode.ai 登录你的 Go 订阅账户，生成一个 Go API Key 并复制。';
  if ($('#loginLink')) $('#loginLink').href = isCc ? 'https://commandcode.ai/' : 'https://opencode.ai/auth';
  if ($('#modalKeyDesc')) $('#modalKeyDesc').textContent = isCc
    ? '密钥只保存在本机 commandcode-accounts.json，仅显示后 4 位。'
    : '密钥只保存在本机账户文件，仅显示后 4 位。';
  if ($('#roleField')) $('#roleField').hidden = isCc;
  if ($('#existingNote')) $('#existingNote').innerHTML = isCc
    ? '隔离保存：每个账户独立一条记录，密钥只写本机 <code>commandcode-accounts.json</code>，前端仅显示后 4 位。'
    : '隔离保存：每个账户独立一条记录，密钥只写本机 <code>opencode-go-accounts.json</code>，前端仅显示后 4 位。';
  if ($('#accKey')) $('#accKey').value = '';
  if ($('#accKey')) $('#accKey').placeholder = isCc ? '粘贴 Command Code API Key' : '粘贴 Go API Key';
  if ($('#accLabel')) $('#accLabel').value = '';
  setMsg('');
  loadExisting();
}

document.querySelectorAll('#provTabs .prov-tab').forEach((tab) => {
  tab.addEventListener('click', () => setModalProvider(tab.dataset.provider));
});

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
