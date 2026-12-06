const fs = require('fs'), os = require('os'), path = require('path');
const f = path.join(os.homedir(), '.config', 'opencode', 'opencode-go-accounts.json');
const data = JSON.parse(fs.readFileSync(f, 'utf8'));
const keys = data.accounts.map(a => a.apiKey);
(async () => {
  for (const k of keys.slice(0, 2)) {
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/usage', { headers: { Authorization: 'Bearer ' + k } });
      const t = await r.text();
      console.log('---', k.slice(-4), r.status);
      console.log(t.slice(0, 1200));
    } catch (e) { console.log('err', e.message); }
  }
})();
