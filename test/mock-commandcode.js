// 本地 mock：模拟 Command Code 的 /alpha 只读端点，用于端到端冒烟测试。
// 运行：node test/mock-commandcode.js
'use strict';
const http = require('http');

const PORT = Number(process.env.MOCK_PORT || 8899);

const CREDITS_GOOD = {
  credits: { monthlyCredits: 42, purchasedCredits: 5, freeCredits: 1 },
  windowLimits: {
    fiveHour: { used: 3.5, cap: 14, resetAt: Date.now() + 2 * 3600 * 1000, exceeded: false },
    weekly: { used: 10.5, cap: 35, resetAt: Date.now() + 4 * 86400 * 1000, exceeded: false },
    // 线上实测：额度正常时 limited 也是 true，页面不能据此判定"窗口限流"。
    limited: true,
    exceeded: null,
  },
};

const CREDITS_LOW = {
  credits: { monthlyCredits: 0.4, purchasedCredits: 0, freeCredits: 0 },
  windowLimits: {
    fiveHour: { used: 13.2, cap: 14, resetAt: Date.now() + 900 * 1000, exceeded: false },
    weekly: { used: 34.5, cap: 35, resetAt: Date.now() + 2 * 86400 * 1000, exceeded: false },
    limited: false,
    exceeded: null,
  },
};

const CREDITS_LIMITED = {
  credits: { monthlyCredits: 12, purchasedCredits: 0, freeCredits: 0 },
  windowLimits: {
    fiveHour: { used: 14, cap: 14, resetAt: Date.now() + 1800 * 1000, exceeded: true },
    weekly: { used: 20, cap: 35, resetAt: Date.now() + 3 * 86400 * 1000, exceeded: false },
    limited: true,
    exceeded: 'fiveHour',
  },
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/alpha/usage/summary') {
    // 月度池子 = 本期已花 + 剩余（面板据此反推，不再依赖套餐表）
    if (key === 'sk-good-1') return send(200, { totalMonthlyCredits: 28, totalCost: 28, totalCount: 120, successRate: 100, periodStart: '2026-12-01T00:00:00.000Z' });
    if (key === 'sk-good-2') return send(200, { totalMonthlyCredits: 69.6, totalCost: 69.6, totalCount: 300, successRate: 99 });
    if (key === 'sk-limited') return send(200, { totalMonthlyCredits: 58, totalCost: 58 });
    return send(401, { error: 'unauthorized' });
  }
  if (url.pathname === '/alpha/billing/credits') {
    if (key === 'sk-good-1') return send(200, CREDITS_GOOD);
    if (key === 'sk-good-2') return send(200, CREDITS_LOW);
    if (key === 'sk-limited') return send(200, CREDITS_LIMITED);
    if (key === 'sk-slow') { setTimeout(() => send(200, CREDITS_GOOD), 3000); return; }
    return send(401, { error: 'unauthorized' });
  }
  if (url.pathname === '/alpha/billing/subscriptions') {
    if (key === 'sk-good-1') return send(200, { data: { planId: 'individual-goat', currentPeriodEnd: Date.now() + 20 * 86400 * 1000 } });
    if (key === 'sk-good-2') return send(200, { data: { planId: 'individual-go' } });
    if (key === 'sk-limited') return send(200, { data: { planId: 'individual-pro' } });
    return send(401, { error: 'unauthorized' });
  }
  if (url.pathname === '/alpha/whoami') return send(200, { user: { id: 'u1' } });
  return send(404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => console.log('mock command code listening on ' + PORT));
