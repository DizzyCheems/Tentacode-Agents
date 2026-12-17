// Hard test 4: a feature is engineered by the worker crew (Opus lead, Hydrogen low coders as agents)
// while a project manager writes to the conversation at intervals. Measures how quickly each of
// those messages is answered, by whom, and what it did to the work.
//   node hardbench4.js [port]
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const BASE = `http://127.0.0.1:${process.argv[2] || '4517'}/api`;
const OUT = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests');
const name = process.env.BENCH_NAME || '4-feature-with-pm';
const cwd = path.join(OUT, name);
const res = path.join(OUT, 'results', name);
fs.mkdirSync(res, { recursive: true });
const TASK = fs.readFileSync(path.join(__dirname, 'task-4.txt'), 'utf8').trim();
// What the project manager writes, and when (seconds after the request). Only sent while the crew works.
const PM = [
  { at: 40, text: 'Hi, quick check from my side: how is it going so far?' },
  { at: 130, text: 'Any blockers? How many of the parts are done?' },
  { at: 200, text: 'One more thing for this feature: please also add a MEDIAN function (the middle value of the numbers in its ranges and arguments; the mean of the two middle ones when the count is even; text and empty cells are skipped).', change: true },
  { at: 260, text: 'Is the column insert and delete part finished yet?' },
  { at: 330, text: 'When do you expect to be done with everything?' },
];
// And once more while the lead works on the change that was asked for.
const PM_SECOND_TURN = { after: 35, text: 'And the MEDIAN function, how far along is that?' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function api(p, body) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${BASE}${p}`, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return await r.json();
    } catch (err) {
      if (i >= 20) throw err;
      await sleep(4000);
    }
  }
}

(async () => {
  const before = { keys: await api('/keys'), crew: (await api('/crew')).settings };
  log(`before: coder ${before.keys.coder}, agy ${before.keys.agy.model}/${before.keys.agy.effort}, coding ${before.crew.coding}`);
  const a = { task: name, permissions: [], lead: [], dispatches: [], says: [], pm: [], turns: [] };
  try {
    await api('/crew/settings', { coding: 'agents' });
    await api('/keys/agy/settings', { model: 'gemini-4-hydrogen-low', effort: 'low' });
    await api('/keys/coder', { coder: 'agy' });
    const run = await api('/runs', { cwd: cwd.split(path.sep).join('/'), model: 'opus', permissionMode: 'auto', title: 'Hard test 4: a feature, with a project manager asking', crew: 'deepseek' });
    if (!run.id) throw new Error(run.error);
    a.runId = run.id;
    await sleep(1500);
    a.started = Date.now();
    await api(`/runs/${run.id}/messages`, { text: TASK });
    const rel = () => Math.round((Date.now() - a.started) / 1000);
    let since = 0;
    let results = 0;
    let turnStart = a.started;
    let secondAsked = false;
    let status = 'busy';
    const todo = PM.map((m) => ({ ...m }));
    // A message handed to the lead mid-work (the change of 14:52 UTC) costs no turn of its own.
    const expectTurns = () => 1 + a.pm.filter((m) => m.forLead && !m.leadGotItAt).length + a.pm.filter((m) => m.sentIdle).length;
    for (let i = 0; i < 4000; i++) {
      await sleep(1000);
      // The project manager's next message, when its time has come and the crew is still at work.
      const due = todo[0] && rel() >= todo[0].at ? todo.shift() : null;
      const second = !due && results >= 1 && !secondAsked && status === 'busy' && Date.now() - turnStart > PM_SECOND_TURN.after * 1000 ? PM_SECOND_TURN : null;
      const say = due || second;
      if (say) {
        if (second) secondAsked = true;
        // (The change to the work is sent in any case: if the crew has finished, as an ordinary message.)
        if (status !== 'busy' && !say.change) {
          a.pm.push({ at: rel(), text: say.text, skipped: 'the crew had already finished' });
          log(`PM message not sent (+${rel()}s): the crew had already finished`);
        } else {
          const t0 = Date.now();
          const r = await api(`/runs/${run.id}/messages`, { text: say.text });
          const rec = { at: rel(), text: say.text, sentAt: t0, queued: Boolean(r.queued), id: r.id || null, turn: results + 1, change: Boolean(say.change) };
          if (!r.queued) rec.sentIdle = true;
          a.pm.push(rec);
          log(`+${rel()}s PM: "${say.text.slice(0, 70)}" (${r.queued ? 'the lead is busy' : 'the lead was free: an ordinary turn'})`);
        }
      }
      if (i % 2) continue;
      const d = await api(`/runs/${run.id}/events?since=${since}`);
      status = d.run?.status || status;
      for (const e of d.events || []) {
        since = Math.max(since, e.seq);
        if (e.type === 'permission:request') {
          a.permissions.push(e.payload.toolName);
          await api(`/runs/${run.id}/permissions/${e.payload.requestId}`, { behavior: 'allow', input: e.payload.input });
        }
        if (e.type === 'progress' && e.payload.taken) {
          for (const id of e.payload.taken) {
            const m = a.pm.find((x) => x.id === id);
            if (m) Object.assign(m, { leadGotItAt: rel(), leadGotItAfterMs: Date.now() - m.sentAt, leadGotItInTurn: results + 1 });
            log(`+${rel()}s the lead was handed the message mid-work${m ? `, ${((Date.now() - m.sentAt) / 1000).toFixed(1)} s after it was sent` : ''}`);
          }
          continue;
        }
        if (e.type === 'progress') {
          const m = a.pm.find((x) => x.id === e.payload.id);
          if (m) Object.assign(m, { replyMs: e.payload.ms, firstMs: e.payload.firstMs, instantMs: e.payload.instantMs, seenAfterMs: e.ts - m.sentAt, forLead: e.payload.forLead, model: e.payload.model, facts: e.payload.facts, reply: e.payload.reply, deskCostUsd: e.payload.costUsd });
          log(`+${rel()}s DESK (${(e.payload.ms / 1000).toFixed(1)} s, ${e.payload.forLead ? 'passed to the lead' : 'answered'}): ${String(e.payload.reply).replace(/\s+/g, ' ').slice(0, 150)}`);
        }
        if (e.type === 'turn') turnStart = e.ts || Date.now();
        if (e.type === 'message' && e.payload?.event?.type === 'assistant' && !e.payload.event.parent_tool_use_id && !e.payload.event.progress) {
          for (const b of e.payload.event.message?.content || []) {
            const at = rel();
            if (b.type === 'text' && b.text.trim()) a.says.push({ at, turn: results + 1, text: b.text });
            if (b.type !== 'tool_use') continue;
            const short = b.name.replace('mcp__loop__', 'loop.');
            const label = b.name === 'Agent' ? `Agent(${b.input.subagent_type})` : `${short}${b.name.endsWith('dispatch') ? `[${(b.input.modules || []).map((m) => m.id).join(',')}]` : b.input?.file_path ? ` ${path.basename(b.input.file_path)}` : b.input?.focus ? ` focus=${b.input.focus}` : ''}`;
            a.lead.push({ at, turn: results + 1, label });
            log(`+${at}s ${label}`);
            if (b.name.endsWith('dispatch')) a.dispatches.push({ at, turn: results + 1, input: b.input });
          }
        }
        if (e.type === 'result' && e.payload.numTurns !== 0) {
          results++;
          a.turns.push({ n: results, endedAt: rel(), costUsd: e.payload.costUsd, durationMs: e.payload.durationMs, numTurns: e.payload.numTurns });
          log(`+${rel()}s the lead's turn ${results} ended ($${Number(e.payload.costUsd || 0).toFixed(2)})`);
        }
        if (e.type === 'error') {
          a.errors = [...(a.errors || []), e.payload.message];
          log(`error: ${e.payload.message}`);
        }
      }
      // Over when every turn that was asked for has ended and nothing waits.
      if (results >= expectTurns() && status === 'idle' && !(d.run?.queued || []).length && !todo.some((m) => m.change)) {
        // Messages still due after the end are recorded as not sent.
        for (const m of todo.splice(0)) a.pm.push({ at: m.at, text: m.text, skipped: 'the crew had already finished' });
        await sleep(2500);
        const again = await api(`/runs/${run.id}/events?since=${since}`);
        if (again.run?.status === 'idle' && !(again.events || []).some((e) => e.type === 'turn')) break;
      }
    }
    a.finished = true;
    a.wallMs = Date.now() - a.started;
    await sleep(3000);
    a.audit = await api(`/runs/${run.id}/audit`);
    try {
      const runs = path.join(process.env.APPDATA, 'Tentacode', 'cache', 'runs');
      const f = fs.readdirSync(runs).find((x) => x.endsWith('.loop.json.pool.jsonl') && x.includes(run.id.slice(0, 8)));
      if (f) {
        fs.copyFileSync(path.join(runs, f), path.join(res, 'coders-log.jsonl'));
        const plan = f.replace('.pool.jsonl', '');
        if (fs.existsSync(path.join(runs, plan))) fs.copyFileSync(path.join(runs, plan), path.join(res, 'scheduler-state.json'));
      }
    } catch (err) {
      log(`coders log: ${err.message}`);
    }
  } catch (err) {
    a.error = String(err.message || err);
    log(`FAILED: ${a.error}`);
  } finally {
    await api('/keys/agy/settings', { model: before.keys.agy.model, effort: before.keys.agy.effort });
    await api('/keys/coder', { coder: before.keys.coder });
    await api('/crew/settings', { coding: before.crew.coding });
    const now = await api('/keys');
    log(`restored: coder ${now.coder}, agy ${now.agy.model}/${now.agy.effort}`);
  }
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '';
  git('add', '-A');
  a.changed = git('diff', '--cached', '--stat').trim().split('\n');
  fs.writeFileSync(path.join(res, 'changes.diff'), git('diff', '--cached'));
  fs.writeFileSync(path.join(res, 'task.txt'), `${TASK}\n`);
  fs.writeFileSync(path.join(res, 'lead-final-answer.md'), a.says.map((s) => `--- turn ${s.turn}, +${s.at} s ---\n${s.text}`).join('\n\n') || '(no answer)');
  fs.writeFileSync(path.join(res, 'run.json'), JSON.stringify(a, null, 1));
  log(`done in ${Math.round((a.wallMs || 0) / 1000)} s; turns ${a.turns.length}; Opus $${a.turns.reduce((n, t) => n + (t.costUsd || 0), 0).toFixed(2)}; ${a.changed[a.changed.length - 1]}`);
  log(`PM messages: ${a.pm.map((m) => (m.skipped ? 'not sent' : m.replyMs ? `${(m.replyMs / 1000).toFixed(1)}s${m.forLead ? ' (to the lead)' : ''}` : 'no desk reply')).join(', ')}`);
})();
