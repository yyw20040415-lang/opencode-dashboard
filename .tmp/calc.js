const fs = require('fs');
let txt = fs.readFileSync('.tmp/usage.json','utf8').replace(/^\uFEFF/, '');
const u = JSON.parse(txt);
const CAP = { rolling: 12, weekly: 30, monthly: 60 };
const now = Date.now();
let rem = { rolling: 0, weekly: 0, monthly: 0 };
let used = { rolling: 0, weekly: 0, monthly: 0 };
const rows = [];
for (const a of u.accounts) {
  const r = a.usage;
  const o = { i: a.index + 1, label: a.label, key: a.keyHint };
  for (const k of ['rolling','weekly','monthly']) {
    const left = Math.max(0, 100 - r[k].percent) / 100 * CAP[k];
    rem[k] += left;
    used[k] += r[k].percent / 100 * CAP[k];
    o[k] = r[k].percent;
  }
  o.monReset = r.monthly.resetsAt;
  rows.push(o);
}
console.log('accounts:', rows.length);
console.log('pool cap  $', Object.entries(CAP).map(([k,v])=>k+'='+(v*rows.length).toFixed(0)).join('  '));
console.log('remaining $', Object.entries(rem).map(([k,v])=>k+'='+v.toFixed(1)).join('  '));
console.log('spent     $', Object.entries(used).map(([k,v])=>k+'='+v.toFixed(1)).join('  '));
const wr = new Date(u.accounts[0].usage.weekly.resetsAt);
console.log('weekly reset:', wr.toISOString(), 'in', ((wr - now)/3600000).toFixed(2), 'h');
const mr = new Date(u.accounts[0].usage.monthly.resetsAt);
console.log('monthly reset (acct1):', mr.toISOString(), 'in', ((mr - now)/86400000).toFixed(1), 'd');
console.log(rows.map(r=>`#${r.i} ${r.key} roll=${r.rolling}% wk=${r.weekly}% mo=${r.monthly}% reset=${r.monReset}`).join('\n'));
