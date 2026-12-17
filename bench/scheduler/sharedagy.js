// Three modules that share one check (the whole test suite), written by real Hydrogen (low) coders:
// one depends on the two others. Do they all pass without anybody being stopped?
//   node sharedagy.js <loop-mcp.js>
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'sharedagy-work');
fs.rmSync(dir, { recursive: true, force: true });
const proj = path.join(dir, 'proj');
fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
fs.mkdirSync(path.join(proj, 'test'), { recursive: true });
fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"demo","type":"commonjs","scripts":{"test":"node --test"}}\n');
const data = path.join(__dirname, 'agent-data-agy');
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ agy: { model: 'gemini-4-hydrogen-low', effort: 'low' } }));
process.env.TENTACODE_DATA_DIR = data;
process.env.TENTACODE_LOOP_FILE = path.join(dir, 'loop.json');
process.env.TENTACODE_RUN_CWD = proj;
process.env.TENTACODE_POOL_CHAIN = 'agy';
process.env.TENTACODE_POOL_SIZE = '5';
(async () => {
  const L = require(process.argv[2]);
  fs.writeFileSync(`${process.env.TENTACODE_LOOP_FILE}.request.txt`, 'A tiny money library: parse amounts, format them, and total a list of them.');
  const t0 = Date.now();
  let r = await L.dispatch({
    check: 'npm test',
    modules: [
      { id: 'm1', title: 'parse amounts', owns: ['src/parse.js', 'test/parse.test.js'], task: 'src/parse.js (CommonJS) exports parseAmount(text): the number of cents in a text such as "12.50", "1,234.5", "$7" or "-3.2" (commas and a leading $ are ignored; at most two decimals; anything else throws an Error). Tests in test/parse.test.js with node:test.' },
      { id: 'm2', title: 'format amounts', owns: ['src/format.js', 'test/format.test.js'], task: 'src/format.js (CommonJS) exports formatCents(cents): text with a thousands comma and two decimals, for example 123450 -> "1,234.50", -320 -> "-3.20", 5 -> "0.05". Tests in test/format.test.js with node:test.' },
      { id: 'm3', title: 'total a list', owns: ['src/total.js', 'test/total.test.js'], after: ['m1', 'm2'], task: 'src/total.js (CommonJS) exports total(texts): parses every text of the array with parseAmount from ./parse.js, adds the cents, and returns the sum formatted with formatCents from ./format.js: total(["12.50", "1,234.5", "-3.2"]) is "1,243.80". Tests in test/total.test.js with node:test.' },
    ],
  });
  for (let i = 0; i < 8 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const log = fs.readFileSync(`${process.env.TENTACODE_LOOP_FILE}.pool.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
  const t = log[0].at;
  for (const e of log) if (['claim', 'call', 'shared', 'shared-held', 'end'].includes(e.t)) console.log(`${((e.at - t) / 1000).toFixed(0).padStart(4)}s ${e.t} ${e.step || (e.steps || []).join('+')}${e.t === 'shared' ? ` ${e.pass ? 'PASS' : 'FAIL'}${e.dormant.length ? ` (waiting: ${e.dormant.join('+')})` : ''}` : ''}${e.ms && e.t === 'call' ? ` ${(e.ms / 1000).toFixed(0)}s` : ''} ${e.result || ''} ${String(e.note || '').split(' | ')[0].slice(0, 70)}`);
  console.log(`${secs} s in all. ${r.text.split('\n')[0].slice(0, 170)}`);
  process.exit(0);
})();
