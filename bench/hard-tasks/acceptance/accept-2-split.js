// Acceptance check for task 2 (split server/src/loop-mcp.js into modules, behaviour unchanged).
// The crew never saw this file. It drives the ORIGINAL Scheduler and the crew's version through the
// same tool calls, as the real MCP server over stdio, and compares every answer.
//   node accept-2-split.js <folder with the crew's work> <folder with the original>
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const CAND = path.resolve(process.argv[2]);
const ORIG = path.resolve(process.argv[3]);
const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 600) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${String(detail).slice(0, 600).replace(/\n/g, '\n      ')}` : ''}`);
};

function session(root, env) {
  const child = spawn(process.execPath, [path.join(root, 'server', 'src', 'loop-mcp.js')], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let err = '';
  let next = 1;
  const waiting = new Map();
  child.stderr.on('data', (d) => (err += d));
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const w = waiting.get(msg.id);
      if (w) {
        waiting.delete(msg.id);
        w(msg);
      }
    }
  });
  const rpc = (method, params, timeoutMs = 30000) =>
    new Promise((resolve) => {
      const id = next++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ timeout: true });
      }, timeoutMs);
      waiting.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    rpc,
    async call(name, args = {}, timeoutMs) {
      const m = await rpc('tools/call', { name, arguments: args }, timeoutMs);
      if (m.timeout) return 'NO ANSWER (timeout)';
      if (m.error) return `RPC ERROR ${m.error.code}: ${m.error.message}`;
      return `${m.result.isError ? '[isError] ' : ''}${(m.result.content || []).map((c) => c.text).join('\n')}`;
    },
    stderr: () => err,
    close: () => child.kill(),
  };
}

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `accept2-${tag}-`));
/** Times, dates and this run's own folders are not behaviour. */
function norm(text, dirs) {
  let t = String(text);
  for (const d of dirs) for (const v of [d, d.replace(/\\/g, '/'), d.replace(/\\/g, '\\\\'), d.toLowerCase(), d.replace(/\\/g, '/').toLowerCase()]) t = t.split(v).join('<DIR>');
  return t
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<TIME>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s|seconds?|sec)\b/g, '<DUR>')
    .replace(/accept2-[a-z]+-[A-Za-z0-9]+/g, '<TMP>')
    .replace(/\r\n/g, '\n');
}

// ---------------------------------------------------------------- scenario A: the board, no coder pool
async function scenarioA(root) {
  const proj = tmp('a');
  const data = tmp('ad');
  const s = session(root, { TENTACODE_DATA_DIR: data, TENTACODE_LOOP_FILE: path.join(data, 'loop.json'), TENTACODE_RUN_CWD: proj, TENTACODE_POOL_CHAIN: '', TENTACODE_POOL_SIZE: '3' });
  fs.writeFileSync(path.join(data, 'loop.json.request.txt'), 'Make a.js that adds and b.js that doubles.');
  const out = [];
  const rec = async (label, p) => out.push(`### ${label}\n${norm(await p, [proj, data])}`);
  const init = await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'accept', version: '1' } });
  out.push(`### initialize\n${JSON.stringify(init.result)}`);
  const tools = await s.rpc('tools/list', {});
  const toolsJson = JSON.stringify(tools.result);
  const checkA = `node -e "const m=require('./a.js');if(m.add(2,3)!==5)process.exit(1)"`;
  const checkB = `node -e "const m=require('./b.js');if(m.twice(4)!==8)process.exit(1)"`;
  await rec('brief planner (empty board)', s.call('brief', { role: 'planner' }));
  await rec('plan_status (empty)', s.call('plan_status'));
  await rec('submit_plan: no steps', s.call('submit_plan', { goal: 'x', steps: [] }));
  await rec('submit_plan: a file in two steps, a missing id', s.call('submit_plan', { goal: 'x', steps: [{ id: 's1', files: ['a.js'], spec: 'Export add(a, b), the sum of two numbers. CommonJS.', check: checkA }, { id: 's2', files: ['a.js'], spec: 'The same file again, which is not allowed in one plan.', check: checkA }, { files: ['c.js'], spec: 'A step without an id, long enough to count as a spec.' }] }));
  await rec('submit_plan: good', s.call('submit_plan', { goal: 'Make a.js that adds and b.js that doubles.', steps: [{ id: 's1', title: 'add', files: ['a.js'], spec: 'Export add(a, b), the sum of two numbers. CommonJS, nothing else in the file.', check: checkA }, { id: 's2', title: 'twice', files: ['b.js'], spec: 'Export twice(n): n added to itself with add from ./a.js. CommonJS.', check: checkB, after: ['s1'] }] }));
  await rec('plan_status', s.call('plan_status'));
  await rec('get_step s1', s.call('get_step', { step: 's1' }));
  await rec('get_step nope', s.call('get_step', { step: 'nope' }));
  await rec('next_batch', s.call('next_batch'));
  await rec('claim_step none', s.call('claim_step', { previous: 'none' }));
  await rec('run_check s1 (no file yet)', s.call('run_check', { step: 's1', by: 'coder' }));
  fs.writeFileSync(path.join(proj, 'a.js'), 'module.exports = { add: (a, b) => a + b };\n');
  await rec('run_check s1 (file right)', s.call('run_check', { step: 's1', by: 'coder' }));
  await rec('next_batch after s1', s.call('next_batch'));
  await rec('claim_step s1', s.call('claim_step', { previous: 's1' }));
  fs.writeFileSync(path.join(proj, 'b.js'), "const { add } = require('./a.js');\nmodule.exports = { twice: (n) => add(n, 1) };\n");
  await rec('run_check s2 (wrong)', s.call('run_check', { step: 's2', by: 'coder' }));
  await rec('run_check s2 (wrong again, nothing changed)', s.call('run_check', { step: 's2', by: 'coder' }));
  fs.writeFileSync(path.join(proj, 'b.js'), "const { add } = require('./a.js');\nmodule.exports = { twice: (n) => add(n, n) };\n");
  await rec('run_check s2 (right)', s.call('run_check', { step: 's2', by: 'tester' }));
  await rec('run_check unknown step', s.call('run_check', { step: 'zz', by: 'coder' }));
  await rec('plan_status after work', s.call('plan_status'));
  await rec('verify_all', s.call('verify_all'));
  await rec('diff', s.call('diff'));
  await rec('report one defect', s.call('report', { defects: [{ file: 'a.js:1', step: 's1', what: 'add joins strings instead of adding numbers', input: 'add("1", 2) gives "12", should be 3' }] }));
  await rec('brief reviewer', s.call('brief', { role: 'reviewer' }));
  await rec('brief planner (with the defect)', s.call('brief', { role: 'planner' }));
  await rec('brief coder', s.call('brief', { role: 'coder' }));
  await rec('add_step: re-plan s1', s.call('add_step', { id: 's1', title: 'add numbers only', files: ['a.js'], spec: 'Export add(a, b): the sum as a number, also when the arguments are numeric strings. CommonJS.', check: `node -e "const m=require('./a.js');if(m.add('1',2)!==3)process.exit(1)"` }));
  await rec('plan_status after re-plan', s.call('plan_status'));
  await rec('run_check s1 after re-plan (fails)', s.call('run_check', { step: 's1', by: 'coder' }));
  await rec('report clean', s.call('report', { defects: [] }));
  await rec('dispatch: a file in two modules', s.call('dispatch', { check: checkA, modules: [{ id: 'm1', owns: ['a.js'], task: 'x'.repeat(60) }, { id: 'm2', owns: ['a.js'], task: 'y'.repeat(60) }] }));
  await rec('unknown tool', s.call('no_such_tool'));
  const bad = await s.rpc('no/such/method', {});
  out.push(`### unknown method\n${JSON.stringify(bad.error || bad)}`);
  await rec('map of the little project', s.call('map', {}));
  s.close();
  return { text: out.join('\n\n'), toolsJson, stderr: s.stderr() };
}

// ---------------------------------------------------------------- scenario B: dispatch to a coder pool
// The coders are a stand-in model (an OpenAI-compatible server, here): it writes each module's file,
// gets module m3 wrong the first time and fixes it when the check fails.
function fakeModel() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const j = JSON.parse(body);
      const first = j.messages.find((m) => m.role === 'user').content;
      if (!/MODULE (\S+):/.test(first)) {
        // Not a coder's request (the Scheduler also asks a chat model to describe files for the map).
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } }));
      }
      const id = /MODULE (\S+):/.exec(first)[1];
      const file = /Your files \(only these may be changed or created\): (.+)/.exec(first)[1].split(',')[0].trim();
      const toolMsgs = j.messages.filter((m) => m.role === 'tool');
      const last = toolMsgs.length ? String(toolMsgs[toolMsgs.length - 1].content) : '';
      const write = (v) => [
        { id: `w${toolMsgs.length}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: file, content: `module.exports = { v: ${v}, id: '${id}' };\n` }) } },
        { id: `c${toolMsgs.length}`, type: 'function', function: { name: 'run_check', arguments: '{}' } },
      ];
      let calls;
      if (!toolMsgs.length) calls = write(id === 'm3' ? 2 : 1);
      else if (/^PASS\b/.test(last)) calls = [{ id: 'd', type: 'function', function: { name: 'done', arguments: JSON.stringify({ report: `wrote ${file}; the check passes` }) } }];
      else calls = write(1);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: calls }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 500, completion_tokens: 40 } }));
      }, 150);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function scenarioB(root) {
  const server = await fakeModel();
  const proj = tmp('b');
  const data = tmp('bd');
  fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ fake: { label: 'Stand-in', url: `http://127.0.0.1:${server.address().port}/v1`, model: 'fake' } }));
  fs.writeFileSync(path.join(data, 'loop.json.request.txt'), 'Three small modules, each exporting v = 1 and its id.');
  const s = session(root, { TENTACODE_DATA_DIR: data, TENTACODE_LOOP_FILE: path.join(data, 'loop.json'), TENTACODE_RUN_CWD: proj, TENTACODE_POOL_CHAIN: 'fake', TENTACODE_POOL_SIZE: '3' });
  await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'accept', version: '1' } });
  const chk = (f) => `node -e "if(require('./${f}').v!==1)process.exit(1)"`;
  let r = await s.call('dispatch', { check: `node -e "for(const f of ['x','y','z'])if(require('./'+f+'.js').v!==1)process.exit(1)"`, modules: [{ id: 'm1', title: 'x', owns: ['x.js'], task: 'File x.js exporting v = 1 and id, CommonJS, nothing else in it.', check: chk('x.js') }, { id: 'm2', title: 'y', owns: ['y.js'], after: ['m1'], task: 'File y.js exporting v = 1 and id, CommonJS, nothing else in it.', check: chk('y.js') }, { id: 'm3', title: 'z', owns: ['z.js'], task: 'File z.js exporting v = 1 and id, CommonJS, nothing else in it.', check: chk('z.js') }] }, 150000);
  for (let i = 0; i < 6 && /POOL WORKING/.test(r); i++) r = await s.call('next_batch', {}, 150000);
  const out = [`### dispatch, to the end\n${norm(r, [proj, data])}`];
  out.push(`### plan_status\n${norm(await s.call('plan_status'), [proj, data])}`);
  out.push(`### verify_all\n${norm(await s.call('verify_all'), [proj, data])}`);
  out.push(`### diff\n${norm(await s.call('diff'), [proj, data])}`);
  const files = ['x.js', 'y.js', 'z.js'].map((f) => `${f}: ${fs.existsSync(path.join(proj, f)) ? fs.readFileSync(path.join(proj, f), 'utf8').trim() : 'MISSING'}`);
  out.push(`### files\n${files.join('\n')}`);
  let pool = [];
  try {
    pool = fs.readFileSync(path.join(data, 'loop.json.pool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  } catch {
    /* no pool log */
  }
  const ends = pool.filter((e) => e.t === 'end').map((e) => `${e.step} ${e.result} after ${e.attempts} check(s)`).sort();
  out.push(`### how each module ended\n${ends.join('\n')}`);
  s.close();
  server.close();
  return { text: out.join('\n\n'), stderr: s.stderr() };
}

function firstDifference(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) {
      let head = '';
      for (let k = i; k >= 0; k--) if (/^### /.test(x[k] || '')) { head = x[k]; break; }
      return `${head} (line ${i + 1})\n  original: ${(x[i] ?? '(nothing)').slice(0, 220)}\n  crew's:   ${(y[i] ?? '(nothing)').slice(0, 220)}`;
    }
  }
  return '';
}
const sections = (t) => Object.fromEntries(t.split(/\n\n(?=### )/).map((s) => [s.split('\n')[0], s]));

(async () => {
  const src = path.join(CAND, 'server', 'src');
  // 1. The shape that was asked for.
  const loopDir = path.join(src, 'loop');
  const parts = fs.existsSync(loopDir) ? fs.readdirSync(loopDir).filter((f) => f.endsWith('.js')) : [];
  ok('new modules exist in server/src/loop/ (at least 4)', parts.length >= 4, parts.join(', ') || 'the folder is missing or empty');
  const sizes = [['loop-mcp.js', path.join(src, 'loop-mcp.js')], ...parts.map((f) => [`loop/${f}`, path.join(loopDir, f)])].map(([n, p]) => [n, fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').length : 0]);
  ok('no file of the split is longer than 450 lines', sizes.every(([, n]) => n > 0 && n <= 450), sizes.map(([n, c]) => `${n} ${c}`).join(', '));
  const total = sizes.reduce((n, [, c]) => n + c, 0);
  ok('the code was moved, not dropped or doubled (total within 1,150 to 1,750 lines; the original is 1,337)', total >= 1150 && total <= 1750, `${total} lines in all`);
  const bad = [];
  for (const [n] of sizes) {
    const r = spawnSync(process.execPath, ['--check', path.join(src, n)], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${n}: ${String(r.stderr).split('\n').slice(0, 3).join(' ')}`);
  }
  ok('every file of the split is valid JavaScript', !bad.length, bad.join('\n'));
  // 2. Used as a library, as the tests and the server use it.
  const keysOf = (root) => spawnSync(process.execPath, ['-e', `const m=require(${JSON.stringify(path.join(root, 'server', 'src', 'loop-mcp.js'))});console.log(JSON.stringify(Object.keys(m).sort().map(k=>k+':'+typeof m[k])));setTimeout(()=>process.exit(0),300)`], { encoding: 'utf8', timeout: 20000 });
  const ko = keysOf(ORIG);
  const kc = keysOf(CAND);
  ok('require("loop-mcp.js") gives the same exports, and does not start the server', kc.status === 0 && kc.stdout.trim() === ko.stdout.trim(), kc.status !== 0 ? String(kc.stderr).slice(0, 400) : kc.stdout.trim() === ko.stdout.trim() ? '' : `original ${ko.stdout.trim()}\ncrew's   ${kc.stdout.trim()}`);
  const others = spawnSync('git', ['status', '--short'], { cwd: CAND, encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/server\/src\/loop(-mcp\.js|\/)/.test(l));
  ok('nothing outside loop-mcp.js and server/src/loop/ was changed', !others.length, others.join(' | '));
  // 3. Behaviour: the same calls, the same answers.
  const [oa, ca] = [await scenarioA(ORIG), await scenarioA(CAND)];
  fs.writeFileSync(path.join(__dirname, 'accept-2-original-A.txt'), oa.text);
  fs.writeFileSync(path.join(__dirname, 'accept-2-crew-A.txt'), ca.text);
  ok('the tool list (names, descriptions, schemas) is identical', oa.toolsJson === ca.toolsJson, oa.toolsJson === ca.toolsJson ? '' : `lengths ${oa.toolsJson.length} vs ${ca.toolsJson.length}`);
  const so = sections(oa.text);
  const sc = sections(ca.text);
  let same = 0;
  const differ = [];
  for (const k of Object.keys(so)) (so[k] === sc[k] ? same++ : differ.push(k.replace('### ', '')));
  ok(`board scenario: all ${Object.keys(so).length} answers identical to the original`, !differ.length, differ.length ? `${same} identical, ${differ.length} differ: ${differ.join('; ')}\nfirst difference: ${firstDifference(oa.text, ca.text)}${ca.stderr ? `\nstderr: ${ca.stderr.slice(0, 300)}` : ''}` : '');
  const [ob, cb] = [await scenarioB(ORIG), await scenarioB(CAND)];
  fs.writeFileSync(path.join(__dirname, 'accept-2-original-B.txt'), ob.text);
  fs.writeFileSync(path.join(__dirname, 'accept-2-crew-B.txt'), cb.text);
  const bo = sections(ob.text);
  const bc = sections(cb.text);
  const bdiff = Object.keys(bo).filter((k) => bo[k] !== bc[k]).map((k) => k.replace('### ', ''));
  ok('pool scenario: three modules dispatched to stand-in coders end the same way (one fails once, then passes; verified; same diff)', !bdiff.length, bdiff.length ? `differ: ${bdiff.join('; ')}\nfirst difference: ${firstDifference(ob.text, cb.text)}${cb.stderr ? `\nstderr: ${cb.stderr.slice(0, 300)}` : ''}` : '');
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed} of ${results.length} acceptance checks pass. Board answers identical: ${same} of ${Object.keys(so).length}.`);
  fs.writeFileSync(path.join(__dirname, 'accept-2-result.json'), JSON.stringify({ passed, total: results.length, boardSame: same, boardTotal: Object.keys(so).length, results }, null, 1));
  process.exit(0);
})();
