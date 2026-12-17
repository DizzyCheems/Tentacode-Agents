// The same UI request as uibench.js, two more ways, in the live app:
//   agents  the worker crew with DeepSeek coders working as agents on a module each (Opus lead)
//   solo    one Opus agent, no crew
// Each works in its own fresh copy.   node uibench2.js [port] [arm]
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
  { name: 'agents', crew: 'deepseek', set: async () => (await api('/crew/settings', { coding: 'agents' }), api('/keys/coder', { coder: 'deepseek' })) },
  { name: 'solo', crew: null, set: async () => null },
  // Gemini 4 Hydrogen (low) through the Antigravity program, as agents on a module each.
  { name: 'hydrogen', crew: 'deepseek', set: async () => (await api('/crew/settings', { coding: 'agents' }), await api('/keys/agy/settings', { model: 'gemini-4-hydrogen-low', effort: 'low' }), api('/keys/coder', { coder: 'agy' })) },
]
  // "hydrogen2" and so on: the same arm again, in a folder of its own.
  .flatMap((a) => (a.name === 'hydrogen' && ONLY && /^hydrogen\d+$/.test(ONLY) ? [{ ...a, name: ONLY }] : [a]))
  .filter((a) => (ONLY ? a.name === ONLY : a.name !== 'hydrogen'));
const log =(...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function arm(a) {
  const cwd = path.join(__dirname, 'ui', a.name);
  await a.set();
  if (a.crew) {
    const c = (await api('/crew')).crews.find((x) => x.id === a.crew);
    a.coders = c.workers;
    log(`[${a.name}] coders: ${c.workers.size} x ${c.workers.chain.map((w) => `${w.model}${w.usable ? '' : ' NOT READY'}`).join(' > ')}, working as ${c.coding}`);
  }
  const body = { cwd: cwd.split(path.sep).join('/'), model: 'opus', permissionMode: 'auto', title: `UI polish: ${a.name}` };
  if (a.crew) body.crew = a.crew;
  const run = await api('/runs', body);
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
        a.permissions.push(e.payload.toolName);
        await api(`/runs/${run.id}/permissions/${e.payload.requestId}`, { behavior: 'allow', input: e.payload.input });
      }
      if (e.type === 'message' && e.payload?.event?.type === 'assistant' && !e.payload.event.parent_tool_use_id) {
        for (const b of e.payload.event.message?.content || []) {
          if (b.type !== 'tool_use') continue;
          const label = b.name === 'Agent' ? `Agent(${b.input.subagent_type})` : `${b.name.replace('mcp__loop__', 'loop.')}${b.name.endsWith('dispatch') ? `[${(b.input.modules || []).map((m) => m.id).join(',')}]` : ''}`;
          lead.push({ at: Math.round((Date.now() - a.started) / 1000), label });
          if (a.crew || lead.length % 10 === 1) log(`[${a.name}] +${Math.round((Date.now() - a.started) / 1000)}s ${label}`);
          if (b.name.endsWith('dispatch')) a.dispatch = b.input;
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
  await sleep(3000);
  a.audit = await api(`/runs/${run.id}/audit`);
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout || '';
  git('add', '-A');
  a.changed = git('diff', '--cached', '--stat').trim().split('\n');
  const build = spawnSync('npm run build', { cwd: path.join(cwd, 'web'), encoding: 'utf8', shell: true });
  a.build = { ok: build.status === 0, tail: `${build.stdout || ''}${build.stderr || ''}`.replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').slice(-6) };
  log(`[${a.name}] done in ${Math.round(a.wallMs / 1000)} s; build ${a.build.ok ? 'ok' : 'FAILED'}; ${a.changed[a.changed.length - 1]}`);
  return a;
}

(async () => {
  const before = { keys: await api('/keys'), crew: (await api('/crew')).settings };
  log(`before: coder ${before.keys.coder}, coding ${before.crew.coding}, way ${before.crew.way}, lead effort ${before.crew.leadEffort}`);
  const done = [];
  try {
    for (const a of ARMS) done.push(await arm(a).catch((e) => ({ name: a.name, runId: a.runId, error: String(e.message || e) })));
  } finally {
    await api('/keys/agy/settings', { model: before.keys.agy.model, effort: before.keys.agy.effort });
    await api('/keys/coder', { coder: before.keys.coder });
    await api('/crew/settings', { coding: before.crew.coding });
    log(`restored: coder ${(await api('/keys')).coder}, coding ${(await api('/crew')).settings.coding}`);
  }
  const out = path.join(__dirname, `ui2-result-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(done, null, 1));
  log('saved', out);
})();
