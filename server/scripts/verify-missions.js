// Drives the mission engine with scripted agents (no CLI, no cost) to check the
// loop logic: plan -> approve -> parallel build -> review -> fail -> fix -> re-review,
// plus attempts running out, a blocked dependant, file-claim serialising and retry.
const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const SRC = process.argv[2] || path.join(__dirname, '..', 'src');
process.env.TENTACODE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tentacode-sim-'));
const { MissionManager } = require(path.join(SRC, 'missions'));

const tick = () => new Promise((r) => setImmediate(r));
class FakeRun {
  constructor(mgr, opts) { Object.assign(this, opts); this.id = `run${++mgr.n}`; this.mgr = mgr; this.status = 'idle'; this.sent = []; this.lastError = null; }
  send(text) { if (this.status === 'stopped') throw new Error('run is not running'); this.sent.push(text); this.status = 'busy'; }
  stop() { if (this.status === 'stopped') return; this.status = 'stopped'; this.mgr.emit(this, 'status', { status: 'stopped' }); }
  // What the real Run does on a result: tell listeners, THEN mark itself idle.
  result(text, isError = false) { this.mgr.emit(this, 'result', { result: text, isError, costUsd: 0.1 }); if (this.status !== 'stopped') this.status = 'idle'; else this.status = 'idle'; }
}
class FakeRuns {
  constructor() { this.n = 0; this.all = new Map(); this.listeners = new Set(); }
  subscribe(fn) { this.listeners.add(fn); }
  emit(run, type, payload) { for (const fn of this.listeners) fn(run, type, payload); }
  create(opts) { const run = new FakeRun(this, opts); this.all.set(run.id, run); return run; }
  get(id) { return this.all.get(id) || null; }
  stop(id) { this.all.get(id)?.stop(); return true; }
  byKind(kind, taskId) { return [...this.all.values()].filter((r) => r.meta.kind === kind && (!taskId || r.meta.taskId === taskId)); }
}
const def = (id, kind) => ({ id, name: id, glyph: '*', kind, description: `${id} description`, model: '', permissionMode: 'auto', prompt: 'p', allowedTools: [], disallowedTools: [], mcpServers: ['none'] });
const defs = [def('own-words', 'interpreter'), def('planner', 'planner'), def('builder', 'builder'), def('laravel-builder', 'builder'), def('verifier', 'verifier'), def('data-auditor', 'custom')];
const agents = {
  list: () => defs,
  get: (id) => defs.find((d) => d.id === id) || null,
  forKind: (kind, preferred) => defs.find((d) => d.id === preferred) || defs.find((d) => d.id === kind) || defs.find((d) => d.kind === kind) || null,
  // The real store puts the crew's shared identity in front of each agent's own instructions.
  promptFor: (agent) => `IDENTITY\n\n${agent.prompt}`,
};
const json = (o) => '```json\n' + JSON.stringify(o) + '\n```';
const verdict = (v, issues = []) => 'Reviewed.\n' + json({ verdict: v, summary: 'checked', issues });

(async () => {
  const runs = new FakeRuns();
  const updates = [];
  const mm = new MissionManager({ runs, agents, onUpdate: (m) => updates.push(m.status) });
  const cwd = process.env.TENTACODE_DATA_DIR;
  const status = (id) => Object.fromEntries(mm.get(id).tasks.map((t) => [t.id, t.status]));

  let m = mm.create({ cwd, goal: 'build things', maxParallel: 2, maxAttempts: 2, restate: false });
  assert.strictEqual(m.status, 'planning');
  const planner = runs.byKind('planner')[0];
  // With more than one builder defined, the planner is told who they are.
  assert.ok(planner.sent[0].includes('Builders available') && planner.sent[0].includes('laravel-builder: laravel-builder description'));
  assert.ok(!planner.sent[0].includes('data-auditor'), 'only builders are offered for tasks');
  // A first reply with no JSON is asked for again, not fatal.
  planner.result('Here is my plan in prose.');
  assert.strictEqual(mm.get(m.id).status, 'planning');
  assert.ok(planner.sent[1].includes('could not be used'));
  const PLAN = json({ summary: 's', tasks: [
    { id: 'a', title: 'A', spec: 'a', verify: 'va', files: ['a.js'], dependsOn: [], agent: 'laravel-builder' },
    { id: 'b', title: 'B', spec: 'b', verify: 'vb', files: ['b.js'], dependsOn: [], agent: 'data-auditor' },
    { id: 'c', title: 'C shares a file with A', spec: 'c', verify: 'vc', files: ['a.js'], dependsOn: [] },
    { id: 'd', title: 'D needs B', spec: 'd', verify: 'vd', files: ['d.js'], dependsOn: ['b'] },
  ] });
  planner.result(PLAN);
  assert.strictEqual(mm.get(m.id).status, 'awaiting_approval');
  assert.strictEqual(runs.byKind('builder').length, 0, 'nothing is built before approval');

  // Sending the plan back keeps the same planner, returns to planning, and still builds nothing.
  mm.revise(m.id, 'make task C smaller');
  assert.strictEqual(mm.get(m.id).status, 'planning');
  assert.ok(planner.sent[2].includes('make task C smaller'), 'the planner is sent the requested change');
  assert.strictEqual(runs.byKind('planner').length, 1, 'no second planner is started');
  planner.result(PLAN);
  assert.strictEqual(mm.get(m.id).status, 'awaiting_approval');
  assert.strictEqual(runs.byKind('builder').length, 0);

  mm.approve(m.id);
  await tick();
  assert.strictEqual(planner.status, 'stopped', 'planner released after approval');
  // Two at once; t3 shares a.js with t1 so it must wait even though a slot will free.
  assert.deepStrictEqual(status(m.id), { t1: 'building', t2: 'building', t3: 'todo', t4: 'todo' });

  // Each task goes to the builder the planner named; a name that is not a builder falls back to the default.
  assert.strictEqual(mm.get(m.id).tasks[0].agent, 'laravel-builder');
  assert.strictEqual(mm.get(m.id).tasks[1].agent, null, 'a non-builder cannot be given a build task');
  assert.strictEqual(runs.byKind('builder', 't1')[0].meta.agent.id, 'laravel-builder');
  assert.strictEqual(runs.byKind('builder', 't2')[0].meta.agent.id, 'builder');
  assert.deepStrictEqual(runs.byKind('builder', 't1')[0].mcpServers, ['none'], 'the MCP servers of the agent reach its run');

  // t1: fails review once, is fixed, then passes.
  const b1 = runs.byKind('builder', 't1')[0];
  b1.result('built A');
  assert.strictEqual(status(m.id).t1, 'verifying');
  const v1 = runs.byKind('verifier', 't1')[0];
  assert.ok(v1.sent[0].includes('built A'));
  v1.result(verdict('fail', ['a.js: off by one']));
  await tick();
  assert.strictEqual(status(m.id).t1, 'building', 'a failed review goes back to the builder');
  assert.strictEqual(mm.get(m.id).tasks[0].attempts, 2);
  assert.ok(b1.sent[1].includes('off by one'), 'the builder is sent the issues');
  assert.strictEqual(v1.status, 'stopped', 'the reviewer that answered is released');
  assert.strictEqual(b1.status, 'busy', 'the same builder keeps working');
  assert.strictEqual(mm.get(m.id).tasks[0].error, null, "the released reviewer's exit is not a task failure");
  b1.result('fixed A');
  const v1b = runs.byKind('verifier', 't1')[1];
  assert.ok(v1b && v1b !== v1, 'each review is a fresh agent');
  v1b.result(verdict('pass'));
  await tick();
  // t1 done frees a.js: t3 may start now.
  assert.deepStrictEqual(status(m.id), { t1: 'done', t2: 'building', t3: 'building', t4: 'todo' });

  // t2: fails twice -> out of attempts -> needs a person; t4 depends on it -> blocked.
  const b2 = runs.byKind('builder', 't2')[0];
  b2.result('built B');
  runs.byKind('verifier', 't2')[0].result(verdict('fail', ['b.js wrong']));
  await tick();
  b2.result('rebuilt B');
  runs.byKind('verifier', 't2')[1].result(verdict('fail', ['b.js still wrong']));
  await tick();
  assert.deepStrictEqual(status(m.id), { t1: 'done', t2: 'failed', t3: 'building', t4: 'blocked' });

  // t3: a reviewer that gives no verdict is asked once more, and no verdict is never a pass.
  runs.byKind('builder', 't3')[0].result('built C');
  const v3 = runs.byKind('verifier', 't3')[0];
  v3.result('Looks fine to me!');
  assert.strictEqual(status(m.id).t3, 'verifying');
  assert.ok(v3.sent[1].includes('did not contain a verdict'));
  v3.result(verdict('pass'));
  await tick();
  m = mm.get(m.id);
  assert.strictEqual(m.status, 'attention', 'finished, but not everything passed');
  assert.strictEqual([...runs.all.values()].filter((r) => r.status !== 'stopped').length, 0, 'no agent is left running');

  // Retry the failed task: it and its blocked dependant become runnable again.
  mm.retryTask(m.id, 't2');
  await tick();
  assert.deepStrictEqual(status(m.id), { t1: 'done', t2: 'building', t3: 'done', t4: 'todo' });
  const b2b = runs.byKind('builder', 't2').pop();
  b2b.result('B, properly');
  runs.byKind('verifier', 't2').pop().result(verdict('pass'));
  await tick();
  assert.deepStrictEqual(status(m.id), { t1: 'done', t2: 'done', t3: 'done', t4: 'building' });
  // A builder killed from outside (the Live tab's stop) fails its task instead of hanging the mission.
  runs.byKind('builder', 't4')[0].stop();
  await tick();
  m = mm.get(m.id);
  assert.strictEqual(m.tasks[3].status, 'failed');
  assert.ok(/stopped/.test(m.tasks[3].error));
  assert.strictEqual(m.status, 'attention');

  // History survives a restart; a mission caught mid-flight comes back stopped.
  const live = mm.create({ cwd, goal: 'second', maxParallel: 1, restate: false });
  const mm2 = new MissionManager({ runs: new FakeRuns(), agents });
  assert.strictEqual(mm2.get(m.id).status, 'attention');
  assert.strictEqual(mm2.get(live.id).status, 'stopped');
  // ---- In My Own Words: the goal is said back and confirmed before anything is planned
  const runs3 = new FakeRuns();
  const mm3 = new MissionManager({ runs: runs3, agents });
  let u = mm3.create({ cwd, goal: 'fix teh payrol thing', maxParallel: 1 });
  assert.strictEqual(u.status, 'understanding');
  assert.strictEqual(runs3.byKind('planner').length, 0, 'no planner before the reading is confirmed');
  const words = runs3.byKind('interpreter')[0];
  assert.ok(words.sent[0].includes('fix teh payrol thing'), 'it is given the request exactly as written');
  assert.strictEqual(words.systemPrompt, 'IDENTITY\n\np', 'every agent starts with the shared identity, then its role');
  words.result('What I understand you want\nThe payslip total is wrong for night shifts.');
  u = mm3.get(u.id);
  assert.strictEqual(u.status, 'awaiting_understanding');
  assert.strictEqual(u.understanding.confirmed, false);
  // Not quite: the same agent says it again, and still nothing is planned.
  mm3.correctUnderstanding(u.id, 'not night shifts, the 13th month pay');
  assert.strictEqual(mm3.get(u.id).status, 'understanding');
  assert.ok(words.sent[1].includes('13th month pay'));
  assert.strictEqual(runs3.byKind('interpreter').length, 1, 'a correction does not start a second agent');
  words.result('What I understand you want\nThe 13th month pay is computed wrongly.');
  u = mm3.get(u.id);
  assert.strictEqual(u.understanding.rounds, 2);
  assert.throws(() => mm3.approve(u.id), 'there is no plan to approve yet');
  // Yes: planning starts, and the planner is given the confirmed reading.
  mm3.confirmUnderstanding(u.id);
  await tick();
  u = mm3.get(u.id);
  assert.strictEqual(u.status, 'planning');
  assert.strictEqual(u.understanding.confirmed, true);
  assert.strictEqual(words.status, 'stopped', 'its job is over once the reading is confirmed');
  const planner3 = runs3.byKind('planner')[0];
  assert.ok(planner3.sent[0].includes('13th month pay is computed wrongly') && planner3.sent[0].includes('fix teh payrol thing'), 'the planner gets the goal as written and the confirmed reading');
  assert.strictEqual(planner3.systemPrompt, 'IDENTITY\n\np');

  // If the restating fails, the mission is not lost: it plans from the goal as written.
  const u2 = mm3.create({ cwd, goal: 'another goal', maxParallel: 1 });
  runs3.byKind('interpreter')[1].stop();
  await tick();
  assert.strictEqual(mm3.get(u2.id).status, 'planning');
  assert.ok(!runs3.byKind('planner')[1].sent[0].includes('How the crew understood it'));
  // And with the step switched off, it goes straight to planning.
  assert.strictEqual(mm3.create({ cwd, goal: 'third', restate: false }).status, 'planning');

  console.log('mission engine simulation: all checks passed (cost so far $' + m.costUsd.toFixed(2) + ' simulated)');
})().catch((e) => { console.error('SIMULATION FAILED:', e.message); process.exit(1); });
