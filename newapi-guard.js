'use strict';
// newapi-guard.js - new-api channel guard for the OpenCode dashboard (zero-dependency)
// Disables a bound new-api channel when an OpenCode quota window is exhausted,
// and restores it when every window has recovered. See README for the rules.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULTS = {
  version: 1,
  baseUrl: '',
  pat: '',
  enabled: false,
  dryRun: true,
  autoRestore: true,
  disableAtPercent: 1,
  restoreAtPercent: 2,
  restoreChecks: 2,
  cooldownMinutes: 5,
  checkIntervalMs: 60000,
  bindings: {},
};

const HISTORY_LIMIT = 100;
const CHANNEL_CACHE_MS = 15000;
const ACTION_GAP_MS = 500;
const RETRY_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

class GuardError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'GuardError';
    this.statusCode = statusCode || 0;
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}
function fingerprintOf(apiKey) {
  return sha256(String(apiKey || '')).slice(0, 16);
}
function hashBase(baseUrl) {
  return sha256(String(baseUrl || '')).slice(0, 12);
}
function maskPat(pat) {
  if (!pat) return '';
  const prefix = String(pat).startsWith('nap_') ? 'nap_' : '';
  const tail = String(pat).length >= 4 ? String(pat).slice(-4) : '';
  return prefix + '****' + tail;
}
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function isLoopback(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\./.test(host) || host === '[::1]';
}
function normalizeBaseUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch (e) { throw new GuardError('面板地址格式不正确'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new GuardError('面板地址只支持 http/https');
  if (url.username || url.password) throw new GuardError('面板地址不能包含用户名或密码');
  if (url.search || url.hash) throw new GuardError('面板地址不能包含查询参数或锚点');
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new GuardError('生产环境请使用 HTTPS；HTTP 只允许 localhost/127.0.0.1');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return url.origin + pathname;
}
function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
}
function atomicWrite(file, content) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, content);
    try { fs.fsyncSync(fd); } catch (e) {}
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

// ---------- config / state ----------
function numberIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function intIn(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function normalizeBinding(raw) {
  const channelId = Number(raw && raw.channelId);
  if (!Number.isInteger(channelId) || channelId <= 0) return null;
  return {
    channelId,
    name: raw && typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
    label: raw && typeof raw.label === 'string' ? raw.label.slice(0, 60) : '',
    boundAt: Number(raw && raw.boundAt) || 0,
    verifiedAt: Number(raw && raw.verifiedAt) || 0,
  };
}
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const bindings = {};
  if (src.bindings && typeof src.bindings === 'object') {
    for (const [fp, value] of Object.entries(src.bindings)) {
      if (!/^[0-9a-f]{16}$/.test(fp)) continue;
      const binding = normalizeBinding(value);
      if (binding) bindings[fp] = binding;
    }
  }
  const baseUrl = typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '';
  const pat = typeof src.pat === 'string' ? src.pat.trim() : '';
  return {
    version: 1,
    baseUrl,
    pat,
    enabled: src.enabled === true && !!baseUrl && !!pat,
    dryRun: src.dryRun !== false,
    autoRestore: src.autoRestore !== false,
    disableAtPercent: numberIn(src.disableAtPercent, DEFAULTS.disableAtPercent, 0, 100),
    restoreAtPercent: numberIn(src.restoreAtPercent, DEFAULTS.restoreAtPercent, 0, 100),
    restoreChecks: intIn(src.restoreChecks, DEFAULTS.restoreChecks, 1, 10),
    cooldownMinutes: intIn(src.cooldownMinutes, DEFAULTS.cooldownMinutes, 0, 120),
    checkIntervalMs: intIn(src.checkIntervalMs, DEFAULTS.checkIntervalMs, 15000, 600000),
    bindings,
  };
}
function normalizeChannelState(raw, fingerprint) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let phase = ['active', 'disabled_by_guard', 'manual_override', 'external', 'manual'].indexOf(src.phase) >= 0 ? src.phase : 'active';
  if (phase === 'manual') phase = 'external';
  return {
    fingerprint: typeof src.fingerprint === 'string' ? src.fingerprint : (fingerprint || ''),
    phase,
    armed: src.armed !== false,
    confirmed: src.confirmed === true,
    restoreStreak: Number(src.restoreStreak) || 0,
    lastActionAt: Number(src.lastActionAt) || 0,
    lastAction: typeof src.lastAction === 'string' ? src.lastAction : '',
    reason: Array.isArray(src.reason) ? src.reason.filter((k) => ['rolling', 'weekly', 'monthly'].indexOf(k) >= 0) : null,
    remaining: src.remaining && typeof src.remaining === 'object' ? src.remaining : null,
    resetsAt: src.resetsAt && typeof src.resetsAt === 'object' ? src.resetsAt : null,
    planned: src.planned && typeof src.planned === 'object' ? src.planned : null,
    retryAt: Number(src.retryAt) || 0,
    updatedAt: Number(src.updatedAt) || 0,
  };
}
function normalizeState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const channels = {};
  if (src.channels && typeof src.channels === 'object') {
    for (const [id, value] of Object.entries(src.channels)) {
      const channelId = Number(id);
      if (!Number.isInteger(channelId) || channelId <= 0) continue;
      channels[channelId] = normalizeChannelState(value);
    }
  }
  return {
    version: 1,
    baseUrlHash: typeof src.baseUrlHash === 'string' ? src.baseUrlHash : '',
    channels,
    history: Array.isArray(src.history) ? src.history.slice(0, HISTORY_LIMIT) : [],
    lastCheckAt: Number(src.lastCheckAt) || 0,
  };
}
function defaultChannelState(fingerprint) {
  return {
    fingerprint: fingerprint || '',
    phase: 'active',
    armed: true,
    confirmed: false,
    adopted: false,
    restoreStreak: 0,
    lastActionAt: 0,
    lastAction: '',
    reason: null,
    remaining: null,
    resetsAt: null,
    planned: null,
    retryAt: 0,
    updatedAt: 0,
  };
}

// ---------- new-api HTTP ----------
let CA_CACHE;
function loadCa() {
  if (CA_CACHE !== undefined) return CA_CACHE;
  const file = process.env.NEWAPI_CA_FILE;
  if (!file) { CA_CACHE = null; return CA_CACHE; }
  try { CA_CACHE = fs.readFileSync(file); } catch (e) { CA_CACHE = null; }
  return CA_CACHE;
}
function friendlyNetError(err) {
  const text = String((err && (err.code || '')) + ' ' + (err && err.message || err));
  if (/CERT|SSL|TLS|self.signed|unable to verify|altnames|issuer/i.test(text)) {
    return new GuardError('TLS 证书校验失败：' + (err.message || text));
  }
  if (/ECONNREFUSED/i.test(text)) return new GuardError('连接被拒绝，请检查地址和端口');
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return new GuardError('域名解析失败：无法解析 new-api 域名，请检查本机 DNS/网络/VPN');
  if (/ETIMEDOUT|timeout/i.test(text)) return new GuardError('连接超时（10s）');
  return new GuardError('网络请求失败：' + (err && err.message ? err.message : text));
}
function requestJson(config, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(config.baseUrl + apiPath); } catch (e) { reject(new GuardError('面板地址无效')); return; }
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      Authorization: 'Bearer ' + config.pat,
      Accept: 'application/json',
      'User-Agent': 'opencode-dashboard-guard/1.0',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      method,
      headers,
      timeout: HTTP_TIMEOUT_MS,
    };
    if (isHttps) {
      options.rejectUnauthorized = true;
      const ca = loadCa();
      if (ca) options.ca = ca;
    }
    const req = lib.request(options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) { req.destroy(new GuardError('接口响应过大')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 300 && res.statusCode < 400) {
          reject(new GuardError('接口返回重定向（HTTP ' + res.statusCode + '），请填写最终地址'));
          return;
        }
        let json;
        try { json = text ? JSON.parse(text) : null; } catch (e) {
          reject(new GuardError('接口返回非 JSON（HTTP ' + res.statusCode + '）'));
          return;
        }
        if (res.statusCode === 401) {
          const detail = json && json.message ? '：' + json.message : '';
          reject(new GuardError('PAT 无效或已过期（401）' + detail, 401));
          return;
        }
        if (res.statusCode === 403) {
          reject(new GuardError('PAT 权限不足（403）：需要「读取渠道 + 运维渠道」', 403));
          return;
        }
        if (res.statusCode === 404) {
          reject(new GuardError('接口地址不存在（404），请检查地址或子路径', 404));
          return;
        }
        if (res.statusCode >= 500) {
          reject(new GuardError('new-api 服务异常（HTTP ' + res.statusCode + '）', res.statusCode));
          return;
        }
        if (!json || typeof json !== 'object') {
          reject(new GuardError('接口返回为空'));
          return;
        }
        if (json.success === false) {
          reject(new GuardError(json.message || '接口返回失败'));
          return;
        }
        resolve(json);
      });
    });
    req.on('timeout', () => req.destroy(new GuardError('请求超时（10s）')));
    req.on('error', (err) => {
      if (err instanceof GuardError) { reject(err); return; }
      reject(friendlyNetError(err));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
function normalizeChannel(raw) {
  return {
    id: Number(raw && raw.id),
    name: raw && raw.name ? String(raw.name) : '',
    status: Number(raw && raw.status),
    tag: raw && raw.tag ? String(raw.tag) : '',
    type: Number(raw && raw.type) || 0,
    group: raw && raw.group ? String(raw.group) : '',
    priority: raw && raw.priority != null ? Number(raw.priority) : 0,
  };
}
async function listChannels(config) {
  const output = [];
  for (let page = 1; page <= 10; page++) {
    const json = await requestJson(config, 'GET', '/api/channel/?p=' + page + '&page_size=100');
    const data = json.data || {};
    const items = Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
    output.push(...items.map(normalizeChannel));
    const total = Number(data.total) || 0;
    if (!items.length || items.length < 100 || (total && output.length >= total)) break;
  }
  return output;
}
async function searchChannels(config, keyword) {
  const json = await requestJson(config, 'GET', '/api/channel/search?keyword=' + encodeURIComponent(keyword) + '&p=1&page_size=100');
  const data = json.data || {};
  const items = Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
  return items.map(normalizeChannel);
}
async function setChannelStatus(config, channelId, status) {
  const json = await requestJson(config, 'POST', '/api/channel/' + channelId + '/status', { status });
  return json.data !== false;
}

// ---------- guard ----------
function createGuard(options) {
  const opts = options || {};
  const dir = opts.dir || process.env.NEWAPI_GUARD_DIR || path.dirname(opts.accountsFile || process.cwd());
  ensureDir(dir);
  const configFile = path.join(dir, 'newapi-guard.json');
  const stateFile = path.join(dir, 'newapi-guard-state.json');
  const logFile = path.join(dir, 'newapi-guard.log');
  const getUsage = opts.getUsage || (async () => ({ accounts: [] }));
  const getAccounts = opts.getAccounts || (() => []);

  let config = normalizeConfig(readJson(configFile, {}));
  let state = normalizeState(readJson(stateFile, {}));
  let stateCorrupt = false;
  try {
    if (fs.existsSync(stateFile)) JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (e) { stateCorrupt = true; }
  let stateMismatch = !!(config.baseUrl && state.baseUrlHash && state.baseUrlHash !== hashBase(config.baseUrl));
  if (stateCorrupt) stateMismatch = true;

  let connection = { ok: false, message: config.baseUrl && config.pat ? '尚未测试' : '未配置', testedAt: 0, channelCount: 0, latencyMs: 0 };
  let channelsCache = { at: 0, items: [] };
  let timer = null;
  let initialTimer = null;
  let nudgeTimer = null;
  let running = false;
  let lastCheckAt = state.lastCheckAt || 0;
  let lastError = null;
  const planLoggedAt = new Map();
  let lastActionRequestAt = 0;
  let lastErrorRecordAt = 0;
  let lastSavedState = '';

  function configured() { return !!(config.baseUrl && config.pat); }
  function publicConfig() {
    return {
      configured: configured(),
      baseUrl: config.baseUrl,
      patSet: !!config.pat,
      patMasked: maskPat(config.pat),
      enabled: config.enabled,
      dryRun: config.dryRun,
      autoRestore: config.autoRestore,
      disableAtPercent: config.disableAtPercent,
      restoreAtPercent: config.restoreAtPercent,
      restoreChecks: config.restoreChecks,
      cooldownMinutes: config.cooldownMinutes,
      checkIntervalMs: config.checkIntervalMs,
      bindingsCount: Object.keys(config.bindings).length,
      connection,
      lastCheckAt,
      lastError,
      stateMismatch,
      stateCorrupt,
      configFile,
      stateFile,
    };
  }
  function saveConfigFile() {
    atomicWrite(configFile, JSON.stringify(config, null, 2) + '\n');
  }
  function saveState(force) {
    state.baseUrlHash = config.baseUrl ? hashBase(config.baseUrl) : '';
    const text = JSON.stringify(state, null, 2) + '\n';
    if (!force && text === lastSavedState) return;
    try {
      atomicWrite(stateFile, text);
      lastSavedState = text;
    } catch (e) {
      lastError = '写入状态文件失败：' + e.message;
    }
  }
  function appendLog(entry) {
    try {
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', { encoding: 'utf8' });
      try { fs.chmodSync(logFile, 0o600); } catch (e) {}
    } catch (e) {}
  }
  function record(action, channel, extra) {
    const payload = extra || {};
    const entry = {
      at: Date.now(),
      action,
      channelId: channel ? channel.id : payload.channelId || 0,
      channelName: channel ? channel.name : payload.channelName || '',
      fingerprint: payload.fingerprint || '',
      label: payload.label || '',
      reason: payload.reason || null,
      remaining: payload.remaining || null,
      ok: payload.ok !== false,
      message: payload.message || '',
      dryRun: payload.dryRun === true,
    };
    state.history.unshift(entry);
    if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
    appendLog(entry);
    return entry;
  }
  function findAccount(fingerprint) {
    let accounts = [];
    try { accounts = getAccounts() || []; } catch (e) { accounts = []; }
    return accounts.find((account) => fingerprintOf(account.apiKey) === fingerprint) || null;
  }
  function accountLabel(account, index) {
    if (account && account.label) return String(account.label).trim() || ('Account ' + (index + 1));
    return 'Account ' + (index + 1);
  }
  function maskKey(key) {
    const text = String(key || '');
    return text.length < 8 ? '****' : '...' + text.slice(-4);
  }

  async function getChannels(force) {
    if (!configured()) throw new GuardError('请先配置 new-api 地址和 PAT');
    if (!force && Date.now() - channelsCache.at < CHANNEL_CACHE_MS) return channelsCache.items;
    const items = await listChannels(config);
    channelsCache = { at: Date.now(), items };
    return items;
  }

  async function testConnection() {
    if (!configured()) throw new GuardError('请先填写面板地址和 PAT');
    const started = Date.now();
    try {
      const json = await requestJson(config, 'GET', '/api/channel/?p=1&page_size=1');
      const data = json.data || {};
      const total = Number(data.total) || (Array.isArray(data.items) ? data.items.length : 0);
      connection = { ok: true, message: '连接成功', testedAt: Date.now(), channelCount: total, latencyMs: Date.now() - started };
      channelsCache = { at: 0, items: [] };
      lastError = null;
      return connection;
    } catch (err) {
      connection = { ok: false, message: err.message, testedAt: Date.now(), channelCount: 0, latencyMs: Date.now() - started };
      lastError = err.message;
      throw err;
    }
  }

  async function automatch() {
    if (!configured()) throw new GuardError('请先配置 new-api 地址和 PAT');
    const accounts = getAccounts() || [];
    const bindings = config.bindings;
    const result = [];
    for (let i = 0; i < accounts.length; i++) {
      const account = accounts[i];
      if (!account || !account.apiKey || account.enabled === false) continue;
      const fingerprint = fingerprintOf(account.apiKey);
      const label = accountLabel(account, i);
      const keyHint = maskKey(account.apiKey);
      if (bindings[fingerprint]) {
        result.push({ fingerprint, label, keyHint, status: 'bound', matches: [] });
        continue;
      }
      let matches = [];
      try {
        matches = await searchChannels(config, account.apiKey);
      } catch (err) {
        result.push({ fingerprint, label, keyHint, status: 'error', matches: [], message: err.message });
        await delay(220);
        continue;
      }
      const unique = new Map();
      for (const item of matches) unique.set(item.id, item);
      const list = Array.from(unique.values());
      result.push({ fingerprint, label, keyHint, status: list.length === 1 ? 'unique' : (list.length ? 'multiple' : 'none'), matches: list });
      await delay(220);
    }
    return result;
  }

  async function bind(fingerprint, channelId) {
    if (!/^[0-9a-f]{16}$/.test(String(fingerprint || ''))) throw new GuardError('无效的账户指纹');
    const targetId = Number(channelId);
    if (!Number.isInteger(targetId) || targetId <= 0) throw new GuardError('无效的渠道 ID');
    const accounts = getAccounts() || [];
    let account = null, index = 0;
    accounts.forEach((item, i) => {
      if (fingerprintOf(item.apiKey) === fingerprint) { account = item; index = i; }
    });
    if (!account) throw new GuardError('账户不存在或 Key 已变化，请刷新页面后重试');
    const channels = await getChannels(false);
    const channel = channels.find((item) => item.id === targetId);
    if (!channel) throw new GuardError('渠道不存在，请刷新渠道列表');
    for (const [fp, binding] of Object.entries(config.bindings)) {
      if (binding.channelId === targetId && fp !== fingerprint) throw new GuardError('该渠道已绑定到另一个账户');
    }
    const previous = config.bindings[fingerprint];
    if (previous && previous.channelId !== targetId) delete state.channels[previous.channelId];
    config.bindings[fingerprint] = {
      channelId: channel.id,
      name: channel.name,
      label: accountLabel(account, index),
      boundAt: Date.now(),
      verifiedAt: Date.now(),
    };
    if (!state.channels[channel.id]) {
      const next = defaultChannelState(fingerprint);
      if (channel.status !== 1) next.phase = 'external';
      state.channels[channel.id] = next;
    } else {
      state.channels[channel.id].fingerprint = fingerprint;
    }
    saveConfigFile();
    saveState(true);
    return { binding: config.bindings[fingerprint], channel };
  }

  async function unbind(fingerprint) {
    const binding = config.bindings[fingerprint];
    if (!binding) throw new GuardError('该账户尚未绑定渠道');
    delete config.bindings[fingerprint];
    const channelState = state.channels[binding.channelId];
    if (channelState && channelState.fingerprint === fingerprint) delete state.channels[binding.channelId];
    saveConfigFile();
    saveState(true);
    return binding;
  }

  function bindingOf(fingerprint) {
    return config.bindings[fingerprint] || null;
  }

  // 解除全部绑定；不触发远程调用，渠道状态保持原样（守卫禁用的渠道仍然禁用）。
  function unbindAll() {
    const entries = Object.entries(config.bindings);
    for (const [fp, binding] of entries) {
      const channelState = state.channels[binding.channelId];
      if (channelState && channelState.fingerprint === fp) delete state.channels[binding.channelId];
      delete config.bindings[fp];
    }
    if (entries.length) {
      saveConfigFile();
      saveState(true);
    }
    return {
      count: entries.length,
      channels: entries.map(([, binding]) => ({ channelId: binding.channelId, name: binding.name || '' })),
    };
  }

  function saveConfig(patch) {
    if (!patch || typeof patch !== 'object') throw new GuardError('无效的配置');
    const next = { ...config, bindings: { ...config.bindings } };
    let baseChanged = false;
    if (Object.prototype.hasOwnProperty.call(patch, 'baseUrl')) {
      const raw = patch.baseUrl == null ? '' : String(patch.baseUrl).trim();
      next.baseUrl = raw ? normalizeBaseUrl(raw) : '';
      baseChanged = next.baseUrl !== config.baseUrl;
    }
    if (patch.clearPat === true) next.pat = '';
    if (typeof patch.pat === 'string' && patch.pat.trim()) {
      const pat = patch.pat.trim();
      if (!/^nap_[A-Za-z0-9]{20,}$/.test(pat)) throw new GuardError('PAT 格式不正确，应以 nap_ 开头');
      next.pat = pat;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) next.enabled = patch.enabled === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'dryRun')) next.dryRun = patch.dryRun === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'autoRestore')) next.autoRestore = patch.autoRestore === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'disableAtPercent')) {
      const n = Number(patch.disableAtPercent);
      if (!Number.isFinite(n) || n < 0 || n > 50) throw new GuardError('禁用阈值应在 0–50% 之间');
      next.disableAtPercent = n;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'restoreAtPercent')) {
      const n = Number(patch.restoreAtPercent);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new GuardError('恢复阈值应在 0–100% 之间');
      next.restoreAtPercent = n;
    }
    if (next.restoreAtPercent <= next.disableAtPercent) throw new GuardError('恢复阈值必须大于禁用阈值');
    if (Object.prototype.hasOwnProperty.call(patch, 'restoreChecks')) {
      const n = Math.round(Number(patch.restoreChecks));
      if (!Number.isFinite(n) || n < 1 || n > 10) throw new GuardError('连续恢复轮数应在 1–10 之间');
      next.restoreChecks = n;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'cooldownMinutes')) {
      const n = Math.round(Number(patch.cooldownMinutes));
      if (!Number.isFinite(n) || n < 0 || n > 120) throw new GuardError('冷却时间应在 0–120 分钟之间');
      next.cooldownMinutes = n;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'checkIntervalMs')) {
      const n = Math.round(Number(patch.checkIntervalMs));
      if (!Number.isFinite(n) || n < 15000 || n > 600000) throw new GuardError('巡检间隔应在 15–600 秒之间');
      next.checkIntervalMs = n;
    }
    if (!next.baseUrl || !next.pat) next.enabled = false;
    let clearedBindings = 0;
    if (baseChanged) {
      clearedBindings = Object.keys(next.bindings).length;
      next.bindings = {};
      state.channels = {};
      state.baseUrlHash = next.baseUrl ? hashBase(next.baseUrl) : '';
      stateMismatch = false;
      channelsCache = { at: 0, items: [] };
      connection = { ok: false, message: next.baseUrl && next.pat ? '地址已更换，请重新测试' : '未配置', testedAt: 0, channelCount: 0, latencyMs: 0 };
    }
    if (next.pat !== config.pat) {
      connection = { ok: false, message: next.baseUrl && next.pat ? 'PAT 已更新，请重新测试' : '未配置', testedAt: 0, channelCount: 0, latencyMs: 0 };
    }
    config = next;
    saveConfigFile();
    saveState(true);
    schedule();
    if (config.enabled) nudge(1200);
    return { config: publicConfig(), clearedBindings };
  }

  function getStatus(accounts) {
    const list = Array.isArray(accounts) ? accounts : [];
    const byFingerprint = new Map();
    const accountsOut = list.map((account, index) => {
      const fp = fingerprintOf(account.apiKey);
      const info = {
        fingerprint: fp,
        index,
        label: accountLabel(account, index),
        keyHint: maskKey(account.apiKey),
        enabled: account.enabled !== false,
        boundChannelId: config.bindings[fp] ? config.bindings[fp].channelId : null,
      };
      byFingerprint.set(fp, info);
      return info;
    });
    const channelsById = new Map(channelsCache.items.map((item) => [item.id, item]));
    const bindings = Object.entries(config.bindings).map(([fp, binding]) => {
      const account = byFingerprint.get(fp) || null;
      return {
        fingerprint: fp,
        channelId: binding.channelId,
        name: binding.name,
        label: account ? account.label : binding.label,
        keyHint: account ? account.keyHint : '',
        boundAt: binding.boundAt,
        accountExists: !!account,
        channel: channelsById.get(binding.channelId) || null,
        state: state.channels[binding.channelId] || null,
      };
    });
    return {
      ...publicConfig(),
      accounts: accountsOut,
      bindings,
      channels: channelsCache.items,
      counts: {
        accounts: accountsOut.length,
        bound: bindings.length,
        channels: channelsCache.items.length,
      },
      actions: state.history.slice(0, 40),
    };
  }

  function getMonitorInfo() {
    const map = {};
    for (const [fp, binding] of Object.entries(config.bindings)) {
      const channelState = state.channels[binding.channelId] || null;
      const channel = channelsCache.items.find((item) => item.id === binding.channelId);
      map[fp] = {
        bound: true,
        enabled: config.enabled,
        dryRun: config.dryRun,
        disableAtPercent: config.disableAtPercent,
        channelId: binding.channelId,
        channelName: binding.name || (channel && channel.name) || '',
        status: channel ? Number(channel.status) : null,
        phase: channelState ? channelState.phase : 'active',
        armed: channelState ? channelState.armed !== false : true,
        adopted: !!(channelState && channelState.adopted),
        planned: channelState ? channelState.planned : null,
        reason: channelState ? channelState.reason : null,
        remaining: channelState ? channelState.remaining : null,
        resetsAt: channelState ? channelState.resetsAt : null,
        lastActionAt: channelState ? channelState.lastActionAt : 0,
        lastAction: channelState ? channelState.lastAction : '',
      };
    }
    return map;
  }

  async function performStatus(channel, status) {
    const wait = ACTION_GAP_MS - (Date.now() - lastActionRequestAt);
    if (wait > 0) await delay(wait);
    lastActionRequestAt = Date.now();
    const json = await requestJson(config, 'POST', '/api/channel/' + channel.id + '/status', { status });
    const changed = json.data !== false;
    // The channel list is cached. Reflect our own change immediately so the
    // next evaluation cannot mistake our disable for a human re-enable.
    const cached = channelsCache.items.find((item) => item.id === channel.id);
    if (cached) cached.status = status;
    channelsCache.at = 0;
    return changed;
  }

  function setPlanned(channel, channelState, action, remaining, blocked) {
    channelState.planned = {
      action,
      at: Date.now(),
      reason: action === 'disable' ? exhaustedWindows(remaining) : null,
      remaining: remaining || null,
      blocked: blocked || '',
    };
    const key = channel.id + ':' + action;
    const last = planLoggedAt.get(key) || 0;
    if (Date.now() - last > 10 * 60 * 1000) {
      planLoggedAt.set(key, Date.now());
      record(action === 'disable' ? 'plan-disable' : 'plan-enable', channel, {
        fingerprint: channelState.fingerprint,
        reason: action === 'disable' ? exhaustedWindows(remaining) : null,
        remaining,
        dryRun: config.dryRun,
        message: blocked || '',
      });
    }
  }

  function exhaustedWindows(remaining) {
    if (!remaining) return null;
    return ['rolling', 'weekly', 'monthly'].filter((key) => remaining[key] <= config.disableAtPercent);
  }
  function hasRecovered(remaining) {
    if (!remaining) return false;
    return remaining.rolling > config.restoreAtPercent
      && remaining.weekly > config.restoreAtPercent
      && remaining.monthly > config.restoreAtPercent;
  }

  async function evaluate(reason) {
    if (running) return { skipped: 'busy' };
    if (!config.baseUrl || !config.pat) return { skipped: 'unconfigured' };
    if (!config.enabled) return { skipped: 'disabled' };
    if (stateMismatch) { lastError = 'new-api 地址或状态已变化，请重新保存配置并绑定渠道'; return { skipped: 'mismatch' }; }
    running = true;
    const summary = { reason: reason || 'timer', checked: 0, actions: 0, skipped: 0 };
    try {
      const channels = await getChannels(false);
      connection = { ...connection, ok: true, message: '连接成功', testedAt: Date.now(), channelCount: channels.length };
      const byId = new Map(channels.map((item) => [item.id, item]));
      const usage = await getUsage();
      const rows = Array.isArray(usage && usage.accounts) ? usage.accounts : [];
      lastError = null;
      for (const row of rows) {
        const fingerprint = row && row.fingerprint;
        if (!fingerprint) { summary.skipped++; continue; }
        const binding = config.bindings[fingerprint];
        if (!binding) { summary.skipped++; continue; }
        const channel = byId.get(binding.channelId);
        if (!channel) { summary.skipped++; continue; }
        if (row.enabled === false) { summary.skipped++; continue; }
        summary.checked++;
        let channelState = state.channels[channel.id];
        if (!channelState) {
          channelState = state.channels[channel.id] = defaultChannelState(fingerprint);
          if (channel.status !== 1) channelState.phase = 'external';
        }
        if (channelState.fingerprint !== fingerprint) {
          channelState.fingerprint = fingerprint;
          channelState.phase = channel.status === 1 ? 'active' : 'external';
          channelState.armed = true;
          channelState.confirmed = false;
          channelState.restoreStreak = 0;
        }
        const remaining = row.kind === 'ok' && row.usage ? {
          rolling: Math.max(0, Math.min(100, 100 - Number(row.usage.rolling.percent))),
          weekly: Math.max(0, Math.min(100, 100 - Number(row.usage.weekly.percent))),
          monthly: Math.max(0, Math.min(100, 100 - Number(row.usage.monthly.percent))),
        } : null;
        const exhausted = exhaustedWindows(remaining);
        const healthy = hasRecovered(remaining);
        const status = Number(channel.status);
        const cooldownOk = Date.now() - (channelState.lastActionAt || 0) >= config.cooldownMinutes * 60000;
        const retryOk = Date.now() >= (channelState.retryAt || 0);
        const label = row.label || binding.label || '';

        if (status === 1) {
          if (channelState.phase === 'disabled_by_guard' && channelState.confirmed) {
            channelState.phase = 'manual_override';
            channelState.armed = false;
            channelState.confirmed = false;
            channelState.adopted = false;
            channelState.restoreStreak = 0;
            channelState.planned = null;
            record('override', channel, { fingerprint, label, message: '检测到人工启用，守卫放弃该渠道' });
            continue;
          }
          if (channelState.phase === 'external') {
            // A channel the guard does not own (manual or auto disabled) was
            // enabled by someone. Do not immediately disable it again; pause
            // until the account is healthy, then resume managing it.
            channelState.phase = 'manual_override';
            channelState.armed = false;
            channelState.confirmed = false;
            record('override', channel, { fingerprint, label, message: '外部禁用的渠道被启用，守卫暂停' });
          }
          if (channelState.phase === 'manual_override' && channelState.armed === false) {
            if (healthy) {
              channelState.phase = 'active';
              channelState.armed = true;
              record('rearm', channel, { fingerprint, label, message: '账户已恢复，守卫重新接管' });
            } else {
              channelState.planned = null;
              continue;
            }
          }
          if (channelState.phase !== 'active' || !channelState.armed) { channelState.planned = null; continue; }
          if (!remaining) { channelState.planned = null; continue; }
          if (exhausted.length) {
            if (config.dryRun) { setPlanned(channel, channelState, 'disable', remaining); continue; }
            if (!cooldownOk || !retryOk) {
              setPlanned(channel, channelState, 'disable', remaining, !cooldownOk ? 'cooldown' : 'retry');
              continue;
            }
            try {
              const changed = await performStatus(channel, 2);
              if (changed) {
                channelState.phase = 'disabled_by_guard';
                channelState.confirmed = true;
                channelState.armed = true;
                channelState.restoreStreak = 0;
                channelState.lastActionAt = Date.now();
                channelState.lastAction = 'disable';
                channelState.reason = exhausted;
                channelState.remaining = remaining;
                channelState.resetsAt = {
                  rolling: row.usage.rolling.resetsAt,
                  weekly: row.usage.weekly.resetsAt,
                  monthly: row.usage.monthly.resetsAt,
                };
                channelState.planned = null;
                channelState.retryAt = 0;
                summary.actions++;
                record('disable', channel, { fingerprint, label, reason: exhausted, remaining });
              } else {
                channelState.phase = 'external';
                channelState.confirmed = false;
                channelState.planned = null;
                record('disable', channel, { fingerprint, label, ok: false, reason: exhausted, remaining, message: '接口返回未变更，未接管' });
              }
            } catch (err) {
              channelState.retryAt = Date.now() + RETRY_MS;
              lastError = err.message;
              record('error', channel, { fingerprint, label, ok: false, message: err.message, reason: exhausted, remaining });
            }
          } else {
            channelState.planned = null;
          }
        } else if (status === 2) {
          if (channelState.phase === 'disabled_by_guard' && channelState.confirmed) {
            if (!remaining) { channelState.restoreStreak = 0; channelState.planned = null; continue; }
            channelState.restoreStreak = healthy ? (channelState.restoreStreak || 0) + 1 : 0;
            if (!healthy) { channelState.planned = null; continue; }
            if (!config.autoRestore) {
              setPlanned(channel, channelState, 'enable', remaining, 'autoRestoreOff');
              continue;
            }
            if (channelState.restoreStreak < config.restoreChecks) {
              channelState.planned = { action: 'enable', at: Date.now(), blocked: 'streak', streak: channelState.restoreStreak, remaining };
              continue;
            }
            if (config.dryRun) { setPlanned(channel, channelState, 'enable', remaining); continue; }
            if (!cooldownOk || !retryOk) {
              setPlanned(channel, channelState, 'enable', remaining, !cooldownOk ? 'cooldown' : 'retry');
              continue;
            }
            try {
              await performStatus(channel, 1);
              channelState.phase = 'active';
              channelState.armed = true;
              channelState.confirmed = false;
              channelState.adopted = false;
              channelState.restoreStreak = 0;
              channelState.lastActionAt = Date.now();
              channelState.lastAction = 'enable';
              channelState.reason = null;
              channelState.planned = null;
              channelState.retryAt = 0;
              summary.actions++;
              record('enable', channel, { fingerprint, label, remaining, message: '三个窗口均已恢复' });
            } catch (err) {
              channelState.retryAt = Date.now() + RETRY_MS;
              lastError = err.message;
              record('error', channel, { fingerprint, label, ok: false, message: err.message, remaining });
            }
          } else if (channelState.phase !== 'manual_override' && channelState.phase !== 'external') {
            channelState.phase = 'external';
            channelState.confirmed = false;
            channelState.adopted = false;
            channelState.armed = true;
            channelState.planned = null;
            record('external', channel, { fingerprint, label, message: '渠道处于禁用状态（非守卫操作）' });
          }
        } else if (status === 3) {
          if (channelState.phase !== 'external') {
            channelState.phase = 'external';
            channelState.confirmed = false;
            channelState.adopted = false;
            channelState.armed = true;
            channelState.planned = null;
            record('external', channel, { fingerprint, label, message: '渠道被 new-api 自动禁用' });
          }
        } else {
          channelState.planned = null;
        }
        channelState.updatedAt = Date.now();
      }
      saveState();
    } catch (err) {
      const changed = lastError !== err.message;
      lastError = err.message;
      connection = { ...connection, ok: false, message: err.message };
      if (changed || Date.now() - lastErrorRecordAt > 10 * 60 * 1000) {
        lastErrorRecordAt = Date.now();
        record('error', null, { ok: false, message: err.message });
      }
    } finally {
      running = false;
      lastCheckAt = Date.now();
      state.lastCheckAt = lastCheckAt;
      saveState();
    }
    return summary;
  }

  async function adoptExternal(fingerprint) {
    if (!configured()) throw new GuardError('请先配置 new-api 地址和 PAT');
    const entries = fingerprint
      ? [[fingerprint, config.bindings[fingerprint]]]
      : Object.entries(config.bindings);
    if (fingerprint && !config.bindings[fingerprint]) throw new GuardError('该账户尚未绑定渠道');
    const channels = await getChannels(true);
    const byId = new Map(channels.map((item) => [item.id, item]));
    let adopted = 0, skipped = 0;
    const items = [];
    for (const [fp, binding] of entries) {
      if (!binding) { skipped++; continue; }
      const channel = byId.get(binding.channelId);
      if (!channel) { skipped++; items.push({ channelId: binding.channelId, label: binding.label, result: 'missing' }); continue; }
      const channelState = state.channels[channel.id] || (state.channels[channel.id] = defaultChannelState(fp));
      channelState.fingerprint = fp;
      const status = Number(channel.status);
      if (status === 1) { skipped++; items.push({ channelId: channel.id, label: binding.label, result: 'enabled' }); continue; }
      if (channelState.phase === 'disabled_by_guard' && channelState.confirmed) { skipped++; items.push({ channelId: channel.id, label: binding.label, result: 'owned' }); continue; }
      if (status !== 2) { skipped++; items.push({ channelId: channel.id, label: binding.label, result: 'unsupported' }); continue; }
      channelState.phase = 'disabled_by_guard';
      channelState.armed = true;
      channelState.confirmed = true;
      channelState.adopted = true;
      channelState.restoreStreak = 0;
      channelState.lastActionAt = Date.now();
      channelState.lastAction = 'adopt';
      channelState.reason = null;
      channelState.remaining = null;
      channelState.resetsAt = null;
      channelState.planned = null;
      channelState.retryAt = 0;
      channelState.updatedAt = Date.now();
      record('adopt', channel, { fingerprint: fp, label: binding.label, message: '已接管外部禁用，等待恢复' });
      adopted++;
      items.push({ channelId: channel.id, label: binding.label, result: 'adopted' });
    }
    saveState(true);
    return { adopted, skipped, items };
  }

  function releaseAdoption(fingerprint) {
    const binding = config.bindings[fingerprint];
    if (!binding) throw new GuardError('该账户尚未绑定渠道');
    const channelState = state.channels[binding.channelId];
    if (!channelState || channelState.phase !== 'disabled_by_guard' || !channelState.adopted) {
      throw new GuardError('该渠道当前不在接管状态');
    }
    const channel = channelsCache.items.find((item) => item.id === binding.channelId) || { id: binding.channelId, name: binding.name };
    channelState.phase = 'external';
    channelState.armed = false;
    channelState.confirmed = false;
    channelState.adopted = false;
    channelState.restoreStreak = 0;
    channelState.lastActionAt = Date.now();
    channelState.lastAction = 'release';
    channelState.planned = null;
    channelState.retryAt = 0;
    channelState.updatedAt = Date.now();
    record('release', channel, { fingerprint, label: binding.label, message: '已放弃接管，保持禁用' });
    saveState(true);
    return { channel, released: true };
  }

  async function manualAction(fingerprint, action) {
    const binding = config.bindings[fingerprint];
    if (!binding) throw new GuardError('该账户尚未绑定渠道');
    if (action !== 'disable' && action !== 'enable') throw new GuardError('无效的操作');
    const channels = await getChannels(true);
    const channel = channels.find((item) => item.id === binding.channelId);
    if (!channel) throw new GuardError('渠道不存在，请刷新渠道列表');
    const channelState = state.channels[channel.id] || (state.channels[channel.id] = defaultChannelState(fingerprint));
    const target = action === 'disable' ? 2 : 1;
    const changed = await performStatus(channel, target);
    channelState.lastActionAt = Date.now();
    channelState.lastAction = action;
    channelState.restoreStreak = 0;
    channelState.planned = null;
    channelState.retryAt = 0;
    channelState.updatedAt = Date.now();
    if (action === 'disable') {
      channelState.phase = 'external';
      channelState.armed = false;
      channelState.confirmed = false;
      channelState.reason = null;
      channelState.remaining = null;
    } else {
      channelState.phase = 'manual_override';
      channelState.armed = false;
      channelState.confirmed = false;
      channelState.reason = null;
    }
    record(action === 'disable' ? 'manual-disable' : 'manual-enable', channel, { fingerprint, label: binding.label, message: changed ? '' : '接口返回未变更' });
    saveState(true);
    return { channel, changed };
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => { evaluate('timer').catch(() => {}); }, config.checkIntervalMs);
    if (timer.unref) timer.unref();
  }
  function nudge(waitMs) {
    if (nudgeTimer) clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => {
      evaluate('nudge').catch(() => {});
    }, waitMs == null ? 1500 : waitMs);
    if (nudgeTimer.unref) nudgeTimer.unref();
  }
  function start() {
    schedule();
    if (initialTimer) clearTimeout(initialTimer);
    initialTimer = setTimeout(() => { evaluate('start').catch(() => {}); }, 5000);
    if (initialTimer.unref) initialTimer.unref();
  }
  function stop() {
    if (timer) clearInterval(timer);
    if (initialTimer) clearTimeout(initialTimer);
    if (nudgeTimer) clearTimeout(nudgeTimer);
    timer = initialTimer = nudgeTimer = null;
  }

  return {
    fingerprintOf,
    publicConfig,
    getStatus,
    getMonitorInfo,
    saveConfig,
    testConnection,
    getChannels,
    automatch,
    bind,
    bindingOf,
    unbind,
    unbindAll,
    adoptExternal,
    releaseAdoption,
    manualAction,
    evaluate,
    start,
    stop,
    nudge,
    get configFile() { return configFile; },
    get stateFile() { return stateFile; },
  };
}

module.exports = { createGuard, fingerprintOf, maskPat, normalizeBaseUrl };