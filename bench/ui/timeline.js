// Where a recorded run's time went: every message of the lead's transcript, with the gap before it.
// node timeline.js <run cwd>
const fs = require('fs');
const os = require('os');
const path = require('path');
const cwd = path.resolve(process.argv[2]);
const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
const dir = path.join(os.homedir(), '.claude', 'projects', slug);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
const file = path.join(dir, files[0].f);
console.log('transcript:', file, `(${files.length} in the folder)`);
const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
let prev = null;
let t0 = null;
const sum = {};
const add = (k, s) => (sum[k] = (sum[k] || 0) + s);
const seen = new Set();
for (const r of rows) {
  if (!r.timestamp || !r.message) continue;
  const t = Date.parse(r.timestamp);
  if (t0 == null) t0 = t;
  const gap = prev == null ? 0 : (t - prev) / 1000;
  const c = Array.isArray(r.message.content) ? r.message.content : [{ type: 'text', text: String(r.message.content || '') }];
  for (const b of c) {
    let what = null;
    let bucket = null;
    if (r.type === 'assistant' && b.type === 'tool_use') {
      what = `LEAD calls ${b.name.replace(/^mcp__/, '')} ${JSON.stringify(b.input).length} chars${b.input?.id ? ` [${b.input.id}]` : ''}`;
      bucket = 'lead thinking and writing';
    } else if (r.type === 'assistant' && b.type === 'text' && b.text.trim()) {
      what = `LEAD says ${b.text.length} chars`;
      bucket = 'lead thinking and writing';
    } else if (r.type === 'assistant' && b.type === 'thinking') {
      what = 'LEAD thinks';
      bucket = 'lead thinking and writing';
    } else if (r.type === 'user' && b.type === 'tool_result') {
      const txt = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('') : String(b.content || '');
      what = `  result ${txt.length} chars: ${txt.split('\n')[0].slice(0, 90)}`;
      bucket = 'tools running';
    } else if (r.type === 'user' && b.type === 'text') {
      what = `USER ${b.text.length} chars`;
    }
    if (!what) continue;
    const key = r.uuid;
    const g = seen.has(key) ? 0 : gap;
    seen.add(key);
    if (bucket) add(bucket, g);
    console.log(`+${((t - t0) / 1000).toFixed(1).padStart(6)}s  (${g.toFixed(1).padStart(5)}s)  ${what}`);
  }
  prev = t;
}
console.log('\nTOTAL', ((prev - t0) / 1000).toFixed(1), 's');
for (const [k, v] of Object.entries(sum)) console.log(' ', k.padEnd(28), v.toFixed(1), 's');
