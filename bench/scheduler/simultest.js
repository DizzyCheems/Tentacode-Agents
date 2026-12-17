// Work handed back while the coders go on, with stand-in coders and no real model.
//   node simultest.js <server/src>
// Three parts: two are quick, one takes 14 seconds. Expected:
//   1. the two quick parts reach the lead while the slow one is still being written;
//   2. a message from the user reaches the lead at once, not when everything has ended;
//   3. a new part that owns the slow part's file is not started until the slow part has ended,
//      and the slow part cannot be handed out again while a coder is writing it;
//   4. at the end everything passes, and the code already seen is not sent again.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const SRC = path.resolve(process.argv[2]);
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `\n      ${String(extra).slice(0, 600).replace(/\n/g, '\n      ')}` : ''}`);
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `simul-${t}-`));
const FILES = { m1: 'x.js', m2: 'y.js', m3: 'z.js', m4: 'y.js' };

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
      const tools = j.messages.filter((m) => m.role === 'tool');
      const last = tools.length ? String(tools[tools.length - 1].content) : '';
      const call = (name, args) => ({ id: `${name}${tools.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const body2 = id === 'm4' ? "module.exports = { v: 1, id: 'm2', also: 'm4' };\n" : `module.exports = { v: 1, id: '${id}' };\n`;
      setTimeout(
        () => {
          if (!tools.length) return reply({ tool_calls: [call('write_file', { path: FILES[id], content: body2 }), call('run_check', {})] });
          if (/^PASS\b/.test(last)) return reply({ tool_calls: [call('done', { report: `wrote ${FILES[id]}` })] });
          return reply({ tool_calls: [call('run_check', {})] });
        },
        id === 'm2' && !tools.length ? 14000 : 150,
      );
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
  fs.writeFileSync(path.join(data, 'loop.json.request.txt'), 'Three small modules.');
  const L = require(path.join(SRC, 'loop-mcp.js'));
  const chk = (f, extra = '') => `node -e "const m=require('./${f}');if(m.v!==1${extra})process.exit(1)"`;
  const mod = (id, extra = {}) => ({ id, title: `${id} ${FILES[id]}`, owns: [FILES[id]], task: `File ${FILES[id]} exporting v = 1 and id, CommonJS, nothing else in it at all.`, check: chk(FILES[id]), ...extra });
  const log = () => fs.readFileSync(path.join(data, 'loop.json.pool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const sent = (r) => (r.text.match(/^=== (\S+) \(module/gm) || []).map((s) => s.split(' ')[1]);

  const t0 = Date.now();
  let r = await L.dispatch({ modules: [mod('m1'), mod('m2'), mod('m3')] });
  const firstAt = (Date.now() - t0) / 1000;
  ok('1. the two quick parts reach the lead while the slow one is still being written', /^PARTS READY/.test(r.text) && sent(r).includes('x.js') && sent(r).includes('z.js') && !sent(r).includes('y.js') && /Still being written: m2/.test(r.text) && firstAt < 14, `after ${firstAt.toFixed(1)} s: ${r.text.split('\n').slice(0, 2).join(' / ')}`);

  fs.appendFileSync(path.join(data, 'loop.json.inbox.jsonl'), `${JSON.stringify({ id: 'q1', text: 'Please also add the field also: "m4" to y.js.', at: Date.now() })}\n`);
  const t1 = Date.now();
  r = await L.nextBatch();
  const taken = fs.existsSync(path.join(data, 'loop.json.inbox.taken')) ? fs.readFileSync(path.join(data, 'loop.json.inbox.taken'), 'utf8').trim() : '';
  ok('2. a message from the user reaches the lead at once, while the slow part is still in work', /A MESSAGE FROM THE USER/.test(r.text) && /also add the field/.test(r.text) && taken === 'q1' && Date.now() - t1 < 3000 && L.native.active.has('m2'), `after ${((Date.now() - t1) / 1000).toFixed(1)} s: ${r.text.split('\n')[0]}`);

  const again = await L.dispatch({ modules: [mod('m2')] });
  ok('3a. the part a coder is still writing cannot be handed out again under it', again.isError && /still writing it/.test(again.text), again.text.split('\n').slice(0, 2).join(' / '));
  r = await L.dispatch({ modules: [mod('m4', { title: 'm4 the extra field in y.js', after: ['m2'], check: chk('y.js', "||m.also!=='m4'") })] });
  for (let i = 0; i < 8 && /^(POOL WORKING|PARTS READY)/.test(r.text); i++) r = await L.nextBatch();
  const ev = log();
  const endM2 = ev.find((e) => e.t === 'end' && e.step === 'm2');
  const claimM4 = ev.find((e) => e.t === 'claim' && e.step === 'm4');
  ok('3b. the new part that owns the same file starts only when the slow part has ended', Boolean(endM2 && claimM4 && claimM4.at >= endM2.at), `m2 ended ${endM2 ? ((endM2.at - t0) / 1000).toFixed(1) : '?'} s, m4 started ${claimM4 ? ((claimM4.at - t0) / 1000).toFixed(1) : '?'} s`);
  ok('4. everything passes and is verified; the code the lead already saw is not sent again', /all 4 step\(s\) pass/.test(r.text) && /VERIFIED/.test(r.text) && !sent(r).includes('x.js') && !sent(r).includes('z.js') && /also: 'm4'/.test(fs.readFileSync(path.join(proj, 'y.js'), 'utf8')), `${((Date.now() - t0) / 1000).toFixed(1)} s in all; sent at the end: ${sent(r).join(', ') || 'none'}; ${r.text.split('\n').find((l) => /Not repeated/.test(l)) || ''}`);
  server.close();
  process.exit(0);
})();
