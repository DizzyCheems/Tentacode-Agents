// The same UI request, given twice to the worker crew of the live app: once with DeepSeek V4.1
// flash coders, once with Gemini 4 Hydrogen (low) coders. Each arm works in its own copy of the
// interface code. The lead is Opus both times; the crew is set to give every change to the coders.
//   node uibench.js [port]
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const BASE = `http://127.0.0.1:${process.argv[2] || '4517'}/api`;
const ONLY = process.argv[3] || null;
const TASK = fs.readFileSync(path.join(__dirname, 'task-ui.txt'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, body) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`${BASE}${p}`, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return await res.json();
    } catch (err) {
      if (i >= 20) throw err;
      await sleep(4000);
    }
  }
}
const ARMS = [
  { name: 'deepseek', set: async () => api('/keys/coder', { coder: 'deepseek' }) },
  {
    name: 'gemini',
    set: async () => {
      await api('/keys/agy/settings', { model: 'gemini-4-hydrogen-low', effort: 'low' });
      return api('/keys/coder', { coder: 'agy' });
    },
  },
].filter((a) => !ONLY || a.name === ONLY);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function arm(a) {
  const cwd = path.join(__dirname, 'ui', a.name);
  const now = await a.set();
  const crewNow = (await api('/crew')).crews.find((c) => c.id === 'deepseek');
  a.coders = crewNow.workers;
  log(`[${a.name}] coders: ${crewNow.workers.size} x ${crewNow.workers.chain.map((w) => `${w.label} ${w.model}${w.effort ? ` (${w.effort})` : ''}${w.usable ? '' : ' NOT READY'}`).join(' > ')}; coder setting ${now.coder}`);
  const run = await api('/runs', { cwd: cwd.split(path.sep).join('/'), model: 'opus', permissionMode: 'auto', title: `UI polish: ${a.name} coders`, crew: 'deepseek' });
  if (!run.id) throw new Error(`${a.name}: ${run.error}`);
  a.runId = run.id;
  a.started = Date.now();
  await sleep(1500);
  await api(`/runs/${run.id}/messages`, { text: TASK });
  let since = 0;
  const lead = [];
  a.permissions = [];
  for (let i = 0; i < 800; i++) {
    await sleep(3000);
    const d = await api(`/runs/${run.id}/events?since=${since}`);
    let done = false;
    for (const e of d.events || []) {
      since = Math.max(since, e.seq);
      if (e.type === 'permission:request') {
        // A test conversation in a scratch copy: answer its own prompts so it can finish.
        a.permissions.push(e.payload.toolName);
        log(`[${a.name}] permission asked and allowed: ${e.payload.toolName}`);
        await api(`/runs/${run.id}/permissions/${e.payload.requestId}`, { behavior: 'allow', input: e.payload.input });
      }
      if (e.type === 'message' && e.payload?.event?.type === 'assistant' && !e.payload.event.parent_tool_use_id) {
        for (const b of e.payload.event.message?.content || []) {
          if (b.type !== 'tool_use') continue;
          const label = b.name === 'Agent' ? `Agent(${b.input.subagent_type}: ${String(b.input.prompt || '').slice(0, 40)})` : `${b.name.replace('mcp__loop__', 'loop.')}${b.input?.id ? `[${b.input.id}]` : ''}`;
          lead.push({ at: Math.round((Date.now() - a.started) / 1000), label });
          log(`[${a.name}] +${Math.round((Date.now() - a.started) / 1000)}s lead: ${label}`);
        }
      }
      if (e.type === 'result' && e.payload.numTurns !== 0) {
        a.result = e.payload;
        done = true;
      }
      if (e.type === 'error') log(`[${a.name}] error: ${e.payload.message}`);
    }
    if (!done && d.run?.status === 'idle' && i > 8) {
      const au = await api(`/runs/${run.id}/audit`);
      if (au.reports?.length) done = true;
    }
    if (done) break;
  }
  a.wallMs = Date.now() - a.started;
  a.lead = lead;
  await sleep(3000); // the audit closes the turn a moment after the result
  a.audit = await api(`/runs/${run.id}/audit`);
  // What it left behind, and whether the interface still builds.
  const git = (...args) => spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], { cwd, encoding: 'utf8' }).stdout || '';
  git('add', '-A');
  a.changed = git('diff', '--cached', '--stat').trim().split('\n');
  const b0 = Date.now();
  const build = spawnSync('npm', ['run', 'build'], { cwd: path.join(cwd, 'web'), encoding: 'utf8', shell: true });
  a.build = { ok: build.status === 0, ms: Date.now() - b0, tail: `${build.stdout || ''}${build.stderr || ''}`.replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').slice(-6) };
  log(`[${a.name}] done in ${Math.round(a.wallMs / 1000)} s; build ${a.build.ok ? 'ok' : 'FAILED'}; ${a.changed[a.changed.length - 1]}`);
  return a;
}

(async () => {
  const before = { keys: await api('/keys'), crew: (await api('/crew')).settings };
  log(`before: coder ${before.keys.coder}, agy ${before.keys.agy.model}/${before.keys.agy.effort}, way ${before.crew.way}, lead effort ${before.crew.leadEffort}`);
  await api('/crew/settings', { way: 'loop' });
  const done = [];
  try {
    for (const a of ARMS) done.push(await arm(a).catch((e) => ({ name: a.name, runId: a.runId, error: String(e.message || e) })));
  } finally {
    // Leave the owner's settings as they were found.
    await api('/crew/settings', { way: before.crew.way });
    await api('/keys/agy/settings', { model: before.keys.agy.model, effort: before.keys.agy.effort });
    await api('/keys/coder', { coder: before.keys.coder });
    const after = await api('/keys');
    log(`restored: coder ${after.coder}, agy ${after.agy.model}/${after.agy.effort}, way ${(await api('/crew')).settings.way}`);
  }
  const out = path.join(__dirname, `ui-result-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(done, null, 1));
  log('saved', out);
})();
