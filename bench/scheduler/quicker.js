// The four time-savers of 2026-12-16 (evening), with no real model:
//   1. a command-line coder that changes nothing is told to look at its own side, then the lead is told (2 turns, not 6);
//   2. a held module comes with the last output of its check;
//   3. the same finished work asked for twice is verified once and sent once;
//   4. a second round sends the lead only the files that changed since.
//   node quicker.js <server/src>
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const SRC = path.resolve(process.argv[2]);
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `\n      ${String(extra).slice(0, 500).replace(/\n/g, '\n      ')}` : ''}`);
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `quicker-${t}-`));

async function part1() {
  // A stand-in for the Antigravity program: each turn it answers what the script says and may edit a file.
  const W = require(path.join(SRC, 'worker-mcp.js'));
  const root = tmp('cli');
  fs.writeFileSync(path.join(root, 'mine.js'), 'module.exports = 1;\n');
  let script = [];
  const prompts = [];
  W.workers = () => ({ fakecli: { cli: 'fake', agent: true, label: 'Stand-in CLI', model: 'fake' } });
  W.notUsable = () => null;
  W.openCli = () => ({
    async turn(text) {
      prompts.push(text);
      const act = script.shift() || { say: 'nothing more' };
      if (act.edit) fs.writeFileSync(path.join(root, 'mine.js'), `module.exports = ${act.edit};\n`);
      return { text: act.say, tokens: 10, promptTokens: 100 };
    },
    close() {},
  });
  const A = require(path.join(SRC, 'deep-agent.js'));
  const step = { id: 'm1', title: 'mine', files: ['mine.js'], spec: 'Make mine.js export 2.', check: 'x', agent: true };
  const run = (checks) => {
    let n = 0;
    return A.workModule({ step, chain: ['fakecli'], root, request: 'r', steps: [step], check: async () => ({ text: checks[Math.min(n++, checks.length - 1)] }), log: () => {} });
  };
  // a) edits once (wrong), then twice says "not my file" without a change
  script = [{ edit: 3, say: 'set it to 3' }, { say: 'the failure is in other.js, not my file' }, { say: 'still other.js, not mine' }, { say: 'x' }, { say: 'x' }];
  prompts.length = 0;
  let r = await run(['FAIL  step m1, attempt 1 (exit 1)\nAssertionError in other.js']);
  ok('a coder that changes nothing twice goes to the lead after 3 turns, not 6', r.result === 'error' && prompts.length === 3 && /changed nothing in two turns/.test(r.note) && /still other\.js/.test(r.note), `${r.result} after ${prompts.length} turns: ${r.note}`);
  ok('after the first turn without a change it is told to look at its own side of the call', /look at your own side/.test(prompts[2] || '') && !/look at your own side/.test(prompts[1] || ''));
  // b) the pointed prompt works: it fixes its own file and passes
  script = [{ edit: 3, say: 'set it to 3' }, { say: 'not my file' }, { edit: 2, say: 'my call was wrong, fixed' }];
  prompts.length = 0;
  r = await run(['FAIL  step m1, attempt 1 (exit 1)', 'FAIL  step m1, attempt 2 (exit 1)', 'PASS  step m1, attempt 3 (exit 0, 0.1s)']);
  ok('a coder that then fixes its own file passes as before', r.result === 'pass' && prompts.length === 3, `${r.result} after ${prompts.length} turns`);
  // c) a coder that keeps editing is not stopped early
  script = [{ edit: 3, say: 'a' }, { edit: 4, say: 'b' }, { edit: 5, say: 'c' }, { edit: 2, say: 'd' }];
  prompts.length = 0;
  r = await run(['FAIL 1', 'FAIL 2', 'FAIL 3', 'PASS  step m1, attempt 4 (exit 0, 0.1s)']);
  ok('a coder that keeps changing its file keeps its turns', r.result === 'pass' && prompts.length === 4, `${r.result} after ${prompts.length} turns`);
}

function fakeModel(behave) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const j = JSON.parse(body);
      const first = j.messages.find((m) => m.role === 'user').content;
      const reply = (message) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', ...message }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
      };
      if (!/MODULE (\S+):/.test(first)) return reply({});
      const id = /MODULE (\S+):/.exec(first)[1];
      const file = /Your files \(only these may be changed or created\): (.+)/.exec(first)[1].split(',')[0].trim();
      const tools = j.messages.filter((m) => m.role === 'tool');
      const last = tools.length ? String(tools[tools.length - 1].content) : '';
      const write = (v) => [
        { id: `w${tools.length}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: file, content: `module.exports = { v: ${v}, id: '${id}' };\n` }) } },
        { id: `c${tools.length}`, type: 'function', function: { name: 'run_check', arguments: '{}' } },
      ];
      if (/^PASS\b/.test(last)) return reply({ tool_calls: [{ id: 'd', type: 'function', function: { name: 'done', arguments: JSON.stringify({ report: `wrote ${file}` }) } }] });
      reply({ tool_calls: write(behave(id, first, tools.length)) });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function part2() {
  // The Scheduler itself, with stand-in chat coders. m3 never gets it right in the first dispatch.
  let fixM3 = false;
  let variant = 1;
  const server = await fakeModel((id, first) => (id === 'm3' && !fixM3 ? 9 : variant));
  const proj = tmp('proj');
  const data = tmp('data');
  fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ fake: { label: 'Stand-in', url: `http://127.0.0.1:${server.address().port}/v1`, model: 'fake' } }));
  process.env.TENTACODE_DATA_DIR = data;
  process.env.TENTACODE_LOOP_FILE = path.join(data, 'loop.json');
  process.env.TENTACODE_RUN_CWD = proj;
  process.env.TENTACODE_POOL_CHAIN = 'fake';
  process.env.TENTACODE_POOL_SIZE = '3';
  fs.writeFileSync(path.join(data, 'loop.json.request.txt'), 'Three small modules.');
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];
  const L = require(path.join(SRC, 'loop-mcp.js'));
  const chk = (f) => `node -e "if(require('./${f}').v!==1){console.error('EXPECTED v 1 in ${f}');process.exit(1)}"`;
  const mods = (ids) => ids.map((id, i) => ({ id, title: id, owns: [`${'xyz'[Number(id[1]) - 1]}.js`], task: `File ${'xyz'[Number(id[1]) - 1]}.js exporting v = 1 and id, CommonJS, nothing else in it. ${i >= 0 ? '' : ''}`, check: chk(`${'xyz'[Number(id[1]) - 1]}.js`) }));
  let r = await L.dispatch({ modules: mods(['m1', 'm2', 'm3']) });
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  ok('a module held at the failure limit comes with the last output of its check', /HELD\s+m3/.test(r.text) && /the last output of its check/.test(r.text) && /EXPECTED v 1 in z\.js/.test(r.text), r.text.split('\n').filter((l) => /HELD|\|/.test(l)).join('\n'));
  // The lead dispatches m3 again; this time the stand-in gets it right.
  fixM3 = true;
  const calls = () => fs.readFileSync(path.join(data, 'loop.json'), 'utf8');
  const [a, b] = await Promise.all([L.dispatch({ modules: mods(['m3']) }).then(async (x) => { let y = x; for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(y.text); i++) y = await L.nextBatch(); return y; }), new Promise((res) => setTimeout(res, 1500)).then(() => L.nextBatch())]);
  const verifies = JSON.parse(calls()).attempts.filter((t) => t.by === 'verify').length;
  const full = [a, b].filter((x) => /WHAT THE CODERS CHANGED/.test(x.text));
  const short = [a, b].filter((x) => /nothing has changed since/.test(x.text));
  ok('asked twice at the same time: verified once (3 check runs, not 6), the code sent once', verifies === 3 && full.length === 1 && short.length === 1, `verify runs ${verifies}; full answers ${full.length} (${full.map((x) => x.text.length).join(',')} chars); short answers ${short.length} (${short.map((x) => x.text.length).join(',')} chars)`);
  const later = await L.nextBatch();
  ok('asked again a moment later: one line, no check run again', /nothing has changed since/.test(later.text) && later.text.length < 500 && JSON.parse(calls()).attempts.filter((t) => t.by === 'verify').length === 3, `${later.text.length} chars`);
  // A second round whose result is exactly what the lead already saw: nothing is sent again.
  const again = await L.dispatch({ modules: mods(['m1']) });
  let end = again;
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(end.text); i++) end = await L.nextBatch();
  const sentOf = (x) => (x.text.match(/^=== (\S+) \(module/gm) || []).map((s) => s.split(' ')[1]);
  ok('a second round that leaves a file as the lead last saw it does not send it again', /VERIFIED/.test(end.text) && /Not repeated/.test(end.text) && !sentOf(end).includes('x.js'), `sent: ${sentOf(end).join(', ') || 'none'}; ${end.text.split(/\r?\n/).find((l) => /Not repeated/.test(l)) || ''}`);
  ok('the diff tool still shows it', L.diffPack().text.includes('=== x.js (module'));
  // A round that really changes the file: it is sent.
  variant = '1, extra: true';
  let third = await L.dispatch({ modules: mods(['m1']) });
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(third.text); i++) third = await L.nextBatch();
  ok('a round that changes the file sends it', /VERIFIED/.test(third.text) && sentOf(third).includes('x.js') && /extra: true/.test(third.text), `sent: ${sentOf(third).join(', ') || 'none'}`);
  server.close();
}

(async () => {
  await part1();
  await part2();
  process.exit(0);
})();
