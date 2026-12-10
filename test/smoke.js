// 端到端冒烟：对已经启动的 dashboard（默认 127.0.0.1:8791）和 mock API 发请求。
// 运行：node test/smoke.js
'use strict';

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8791';
let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('PASS  ' + name); }
  else { failed += 1; console.log('FAIL  ' + name + (extra ? '  → ' + extra : '')); }
}

async function json(pathname, init) {
  const res = await fetch(BASE + pathname, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  return { status: res.status, body };
}

function post(pathname, payload) {
  return json(pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
}
function patch(pathname, payload) {
  return json(pathname, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
}
function del(pathname, payload) {
  return json(pathname, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
}

async function main() {
  const health = await json('/api/health');
  check('health 返回 ccAccountsFile', health.status === 200 && !!health.body.ccAccountsFile, JSON.stringify(health.body).slice(0, 160));

  // 清空可能残留的账户（每次删 index 0，避免索引漂移）
  for (let guard = 0; guard < 50; guard++) {
    const cur = await json('/api/cc/accounts');
    const list = cur.body.accounts || [];
    if (!list.length) break;
    const removed = await del('/api/cc/accounts', { index: 0 });
    if (!removed.body || !removed.body.ok) break;
  }

  const add1 = await post('/api/cc/accounts', { apiKey: 'sk-good-1', label: '主号' });
  check('添加 sk-good-1', add1.status === 200 && add1.body.ok && add1.body.account.label === '主号', JSON.stringify(add1.body));
  const add2 = await post('/api/cc/accounts', { apiKey: 'sk-good-2' });
  check('添加 sk-good-2 使用默认名', add2.status === 200 && add2.body.account.label === 'Command Code 2', JSON.stringify(add2.body));
  const add3 = await post('/api/cc/accounts', { apiKey: 'sk-limited', label: '限流号' });
  check('添加 sk-limited', add3.status === 200 && add3.body.ok, JSON.stringify(add3.body));
  const dup = await post('/api/cc/accounts', { apiKey: 'sk-good-1' });
  check('重复 Key 被拒绝', dup.status === 400 && /已在/.test(dup.body.error || ''), JSON.stringify(dup.body));

  const list = await json('/api/cc/accounts');
  check('账户列表 3 条且只显示后 4 位', (list.body.accounts || []).length === 3 && list.body.accounts.every((a) => a.keyHint.startsWith('...')), JSON.stringify(list.body).slice(0, 200));

  const emptyCache = await json('/api/cc/monitor/cache');
  check('缓存接口返回 3 条账户', emptyCache.status === 200 && emptyCache.body.ok === true && (emptyCache.body.accounts || []).length === 3 && emptyCache.body.accounts.every((a) => ['pending', 'ok', 'error'].includes(a.kind)), JSON.stringify(emptyCache.body).slice(0, 200));

  // SSE 实时刷新
  const streamRes = await fetch(BASE + '/api/cc/monitor/stream?fresh=1');
  const text = await streamRes.text();
  check('SSE 返回 start/account/done', /event: start/.test(text) && (text.match(/event: account/g) || []).length === 3 && /event: done/.test(text), text.slice(0, 200));
  const doneRaw = (text.split('event: done\ndata: ')[1] || '').split('\n\n')[0];
  let done = null;
  try { done = JSON.parse(doneRaw); } catch (e) { done = null; }
  check('done 事件带聚合数据', !!done && done.aggregate.okAccounts === 3, doneRaw.slice(0, 200));

  const rows = done && done.accounts ? done.accounts : [];
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));
  check('sk-good-1 额度 75% / 70%，套餐 GOAT', byLabel['主号'] && Math.round(byLabel['主号'].usage.fiveHour.percentLeft) === 75 && Math.round(byLabel['主号'].usage.weekly.percentLeft) === 70 && byLabel['主号'].usage.monthly.planLabel === 'GOAT', JSON.stringify(byLabel['主号'] && byLabel['主号'].usage).slice(0, 240));
  check('sk-good-1 月度余额 $48', byLabel['主号'] && byLabel['主号'].usage.monthly.remaining === 48, byLabel['主号'] && String(byLabel['主号'].usage.monthly.remaining));
  check('月度池子由 已花+剩余 反推（$28 + $42 = $70）', byLabel['主号'] && byLabel['主号'].usage.monthly.poolCredits === 70 && byLabel['主号'].usage.monthly.poolSource === 'summary', byLabel['主号'] && JSON.stringify(byLabel['主号'].usage.monthly).slice(0, 200));
  check('月度已用比例 40%（官方口径）', byLabel['主号'] && Math.abs(byLabel['主号'].usage.monthly.usedPercent - 40) < 0.01, byLabel['主号'] && String(byLabel['主号'].usage.monthly.usedPercent));
  check('额度正常时 limited=true 不会误判窗口限流', byLabel['主号'] && byLabel['主号'].health.state === 'healthy', byLabel['主号'] && JSON.stringify(byLabel['主号'].health));
  check('低额度账户健康为 warning/critical', byLabel['Command Code 2'] && ['warning', 'critical'].includes(byLabel['Command Code 2'].health.state), byLabel['Command Code 2'] && byLabel['Command Code 2'].health.state);
  check('限流账户 health=critical 且标签为窗口限流', byLabel['限流号'] && byLabel['限流号'].health.state === 'critical' && byLabel['限流号'].health.label === '窗口限流', byLabel['限流号'] && JSON.stringify(byLabel['限流号'].health));

  const cache = await json('/api/cc/monitor/cache');
  check('刷新后缓存有快照', cache.body.cached === true && cache.body.accounts.every((a) => a.kind === 'ok' || a.kind === 'error'), JSON.stringify(cache.body).slice(0, 160));

  const one = await json('/api/cc/monitor/account?index=0');
  check('单账户刷新返回 ok', one.status === 200 && one.body.ok && one.body.row.kind === 'ok', JSON.stringify(one.body).slice(0, 160));

  const bad = await post('/api/cc/accounts', { apiKey: 'sk-bad', label: '坏 Key' });
  check('添加无效 Key 成功入池（错误留给刷新）', bad.status === 200 && bad.body.ok, JSON.stringify(bad.body));
  const oneBad = await json('/api/cc/monitor/account?index=3');
  check('无效 Key 返回 401 错误行', oneBad.body.row.kind === 'error' && oneBad.body.row.statusCode === 401, JSON.stringify(oneBad.body).slice(0, 200));

  const rename = await patch('/api/cc/accounts', { index: 1, label: '二号' });
  check('重命名账户', rename.status === 200 && rename.body.account.label === '二号', JSON.stringify(rename.body));

  const disabled = await patch('/api/cc/accounts', { index: 3, enabled: false });
  check('停用账户', disabled.status === 200 && disabled.body.account.enabled === false, JSON.stringify(disabled.body));
  const oneDisabled = await json('/api/cc/monitor/account?index=3');
  check('停用账户不发请求', oneDisabled.body.row.kind === 'disabled', JSON.stringify(oneDisabled.body).slice(0, 160));

  const removed = await del('/api/cc/accounts', { index: 3 });
  check('删除账户', removed.status === 200 && removed.body.account.remaining === 3, JSON.stringify(removed.body));

  const finalList = await json('/api/cc/accounts');
  check('删除后剩 3 条', finalList.body.accounts.length === 3, JSON.stringify(finalList.body).slice(0, 200));

  // 原有 OpenCode 接口仍然可用
  const oc = await json('/api/monitor/cache');
  check('OpenCode 缓存接口未受影响', oc.status === 200 && oc.body.ok === true, JSON.stringify(oc.body).slice(0, 160));

  const page = await fetch(BASE + '/');
  const html = await page.text();
  check('首页包含 Command Code 区块', html.includes('Command Code 额度') && html.includes('ccAccountCards') && html.includes('provTabs'), String(html.length));

  const appjs = await (await fetch(BASE + '/app.js')).text();
  check('app.js 包含 CC 逻辑', appjs.includes('loadCcUsage') && appjs.includes('/api/cc/monitor/stream') && appjs.includes('setModalProvider'));

  console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('SMOKE ERROR', e); process.exit(1); });
