// How quickly can a small Claude model write a progress reply? One-shot process against a process kept open.
//   node haikuprobe.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haikuprobe-'));
const mcp = path.join(dir, 'mcp.json');
fs.writeFileSync(mcp, '{"mcpServers":{}}');
const SYSTEM = 'You write short progress replies for a project manager from the board you are given. Plain words, at most 90 words, no code. Answer the question asked first.';
const BOARD = [
  'BOARD (as of now, 3m 10s after the request):',
  'Request: add column operations and SUMIF to the formula engine.',
  'Lead: waiting for the coders (dispatched 5 modules 1m 40s ago).',
  'm1 Column refs: PASS (1 check run).',
  'm2 SUMIF and COUNTIF: PASS (2 check runs).',
  'm3 insertColumn/deleteColumn: coder working, turn 2 (last check FAILED: "=SUM(A1:C1) should become =SUM(A1:D1)").',
  'm4 CLI flags: waiting for m3.',
  'm5 README and tests: not started.',
].join('\n');
const ask = (q) => `${BOARD}\n\nThe project manager asks: "${q}"`;
const common = ['--model', 'haiku', '--strict-mcp-config', '--mcp-config', mcp, '--tools', '', '--append-system-prompt', SYSTEM];

function oneShot(q) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('claude', ['-p', '--output-format', 'json', ...common], { cwd: dir, shell: false, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ms: Date.now() - t0, error: String(e.message) }));
    child.on('close', (code) => {
      let j = null;
      try {
        j = JSON.parse(out);
      } catch {
        /* not json */
      }
      resolve({ ms: Date.now() - t0, code, text: j ? j.result : out.slice(0, 200), apiMs: j?.duration_api_ms, cost: j?.total_cost_usd, err: err.slice(0, 200) });
    });
    child.stdin.end(ask(q));
  });
}

function warm() {
  const t0 = Date.now();
  const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...common], { cwd: dir, shell: false, windowsHide: true });
  let buf = '';
  let waiting = null;
  let ready = null;
  const readyP = new Promise((r) => (ready = r));
  child.stderr.on('data', () => {});
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === 'system' && e.subtype === 'init') ready(Date.now() - t0);
      if (!waiting) continue;
      if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && !waiting.first) waiting.first = Date.now() - waiting.t0;
      if (e.type === 'result') {
        const w = waiting;
        waiting = null;
        w.resolve({ ms: Date.now() - w.t0, firstWordMs: w.first, text: e.result, cost: e.total_cost_usd });
      }
    }
  });
  return {
    ready: readyP,
    turn(q) {
      return new Promise((resolve) => {
        waiting = { t0: Date.now(), resolve, first: null };
        child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: ask(q) }] } })}\n`);
      });
    },
    close: () => child.kill(),
  };
}

(async () => {
  for (const q of ['How is it going?', 'What is blocking us?']) {
    const r = await oneShot(q);
    console.log(`one-shot: ${r.ms} ms (model ${r.apiMs} ms, $${r.cost}) ${r.error || r.err || ''}\n   ${String(r.text).replace(/\n/g, ' ').slice(0, 260)}`);
  }
  const w = warm();
  const first = await w.turn('How is it going?');
  console.log(`kept open, first question (includes starting the process): ${first.ms} ms, first word after ${first.firstWordMs} ms`);
  for (const q of ['What is blocking us?', 'When will the column feature be done?', 'Is SUMIF finished?']) {
    const r = await w.turn(q);
    console.log(`kept open: ${r.ms} ms, first word after ${r.firstWordMs} ms, $${r.cost}\n   ${String(r.text).replace(/\n/g, ' ').slice(0, 260)}`);
  }
  w.close();
  process.exit(0);
})();
