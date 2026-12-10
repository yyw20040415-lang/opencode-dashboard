// commandcode.js - Command Code（commandcode.ai）额度客户端与账户存储（零依赖）
//
// 数据来源是 Command Code 官方 CLI 自己用的内部只读接口（路径带 /alpha 前缀）：
//   GET /alpha/billing/credits        5 小时 / 周滚动窗口 + 月度信用余额
//   GET /alpha/billing/subscriptions  套餐（planId）与计费周期
//   GET /alpha/whoami                 团队账号的 orgId（订阅查询需要带上作用域）
// 这三个端点不在 Provider API 文档里，字段随时可能调整；解析一律「缺字段就降级」，
// 单个窗口缺失不影响其它窗口。
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_API_BASE = 'https://api.commandcode.ai';
const DEFAULT_TIMEOUT_MS = 9000;
const USER_AGENT = 'opencode-dashboard/1.0 (+commandcode-quota)';

const API_PATHS = {
  credits: '/alpha/billing/credits',
  subscriptions: '/alpha/billing/subscriptions',
  whoami: '/alpha/whoami',
  summary: '/alpha/usage/summary',
};

// 套餐 → 展示名 / 月度额度上限（美元）。官方文档里额度按模型不同是 "up to"，
// 这里只用于卡片上「本期已用」的参考，取不到套餐就只显示余额，不猜分母。
const PLAN_LABELS = [
  ['individual-go', 'Go'],
  ['individual-goat', 'GOAT'],
  ['individual-pro', 'Pro'],
  ['individual-pro-v1', 'Pro'],
  ['individual-provider', 'Provider'],
  ['individual-max', 'Max'],
  ['individual-ultra', 'Ultra'],
  ['teams-pro', 'Teams Pro'],
];
const PLAN_POOLS = {
  'individual-go': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
};

function planLabel(planId) {
  const id = typeof planId === 'string' ? planId.trim() : '';
  if (!id) return '';
  for (const [key, label] of PLAN_LABELS) if (key === id) return label;
  return id;
}

function planPool(planId) {
  const id = typeof planId === 'string' ? planId.trim() : '';
  if (!id) return null;
  const value = PLAN_POOLS[id];
  return typeof value === 'number' ? value : null;
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// resetAt 实测是毫秒时间戳；字符串（ISO 或纯数字）也接受，秒级时间戳自动换算。
function toIsoTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    if (/^\d+$/.test(text)) return toIsoTime(Number(text));
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function clampPercent(n) {
  return Math.max(0, Math.min(100, n));
}

function withPercent(window) {
  if (!window) return null;
  const percentUsed = window.cap > 0 ? clampPercent((window.used / window.cap) * 100) : null;
  return {
    ...window,
    percentUsed,
    percentLeft: percentUsed == null ? null : clampPercent(100 - percentUsed),
  };
}

// windowLimits 里的一格。used 和 cap 必须都是数字，否则这一格视为没上报。
function parseWindow(block) {
  if (!block || typeof block !== 'object') return null;
  const used = finiteNumber(block.used);
  const cap = finiteNumber(block.cap);
  if (used == null || cap == null) return null;
  return withPercent({
    used,
    cap,
    exceeded: block.exceeded === true,
    resetAt: toIsoTime(block.resetAt),
  });
}

// GET /alpha/billing/credits
// 兼容两种形状：windowLimits 在顶层，或挂在 credits 对象旁边。
function parseCredits(json) {
  if (!json || typeof json !== 'object') return null;
  const root = (json.data && typeof json.data === 'object' && (json.data.credits || json.data.windowLimits))
    ? json.data
    : json;
  if (root.error) return null;

  const ledger = root.credits && typeof root.credits === 'object' ? root.credits : null;
  const windows = (root.windowLimits && typeof root.windowLimits === 'object')
    ? root.windowLimits
    : (ledger && ledger.windowLimits && typeof ledger.windowLimits === 'object' ? ledger.windowLimits : null);

  const fiveHour = windows ? parseWindow(windows.fiveHour) : null;
  const weekly = windows ? parseWindow(windows.weekly) : null;

  let credits = null;
  if (ledger) {
    const monthly = finiteNumber(ledger.monthlyCredits);
    const purchased = finiteNumber(ledger.purchasedCredits);
    const free = finiteNumber(ledger.freeCredits);
    if (monthly != null || purchased != null || free != null) {
      const m = monthly || 0;
      const p = purchased || 0;
      const f = free || 0;
      credits = { monthly: m, purchased: p, free: f, remaining: Math.round((m + p + f) * 100) / 100 };
    }
  }

  if (!fiveHour && !weekly && !credits) return null;
  return {
    fiveHour,
    weekly,
    credits,
    // windowLimits.limited 实测在额度完全正常时也是 true（更像"启用了窗口限流"的标记），
    // 不能当作"已被拦截"；判断是否被拦只看各窗口的 exceeded。
    limited: windows ? windows.limited === true : false,
    exceeded: windows && windows.exceeded != null ? windows.exceeded : null,
  };
}

// GET /alpha/billing/subscriptions
function parseSubscription(json) {
  if (!json || typeof json !== 'object') return null;
  const data = (json.data && typeof json.data === 'object') ? json.data : json;
  const planId = typeof data.planId === 'string' ? data.planId.trim() : '';
  if (!planId) return null;
  return {
    planId,
    planLabel: planLabel(planId),
    poolCredits: planPool(planId),
    periodStart: toIsoTime(data.currentPeriodStart),
    periodEnd: toIsoTime(data.currentPeriodEnd),
  };
}

// GET /alpha/whoami —— 只有团队账号才拿得到 orgId
function parseWhoami(json) {
  if (!json || typeof json !== 'object') return null;
  const root = (json.data && typeof json.data === 'object') ? json.data : json;
  const org = root.org && typeof root.org === 'object' ? root.org : null;
  const id = org && (org.id || org.orgId);
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

// GET /alpha/usage/summary —— 本期（计费周期）累计花费。
// totalMonthlyCredits 是"套餐月度额度已花"，totalCost 是包含购买额度的总花费；
// 用「已花 + 剩余」就能反推这个账户真实的月度额度池，不依赖套餐表猜测。
function parseUsageSummary(json) {
  if (!json || typeof json !== 'object') return null;
  const root = (json.data && typeof json.data === 'object') ? json.data : json;
  const spent = finiteNumber(root.totalMonthlyCredits) ?? finiteNumber(root.totalCost);
  if (spent == null) return null;
  return {
    spent,
    totalCount: finiteNumber(root.totalCount),
    successRate: finiteNumber(root.successRate),
    periodStart: toIsoTime(root.periodStart),
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function buildUsage(parsed, plan, summary) {
  const credits = parsed.credits;
  const spent = summary && summary.spent != null ? summary.spent : null;
  const planRemaining = credits ? credits.monthly : null;

  let poolCredits = null;
  let usedPercent = null;
  let poolSource = null;
  if (spent != null && planRemaining != null && spent + planRemaining > 0) {
    poolCredits = round2(spent + planRemaining);
    usedPercent = clampPercent((spent / poolCredits) * 100);
    poolSource = 'summary';
  } else if (plan && plan.poolCredits > 0 && planRemaining != null && planRemaining > 0) {
    poolCredits = plan.poolCredits;
    usedPercent = clampPercent((1 - planRemaining / poolCredits) * 100);
    poolSource = 'plan-table';
  }

  const base = {
    planRemaining,
    spent,
    poolCredits,
    usedPercent,
    poolSource,
    planId: plan ? plan.planId : null,
    planLabel: plan ? plan.planLabel : null,
    periodEnd: plan ? plan.periodEnd : null,
    periodStart: summary && summary.periodStart ? summary.periodStart : null,
  };

  const monthly = credits
    ? {
      ...base,
      remaining: credits.remaining,
      pools: { monthly: credits.monthly, purchased: credits.purchased, free: credits.free },
    }
    : (plan ? { ...base, remaining: null, pools: null } : null);

  return {
    fiveHour: parsed.fiveHour,
    weekly: parsed.weekly,
    monthly,
    limited: parsed.limited,
    exceeded: parsed.exceeded,
  };
}

function describeStatus(status) {
  if (status === 401) return 'API Key 无效、已撤销或不属于 Command Code（401）';
  if (status === 403) return '该 Key 没有额度接口权限（403）';
  if (status === 404) return '额度接口不可用（404），可能已更换路径';
  if (status === 429) return '远程接口暂时限流（429）';
  return '远程接口返回 HTTP ' + status;
}

function maskKey(key) {
  if (!key) return '****';
  return key.length < 8 ? '****' : '...' + key.slice(-4);
}

function defaultFingerprint(apiKey) {
  // 与 newapi-guard 的指纹算法一致：sha256 前 16 位，不落盘明文。
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);
}

// ---------------- 账户存储 ----------------

function createStore(options) {
  const opts = options || {};
  const file = opts.file;
  if (!file) throw new Error('createStore 需要 file');
  const fingerprintOf = opts.fingerprintOf || defaultFingerprint;

  function dir() { return path.dirname(file); }
  function lockPath() { return file + '.lock'; }

  function atomicWrite(target, content) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2);
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, content);
      try { fs.fsyncSync(fd); } catch (e) { /* 部分文件系统不支持 fsync */ }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    try { fs.chmodSync(target, 0o600); } catch (e) { /* Windows 上 chmod 意义有限 */ }
  }

  async function withLock(fn) {
    fs.mkdirSync(dir(), { recursive: true });
    const deadline = Date.now() + 6000;
    let fd = null;
    while (true) {
      try {
        fd = fs.openSync(lockPath(), 'wx');
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (Date.now() >= deadline) throw new Error('账户文件正被其他程序占用，请稍后重试');
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    }
    try {
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
      return await fn();
    } finally {
      try { fs.unlinkSync(lockPath()); } catch (e) { /* 已被清理 */ }
    }
  }

  function readStrict() {
    if (!fs.existsSync(file)) return { version: 1, accounts: [] };
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error('Command Code 账户文件已损坏，为避免覆盖已停止写入');
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.accounts)) {
      throw new Error('Command Code 账户文件格式异常，已停止写入');
    }
    return data;
  }

  function load() {
    try {
      if (!fs.existsSync(file)) return { accounts: [], source: file, exists: false };
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { accounts: Array.isArray(data.accounts) ? data.accounts : [], source: file, exists: true };
    } catch (e) {
      return { accounts: [], source: file, exists: false, error: String(e.message || e) };
    }
  }

  function labelOf(account, index) {
    const label = account && account.label && String(account.label).replace(/\s+/g, ' ').trim();
    return label || ('Command Code ' + (index + 1));
  }

  function metaOf(accounts) {
    return accounts.map((a, i) => ({
      index: i,
      fingerprint: fingerprintOf(a.apiKey),
      label: labelOf(a, i),
      enabled: a.enabled !== false,
      keyHint: maskKey(a.apiKey),
    }));
  }

  async function add(input) {
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey) throw new Error('API Key 不能为空');
    if (/\s/.test(apiKey)) throw new Error('API Key 不应包含空格');
    const label = (typeof input.label === 'string' && input.label.trim()) ? input.label.trim().slice(0, 60) : undefined;
    return await withLock(() => {
      const data = readStrict();
      if (data.accounts.some((a) => a && a.apiKey === apiKey)) throw new Error('该 API Key 已在 Command Code 账户池中，无需重复添加');
      const account = { apiKey, ...(label ? { label } : {}), addedAt: Date.now(), enabled: true };
      data.accounts.push(account);
      data.version = 1;
      atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
      const index = data.accounts.length - 1;
      return { index, label: labelOf(account, index), keyHint: maskKey(apiKey) };
    });
  }

  async function update(input) {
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
      const data = readStrict();
      if (index >= data.accounts.length) throw new Error('账户不存在，可能已被其他程序修改，请刷新后重试');
      const account = data.accounts[index];
      if (!account || typeof account.apiKey !== 'string') throw new Error('账户数据异常，已停止写入');
      if (input.keyHint && maskKey(account.apiKey) !== String(input.keyHint)) throw new Error('账户顺序已变化，请刷新后重试');
      if (hasLabel) {
        if (label) account.label = label; else delete account.label;
      }
      if (hasEnabled) account.enabled = input.enabled;
      data.version = 1;
      atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
      return {
        index,
        label: labelOf(account, index),
        enabled: account.enabled !== false,
        keyHint: maskKey(account.apiKey),
      };
    });
  }

  async function remove(input) {
    const index = Number(input && input.index);
    if (!Number.isInteger(index) || index < 0) throw new Error('无效的账户序号');
    const keyHint = typeof input.keyHint === 'string' ? input.keyHint : '';
    return await withLock(() => {
      const data = readStrict();
      if (index >= data.accounts.length) throw new Error('账户不存在，可能已被其他程序修改，请刷新后重试');
      const account = data.accounts[index];
      if (!account || typeof account.apiKey !== 'string') throw new Error('账户数据异常，已停止写入');
      if (keyHint && maskKey(account.apiKey) !== keyHint) throw new Error('账户顺序已变化，请刷新后重试');
      data.accounts.splice(index, 1);
      data.version = 1;
      atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
      return { index, label: labelOf(account, index), keyHint: maskKey(account.apiKey), remaining: data.accounts.length };
    });
  }

  return { file, load, metaOf, labelOf, maskKey, add, update, remove, fingerprintOf };
}

// ---------------- 远程额度查询 ----------------

function createClient(options) {
  const opts = options || {};
  const apiBase = String(opts.apiBase || process.env.COMMANDCODE_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
  const timeoutMs = Number(opts.timeoutMs || process.env.COMMANDCODE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  async function request(pathname, apiKey) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(apiBase + pathname, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      let text = '';
      try { text = await res.text(); } catch (e) { text = ''; }
      let json = null;
      if (text) { try { json = JSON.parse(text); } catch (e) { json = null; } }
      return { status: res.status, json, latencyMs: Date.now() - startedAt };
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
      return { status: 0, json: null, latencyMs: Date.now() - startedAt, error: aborted ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchPlan(apiKey, subsRes) {
    if (subsRes.status === 200) {
      const parsed = parseSubscription(subsRes.json);
      if (parsed) return parsed;
    }
    // 团队账号的订阅查询需要带 orgId 作用域；个人账号 whoami 没有 org，直接放弃。
    if (subsRes.error || subsRes.status === 401 || subsRes.status === 403) return null;
    const who = await request(API_PATHS.whoami, apiKey);
    if (who.status !== 200) return null;
    const orgId = parseWhoami(who.json);
    if (!orgId) return null;
    const retry = await request(API_PATHS.subscriptions + '?orgId=' + encodeURIComponent(orgId), apiKey);
    if (retry.status !== 200) return null;
    return parseSubscription(retry.json);
  }

  async function queryUsage(apiKey) {
    const startedAt = Date.now();
    const [creditsRes, subsRes, summaryRes] = await Promise.all([
      request(API_PATHS.credits, apiKey),
      request(API_PATHS.subscriptions, apiKey),
      request(API_PATHS.summary, apiKey),
    ]);

    if (creditsRes.error) {
      return {
        ok: false,
        error: creditsRes.error === 'timeout' ? '远程额度接口超时' : '远程网络错误',
        latencyMs: Date.now() - startedAt,
      };
    }
    if (creditsRes.status !== 200) {
      return {
        ok: false,
        error: describeStatus(creditsRes.status),
        statusCode: creditsRes.status,
        latencyMs: Date.now() - startedAt,
      };
    }
    const parsed = parseCredits(creditsRes.json);
    if (!parsed) {
      return {
        ok: false,
        error: '远程额度响应格式异常或缺少窗口数据',
        statusCode: creditsRes.status,
        latencyMs: Date.now() - startedAt,
      };
    }
    const plan = await fetchPlan(apiKey, subsRes);
    const summary = summaryRes.status === 200 ? parseUsageSummary(summaryRes.json) : null;
    return {
      ok: true,
      usage: buildUsage(parsed, plan, summary),
      statusCode: creditsRes.status,
      latencyMs: Date.now() - startedAt,
    };
  }

  return { apiBase, timeoutMs, queryUsage, request };
}

// ---------------- 健康分类 / 聚合 ----------------

function monthlyPercentLeft(usage) {
  const monthly = usage && usage.monthly;
  if (!monthly) return null;
  if (monthly.usedPercent != null) return clampPercent(100 - monthly.usedPercent);
  if (monthly.remaining == null || !(monthly.poolCredits > 0)) return null;
  return clampPercent((monthly.remaining / monthly.poolCredits) * 100);
}

function exceededWindowLabels(usage) {
  const labels = [];
  const five = usage && usage.fiveHour;
  const week = usage && usage.weekly;
  if (five && five.exceeded === true) labels.push('5 小时');
  if (week && week.exceeded === true) labels.push('本周');
  const raw = usage && usage.exceeded;
  if (typeof raw === 'string' && raw.trim()) {
    const text = raw.trim().toLowerCase();
    const label = text.includes('five') || text.includes('5h') ? '5 小时'
      : text.includes('week') ? '本周'
        : raw.trim();
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

function classifyHealth(row) {
  if (!row) return { state: 'unknown', label: '未知', message: '' };
  if (row.kind === 'disabled') return { state: 'disabled', label: '已停用', message: '该 Key 已停用，未发起远程检查' };
  if (row.kind === 'error') return { state: 'error', label: '异常', message: row.error || '远程检查失败' };

  const usage = row.usage || {};
  const five = usage.fiveHour;
  const week = usage.weekly;
  const monthly = usage.monthly;

  const exceeded = exceededWindowLabels(usage);
  if (exceeded.length) {
    return {
      state: 'critical',
      label: '窗口限流',
      message: exceeded.join('、') + '窗口已到上限，等待重置',
    };
  }

  if (monthly && monthly.remaining != null && monthly.remaining <= 0) {
    return {
      state: 'critical',
      label: '额度耗尽',
      message: '月度信用余额已用完' + (monthly.planLabel ? '（' + monthly.planLabel + '）' : ''),
    };
  }

  const windows = [];
  if (five && five.percentLeft != null) windows.push(['5 小时', five.percentLeft]);
  if (week && week.percentLeft != null) windows.push(['本周', week.percentLeft]);
  const lowest = windows.reduce((a, b) => (b[1] < a[1] ? b : a), windows[0] || null);
  if (lowest && lowest[1] < 10) {
    return { state: 'critical', label: '额度临界', message: lowest[0] + '窗口仅剩 ' + lowest[1].toFixed(1) + '%' };
  }
  if (lowest && lowest[1] < 20) {
    return { state: 'warning', label: '额度偏低', message: lowest[0] + '窗口仅剩 ' + lowest[1].toFixed(1) + '%' };
  }

  const monthlyLeft = monthlyPercentLeft(usage);
  if (monthly && monthly.remaining != null) {
    if (monthlyLeft != null && monthlyLeft < 10) {
      return { state: 'warning', label: '余额偏低', message: '月度余额仅剩 $' + monthly.remaining.toFixed(2) };
    }
    if (monthlyLeft == null && monthly.remaining <= 1) {
      return { state: 'warning', label: '余额偏低', message: '月度余额仅剩 $' + monthly.remaining.toFixed(2) };
    }
  }

  const plan = monthly && monthly.planLabel ? ' · ' + monthly.planLabel : '';
  return { state: 'healthy', label: '正常', message: 'Command Code 额度接口可用' + plan };
}

function aggregateRows(rows, totalAccounts) {
  const list = Array.isArray(rows) ? rows : [];
  const agg = {
    fiveHour: 0,
    weekly: 0,
    fiveHourCount: 0,
    weeklyCount: 0,
    monthlyRemaining: 0,
    withBalance: 0,
    okAccounts: 0,
    totalAccounts: totalAccounts == null ? list.length : totalAccounts,
    health: { healthy: 0, warning: 0, critical: 0, error: 0, disabled: 0, unknown: 0 },
  };
  for (const row of list) {
    if (!row) continue;
    if (row.health && Object.prototype.hasOwnProperty.call(agg.health, row.health.state)) agg.health[row.health.state] += 1;
    if (row.kind !== 'ok') continue;
    agg.okAccounts += 1;
    const usage = row.usage || {};
    if (usage.fiveHour && usage.fiveHour.percentLeft != null) {
      agg.fiveHour += usage.fiveHour.percentLeft;
      agg.fiveHourCount += 1;
    }
    if (usage.weekly && usage.weekly.percentLeft != null) {
      agg.weekly += usage.weekly.percentLeft;
      agg.weeklyCount += 1;
    }
    if (usage.monthly && usage.monthly.remaining != null) {
      agg.monthlyRemaining += usage.monthly.remaining;
      if (usage.monthly.remaining > 0) agg.withBalance += 1;
    }
  }
  agg.monthlyRemaining = Math.round(agg.monthlyRemaining * 100) / 100;
  return agg;
}

module.exports = {
  API_PATHS,
  DEFAULT_API_BASE,
  PLAN_LABELS,
  PLAN_POOLS,
  planLabel,
  planPool,
  parseCredits,
  parseSubscription,
  parseWhoami,
  parseUsageSummary,
  parseWindow,
  toIsoTime,
  buildUsage,
  exceededWindowLabels,
  classifyHealth,
  aggregateRows,
  monthlyPercentLeft,
  maskKey,
  createStore,
  createClient,
};
