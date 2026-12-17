// The two stylesheet modules the lead really dispatched in the DeepSeek agents run (2026-12-16),
// given again to DeepSeek agent coders in a fresh copy of the same baseline: how many requests,
// how long, how many tokens. Run once with TENTACODE_FAST_READ=0 (as it was) and once without
// (reading by the index). No Claude involved.
//   node readtest.js <loop-mcp.js> <project copy> [coder: deepseek|agy]
const fs = require('fs');
const os = require('os');
const path = require('path');
const proj = path.resolve(process.argv[3]);
const CODER = process.argv[4] || 'deepseek';
const tag = path.basename(proj);
const work = path.join(__dirname, 'read-work', tag);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
if (CODER === 'agy') {
  const data = path.join(__dirname, 'agent-data-agy');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ agy: { model: 'gemini-4-hydrogen-low', effort: 'low' } }));
  process.env.TENTACODE_DATA_DIR = data;
} else process.env.TENTACODE_DATA_DIR = path.join(os.homedir(), '.tentacode');
process.env.TENTACODE_LOOP_FILE = path.join(work, 'loop.json');
process.env.TENTACODE_RUN_CWD = proj;
process.env.TENTACODE_POOL_CHAIN = CODER;
process.env.TENTACODE_POOL_SIZE = '5';
const real = require(path.join(__dirname, '..', 'bench', 'ui2-result-1797392341257.json')).find((x) => x.name === 'agents').dispatch;
const only = (process.env.MODULES || 'm2,m6').split(',');
(async () => {
  const L = require(process.argv[2]);
  fs.writeFileSync(`${process.env.TENTACODE_LOOP_FILE}.request.txt`, fs.readFileSync(path.join(__dirname, '..', 'bench', 'task-ui.txt'), 'utf8'));
  const t0 = Date.now();
  let r = await L.dispatch({ check: real.check, modules: real.modules.filter((m) => only.includes(m.id)).map((m) => ({ ...m, after: [] })) });
  for (let i = 0; i < 14 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  const secs = (Date.now() - t0) / 1000;
  const log = fs.readFileSync(`${process.env.TENTACODE_LOOP_FILE}.pool.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
  const out = { tag, fast: process.env.TENTACODE_FAST_READ !== '0', coder: CODER, secs: Math.round(secs), verified: /VERIFIED/.test(r.text), head: r.text.split('\n')[0].slice(0, 160), modules: {} };
  let total = { req: 0, in: 0, cached: 0, out: 0 };
  for (const id of only) {
    const calls = log.filter((e) => e.t === 'call' && e.step === id);
    const end = log.filter((e) => e.t === 'end' && e.step === id).pop();
    const claim = log.find((e) => e.t === 'claim' && e.step === id);
    const sum = (k) => calls.reduce((n, e) => n + (e[k] || 0), 0);
    const tools = {};
    for (const c of calls) for (const t of c.tools || []) tools[t] = (tools[t] || 0) + 1;
    out.modules[id] = { requests: calls.length, modelSecs: Math.round(sum('ms') / 1000), wallSecs: end && claim ? Math.round((end.at - claim.at) / 1000) : null, in: sum('in'), cached: sum('cached'), out: sum('out'), result: end?.result, checks: end?.attempts, tools, firstIn: calls[0]?.in, note: String(end?.note || '').slice(0, 200) };
    total = { req: total.req + calls.length, in: total.in + sum('in'), cached: total.cached + sum('cached'), out: total.out + sum('out') };
  }
  out.total = total;
  // DeepSeek V4.1 flash, standard hours: $0.15 in, $0.003 cached in, $0.60 out, per million.
  out.usd = +(((total.in - total.cached) * 0.15 + total.cached * 0.003 + total.out * 0.6) / 1e6).toFixed(4);
  const down = log.filter((e) => e.t === 'down');
  if (down.length) out.down = down.map((e) => e.why);
  console.log(JSON.stringify(out, null, 1));
  fs.writeFileSync(path.join(__dirname, `read-result-${tag}.json`), JSON.stringify(out, null, 1));
  process.exit(0);
})();
