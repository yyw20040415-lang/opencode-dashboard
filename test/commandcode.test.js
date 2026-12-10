// commandcode.js 的单元测试：解析 / 健康分类 / 聚合 / 账户存储 / 查询流程。
// 运行：node --test test/
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cc = require('../commandcode');

const CREDITS = {
  credits: { monthlyCredits: 42, purchasedCredits: 5, freeCredits: 1 },
  windowLimits: {
    fiveHour: { used: 3.5, cap: 14, resetAt: '2026-12-11T03:00:00.000Z', exceeded: false },
    weekly: { used: 10.5, cap: 35, resetAt: '2026-12-15T00:00:00.000Z', exceeded: false },
    limited: false,
    exceeded: null,
  },
};

test('parseCredits：标准形状 + 百分比换算', () => {
  const parsed = cc.parseCredits(CREDITS);
  assert.ok(parsed);
  assert.equal(parsed.fiveHour.percentUsed, 25);
  assert.equal(parsed.fiveHour.percentLeft, 75);
  assert.equal(parsed.weekly.percentLeft, 70);
  assert.equal(parsed.credits.remaining, 48);
  assert.equal(parsed.fiveHour.resetAt, '2026-12-11T03:00:00.000Z');
});

test('parseCredits：毫秒时间戳 resetAt 也能解析', () => {
  const parsed = cc.parseCredits({
    windowLimits: { weekly: { used: 1, cap: 4, resetAt: 1788374172830 } },
  });
  assert.equal(parsed.weekly.percentLeft, 75);
  assert.equal(parsed.weekly.resetAt, '2026-09-02T18:36:12.830Z');
});

test('parseCredits：windowLimits 挂在 credits 下也可用', () => {
  const parsed = cc.parseCredits({
    credits: { monthlyCredits: 5, windowLimits: { weekly: { used: 1, cap: 4 } } },
  });
  assert.equal(parsed.weekly.percentLeft, 75);
  assert.equal(parsed.credits.remaining, 5);
});

test('parseCredits：错误信封与空文档被拒绝', () => {
  for (const bad of [{}, { error: 'unauthorized' }, { windowLimits: {} }, 'nope', null]) {
    assert.equal(cc.parseCredits(bad), null);
  }
});

test('parseCredits：负值/缺字段的窗口被丢弃，其它窗口保留', () => {
  const parsed = cc.parseCredits({
    credits: { monthlyCredits: 1 },
    windowLimits: { fiveHour: { used: 2 }, weekly: { used: 1, cap: 4, future: true } },
  });
  assert.equal(parsed.fiveHour, null);
  assert.equal(parsed.weekly.percentLeft, 75);
});

test('parseCredits：cap 为 0 时不给百分比', () => {
  const parsed = cc.parseCredits({ windowLimits: { weekly: { used: 1, cap: 0 } } });
  assert.equal(parsed.weekly.percentUsed, null);
  assert.equal(parsed.weekly.percentLeft, null);
});

test('parseSubscription：套餐名、额度上限与账期', () => {
  const plan = cc.parseSubscription({
    data: { planId: 'individual-goat', currentPeriodStart: '2026-12-01T00:00:00Z', currentPeriodEnd: '2027-01-01T00:00:00Z' },
  });
  assert.equal(plan.planLabel, 'GOAT');
  assert.equal(plan.poolCredits, 70);
  assert.equal(plan.periodEnd, '2027-01-01T00:00:00.000Z');
});

test('parseSubscription：未知套餐保留 id，不猜额度', () => {
  const plan = cc.parseSubscription({ data: { planId: 'individual-future' } });
  assert.equal(plan.planLabel, 'individual-future');
  assert.equal(plan.poolCredits, null);
  assert.equal(cc.parseSubscription({ success: false }), null);
});

test('parseWhoami：取团队 orgId', () => {
  assert.equal(cc.parseWhoami({ org: { id: 'team-org-7' } }), 'team-org-7');
  assert.equal(cc.parseWhoami({ user: { id: 'u1' } }), null);
});

test('buildUsage：额度 + 套餐合并', () => {
  const parsed = cc.parseCredits(CREDITS);
  const plan = cc.parseSubscription({ data: { planId: 'individual-goat', currentPeriodEnd: '2027-01-01T00:00:00Z' } });
  const usage = cc.buildUsage(parsed, plan);
  assert.equal(usage.monthly.remaining, 48);
  assert.equal(usage.monthly.planLabel, 'GOAT');
  assert.equal(usage.monthly.poolCredits, 70);
  assert.equal(usage.fiveHour.percentLeft, 75);
});

test('classifyHealth：正常 / 偏低 / 临界 / 限流 / 耗尽', () => {
  const healthy = cc.classifyHealth({ kind: 'ok', usage: cc.buildUsage(cc.parseCredits(CREDITS), null) });
  assert.equal(healthy.state, 'healthy');

  const low = cc.classifyHealth({ kind: 'ok', usage: cc.buildUsage(cc.parseCredits({ windowLimits: { fiveHour: { used: 85, cap: 100 }, weekly: { used: 10, cap: 100 } } }), null) });
  assert.equal(low.state, 'warning');

  const critical = cc.classifyHealth({ kind: 'ok', usage: cc.buildUsage(cc.parseCredits({ windowLimits: { fiveHour: { used: 95, cap: 100 }, weekly: { used: 10, cap: 100 } } }), null) });
  assert.equal(critical.state, 'critical');

  const limited = cc.classifyHealth({ kind: 'ok', usage: cc.buildUsage(cc.parseCredits({ windowLimits: { weekly: { used: 100, cap: 100, exceeded: true } } }), null) });
  assert.equal(limited.label, '窗口限流');

  const empty = cc.classifyHealth({ kind: 'ok', usage: cc.buildUsage(cc.parseCredits({ credits: { monthlyCredits: 0 }, windowLimits: { weekly: { used: 1, cap: 100 } } }), null) });
  assert.equal(empty.label, '额度耗尽');

  const failed = cc.classifyHealth({ kind: 'error', error: '远程网络错误' });
  assert.equal(failed.state, 'error');
});

test('classifyHealth：windowLimits.limited 不是"被拦截"信号', () => {
  // 实测额度正常时 limited 也是 true，只有 exceeded 才代表到上限。
  const usage = cc.buildUsage(cc.parseCredits({
    credits: { monthlyCredits: 57.67 },
    windowLimits: {
      fiveHour: { used: 8.72, cap: 14, exceeded: false },
      weekly: { used: 12.33, cap: 35, exceeded: false },
      limited: true,
      exceeded: null,
    },
  }), cc.parseSubscription({ data: { planId: 'individual-goat' } }));
  const health = cc.classifyHealth({ kind: 'ok', usage });
  assert.equal(usage.limited, true);
  assert.equal(health.state, 'healthy');
  assert.equal(health.label, '正常');
  // 用官方口径反推：剩余 57.67 / 套餐 70 = 82.4% 剩余，即已用 17.6%
  assert.ok(Math.abs((1 - usage.monthly.remaining / usage.monthly.poolCredits) * 100 - 17.6) < 0.1);
});

test('exceededWindowLabels：字符串 exceeded 也能定位窗口', () => {
  assert.deepEqual(cc.exceededWindowLabels({ exceeded: 'fiveHour' }), ['5 小时']);
  assert.deepEqual(cc.exceededWindowLabels({ exceeded: 'weekly', weekly: { exceeded: true } }), ['本周']);
  assert.deepEqual(cc.exceededWindowLabels({ exceeded: null }), []);
});

test('parseUsageSummary：本期已花与周期起点', () => {
  const summary = cc.parseUsageSummary({
    totalCredits: 12.7, totalMonthlyCredits: 12.7, totalCost: 12.7,
    totalCount: 5982, successRate: 100, periodStart: '2026-12-10T08:44:30.000Z',
  });
  assert.equal(summary.spent, 12.7);
  assert.equal(summary.totalCount, 5982);
  assert.equal(summary.periodStart, '2026-12-10T08:44:30.000Z');
});

test('parseUsageSummary：没有 monthly 字段时退回 totalCost', () => {
  assert.equal(cc.parseUsageSummary({ totalCost: 3.5 }).spent, 3.5);
  assert.equal(cc.parseUsageSummary({}), null);
  assert.equal(cc.parseUsageSummary(null), null);
});

test('buildUsage：用「已花 + 剩余」反推月度池子（不靠套餐表）', () => {
  const parsed = cc.parseCredits({
    credits: { monthlyCredits: 57.2849 },
    windowLimits: { fiveHour: { used: 9.1, cap: 14 }, weekly: { used: 12.7, cap: 35 } },
  });
  const summary = cc.parseUsageSummary({ totalMonthlyCredits: 12.7035 });
  const usage = cc.buildUsage(parsed, cc.parseSubscription({ data: { planId: 'individual-goat' } }), summary);
  assert.equal(usage.monthly.poolCredits, 69.99);
  assert.equal(usage.monthly.poolSource, 'summary');
  assert.equal(usage.monthly.planRemaining, 57.2849);
  assert.ok(Math.abs(usage.monthly.usedPercent - 18.15) < 0.05);
});

test('buildUsage：summary 不可用时退回套餐表', () => {
  const parsed = cc.parseCredits({
    credits: { monthlyCredits: 42 },
    windowLimits: { weekly: { used: 10, cap: 35 } },
  });
  const usage = cc.buildUsage(parsed, cc.parseSubscription({ data: { planId: 'individual-goat' } }), null);
  assert.equal(usage.monthly.poolCredits, 70);
  assert.equal(usage.monthly.poolSource, 'plan-table');
  assert.ok(Math.abs(usage.monthly.usedPercent - 40) < 0.01);
});

test('classifyHealth：月度余额按已用比例判断偏低', () => {
  const parsed = cc.parseCredits({
    credits: { monthlyCredits: 5 },
    windowLimits: { fiveHour: { used: 1, cap: 14 }, weekly: { used: 1, cap: 35 } },
  });
  const usage = cc.buildUsage(parsed, null, cc.parseUsageSummary({ totalMonthlyCredits: 65 }));
  const health = cc.classifyHealth({ kind: 'ok', usage });
  assert.equal(health.state, 'warning');
  assert.equal(health.label, '余额偏低');
});

test('aggregateRows：窗口平均、余额合计与健康计数', () => {
  const rows = [
    { ...cc.buildUsage(cc.parseCredits(CREDITS), null), kind: 'ok', health: { state: 'healthy' } },
    { kind: 'error', health: { state: 'error' } },
    { kind: 'disabled', health: { state: 'disabled' } },
  ].map((usage, i) => (usage.kind ? { index: i, kind: usage.kind, usage: usage.kind === 'ok' ? usage : undefined, health: usage.health } : null));
  const agg = cc.aggregateRows(rows, rows.length);
  assert.equal(agg.okAccounts, 1);
  assert.equal(agg.fiveHour, 75);
  assert.equal(agg.fiveHourCount, 1);
  assert.equal(agg.monthlyRemaining, 48);
  assert.equal(agg.withBalance, 1);
  assert.equal(agg.health.error, 1);
  assert.equal(agg.health.disabled, 1);
});

test('queryUsage：成功路径解析 credits + subscriptions', async () => {
  const calls = [];
  const client = cc.createClient({
    apiBase: 'https://mock.local',
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/alpha/billing/credits')) return { status: 200, text: async () => JSON.stringify(CREDITS) };
      if (url.endsWith('/alpha/billing/subscriptions')) {
        return { status: 200, text: async () => JSON.stringify({ data: { planId: 'individual-go' } }) };
      }
      return { status: 404, text: async () => '{}' };
    },
  });
  const result = await client.queryUsage('sk-test');
  assert.equal(result.ok, true);
  assert.equal(result.usage.monthly.planLabel, 'Go');
  assert.equal(result.usage.fiveHour.percentLeft, 75);
  // credits + subscriptions + usage/summary
  assert.equal(calls.length, 3);
});

test('queryUsage：401 返回可读错误', async () => {
  const client = cc.createClient({
    apiBase: 'https://mock.local',
    fetchImpl: async () => ({ status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) }),
  });
  const result = await client.queryUsage('sk-bad');
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 401);
  assert.match(result.error, /401/);
});

test('queryUsage：团队账号用 whoami 的 orgId 重查订阅', async () => {
  const calls = [];
  const client = cc.createClient({
    apiBase: 'https://mock.local',
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/alpha/billing/credits')) return { status: 200, text: async () => JSON.stringify(CREDITS) };
      if (url.endsWith('/alpha/billing/subscriptions')) return { status: 200, text: async () => JSON.stringify({ success: false }) };
      if (url.endsWith('/alpha/whoami')) return { status: 200, text: async () => JSON.stringify({ org: { id: 'team-org-7' } }) };
      if (url.includes('/alpha/billing/subscriptions?orgId=team-org-7')) {
        return { status: 200, text: async () => JSON.stringify({ data: { planId: 'teams-pro' } }) };
      }
      return { status: 404, text: async () => '{}' };
    },
  });
  const result = await client.queryUsage('sk-team');
  assert.equal(result.ok, true);
  assert.equal(result.usage.monthly.planLabel, 'Teams Pro');
  assert.ok(calls.some((u) => u.includes('orgId=team-org-7')));
});

test('queryUsage：网络错误不抛出', async () => {
  const client = cc.createClient({
    apiBase: 'https://mock.local',
    fetchImpl: async () => { throw new Error('boom'); },
  });
  const result = await client.queryUsage('sk-x');
  assert.equal(result.ok, false);
  assert.match(result.error, /网络/);
});

test('store：添加 / 重命名 / 停用 / 删除，重复 Key 被拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-store-'));
  const store = cc.createStore({ file: path.join(dir, 'commandcode-accounts.json') });
  const added = await store.add({ apiKey: 'sk-aaaaaaaa1111', label: '工作' });
  assert.equal(added.label, '工作');
  await assert.rejects(() => store.add({ apiKey: 'sk-aaaaaaaa1111' }), /已在/);

  const renamed = await store.update({ index: 0, label: '个人' });
  assert.equal(renamed.label, '个人');
  const disabled = await store.update({ index: 0, enabled: false });
  assert.equal(disabled.enabled, false);

  const data = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(data.accounts.length, 1);
  assert.equal(data.accounts[0].label, '个人');
  assert.equal(data.accounts[0].apiKey, 'sk-aaaaaaaa1111');

  const removed = await store.remove({ index: 0 });
  assert.equal(removed.remaining, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.file, 'utf8')).accounts, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：metaOf 只暴露后 4 位', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-store-'));
  const store = cc.createStore({ file: path.join(dir, 'commandcode-accounts.json') });
  await store.add({ apiKey: 'sk-abcdefgh9999' });
  const meta = store.metaOf(store.load().accounts);
  assert.equal(meta[0].keyHint, '...9999');
  assert.equal(meta[0].label, 'Command Code 1');
  assert.equal(meta[0].fingerprint.length, 16);
  fs.rmSync(dir, { recursive: true, force: true });
});
