'use strict';
const REFRESH_MS = 30000;
let state = { usage: null };

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function fmtPct(n){ const r = Math.round((Number(n) || 0) * 10) / 10; return (Number.isInteger(r) ? r : r.toFixed(1)) + '%'; }
function fmtLatency(ms){ return Number.isFinite(Number(ms)) ? Math.max(0, Math.round(Number(ms))) + ' ms' : '-'; }
function fmtChecked(ms){ if (!ms) return '-'; return new Date(Number(ms)).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }); }
function fmtReset(iso){
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  const diff = d.getTime() - Date.now();
  const rel = diff <= 0 ? '即将重置' : diff >= 86400000 ? Math.floor(diff / 86400000) + '天后' : diff >= 3600000 ? Math.floor(diff / 3600000) + '小时后' : Math.max(1, Math.floor(diff / 60000)) + '分钟后';
  return rel + '（' + d.toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' }) + '）';
}
function remainingClass(pct){ return pct >= 50 ? 'green' : pct >= 20 ? 'amber' : 'red'; }
function healthClass(state){ return ({ healthy:'ok', warning:'warn', critical:'bad', error:'bad', disabled:'off' })[state] || 'off'; }
function healthLabel(health){ return health && health.label ? health.label : '未知'; }

function renderUsage(u){
  const agg = u.aggregate || {};
  const health = agg.health || {};
  const aggWrap = $('#aggCards'); aggWrap.innerHTML = '';
  for (const [key, label] of [['rolling','5 小时窗口'],['weekly','本周窗口'],['monthly','本月窗口']]){
    const total = Number(agg[key]) || 0, max = (agg.okAccounts || 0) * 100, width = max ? Math.min(100, total / max * 100) : 0;
    const div = el('div', 'agg');
    div.innerHTML = '<div class="k"><span>' + label + ' · 剩余合计</span><span>' + (agg.okAccounts || 0) + ' 个可检查</span></div><div class="v">' + fmtPct(total) + '</div><div class="s">所有成功检查账户在此窗口的剩余额度之和</div><div class="bar"><i style="width:' + width + '%"></i></div>';
    aggWrap.appendChild(div);
  }

  const accts = u.accounts || [];
  $('#quotaMeta').textContent = accts.length ? (accts.length + ' 个 Key · 远程更新于 ' + new Date(u.fetchedAt).toLocaleTimeString('zh-CN')) : '';
  const wrap = $('#accountCards'); wrap.innerHTML = '';
  if (!accts.length) wrap.appendChild(el('div','empty','尚未配置 Go API Key。添加后，面板会对每个 Key 独立进行远程额度与健康检查。'));
  for (const a of accts){
    const h = a.health || {};
    const roleTag = a.role === 'overage_fallback' ? '<span class="tag overage">超额兜底</span>' : '<span class="tag primary">主账户</span>';
    let body = '';
    if (a.kind === 'disabled') body = '<div class="acct-note">此 Key 已停用，未调用远程接口。</div>';
    else if (a.kind === 'error') body = '<div class="acct-note"><span class="badge-err">' + esc(h.message || a.error) + '</span></div>';
    else for (const [key, label] of [['rolling','5 小时'],['weekly','本周'],['monthly','本月']]){
      const win = a.usage[key], remain = Math.max(0, Math.min(100, 100 - win.percent)), limited = win.status === 'rate-limited';
      body += '<div class="wmrow"><div class="wm-top"><span class="lab">' + label + ' 剩余</span><span class="val">' + fmtPct(remain) + (limited ? '<span class="rl">限流</span>' : '') + '</span></div><div class="wbar"><i class="' + (limited ? 'red' : remainingClass(remain)) + '" style="width:' + remain + '%"></i></div><div class="reset">重置 ' + esc(fmtReset(win.resetsAt)) + '</div></div>';
    }
    const card = el('div', 'acct acct-' + (h.state || 'disabled'));
    card.innerHTML = '<div class="acct-head"><div class="acct-name"><span class="idx">' + (a.index + 1) + '</span><span class="nm" title="' + esc(a.label) + '">' + esc(a.label) + '</span></div><div class="acct-tags"><span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span>' + (a.enabled ? '' : '<span class="tag off">已停用</span>') + roleTag + '</div></div><div class="keyhint">密钥 ' + esc(a.keyHint) + ' · ' + esc(h.message || '') + '</div>' + body;
    wrap.appendChild(card);
  }
  renderMonitor(accts, health, u.fetchedAt);
}

function renderMonitor(accounts, health, fetchedAt){
  const cards = [['正常', health.healthy || 0, '远程接口可用，额度窗口正常', 'ok'],['需关注', health.warning || 0, '有窗口剩余不足 20%', 'warn'],['严重', health.critical || 0, '窗口限流或额度不足 10%', 'bad'],['异常', health.error || 0, 'Key、订阅权限或网络检查失败', 'bad'],['停用', health.disabled || 0, '主动跳过远程检查', 'off']];
  const wrap = $('#healthCards'); wrap.innerHTML = '';
  for (const [label, value, note, cls] of cards) wrap.appendChild(el('div', 'stat health-stat ' + cls, '<div class="k">' + label + '</div><div class="v">' + value + '</div><div class="sub">' + note + '</div>'));
  $('#monitorMeta').textContent = '本轮远程检查：' + fmtChecked(fetchedAt);
  const body = $('#monitorBody'); body.innerHTML = ''; const empty = $('#monitorEmpty');
  if (!accounts.length) { empty.hidden = false; empty.textContent = '添加 Key 后，会显示每个 Key 的远程检查结果。'; return; }
  empty.hidden = true; const frag = document.createDocumentFragment();
  for (const a of accounts){
    const h = a.health || {}, statusCode = a.statusCode == null ? '-' : String(a.statusCode), tr = document.createElement('tr');
    tr.innerHTML = '<td class="t-time">' + esc(fmtChecked(a.checkedAt)) + '</td><td class="t-sess"><div class="tt">' + esc(a.label) + '</div><div class="pp">' + esc(a.keyHint) + '</div></td><td><span class="health-tag ' + healthClass(h.state) + '">' + esc(healthLabel(h)) + '</span></td><td class="monitor-message">' + esc(h.message || '-') + '</td><td class="num tok">' + esc(fmtLatency(a.latencyMs)) + '</td><td>' + esc(statusCode) + '</td>';
    frag.appendChild(tr);
  }
  body.appendChild(frag);
}

async function loadUsage(){
  try { const r = await fetch('/api/monitor', { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status); const u = await r.json(); state.usage = u; renderUsage(u); return true; } catch (e) { console.error('monitor', e); return false; }
}
async function loadHealth(){ try { const r = await fetch('/api/health', { cache: 'no-store' }); const h = await r.json(); $('#paths').textContent = '账户文件：' + h.accountsFile + ' · 数据来源：远程 OpenCode 额度接口'; } catch (e) {} }
let countdownTimer = null, remain = REFRESH_MS / 1000;
function startCountdown(){ clearInterval(countdownTimer); remain = REFRESH_MS / 1000; $('#countdown').textContent = remain + 's'; countdownTimer = setInterval(() => { remain -= 1; if (remain <= 0) remain = REFRESH_MS / 1000; $('#countdown').textContent = remain + 's'; }, 1000); }
async function refreshAll(){ const dot = $('#liveDot'), text = $('#liveText'); const ok = await loadUsage(); if (ok) { dot.className = 'dot on'; text.textContent = '远程在线 · ' + new Date().toLocaleTimeString('zh-CN'); } else { dot.className = 'dot err'; text.textContent = '远程检查失败'; } startCountdown(); }
$('#refreshBtn').addEventListener('click', refreshAll); loadHealth(); refreshAll(); setInterval(refreshAll, REFRESH_MS);

/* ---------- add-key modal ---------- */
const mask = $('#modalMask'), formMsg = $('#formMsg');
function setMsg(text, kind){ formMsg.textContent = text || ''; formMsg.className = 'form-msg' + (kind ? ' ' + kind : ''); }
async function loadExisting(){
  const list = $('#existingList');
  try {
    const r = await fetch('/api/accounts', { cache: 'no-store' }), d = await r.json(), accts = d.accounts || []; $('#existingCount').textContent = '(' + accts.length + ')'; list.innerHTML = '';
    if (!accts.length) { list.appendChild(el('div','ex-empty','还没有 Key，添加后会显示在这里。')); return; }
    for (const a of accts){ const row = el('div','ex-item'), role = a.role === 'overage_fallback' ? '<span class="tag overage">超额兜底</span>' : '<span class="tag primary">主账户</span>'; row.innerHTML = '<span class="idx">' + (a.index + 1) + '</span><span class="nm" title="' + esc(a.label) + '">' + esc(a.label) + '</span>' + (a.enabled ? '' : '<span class="tag off">停用</span>') + role + '<span class="kh">' + esc(a.keyHint) + '</span>'; list.appendChild(row); }
  } catch (e) { list.innerHTML = '<div class="ex-empty">读取 Key 列表失败：' + esc(e.message) + '</div>'; }
}
function openModal(){ mask.hidden = false; setMsg(''); $('#accKey').value = ''; $('#accLabel').value = ''; $('#accRole').value = 'primary'; $('#accKey').type = 'password'; $('#toggleKey').textContent = '显示'; loadExisting(); setTimeout(() => $('#accKey').focus(), 50); }
function closeModal(){ mask.hidden = true; }
async function saveAccount(){
  const apiKey = $('#accKey').value.trim(), label = $('#accLabel').value.trim(), role = $('#accRole').value;
  if (!apiKey) { setMsg('请先粘贴 API Key。', 'err'); $('#accKey').focus(); return; }
  if (/\s/.test(apiKey)) { setMsg('API Key 不应包含空格，请检查。', 'err'); return; }
  const btn = $('#saveBtn'), old = btn.textContent; btn.disabled = true; btn.textContent = '保存中…'; setMsg('');
  try { const r = await fetch('/api/accounts', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ apiKey, label, role }) }), d = await r.json(); if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status)); setMsg('已保存：' + d.account.label + ' · 将立即远程检查', 'ok'); $('#accKey').value = ''; $('#accLabel').value = ''; $('#accRole').value = 'primary'; await loadExisting(); showRestartBanner(); refreshAll(); } catch (e) { setMsg('保存失败：' + e.message, 'err'); } finally { btn.disabled = false; btn.textContent = old; }
}
function showRestartBanner(){ const b = $('#restartBanner'); b.hidden = false; $('#restartText').textContent = '已添加 Key。面板已开始远程检查；若需让 OpenCode 使用该 Key 轮换，请重启 OpenCode。'; }
$('#bannerClose').addEventListener('click', () => { $('#restartBanner').hidden = true; }); $('#addBtn').addEventListener('click', openModal); $('#modalClose').addEventListener('click', closeModal); mask.addEventListener('click', (e) => { if (e.target === mask) closeModal(); }); document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !mask.hidden) closeModal(); });
$('#toggleKey').addEventListener('click', () => { const key = $('#accKey'); if (key.type === 'password') { key.type = 'text'; $('#toggleKey').textContent = '隐藏'; } else { key.type = 'password'; $('#toggleKey').textContent = '显示'; } }); $('#saveBtn').addEventListener('click', saveAccount); $('#accKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAccount(); });
