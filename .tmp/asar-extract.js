const fs = require('fs');
const asarPath = process.argv[2];
const outDir = process.argv[3];
const targets = process.argv.slice(4);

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
const map = new Map();
(function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walk(child, p);
    else map.set(p, child);
  }
})(header, '');

fs.mkdirSync(outDir, { recursive: true });
for (const t of targets) {
  const f = map.get(t);
  if (!f) { console.log('MISSING', t); continue; }
  const buf = Buffer.alloc(f.size);
  fs.readSync(fd, buf, 0, f.size, jsonEnd + Number(f.offset || 0));
  const out = require('path').join(outDir, t.replace(/[\\/]/g, '__'));
  fs.writeFileSync(out, buf);
  console.log('WROTE', out, f.size);
}
fs.closeSync(fd);
