// A real Hydrogen (low) coder given a module whose check fails because of a file it does NOT own:
// how many turns until the lead is told, and what the lead is told.
//   node noedit.js <loop-mcp.js>
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'noedit-work');
fs.rmSync(dir, { recursive: true, force: true });
const proj = path.join(dir, 'proj');
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"demo","type":"commonjs"}\n');
// lib.js belongs to nobody in this dispatch, and is wrong: double adds one too many.
fs.writeFileSync(path.join(proj, 'lib.js'), '// Shared helpers.\nexports.double = (n) => n + n + 1;\n');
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
  fs.writeFileSync(`${process.env.TENTACODE_LOOP_FILE}.request.txt`, 'Add quad(n) to app.js: four times n, computed with double from lib.js.');
  const t0 = Date.now();
  let r = await L.dispatch({ modules: [{ id: 'm1', title: 'quad', owns: ['app.js'], reads: ['lib.js'], task: 'New file app.js (CommonJS) exporting quad(n): four times n, computed by calling double from ./lib.js twice (double(double(n))). Do not compute it any other way.', check: `node -e "const q=require('./app.js').quad(2);if(q!==8){console.error('quad(2) is '+q+', expected 8');process.exit(1)}"` }] });
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const log = fs.readFileSync(`${process.env.TENTACODE_LOOP_FILE}.pool.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
  const calls = log.filter((e) => e.t === 'call' && e.step === 'm1');
  const end = log.filter((e) => e.t === 'end').pop();
  console.log(`${secs} s; coder turns: ${calls.length} (${calls.map((c) => `${Math.round(c.ms / 1000)}s`).join(', ')}); ended: ${end?.result} after ${end?.attempts} check run(s)`);
  console.log('lib.js untouched:', fs.readFileSync(path.join(proj, 'lib.js'), 'utf8').includes('n + n + 1'));
  console.log('app.js:', fs.existsSync(path.join(proj, 'app.js')) ? fs.readFileSync(path.join(proj, 'app.js'), 'utf8').trim().replace(/\n/g, ' | ') : 'MISSING');
  console.log('--- what the lead is told');
  console.log(r.text.slice(0, 1800));
  process.exit(0);
})();
