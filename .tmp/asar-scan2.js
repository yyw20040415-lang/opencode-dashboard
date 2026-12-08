const fs = require('fs');
const asarPath = process.argv[2];
const needles = (process.argv[3] || '').split(',').filter(Boolean);
const patterns = (process.argv[4] || '').split(',').filter(Boolean);

const fd = fs.openSync(asarPath, 'r');
const stat = fs.fstatSync(fd);
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
// Locate JSON header start: first '{' within first 64 bytes.
const probe = Buffer.alloc(64);
fs.readSync(fd, probe, 0, 64, 0);
const jsonStart = probe.indexOf(0x7b);
// brace match
const chunkSize = 1 << 20;
let pos = jsonStart;
let depth = 0;
let inStr = false;
let esc = false;
let jsonEnd = -1;
let carry = Buffer.alloc(0);
while (pos < stat.size) {
  const buf = Buffer.alloc(chunkSize);
  const n = fs.readSync(fd, buf, 0, chunkSize, pos);
  if (!n) break;
  const b = buf.subarray(0, n);
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 0x5c) esc = true;
      else if (c === 0x22) inStr = false;
      continue;
    }
    if (c === 0x22) inStr = true;
    else if (c === 0x7b) depth++;
    else if (c === 0x7d) {
      depth--;
      if (depth === 0) { jsonEnd = pos + i + 1; break; }
    }
  }
  if (jsonEnd >= 0) break;
  pos += n;
}
const headerLen = jsonEnd - jsonStart;
const headerBuf = Buffer.alloc(headerLen);
fs.readSync(fd, headerBuf, 0, headerLen, jsonStart);
const header = JSON.parse(headerBuf.toString('utf8'));
console.error('jsonStart', jsonStart, 'headerLen', headerLen, 'base', jsonEnd);

const files = [];
function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walk(child, p);
    else files.push({ path: p, size: child.size || 0, offset: Number(child.offset || 0) });
  }
}
walk(header, '');
console.error('total files', files.length);

const hits = files.filter(f => needles.some(n => f.path.toLowerCase().includes(n.toLowerCase())));
console.error('hits', hits.length);
for (const h of hits) console.log('FILE', h.path, h.size);

if (patterns.length) {
  const re = new RegExp(patterns.join('|'), 'gi');
  for (const f of hits) {
    if (!f.size) continue;
    const buf = Buffer.alloc(f.size);
    fs.readSync(fd, buf, 0, f.size, jsonEnd + f.offset);
    const text = buf.toString('utf8');
    let m, shown = 0;
    re.lastIndex = 0;
    while ((m = re.exec(text)) && shown < 8) {
      console.log('MATCH', f.path, '@', m.index, '::', text.slice(Math.max(0, m.index - 180), m.index + 220).replace(/\s+/g, ' '));
      shown++;
    }
  }
}
fs.closeSync(fd);
