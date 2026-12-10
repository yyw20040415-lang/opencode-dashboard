const fs = require('fs');
const html = fs.readFileSync('public/index.html','utf8');
const js = fs.readFileSync('public/app.js','utf8');
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
const jsIds = new Set([...js.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map(m=>m[1]));
for (const m of js.matchAll(/querySelector\('#([A-Za-z0-9_-]+)/g)) jsIds.add(m[1]);
const missing = [...jsIds].filter(id=>!htmlIds.has(id));
console.log('html ids:', htmlIds.size, 'js ids:', jsIds.size);
console.log('JS 引用但 HTML 缺失:', missing.length ? missing.join(', ') : '无');
// 反向：HTML 里定义但 JS 从未用到（仅提示）
const unused = [...htmlIds].filter(id=>!js.includes(id));
console.log('HTML 定义但 JS 未引用:', unused.join(', ') || '无');
// 检查 app.js 里所有 class 选择器涉及的 cc 类是否在 CSS 中
const css = fs.readFileSync('public/styles.css','utf8');
for (const cls of ['cc-win-money','prov-tabs','prov-tab','win']) {
  console.log('CSS .'+cls+':', css.includes('.'+cls) ? 'OK' : 'MISSING');
}
