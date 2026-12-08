const fs = require('fs');
const path = require('path');
const asarPath = process.argv[2];
const needles = process.argv.slice(3, 4).map(s => s.toLowerCase());
const pathFilter = process.argv[4] ? new RegExp(process.argv[4], 'i') : null;

const fd = fs.openSync(asarPath, 'r');
const stat = fs.fstatSync(fd);
const probe = Buffer.alloc(64);
fs.readSync(fd, probe, 0, 64, 0);
const jsonStart = probe.indexOf(0x7b);
const chunkSize = 1 << 20;
let pos = jsonStart, depth = 0, inStr = false, esc = false, jsonEnd = -1;
while (pos < stat.size) {
  const buf = Buffer.alloc(chunkSize);
  const n = fs.readSync(fd, buf, 0, chunkSize, pos);
  if (!n) break;
  for (let i = 0; i < n; i++) {
    const c = buf[i];
    if (inStr) { if (esc) esc = false; else if (c === 0x5c) esc = true; else if (c === 0x22) inStr = false; continue; }
    if (c === 0x22) inStr = true;
    else if (c === 0x7b) depth++;
    else if (c === 0x7d) { depth--; if (depth === 0) { jsonEnd = pos + i + 1; break; } }
  }
  if (jsonEnd >= 0) break;
  pos += n;
}
const header = JSON.parse(fs.readFileSync(asarPath).subarray(jsonStart, jsonEnd).toString('utf8'));
const files = [];
(function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walk(child, p);
    else files.push({ path: p, size: child.size || 0, offset: Number(child.offset || 0) });
  }
})(header, '');
files.sort((a, b) => a.offset - b.offset);

const textExt = /\.(js|cjs|mjs|ts|json|md|yaml|yml|txt)$/i;
let hitFiles = 0;
for (const f of files) {
  if (!textExt.test(f.path) || f.size > 4 * 1024 * 1024) continue;
  if (pathFilter && !pathFilter.test(f.path)) continue;
  const buf = Buffer.alloc(f.size);
  fs.readSync(fd, buf, 0, f.size, jsonEnd + f.offset);
  const text = buf.toString('utf8');
  const lower = text.toLowerCase();
  let idx = -1;
  const shown = [];
  for (const n of needles) {
    let from = 0, count = 0;
    while ((idx = lower.indexOf(n, from)) !== -1 && count < 3) {
      shown.push(text.slice(Math.max(0, idx - 200), idx + 240).replace(/\s+/g, ' '));
      from = idx + n.length;
      count++;
    }
  }
  if (shown.length) {
    hitFiles++;
    console.log('===== ' + f.path);
    for (const s of shown) console.log('   ...' + s + '...');
  }
}
console.error('files with hits:', hitFiles);
fs.closeSync(fd);
