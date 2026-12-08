const fs = require('fs');
const asarPath = process.argv[2];
const needles = (process.argv[3] || '').split(',').filter(Boolean);
const patterns = (process.argv[4] || '').split(',').filter(Boolean);

const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const header = JSON.parse(headerBuf.toString('utf8'));
const baseOffset = 8 + headerSize;

const out = [];
function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walk(child, p);
    else out.push({ path: p, size: child.size || 0, offset: Number(child.offset || 0) });
  }
}
walk(header, '');
console.error('files:', out.length);

const hits = out.filter(f => needles.some(n => f.path.toLowerCase().includes(n.toLowerCase())));
console.error('matching files:', hits.length);
for (const h of hits) console.log('FILE', h.path, h.size);

if (patterns.length) {
  const re = new RegExp(patterns.join('|'), 'gi');
  for (const f of hits) {
    if (!f.size) continue;
    const buf = Buffer.alloc(f.size);
    fs.readSync(fd, buf, 0, f.size, baseOffset + f.offset);
    const text = buf.toString('utf8');
    let m;
    re.lastIndex = 0;
    let shown = 0;
    while ((m = re.exec(text)) && shown < 6) {
      const start = Math.max(0, m.index - 160);
      const snippet = text.slice(start, m.index + 200).replace(/\s+/g, ' ');
      console.log('MATCH', f.path, '::', snippet);
      shown++;
    }
  }
}
fs.closeSync(fd);
