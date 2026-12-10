// server.js - OpenCode Go multi-key remote health dashboard (zero-dependency)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createGuard, fingerprintOf } = require('./newapi-guard');
const cc = require('./commandcode');
const auth = require('./auth');

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const HOME = process.env.HOME || os.homedir();

// ---- 登录（配置了账号 + 密码哈希后启用）----
const AUTH_USER = String(process.env.DASHBOARD_USER || '').trim();
const AUTH_HASH = String(process.env.DASHBOARD_PASSWORD_HASH || '').trim();
const AUTH_ENABLED = Boolean(AUTH_USER && AUTH_HASH);
const SESSION_HOURS = auth.clampHours(process.env.DASHBOARD_SESSION_HOURS);
const SESSION_TTL_MS = Math.round(SESSION_HOURS * 3600 * 1000);
const SESSION_SECRET = String(process.env.DASHBOARD_SESSION_SECRET || '').trim()
  || (AUTH_ENABLED ? auth.deriveSecret(AUTH_USER, AUTH_HASH) : '');
const loginThrottle = new auth.Throttle({ maxFailures: 5, windowMs: 10 * 60 * 1000, lockMs: 10 * 60 * 1000 });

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

// ---- Command Code（commandcode.ai）账户池与额度客户端 ----
// 独立文件：不动 OpenCode 插件的 opencode-go-accounts.json。
const CC_ACCOUNTS_FILE = firstExisting([
  path.join(HOME, '.config', 'opencode', 'commandcode-accounts.json'),
  path.join(process.env.USERPROFILE || '', '.config', 'opencode', 'commandcode-accounts.json'),
]);
const ccStore = cc.createStore({ file: CC_ACCOUNTS_FILE, fingerprintOf });
const ccClient = cc.createClient();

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
  const hasLabel = Object.prototype.hasOwnProperty.call(input, 'label');
  const hasEnabled = Object.prototype.hasOwnProperty.call(input, 'enabled');
  if (!hasLabel && !hasEnabled) throw new Error('没有要修改的内容');
  let label = null;
  if (hasLabel) {
    const raw = input.label == null ? '' : input.label;
    if (typeof raw !== 'string') throw new Error('名称必须是文本');
    label = raw.replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  if (hasEnabled && typeof input.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  return await withLock(() => {
    const data = readAccountsStrict();
    if (index >= data.accounts.length) throw new Error('账户不存在，可能已被其他程序修改，请刷新后重试');
    const account = data.accounts[index];
    if (!account || typeof account.apiKey !== 'string') throw new Error('账户数据异常，已停止写入');
    if (input.keyHint && maskKey(account.apiKey) !== String(input.keyHint)) throw new Error('账户顺序已变化，请刷新后重试');
    if (hasLabel) {
      if (label) account.label = label; else delete account.label;
    }
    if (hasEnabled) account.enabled = input.enabled;
    data.version = 1;
    atomicWrite(ACCOUNTS_FILE, JSON.stringify(data, null, 2) + '\n');
    return { index, label: accountLabel(account, index), role: account.role || 'primary', enabled: account.enabled !== false, keyHint: maskKey(account.apiKey) };
  });
}

async function deleteAccount(input){
  const index = Number(input && input.index);
  if (!Number.isInteger(index) || index < 0) throw new Error('无效的账户序号');
  const keyHint = typeof input.keyHint === 'string' ? input.keyHint : '';
  return await withLock(() => {
    const data = readAccountsStrict();
    if (index >= data.accounts.length) throw new Error('账户不存在，可能已被其他程序修改，请刷新后重试');
    const account = data.accounts[index];
    if (!account || typeof account.apiKey !== 'string') throw new Error('账户数据异常，已停止写入');
    if (keyHint && maskKey(account.apiKey) !== keyHint) throw new Error('账户顺序已变化，请刷新后重试');
    data.accounts.splice(index, 1);
    if (typeof data.rotationIndex === 'number'){
      if (index < data.rotationIndex) data.rotationIndex -= 1;
      if (!(data.rotationIndex >= 0) || data.rotationIndex >= data.accounts.length) data.rotationIndex = 0;
    }
    data.version = 1;
    atomicWrite(ACCOUNTS_FILE, JSON.stringify(data, null, 2) + '\n');
    return {
      index,
      label: accountLabel(account, index),
      keyHint: maskKey(account.apiKey),
      fingerprint: fingerprintOf(account.apiKey),
      remaining: data.accounts.length,
    };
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

// ---- Command Code 额度：缓存 / 聚合 / 逐个查询 ----
const CC_MEMO_MS = 5000;
const ccCache = { at: 0, value: null, promise: null };
const ccMemo = new Map();

function ccFetchUsage(apiKey, fresh){
  const now = Date.now();
  let entry = ccMemo.get(apiKey);
  if (!entry){ entry = { at: 0, value: null, promise: null }; ccMemo.set(apiKey, entry); }
  if (entry.promise) return entry.promise;
  if (!fresh && entry.value && now - entry.at < CC_MEMO_MS) return Promise.resolve(entry.value);
  const pending = ccClient.queryUsage(apiKey).then((value) => {
    entry.value = value;
    entry.at = Date.now();
    return value;
  }).finally(() => { if (entry.promise === pending) entry.promise = null; });
  entry.promise = pending;
  return pending;
}

function ccCacheMatches(cached, meta){
  if (!cached || !Array.isArray(cached.accounts) || cached.accounts.length !== meta.length) return false;
  for (let i = 0; i < meta.length; i++){
    const row = cached.accounts[i];
    if (!row || row.index !== meta[i].index || row.fingerprint !== meta[i].fingerprint || row.enabled !== meta[i].enabled) return false;
  }
  return true;
}

async function collectCcUsage(opts){
  const fresh = !!(opts && opts.fresh);
  const { accounts } = ccStore.load();
  const meta = ccStore.metaOf(accounts);
  if (!fresh && ccCache.value && Date.now() - ccCache.at < CC_MEMO_MS && ccCacheMatches(ccCache.value, meta)) return ccCache.value;
  if (ccCache.promise) return ccCache.promise;
  const pending = (async () => {
    const checkedAt = Date.now();
    const rows = await Promise.all(accounts.map(async (a, i) => {
      const base = meta[i];
      if (a.enabled === false){
        const row = { ...base, index: i, kind: 'disabled', checkedAt, latencyMs: 0 };
        return { ...row, health: cc.classifyHealth(row) };
      }
      const r = await ccFetchUsage(a.apiKey, fresh);
      const row = r.ok
        ? { ...base, index: i, kind: 'ok', usage: r.usage, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
        : { ...base, index: i, kind: 'error', error: r.error, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
      return { ...row, health: cc.classifyHealth(row) };
    }));
    const value = { fetchedAt: checkedAt, accounts: rows, aggregate: cc.aggregateRows(rows, rows.length) };
    ccCache.value = value;
    ccCache.at = Date.now();
    return value;
  })();
  ccCache.promise = pending;
  try { return await pending; } finally { if (ccCache.promise === pending) ccCache.promise = null; }
}

// 只读上次快照：不请求 Command Code；停用账户永远按停用处理。
function cachedCcRows(meta){
  const cached = ccCache.value && Array.isArray(ccCache.value.accounts) ? ccCache.value.accounts : [];
  const byFingerprint = new Map();
  for (const row of cached) if (row && row.fingerprint) byFingerprint.set(row.fingerprint, row);
  let hasSnapshot = false;
  const rows = meta.map((m, i) => {
    if (m.enabled === false){
      const row = { ...m, index: i, kind: 'disabled', checkedAt: 0, latencyMs: 0 };
      return { ...row, health: cc.classifyHealth(row) };
    }
    const hit = byFingerprint.get(m.fingerprint);
    if (hit && (hit.kind === 'ok' || hit.kind === 'error')){
      hasSnapshot = true;
      return { ...hit, ...m, index: i };
    }
    const row = { ...m, index: i, kind: 'pending', checkedAt: 0, latencyMs: 0 };
    return {
      ...row,
      health: { state: 'unknown', label: '待刷新', message: '尚未查询；点击「刷新」读取 Command Code 额度' },
    };
  });
  return { rows, hasSnapshot, fetchedAt: hasSnapshot && ccCache.value ? ccCache.value.fetchedAt : 0 };
}

async function handleCcUsage(res){
  const value = await collectCcUsage();
  sendJson(res, 200, {
    fetchedAt: value.fetchedAt,
    source: { type: 'remote', endpoint: ccClient.apiBase + cc.API_PATHS.credits },
    accountsFile: CC_ACCOUNTS_FILE,
    accounts: value.accounts,
    aggregate: value.aggregate,
  });
}

function handleCcUsageCache(res){
  const { accounts } = ccStore.load();
  const meta = ccStore.metaOf(accounts);
  const snapshot = cachedCcRows(meta);
  const aggregate = cc.aggregateRows(snapshot.rows, snapshot.rows.length);
  sendJson(res, 200, {
    ok: true,
    cached: snapshot.hasSnapshot,
    fetchedAt: snapshot.fetchedAt,
    accounts: snapshot.rows,
    aggregate,
    accountsFile: CC_ACCOUNTS_FILE,
  });
}

async function handleCcUsageStream(req, res, url){
  const { accounts } = ccStore.load();
  const fresh = !!(url && url.searchParams.get('fresh') === '1');
  const startedAt = Date.now();
  let closed = false;
  req.on('close', () => { closed = true; });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => {
    if (closed || res.writableEnded) return;
    try {
      res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    } catch (e) { closed = true; }
  };
  const meta = ccStore.metaOf(accounts);
  send('start', { provider: 'commandcode', accounts: meta, total: accounts.length, startedAt, fresh });
  try {
    const cached = !fresh && ccCache.value && (Date.now() - ccCache.at < CC_MEMO_MS) && ccCacheMatches(ccCache.value, meta)
      ? ccCache.value
      : null;
    if (cached){
      for (const row of cached.accounts) send('account', row);
      if (!closed) send('done', { fetchedAt: cached.fetchedAt, aggregate: cached.aggregate, accounts: cached.accounts, total: cached.accounts.length });
      return;
    }
    const rows = new Array(accounts.length);
    await Promise.all(accounts.map(async (a, i) => {
      const base = meta[i];
      let row;
      if (a.enabled === false) {
        row = { ...base, kind: 'disabled', checkedAt: startedAt, latencyMs: 0 };
      } else {
        const r = await ccFetchUsage(a.apiKey, true);
        row = r.ok
          ? { ...base, kind: 'ok', usage: r.usage, checkedAt: startedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
          : { ...base, kind: 'error', error: r.error, checkedAt: startedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
      }
      const full = { ...row, health: cc.classifyHealth(row) };
      rows[i] = full;
      send('account', full);
    }));
    const aggregate = cc.aggregateRows(rows, rows.length);
    ccCache.value = { fetchedAt: startedAt, accounts: rows, aggregate };
    ccCache.at = Date.now();
    if (!closed) send('done', { fetchedAt: startedAt, aggregate, accounts: rows, total: rows.length });
  } catch (e) {
    send('error', { message: String(e.message || e) });
  } finally {
    try { res.end(); } catch (e) {}
  }
}

async function handleOneCcUsage(req, res, url){
  const index = Number(url.searchParams.get('index'));
  const { accounts } = ccStore.load();
  if (!Number.isInteger(index) || index < 0 || index >= accounts.length){
    return sendJson(res, 400, { ok: false, error: '账户序号无效' });
  }
  const a = accounts[index];
  const checkedAt = Date.now();
  const base = ccStore.metaOf([a])[0];
  base.index = index;
  let row;
  if (a.enabled === false){
    row = { ...base, kind: 'disabled', checkedAt, latencyMs: 0 };
  } else {
    const r = await ccFetchUsage(a.apiKey, true);
    row = r.ok
      ? { ...base, kind: 'ok', usage: r.usage, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
      : { ...base, kind: 'error', error: r.error, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
  }
  const withHealth = { ...row, health: cc.classifyHealth(row) };
  if ((withHealth.kind === 'ok' || withHealth.kind === 'error') && ccCache.value && Array.isArray(ccCache.value.accounts)){
    const cached = ccCache.value.accounts[index];
    if (cached && cached.fingerprint === base.fingerprint){
      ccCache.value.accounts[index] = withHealth;
      ccCache.value.aggregate = cc.aggregateRows(ccCache.value.accounts, ccCache.value.accounts.length);
    }
  }
  return sendJson(res, 200, { ok: true, row: withHealth });
}

async function handleCcAccounts(req, res){
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE'){
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return sendJson(res, 400, { error: '无效的请求体' }); }
    try {
      if (req.method === 'POST') return sendJson(res, 200, { ok: true, account: await ccStore.add(body) });
      if (req.method === 'PATCH') return sendJson(res, 200, { ok: true, account: await ccStore.update(body) });
      const account = await ccStore.remove(body);
      return sendJson(res, 200, { ok: true, account });
    } catch (e) {
      return sendJson(res, 400, { error: String(e.message || e) });
    }
  }
  const data = ccStore.load();
  return sendJson(res, 200, {
    source: data.source,
    exists: data.exists,
    error: data.error || null,
    accounts: ccStore.metaOf(data.accounts),
  });
}

// ---- http ----
function sendJson(res, code, obj){
  // same-origin only: no CORS wildcard, so other sites cannot read local data
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png' };

const USAGE_MEMO_MS = 5000;
let usageCache = { at: 0, value: null, promise: null };
const usageMemo = new Map();

function fetchUsage(apiKey, fresh){
  const now = Date.now();
  let entry = usageMemo.get(apiKey);
  if (!entry) { entry = { at: 0, value: null, promise: null }; usageMemo.set(apiKey, entry); }
  if (entry.promise) return entry.promise;
  if (!fresh && entry.value && now - entry.at < USAGE_MEMO_MS) return Promise.resolve(entry.value);
  const pending = queryUsage(apiKey).then((value) => {
    entry.value = value;
    entry.at = Date.now();
    return value;
  }).finally(() => { if (entry.promise === pending) entry.promise = null; });
  entry.promise = pending;
  return pending;
}

function aggregateRows(rows, totalAccounts){
  const agg = { rolling: 0, weekly: 0, monthly: 0, okAccounts: 0, totalAccounts: totalAccounts == null ? rows.length : totalAccounts, health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0, unknown: 0 } };
  for (const row of rows) {
    if (!row) continue;
    if (row.health && Object.prototype.hasOwnProperty.call(agg.health, row.health.state)) agg.health[row.health.state] += 1;
    if (row.kind !== 'ok') continue;
    agg.okAccounts += 1;
    for (const k of ['rolling','weekly','monthly']) if (row.usage[k].status === 'ok') agg[k] += (100 - row.usage[k].percent);
  }
  return agg;
}

async function collectUsage(opts){
  const fresh = !!(opts && opts.fresh);
  const now = Date.now();
  if (!fresh && usageCache.value && now - usageCache.at < usageTtlMs()){
    // 账户增删或 enabled 变化后，旧快照不能继续用于恢复检查。
    if (cacheMatchesAccounts(usageCache.value, accountMetaList(loadAccounts().accounts))) return usageCache.value;
  }
  if (usageCache.promise) return usageCache.promise;
  const pending = (async () => {
    const { accounts } = loadAccounts();
    const checkedAt = Date.now();
    const rows = await Promise.all(accounts.map(async (a, i) => {
      const base = { index: i, fingerprint: fingerprintOf(a.apiKey), label: accountLabel(a, i), role: a.role || 'primary', enabled: a.enabled !== false, keyHint: maskKey(a.apiKey) };
      if (a.enabled === false) { const row = { ...base, kind: 'disabled', checkedAt, latencyMs: 0 }; return { ...row, health: classifyAccountHealth(row) }; }
      const r = await fetchUsage(a.apiKey, fresh);
      const row = r.ok
        ? { ...base, kind: 'ok', usage: r.usage, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
        : { ...base, kind: 'error', error: r.error, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
      return { ...row, health: classifyAccountHealth(row) };
    }));
    const value = { fetchedAt: checkedAt, accounts: rows, aggregate: aggregateRows(rows, rows.length) };
    usageCache.value = value;
    usageCache.at = Date.now();
    return value;
  })();
  usageCache.promise = pending;
  try { return await pending; } finally { if (usageCache.promise === pending) usageCache.promise = null; }
}

const guard = createGuard({
  dir: process.env.NEWAPI_GUARD_DIR || path.dirname(ACCOUNTS_FILE),
  accountsFile: ACCOUNTS_FILE,
  getAccounts: () => loadAccounts().accounts,
  // 恢复检查只启用已恢复的渠道；复用页面刚刷新的额度快照，避免重复请求 OC。
  getUsage: async () => {
    const value = await collectUsage();
    return { accounts: value.accounts, fetchedAt: value.fetchedAt };
  },
});

function usageTtlMs(){
  const cfg = guard && guard.publicConfig ? guard.publicConfig() : null;
  const interval = Number(cfg && cfg.checkIntervalMs);
  // 页面刷新后立即做恢复检查时复用快照；超过 30 秒则重新查询。
  return Math.max(5000, Math.min(30000, (Number.isFinite(interval) && interval > 0 ? interval : 60000) - 2000));
}

function guardRowInfo(info, fingerprint, guardState){
  return info[fingerprint] || (guardState.configured ? { bound: false, enabled: guardState.enabled, disableAtPercent: guardState.disableAtPercent } : null);
}

function cacheMatchesAccounts(cached, meta){
  if (!cached || !Array.isArray(cached.accounts) || cached.accounts.length !== meta.length) return false;
  for (let i = 0; i < meta.length; i++){
    const row = cached.accounts[i];
    if (!row || row.index !== meta[i].index || row.fingerprint !== meta[i].fingerprint || row.enabled !== meta[i].enabled) return false;
  }
  return true;
}

function decorateRow(row, metaRow, info, guardState){
  return { ...row, label: metaRow.label, role: metaRow.role, enabled: metaRow.enabled, keyHint: metaRow.keyHint, guard: guardRowInfo(info, metaRow.fingerprint, guardState) };
}

async function handleUsage(res){
  const value = await collectUsage();
  const guardState = guard.publicConfig();
  const info = guard.getMonitorInfo();
  const accounts = value.accounts.map((row) => ({ ...row, guard: guardRowInfo(info, row.fingerprint, guardState) }));
  sendJson(res, 200, { fetchedAt: value.fetchedAt, source: { type: 'remote', endpoint: USAGE_URL }, accountsFile: ACCOUNTS_FILE, accounts, aggregate: value.aggregate });
}

function accountMetaList(accounts){
  return accounts.map((a, i) => ({
    index: i,
    fingerprint: fingerprintOf(a.apiKey),
    label: accountLabel(a, i),
    role: a.role || 'primary',
    enabled: a.enabled !== false,
    keyHint: maskKey(a.apiKey),
  }));
}

// 只读上次快照：不请求 OC，也不请求 new-api；停用账户永远按停用处理。
function cachedMonitorRows(meta, info, guardState){
  const cached = usageCache.value && Array.isArray(usageCache.value.accounts) ? usageCache.value.accounts : [];
  const byFingerprint = new Map();
  for (const row of cached) if (row && row.fingerprint) byFingerprint.set(row.fingerprint, row);
  let hasSnapshot = false;
  const rows = meta.map((m, i) => {
    if (m.enabled === false){
      const row = { ...m, index: i, kind: 'disabled', checkedAt: 0, latencyMs: 0 };
      return { ...row, health: classifyAccountHealth(row), guard: guardRowInfo(info, m.fingerprint, guardState) };
    }
    const hit = byFingerprint.get(m.fingerprint);
    if (hit && (hit.kind === 'ok' || hit.kind === 'error')){
      hasSnapshot = true;
      const row = { ...hit, ...m, index: i };
      return { ...row, guard: guardRowInfo(info, m.fingerprint, guardState) };
    }
    const row = { ...m, index: i, kind: 'pending', checkedAt: 0, latencyMs: 0 };
    return {
      ...row,
      health: { state: 'unknown', label: '待刷新', message: '尚未查询；点击「刷新」读取远程额度' },
      guard: guardRowInfo(info, m.fingerprint, guardState),
    };
  });
  return { rows, hasSnapshot, fetchedAt: hasSnapshot && usageCache.value ? usageCache.value.fetchedAt : 0 };
}

function handleUsageCache(res){
  const { accounts } = loadAccounts();
  const guardState = guard.publicConfig();
  const info = guard.getMonitorInfo();
  const meta = accountMetaList(accounts);
  const snapshot = cachedMonitorRows(meta, info, guardState);
  const aggregate = aggregateRows(snapshot.rows, snapshot.rows.length);
  sendJson(res, 200, {
    ok: true,
    cached: snapshot.hasSnapshot,
    fetchedAt: snapshot.fetchedAt,
    accounts: snapshot.rows,
    aggregate,
    accountsFile: ACCOUNTS_FILE,
  });
}

async function handleUsageStream(req, res, url){
  const { accounts } = loadAccounts();
  // 手动刷新（?fresh=1）跳过快照，强制实时查询启用的 Key；停用的 Key 不请求远程接口。
  const fresh = !!(url && url.searchParams.get('fresh') === '1');
  const startedAt = Date.now();
  const guardState = guard.publicConfig();
  const info = guard.getMonitorInfo();
  let closed = false;
  req.on('close', () => { closed = true; });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => {
    if (closed || res.writableEnded) return;
    try {
      res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    } catch (e) { closed = true; }
  };
  const meta = accountMetaList(accounts);
  send('start', { accounts: meta, total: accounts.length, startedAt, fresh });
  try {
    const cached = !fresh && usageCache.value && (Date.now() - usageCache.at < usageTtlMs()) && cacheMatchesAccounts(usageCache.value, meta)
      ? usageCache.value
      : null;
    if (cached){
      const rows = cached.accounts.map((row, i) => decorateRow(row, meta[i], info, guardState));
      for (const row of rows) send('account', row);
      if (!closed) send('done', { fetchedAt: cached.fetchedAt, aggregate: cached.aggregate, accounts: rows, total: rows.length });
      return;
    }
    const rows = new Array(accounts.length);
    await Promise.all(accounts.map(async (a, i) => {
      const base = meta[i];
      let row;
      if (a.enabled === false) {
        row = { ...base, kind: 'disabled', checkedAt: startedAt, latencyMs: 0 };
      } else {
        const r = await fetchUsage(a.apiKey, true);
        row = r.ok
          ? { ...base, kind: 'ok', usage: r.usage, checkedAt: startedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
          : { ...base, kind: 'error', error: r.error, checkedAt: startedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
      }
      const full = { ...row, health: classifyAccountHealth(row) };
      rows[i] = full;
      send('account', { ...full, guard: guardRowInfo(info, base.fingerprint, guardState) });
    }));
    const aggregate = aggregateRows(rows, rows.length);
    usageCache.value = { fetchedAt: startedAt, accounts: rows, aggregate };
    usageCache.at = Date.now();
    if (!closed){
      const decorated = rows.map((row, i) => decorateRow(row, meta[i], info, guardState));
      send('done', { fetchedAt: startedAt, aggregate, accounts: decorated, total: rows.length });
    }
  } catch (e) {
    send('error', { message: String(e.message || e) });
  } finally {
    try { res.end(); } catch (e) {}
  }
}

async function handleOneUsage(req, res, url){
  const index = Number(url.searchParams.get('index'));
  const { accounts } = loadAccounts();
  if (!Number.isInteger(index) || index < 0 || index >= accounts.length){
    return sendJson(res, 400, { ok: false, error: '账户序号无效' });
  }
  const a = accounts[index];
  const checkedAt = Date.now();
  const base = { index, fingerprint: fingerprintOf(a.apiKey), label: accountLabel(a, index), role: a.role || 'primary', enabled: a.enabled !== false, keyHint: maskKey(a.apiKey) };
  let row;
  if (a.enabled === false){
    row = { ...base, kind: 'disabled', checkedAt, latencyMs: 0 };
  } else {
    const r = await fetchUsage(a.apiKey, true);
    row = r.ok
      ? { ...base, kind: 'ok', usage: r.usage, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode }
      : { ...base, kind: 'error', error: r.error, checkedAt, latencyMs: r.latencyMs, statusCode: r.statusCode || null };
  }
  const withHealth = { ...row, health: classifyAccountHealth(row) };
  if ((withHealth.kind === 'ok' || withHealth.kind === 'error') && usageCache.value && Array.isArray(usageCache.value.accounts)){
    const cached = usageCache.value.accounts[index];
    if (cached && cached.fingerprint === base.fingerprint){
      usageCache.value.accounts[index] = withHealth;
      usageCache.value.aggregate = aggregateRows(usageCache.value.accounts, usageCache.value.accounts.length);
    }
  }
  const guardState = guard.publicConfig();
  const full = { ...withHealth, guard: guardRowInfo(guard.getMonitorInfo(), base.fingerprint, guardState) };
  return sendJson(res, 200, { ok: true, row: full });
}

async function handleGuard(req, res, pathname, url){
  const method = req.method;
  const readJsonBody = async () => {
    try { return JSON.parse((await readBody(req)) || '{}'); }
    catch (e) { throw new Error('无效的请求体'); }
  };
  const requireSameOrigin = () => { if (!sameOrigin(req)) { const err = new Error('forbidden'); err.statusCode = 403; throw err; } };

  try {
    if (pathname === '/api/guard/status' && method === 'GET') {
      return sendJson(res, 200, guard.getStatus(loadAccounts().accounts));
    }
    if (pathname === '/api/guard/config' && method === 'POST') {
      requireSameOrigin();
      const body = await readJsonBody();
      const result = guard.saveConfig(body);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (pathname === '/api/guard/test' && method === 'POST') {
      requireSameOrigin();
      const connection = await guard.testConnection();
      return sendJson(res, 200, { ok: true, connection, status: guard.publicConfig() });
    }
    if (pathname === '/api/guard/check' && method === 'POST') {
      requireSameOrigin();
      const body = await readJsonBody();
      const result = await guard.evaluate('manual', {
        // 不带 confirm 时只返回候选，不修改渠道；页面弹窗确认后再提交指纹列表真正启用。
        confirm: body && Array.isArray(body.confirm) ? body.confirm : null,
      });
      return sendJson(res, 200, { ok: true, result, status: guard.publicConfig() });
    }
    if (pathname === '/api/guard/channels' && method === 'GET') {
      const items = await guard.getChannels(url.searchParams.get('force') === '1');
      return sendJson(res, 200, { ok: true, channels: items });
    }
    if (pathname === '/api/guard/automatch' && method === 'POST') {
      requireSameOrigin();
      await readJsonBody();
      const items = await guard.automatch();
      return sendJson(res, 200, { ok: true, items });
    }
    if (pathname === '/api/guard/bind' && method === 'POST') {
      requireSameOrigin();
      const body = await readJsonBody();
      const result = await guard.bind(body.fingerprint, body.channelId);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (pathname === '/api/guard/unbind' && method === 'POST') {
      requireSameOrigin();
      const body = await readJsonBody();
      const binding = await guard.unbind(body.fingerprint);
      return sendJson(res, 200, { ok: true, binding });
    }
    if (pathname === '/api/guard/unbind-all' && method === 'POST') {
      requireSameOrigin();
      await readJsonBody();
      const result = guard.unbindAll();
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (pathname === '/api/guard/action' && method === 'POST') {
      requireSameOrigin();
      const body = await readJsonBody();
      const result = await guard.manualAction(body.fingerprint, body.action);
      return sendJson(res, 200, { ok: true, ...result });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    const code = e.statusCode && e.statusCode >= 400 ? e.statusCode : 400;
    // new-api 的上游 401 不能原样返回：前端会把 401 当成控制台会话过期并跳 /login。
    return sendJson(res, code === 401 ? 400 : code, { error: String(e.message || e), status: guard.publicConfig() });
  }
}

function readBody(req, max){
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > (max||65536)) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
// Extra hostnames allowed to POST/PATCH when the panel is served through a reverse proxy.
// DASHBOARD_ALLOWED_ORIGINS="dash.example.com,10.0.0.5"  (comma separated, exact host, no scheme/port)
const ALLOWED_ORIGIN_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
for (const entry of String(process.env.DASHBOARD_ALLOWED_ORIGINS || '').split(',')) {
  const host = entry.trim().toLowerCase();
  if (host) ALLOWED_ORIGIN_HOSTS.add(host);
}
function sameOrigin(req){
  const origin = req.headers.origin || '';
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const host = req.headers.host || '';
    return u.host === host && ALLOWED_ORIGIN_HOSTS.has(u.hostname.toLowerCase());
  } catch (e) { return false; }
}

// ---- 登录相关 ----
function isSecureRequest(req){
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  return Boolean(req.socket && req.socket.encrypted);
}

// 只在请求来自本机反代时才信任 X-Real-IP / X-Forwarded-For，避免外部伪造 IP 绕过登录节流。
function clientIp(req){
  const remote = String((req.socket && req.socket.remoteAddress) || '');
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!loopback) return remote;
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real) return real;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || remote;
}

function redirectTo(res, location){
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end();
}

function serveStatic(res, requestPath){
  let file = requestPath === '/' ? '/index.html' : requestPath;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const root = path.join(__dirname, 'public');
  const full = path.join(root, file);
  if (!full.startsWith(root)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

async function handleLogin(req, res){
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
  const ip = clientIp(req);
  const wait = loginThrottle.retryAfter(ip);
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return sendJson(res, 429, { error: '尝试过于频繁，请 ' + wait + ' 秒后再试' });
  }
  let body;
  try { body = JSON.parse((await readBody(req, 4096)) || '{}'); }
  catch (e) { return sendJson(res, 400, { error: '无效的请求体' }); }

  const username = String(body.username || '');
  const password = String(body.password || '');
  // 无论用户名对不对都跑一遍 scrypt，避免通过响应时间枚举用户名。
  const passwordOk = auth.verifyPassword(password, AUTH_HASH);
  const userOk = username === AUTH_USER;
  if (!userOk || !passwordOk) {
    const locked = loginThrottle.fail(ip);
    if (locked) {
      res.setHeader('Retry-After', String(locked));
      return sendJson(res, 429, { error: '尝试过于频繁，请 ' + locked + ' 秒后再试' });
    }
    return sendJson(res, 401, { error: '用户名或密码错误' });
  }

  loginThrottle.succeed(ip);
  const session = auth.issueSession({ user: AUTH_USER, secret: SESSION_SECRET, ttlMs: SESSION_TTL_MS });
  res.setHeader('Set-Cookie', auth.serializeCookie(auth.COOKIE_NAME, session.token, {
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    secure: isSecureRequest(req),
    httpOnly: true,
    sameSite: 'Strict',
  }));
  return sendJson(res, 200, { ok: true, user: AUTH_USER, exp: session.payload.exp });
}

function clearSessionCookie(req, res){
  res.setHeader('Set-Cookie', auth.serializeCookie(auth.COOKIE_NAME, '', {
    maxAge: 0,
    secure: isSecureRequest(req),
    httpOnly: true,
    sameSite: 'Strict',
  }));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    // 存活探测：不泄露任何配置，只在启用登录时也保持公开
    if (p === '/healthz') return sendJson(res, 200, { ok: true });

    if (AUTH_ENABLED) {
      const session = auth.readSession(auth.parseCookies(req.headers.cookie)[auth.COOKIE_NAME], SESSION_SECRET);
      if (p === '/login' || p === '/login.html') {
        if (session) return redirectTo(res, '/');
        return serveStatic(res, '/login.html');
      }
      if (p === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
      if (!session) {
        if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'unauthorized', login: '/login' });
        return redirectTo(res, '/login?next=' + encodeURIComponent(p + (url.search || '')));
      }
      if (p === '/api/logout' && req.method === 'POST') {
        clearSessionCookie(req, res);
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/session') return sendJson(res, 200, { ok: true, user: session.sub, exp: session.exp });
    } else if (p === '/login' || p === '/login.html') {
      return redirectTo(res, '/');
    }

    if (p === '/api/health') return sendJson(res, 200, { ok: true, home: HOME, accountsFile: ACCOUNTS_FILE, accountsExists: fs.existsSync(ACCOUNTS_FILE), ccAccountsFile: CC_ACCOUNTS_FILE, ccAccountsExists: fs.existsSync(CC_ACCOUNTS_FILE), source: USAGE_URL, ccSource: ccClient.apiBase + cc.API_PATHS.credits, node: process.version, uptime: process.uptime() });
    if (p === '/api/cc/monitor/cache') return handleCcUsageCache(res);
    if (p === '/api/cc/monitor/stream') return await handleCcUsageStream(req, res, url);
    if (p === '/api/cc/monitor/account') return await handleOneCcUsage(req, res, url);
    if (p === '/api/cc/usage') return await handleCcUsage(res);
    if (p === '/api/cc/accounts') return await handleCcAccounts(req, res);
    if (p === '/api/monitor/account') return await handleOneUsage(req, res, url);
    if (p === '/api/monitor/cache') return handleUsageCache(res);
    if (p === '/api/monitor/stream') return await handleUsageStream(req, res, url);
    if (p === '/api/usage' || p === '/api/monitor') return await handleUsage(res);
    if (p.startsWith('/api/guard/')) return await handleGuard(req, res, p, url);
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
      if (req.method === 'DELETE') {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return sendJson(res, 400, { error: '无效的请求体' }); }
        try {
          const acct = await deleteAccount(body);
          // 账户已从账户池删除；若它还绑着渠道，一并解除绑定，避免留下孤立绑定。
          let binding = null, bindingError = '';
          try {
            const found = guard.bindingOf(acct.fingerprint);
            if (found) {
              await guard.unbind(acct.fingerprint);
              binding = { channelId: found.channelId, name: found.name || '' };
            }
          } catch (e) { bindingError = String(e.message || e); }
          delete acct.fingerprint;
          return sendJson(res, 200, { ok: true, account: acct, binding, bindingError });
        } catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
      }
      const a = loadAccounts();
      return sendJson(res, 200, { source: a.source, exists: a.exists, error: a.error||null, accounts: a.accounts.map((x,i)=>({ index:i, label: accountLabel(x,i), role:x.role||'primary', enabled:x.enabled!==false, keyHint: maskKey(x.apiKey) })) });
    }

    return serveStatic(res, p);
  } catch (e) { sendJson(res, 500, { error: String(e.message||e) }); }
});

if (!AUTH_ENABLED) {
  const loopback = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost' || HOST === '[::1]';
  if (!loopback) {
    console.error('[auth] 拒绝启动：HOST=' + HOST + ' 绑定到非回环地址，但没有配置 DASHBOARD_USER / DASHBOARD_PASSWORD_HASH。');
    console.error('[auth] 面板会完全公开，因此已阻止启动。请先生成哈希：node auth.js hash "密码"');
    process.exit(1);
  }
  console.warn('[auth] 未配置登录（DASHBOARD_USER / DASHBOARD_PASSWORD_HASH），仅本机 127.0.0.1 可用。');
}

server.listen(PORT, HOST, () => {
  console.log('OpenCode dashboard running at http://' + HOST + ':' + PORT);
  console.log('  accounts file: ' + ACCOUNTS_FILE + (fs.existsSync(ACCOUNTS_FILE) ? '' : '  (missing - add accounts first)'));
  console.log('  remote usage : ' + USAGE_URL);
  console.log('  cc accounts  : ' + CC_ACCOUNTS_FILE + (fs.existsSync(CC_ACCOUNTS_FILE) ? '' : '  (missing - add Command Code keys first)'));
  console.log('  cc usage     : ' + ccClient.apiBase + cc.API_PATHS.credits);
  console.log('  newapi guard : ' + guard.configFile);
  if (AUTH_ENABLED) {
    console.log('  login        : 已启用，用户 ' + AUTH_USER + '，会话 ' + SESSION_HOURS + ' 小时');
    if (!String(process.env.DASHBOARD_SESSION_SECRET || '').trim()) {
      console.warn('  login        : 未设置 DASHBOARD_SESSION_SECRET，已由密码哈希派生（建议显式设置）');
    }
  } else {
    console.log('  login        : 未启用（仅本机访问）');
  }
  console.log('  refresh      : 手动（页面与守卫都不自动请求接口）');
});