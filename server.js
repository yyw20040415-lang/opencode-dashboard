// server.js - OpenCode Go multi-key remote health dashboard (zero-dependency)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const HOME = process.env.HOME || os.homedir();

function firstExisting(candidates) {
  for (const p of candidates) { try { if (p && fs.existsSync(p)) return p; } catch (e) {} }
  return candidates[0];
}
const ACCOUNTS_FILE = firstExisting([
  path.join(HOME, '.config', 'opencode', 'opencode-go-accounts.json'),
  path.join(process.env.USERPROFILE || '', '.config', 'opencode', 'opencode-go-accounts.json'),
]);
const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const USAGE_TIMEOUT_MS = 9000;

function maskKey(k){ return !k ? '****' : (k.length < 8 ? '****' : '...' + k.slice(-4)); }
function accountLabel(a, i){ return (a.label && String(a.label).replace(/\s+/g,' ').trim()) || ('Account ' + (i+1)); }

// ---- accounts (read) ----
function loadAccounts(){
  try {
    if (!fs.existsSync(ACCOUNTS_FILE)) return { accounts: [], source: ACCOUNTS_FILE, exists: false };
    const data = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    return { accounts, source: ACCOUNTS_FILE, exists: true };
  } catch (e) {
    return { accounts: [], source: ACCOUNTS_FILE, exists: false, error: String(e.message||e) };
  }
}

// ---- accounts (write, isolated per-account, same file/lock protocol as the plugin) ----
function accountsDir(){ return path.dirname(ACCOUNTS_FILE); }
function lockPath(){ return ACCOUNTS_FILE + '.lock'; }
function atomicWrite(file, content){
  const dir = path.dirname(file); fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, content); try { fs.fsyncSync(fd); } catch(e){} } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch(e){}
}
async function withLock(fn){
  fs.mkdirSync(accountsDir(), { recursive: true });
  const deadline = Date.now() + 6000;
  let fd = null;
  while (true) {
    try { fd = fs.openSync(lockPath(), 'wx'); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() >= deadline) throw new Error('账户文件正被其他程序占用，请稍后重试');
      await new Promise(r => setTimeout(r, 60));
    }
  }
  try {
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
    return await fn();
  } finally { try { fs.unlinkSync(lockPath()); } catch(e){} }
}
function readAccountsStrict(){
  if (!fs.existsSync(ACCOUNTS_FILE)) return { version: 1, rotationIndex: 0, accounts: [] };
  let data;
  try { data = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); }
  catch (e) { throw new Error('账户文件已损坏，为避免覆盖已停止写入'); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.accounts)) throw new Error('账户文件格式异常，已停止写入');
  return data;
}
async function addAccount(input){
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!apiKey) throw new Error('API Key 不能为空');
  if (/\s/.test(apiKey)) throw new Error('API Key 不应包含空格');
  const role = input.role === 'overage_fallback' ? 'overage_fallback' : 'primary';
  const label = (typeof input.label === 'string' && input.label.trim()) ? input.label.trim().slice(0, 60) : undefined;
  return await withLock(() => {
    const data = readAccountsStrict();
    if (data.accounts.some(a => a && a.apiKey === apiKey)) throw new Error('该 API Key 已在账户池中，无需重复添加');
    const account = { apiKey, ...(label ? { label } : {}), addedAt: Date.now(), enabled: true, role };
    data.accounts.push(account);
    data.version = 1;
    if (typeof data.rotationIndex !== 'number') data.rotationIndex = 0;
    atomicWrite(ACCOUNTS_FILE, JSON.stringify(data, null, 2) + '\n');
    const idx = data.accounts.length - 1;
    return { index: idx, label: accountLabel(account, idx), role, keyHint: maskKey(apiKey) };
  });
}

async function renameAccount(input) {
  const index = Number(input && input.index);
  if (!Number.isInteger(index) || index < 0) throw new Error('无效的账户序号');
  const raw = input.label == null ? '' : input.label;
  if (typeof raw !== 'string') throw new Error('名称必须是文本');
  const label = raw.replace(/\s+/g, ' ').trim().slice(0, 60);
  return await withLock(() => {
    const data = readAccountsStrict();
    if (index >= data.accounts.length) throw new Error('账户不存在，可能已被其他程序修改，请刷新后重试');
    const account = data.accounts[index];
    if (!account || typeof account.apiKey !== 'string') throw new Error('账户数据异常，已停止写入');
    if (input.keyHint && maskKey(account.apiKey) !== String(input.keyHint)) throw new Error('账户顺序已变化，请刷新后重试');
    if (label) account.label = label; else delete account.label;
    data.version = 1;
    atomicWrite(ACCOUNTS_FILE, JSON.stringify(data, null, 2) + '\n');
    return { index, label: accountLabel(account, index), role: account.role || 'primary', enabled: account.enabled !== false, keyHint: maskKey(account.apiKey) };
  });
}

// ---- usage ----
function parseUsage(obj){
  if (!obj || typeof obj !== 'object' || typeof obj.usage !== 'object' || !obj.usage) return null;
  const win = (w) => (w && typeof w.percent === 'number' && typeof w.resetsAt === 'string' && (w.status === 'ok' || w.status === 'rate-limited'))
    ? { status: w.status, percent: w.percent, resetsAt: w.resetsAt } : null;
  const rolling = win(obj.usage.rolling), weekly = win(obj.usage.weekly), monthly = win(obj.usage.monthly);
  if (!rolling || !weekly || !monthly) return null;
  return { rolling, weekly, monthly };
}
async function queryUsage(apiKey){
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);
  try {
    const res = await fetch(USAGE_URL, { method: 'GET', headers: { Authorization: 'Bearer ' + apiKey }, signal: controller.signal });
    if (res.status !== 200) {
      try { await res.body?.cancel?.(); } catch(e){}
      const error = res.status === 401 ? 'API Key 无效、已撤销或不属于当前服务（401）'
        : res.status === 403 ? '该 Key 没有可用的 Go 订阅或访问权限（403）'
        : res.status === 429 ? '远程接口暂时限流（429）'
        : ('远程接口返回 HTTP ' + res.status);
      return { ok: false, error, statusCode: res.status, latencyMs: Date.now() - startedAt };
    }
    const txt = await res.text();
    let json; try { json = JSON.parse(txt); } catch(e){ return { ok: false, error: '远程额度响应格式异常', statusCode: res.status, latencyMs: Date.now() - startedAt }; }
    const p = parseUsage(json);
    if (!p) return { ok: false, error: '远程额度响应缺少必要窗口数据', statusCode: res.status, latencyMs: Date.now() - startedAt };
    return { ok: true, usage: p, statusCode: res.status, latencyMs: Date.now() - startedAt };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? '远程检查超时' : '远程网络错误', latencyMs: Date.now() - startedAt };
  } finally { clearTimeout(timer); }
}

function remainingPercent(window){ return Math.max(0, Math.min(100, 100 - Number(window && window.percent || 0))); }
function classifyAccountHealth(row){
  if (row.kind === 'disabled') return { state: 'disabled', label: '已停用', message: '该 Key 已停用，未发起远程检查' };
  if (row.kind === 'error') return { state: 'error', label: '异常', message: row.error || '远程检查失败' };
  const windows = ['rolling', 'weekly', 'monthly'].map(key => ({ key, value: row.usage[key], remaining: remainingPercent(row.usage[key]) }));
  const limited = windows.filter(x => x.value.status === 'rate-limited');
  if (limited.length) return { state: 'critical', label: '窗口限流', message: limited.map(x => ({ rolling:'5 小时', weekly:'本周', monthly:'本月' }[x.key]) + '窗口已限流').join('；') };
  const lowest = windows.reduce((a, b) => a.remaining <= b.remaining ? a : b);
  const windowLabel = { rolling:'5 小时', weekly:'本周', monthly:'本月' }[lowest.key];
  if (lowest.remaining < 10) return { state: 'critical', label: '额度临界', message: windowLabel + '窗口仅剩 ' + lowest.remaining.toFixed(1) + '%' };
  if (lowest.remaining < 20) return { state: 'warning', label: '额度偏低', message: windowLabel + '窗口仅剩 ' + lowest.remaining.toFixed(1) + '%' };
  return { state: 'healthy', label: '正常', message: '远程额度接口可用，三个窗口均正常' };
}

// ---- http ----
function sendJson(res, code, obj){
  // same-origin only: no CORS wildcard, so other sites cannot read local data
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png' };

async function handleUsage(res){
  const { accounts } = loadAccounts();
  const checkedAt = Date.now();
  const rows = await Promise.all(accounts.map(async (a, i) => {
    const base = { index: i, label: accountLabel(a, i), role: a.role || 'primary', enabled: a.enabled !== false, keyHint: maskKey(a.apiKey) };
    if (a.enabled === false) { const row = { ...base, kind: 'disabled', checkedAt, latencyMs: 0 }; return { ...row, health: classifyAccountHealth(row) }; }
    const r = await queryUsage(a.apiKey);
    const row = r.ok
      ? { ...base, kind: 'ok', usage: r.usage, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
      : { ...base, kind: 'error', error: r.error, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
    return { ...row, health: classifyAccountHealth(row) };
  }));
  const agg = { rolling: 0, weekly: 0, monthly: 0, okAccounts: 0, totalAccounts: rows.length, health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0 } };
  for (const row of rows) {
    if (row.health && Object.prototype.hasOwnProperty.call(agg.health, row.health.state)) agg.health[row.health.state] += 1;
    if (row.kind !== 'ok') continue;
    agg.okAccounts += 1;
    for (const k of ['rolling','weekly','monthly']) if (row.usage[k].status === 'ok') agg[k] += (100 - row.usage[k].percent);
  }
  sendJson(res, 200, { fetchedAt: checkedAt, source: { type: 'remote', endpoint: USAGE_URL }, accountsFile: ACCOUNTS_FILE, accounts: rows, aggregate: agg });
}

function readBody(req, max){
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > (max||65536)) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function sameOrigin(req){
  const origin = req.headers.origin || '';
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const host = req.headers.host || '';
    return u.host === host && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch (e) { return false; }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (p === '/api/health') return sendJson(res, 200, { ok: true, home: HOME, accountsFile: ACCOUNTS_FILE, accountsExists: fs.existsSync(ACCOUNTS_FILE), source: USAGE_URL, node: process.version, uptime: process.uptime() });
    if (p === '/api/usage' || p === '/api/monitor') return await handleUsage(res);
    if (p === '/api/accounts') {
      if (req.method === 'POST') {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return sendJson(res, 400, { error: '无效的请求体' }); }
        try { const acct = await addAccount(body); return sendJson(res, 200, { ok: true, account: acct }); }
        catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
      }
      if (req.method === 'PATCH') {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return sendJson(res, 400, { error: '无效的请求体' }); }
        try { const acct = await renameAccount(body); return sendJson(res, 200, { ok: true, account: acct }); }
        catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
      }
      const a = loadAccounts();
      return sendJson(res, 200, { source: a.source, exists: a.exists, error: a.error||null, accounts: a.accounts.map((x,i)=>({ index:i, label: accountLabel(x,i), role:x.role||'primary', enabled:x.enabled!==false, keyHint: maskKey(x.apiKey) })) });
    }

    let file = p === '/' ? '/index.html' : p;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(__dirname, 'public', file);
    if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end('forbidden'); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404, {'Content-Type':'text/plain'}); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    });
  } catch (e) { sendJson(res, 500, { error: String(e.message||e) }); }
});

server.listen(PORT, HOST, () => {
  console.log('OpenCode dashboard running at http://' + HOST + ':' + PORT);
  console.log('  accounts file: ' + ACCOUNTS_FILE + (fs.existsSync(ACCOUNTS_FILE) ? '' : '  (missing - add accounts first)'));
  console.log('  remote usage : ' + USAGE_URL);
});
