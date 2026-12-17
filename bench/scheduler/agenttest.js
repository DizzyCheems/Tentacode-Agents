// Two modules handed to real DeepSeek agent coders through dispatch: do they read, edit in place,
// run the check and finish? Uses the DeepSeek key of the live data folder (read only), no Claude.
//   node agenttest.js <loop-mcp.js>
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = path.join(__dirname, 'agent-work');
fs.rmSync(dir, { recursive: true, force: true });
const proj = path.join(dir, 'proj');
fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
fs.mkdirSync(path.join(proj, 'test'), { recursive: true });
fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"demo","type":"commonjs"}\n');
fs.writeFileSync(path.join(proj, 'src/math.js'), "// Small helpers.\r\nfunction add(a, b) {\r\n  return a + b;\r\n}\r\n\r\nmodule.exports = { add };\r\n");
fs.writeFileSync(path.join(proj, 'src/other.js'), "module.exports = { untouched: true };\n");
fs.writeFileSync(
  path.join(proj, 'test/all.test.js'),
  "const test = require('node:test');\nconst assert = require('node:assert');\ntest('math', () => {\n  const m = require('../src/math.js');\n  assert.strictEqual(m.add(2, 3), 5);\n  assert.strictEqual(m.mul(4, 5), 20);\n});\ntest('format', () => {\n  const { showProduct } = require('../src/format.js');\n  assert.strictEqual(showProduct(4, 5), '4 x 5 = 20');\n});\n",
);
// CODER=agy: Gemini 4 Hydrogen (low) through the Antigravity program, which needs no key of ours.
const AGY = process.env.CODER === 'agy';
if (AGY) {
  const data = path.join(__dirname, 'agent-data-agy');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ agy: { model: 'gemini-4-hydrogen-low', effort: 'low' } }));
  process.env.TENTACODE_DATA_DIR = data;
} else process.env.TENTACODE_DATA_DIR = path.join(os.homedir(), '.tentacode');
process.env.TENTACODE_LOOP_FILE = path.join(dir, 'loop.json');
process.env.TENTACODE_RUN_CWD = proj;
process.env.TENTACODE_POOL_CHAIN = AGY ? 'agy' : 'deepseek';
process.env.TENTACODE_POOL_SIZE = '5';
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
(async () => {
  const L = require(process.argv[2]);
  fs.writeFileSync(`${process.env.TENTACODE_LOOP_FILE}.request.txt`, 'Add multiplication to the math helpers and a formatter that shows a product as "4 x 5 = 20".');
  const before = fs.readFileSync(path.join(proj, 'src/other.js'), 'utf8');
  const t0 = Date.now();
  const bad = await L.dispatch({ check: 'node --test', modules: [{ id: 'm1', owns: ['src/math.js'], task: 'x'.repeat(50) }, { id: 'm2', owns: ['src/math.js'], task: 'y'.repeat(50) }] });
  ok('a file in two modules is refused', bad.isError && /two modules/.test(bad.text), bad.text.split('\n')[1]?.slice(0, 90));
  let r = await L.dispatch({
    check: 'node --test',
    modules: [
      { id: 'm1', title: 'mul in the math helpers', owns: ['src/math.js'], task: 'Add and export mul(a, b), the product of two numbers, beside the existing add. Keep add and the file as they are otherwise.' },
      { id: 'm2', title: 'product formatter', owns: ['src/format.js'], after: ['m1'], reads: ['src/math.js'], task: 'New file src/format.js (CommonJS) exporting showProduct(a, b): the string "<a> x <b> = <product>", for example "4 x 5 = 20". Use mul from ./math.js (module m1 adds it; it is exported by name).' },
    ],
  });
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  ok('both modules pass and the answer is verified, with a diff', /all 2 step\(s\) pass/.test(r.text) && /VERIFIED/.test(r.text) && /WHAT THE CODERS CHANGED/.test(r.text), `${secs} s`);
  const math = fs.readFileSync(path.join(proj, 'src/math.js'), 'utf8');
  ok('math.js was edited in place: the comment and add are still there, line endings kept', /\/\/ Small helpers\.\r\n/.test(math) && /function add/.test(math) && /mul/.test(math) && !/[^\r]\n/.test(math), JSON.stringify(math.slice(0, 40)));
  ok('the file no module owned is untouched', fs.readFileSync(path.join(proj, 'src/other.js'), 'utf8') === before);
  const log = fs.readFileSync(`${process.env.TENTACODE_LOOP_FILE}.pool.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
  for (const id of ['m1', 'm2']) {
    const calls = log.filter((e) => e.t === 'call' && e.step === id);
    const end = log.find((e) => e.t === 'end' && e.step === id);
    console.log(`   ${id}: ${calls.length} request(s), ${(calls.reduce((n, e) => n + e.ms, 0) / 1000).toFixed(1)} s, in ${calls.reduce((n, e) => n + e.in, 0)} out ${calls.reduce((n, e) => n + e.out, 0)} | tools: ${calls.map((e) => (e.tools || []).join('+') || 'text').join(' > ')} | ${end?.result} after ${end?.attempts} check(s)`);
  }
  const down = log.filter((e) => e.t === 'down');
  if (down.length) console.log('   down:', down.map((e) => e.why).join(' | '));
  console.log('--- the answer the lead gets (first lines)');
  console.log(r.text.split('\n').slice(0, 26).join('\n'));
  process.exit(0);
})();
