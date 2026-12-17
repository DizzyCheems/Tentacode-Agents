// Modules that share one check (the case of hard test 4), with stand-in coders and no real model.
//   node sharedtest.js <server/src> <scenario: fix | stuck | own>
// fix:   four parts share the check; one writes its file wrong, the three others say "not mine".
//        Expected: nobody is stopped, the one fixes its file, everybody passes; the check runs 3 times.
// stuck: the same, but the one never fixes it. Expected: all four go to the lead after two rounds.
// own:   every part has its own check and the project's check is given too: it runs once at the end.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const SRC = path.resolve(process.argv[2]);
const SCENARIO = process.argv[3] || 'fix';
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `\n      ${String(extra).slice(0, 700).replace(/\n/g, '\n      ')}` : ''}`);
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `shared-${t}-`));
const FILES = { m1: 'x.js', m2: 'y.js', m3: 'z.js', m4: 'w.js' };
const requests = {};

function fakeModel() {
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
      requests[id] = (requests[id] || 0) + 1;
      const file = FILES[id];
      const tools = j.messages.filter((m) => m.role === 'tool');
      const last = tools.length ? String(tools[tools.length - 1].content) : '';
      const call = (name, args) => ({ id: `${name}${tools.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const write = (v) => [call('write_file', { path: file, content: `module.exports = { v: ${v}, id: '${id}' };\n` }), call('run_check', {})];
      setTimeout(() => {
        if (!tools.length) return reply({ tool_calls: write(id === 'm4' ? 9 : 1) }); // m4 gets it wrong
        if (/^PASS\b/.test(last)) return reply({ tool_calls: [call('done', { report: `wrote ${file}` })] });
        if (/LIMIT:/.test(last)) return reply({ tool_calls: [call('done', { report: 'held' })] });
        // The check failed. m4 fixes its file (unless it never does); the others change nothing.
        if (id === 'm4' && SCENARIO !== 'stuck') return reply({ tool_calls: write(1) });
        return reply({ tool_calls: [call('run_check', {})] });
      }, id === 'm4' ? 500 : 120);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  const server = await fakeModel();
  const proj = tmp('proj');
  const data = tmp('data');
  fs.writeFileSync(path.join(data, 'workers.json'), JSON.stringify({ fake: { label: 'Stand-in', url: `http://127.0.0.1:${server.address().port}/v1`, model: 'fake' } }));
  process.env.TENTACODE_DATA_DIR = data;
  process.env.TENTACODE_LOOP_FILE = path.join(data, 'loop.json');
  process.env.TENTACODE_RUN_CWD = proj;
  process.env.TENTACODE_POOL_CHAIN = 'fake';
  process.env.TENTACODE_POOL_SIZE = '5';
  fs.writeFileSync(path.join(data, 'loop.json.request.txt'), 'Four small modules.');
  // The project's check: every file there must export v = 1. Each run leaves a line in runs.txt.
  fs.writeFileSync(path.join(proj, 'checkall.js'), "const fs=require('fs');fs.appendFileSync('runs.txt','all\\n');for(const f of ['x','y','z','w']){let m;try{m=require('./'+f+'.js')}catch(e){console.error('MISSING '+f+'.js');process.exit(1)}if(m.v!==1){console.error('WRONG v in '+f+'.js: '+m.v);process.exit(1)}}");
  fs.writeFileSync(path.join(proj, 'checkone.js'), "const fs=require('fs');const f=process.argv[2];fs.appendFileSync('runs.txt','one '+f+'\\n');if(!fs.existsSync(f+'.js')){console.error('MISSING '+f);process.exit(1)}");
  const L = require(path.join(SRC, 'loop-mcp.js'));
  const task = (f) => `File ${f} exporting v = 1 and id, CommonJS, nothing else in it at all.`;
  const own = SCENARIO === 'own';
  const modules = Object.entries(FILES).map(([id, f]) => ({ id, title: f, owns: [f], task: task(f), ...(id === 'm4' ? { after: ['m1', 'm3'] } : {}), ...(own ? { check: `node checkone.js ${f[0]}` } : {}) }));
  const t0 = Date.now();
  let r = await L.dispatch({ check: 'node checkall.js', modules });
  for (let i = 0; i < 6 && /POOL WORKING|PARTS READY/.test(r.text); i++) r = await L.nextBatch();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const runs = fs.existsSync(path.join(proj, 'runs.txt')) ? fs.readFileSync(path.join(proj, 'runs.txt'), 'utf8').trim().split('\n') : [];
  const log = fs.readFileSync(path.join(data, 'loop.json.pool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ends = log.filter((e) => e.t === 'end').map((e) => `${e.step} ${e.result} (${e.attempts})`).sort().join(', ');
  console.log(`scenario "${SCENARIO}": ${secs} s; the check command ran ${runs.length} time(s) [${runs.join(' | ')}]; requests to the coders: ${JSON.stringify(requests)}; ended: ${ends}`);
  console.log(`shared rounds: ${log.filter((e) => e.t === 'shared').map((e) => `${e.pass ? 'pass' : 'fail'} with ${e.steps.join('+')}${e.dormant.length ? ` (waiting: ${e.dormant.join('+')})` : ''}`).join('; ') || 'none'}`);
  if (SCENARIO === 'fix') {
    ok('all four parts pass and the result is verified, with nobody stopped', /all 4 step\(s\) pass/.test(r.text) && /VERIFIED/.test(r.text) && !log.some((e) => e.t === 'end' && e.result !== 'pass'), r.text.split('\n')[0]);
    ok('the shared check ran three times in all: once failing, once passing, once for the final verification', runs.length === 3, `${runs.length} runs`);
    ok('the three coders whose files were right were asked once about the failure, not again', ['m1', 'm2', 'm3'].every((id) => requests[id] === 3), JSON.stringify(requests));
    ok('the file that was wrong is right now', /v: 1/.test(fs.readFileSync(path.join(proj, 'w.js'), 'utf8')));
  } else if (SCENARIO === 'stuck') {
    const held = (r.text.match(/^HELD\s+m\d/gm) || []).length;
    ok('when nobody changes anything, all four go to the lead after the second round', held === 4 && runs.length === 1, `${held} held; ${runs.length} run(s) of the check\n${r.text.split('\n').filter((l) => /^HELD/.test(l)).map((l) => l.slice(0, 230)).join('\n')}`);
    ok('the lead is told why, and shown the failing output', /shares with 3 other part/.test(r.text) && /WRONG v in w\.js/.test(r.text));
  } else {
    ok('every part passed its own check, and the project\'s check ran once at the end and failed on the wrong file', /not every check passes/.test(r.text) && /the project's own check, all parts together/.test(r.text) && /WRONG v in w\.js/.test(r.text) && runs.filter((x) => x === 'all').length === 1, `${r.text.split('\n').slice(0, 2).join(' / ').slice(0, 300)}`);
  }
  server.close();
  process.exit(0);
})();
