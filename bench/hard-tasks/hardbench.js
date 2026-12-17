// One hard task, given to the worker crew in the live app: Opus lead, coders = Gemini 4 Hydrogen (low)
// through the Antigravity program, each working as an agent on a module.
//   node hardbench.js <1|2|3> [port]
// Sets the coder for the run and puts the settings back afterwards. Writes everything it saw to
// <Downloads>/Tentacode-Hydrogen-Tests/results/<task>/.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const N = process.argv[2];
const BASE = `http://127.0.0.1:${process.argv[3] || '4517'}/api`;
const OUT = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests');
const TASKS = { 1: '1-formula-engine', 2: '2-split-scheduler', 3: '3-index-scanner', 5: '5-formula-engine-rerun' };
const name = TASKS[N];
if (!name) throw new Error('task 1, 2 or 3');
const cwd = path.join(OUT, name);
const res = path.join(OUT, 'results', name);
fs.mkdirSync(res, { recursive: true });
const TASK = fs.readFileSync(path.join(__dirname, `task-${N}.txt`), 'utf8').trim();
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
  log(`before: coder ${before.keys.coder}, agy ${before.keys.agy.model}/${before.keys.agy.effort}, coding ${before.crew.coding}, lead effort ${before.crew.leadEffort}`);
  const a = { task: name, permissions: [], lead: [], dispatches: [], says: [] };
  try {
    await api('/crew/settings', { coding: 'agents' });
    await api('/keys/agy/settings', { model: 'gemini-4-hydrogen-low', effort: 'low' });
    await api('/keys/coder', { coder: 'agy' });
    const c = (await api('/crew')).crews.find((x) => x.id === 'deepseek');
    a.coders = c.workers;
    log(`coders: ${c.workers.size} x ${c.workers.chain.map((w) => `${w.model}${w.usable ? '' : ' NOT READY'}`).join(' > ')}, working as ${c.coding}`);
    const run = await api('/runs', { cwd: cwd.split(path.sep).join('/'), model: 'opus', permissionMode: 'auto', title: `Hard test ${N}: ${name}`, crew: 'deepseek' });
    if (!run.id) throw new Error(run.error);
    a.runId = run.id;
    a.started = Date.now();
    await sleep(1500);
    await api(`/runs/${run.id}/messages`, { text: TASK });
    let since = 0;
    let done = false;
    for (let i = 0; i < 1000 && !done; i++) {
      await sleep(3000);
      const d = await api(`/runs/${run.id}/events?since=${since}`);
      for (const e of d.events || []) {
        since = Math.max(since, e.seq);
        if (e.type === 'permission:request') {
          a.permissions.push(e.payload.toolName);
          await api(`/runs/${run.id}/permissions/${e.payload.requestId}`, { behavior: 'allow', input: e.payload.input });
        }
        if (e.type === 'message' && e.payload?.event?.type === 'assistant' && !e.payload.event.parent_tool_use_id) {
          for (const b of e.payload.event.message?.content || []) {
            const at = Math.round((Date.now() - a.started) / 1000);
            if (b.type === 'text' && b.text.trim()) a.says.push({ at, text: b.text });
            if (b.type !== 'tool_use') continue;
            const short = b.name.replace('mcp__loop__', 'loop.');
            const label = b.name === 'Agent' ? `Agent(${b.input.subagent_type})` : `${short}${b.name.endsWith('dispatch') ? `[${(b.input.modules || []).map((m) => m.id).join(',')}]` : b.input?.file_path ? ` ${path.basename(b.input.file_path)}` : b.input?.focus ? ` focus=${b.input.focus}` : ''}`;
            a.lead.push({ at, label });
            log(`+${at}s ${label}`);
            if (b.name.endsWith('dispatch')) a.dispatches.push({ at, input: b.input });
          }
        }
        if (e.type === 'result' && e.payload.numTurns !== 0) {
          a.result = e.payload;
          done = true;
        }
        if (e.type === 'error') {
          a.errors = [...(a.errors || []), e.payload.message];
          log(`error: ${e.payload.message}`);
        }
      }
      if (!done && d.run?.status === 'idle' && i > 8) {
        const au = await api(`/runs/${run.id}/audit`);
        if (au.reports?.length) done = true;
      }
    }
    a.finished = done;
    a.wallMs = Date.now() - a.started;
    await sleep(3000);
    a.audit = await api(`/runs/${run.id}/audit`);
    // The Scheduler's own log of the coders (who took what, each turn's time and tokens, each check).
    try {
      const runs = path.join(process.env.APPDATA, 'Tentacode', 'cache', 'runs');
      const f = fs.readdirSync(runs).find((x) => x.endsWith('.loop.json.pool.jsonl') && x.includes(run.id.slice(0, 8)));
      if (f) {
        fs.copyFileSync(path.join(runs, f), path.join(res, 'coders-log.jsonl'));
        const plan = f.replace('.pool.jsonl', '');
        if (fs.existsSync(path.join(runs, plan))) fs.copyFileSync(path.join(runs, plan), path.join(res, 'scheduler-state.json'));
      } else log('no coders log found for this run');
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
    log(`restored: coder ${now.coder}, agy ${now.agy.model}/${now.agy.effort}, coding ${(await api('/crew')).settings.coding}`);
  }
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '';
  git('add', '-A');
  a.changed = git('diff', '--cached', '--stat').trim().split('\n');
  fs.writeFileSync(path.join(res, 'changes.diff'), git('diff', '--cached'));
  fs.writeFileSync(path.join(res, 'task.txt'), `${TASK}\n`);
  fs.writeFileSync(path.join(res, 'lead-final-answer.md'), a.says.length ? a.says[a.says.length - 1].text : '(no answer)');
  fs.writeFileSync(path.join(res, 'run.json'), JSON.stringify(a, null, 1));
  log(`done in ${Math.round((a.wallMs || 0) / 1000)} s; finished ${a.finished}; ${a.changed[a.changed.length - 1]}`);
  log(`cost: ${JSON.stringify(a.result ? { usd: a.result.costUsd ?? a.result.total_cost_usd, turns: a.result.numTurns } : null)}`);
})();
