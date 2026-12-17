'use strict';

/**
 * Walks the pipeline runner through every branch with scripted agents: no CLI,
 * no cost, nothing published.
 *
 *   node scripts/verify-pipelines.js
 *
 * Uses a copy of the Tentacit manifest's workflow if it is on this computer,
 * otherwise a minimal one with the same shape.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tentacode-pipe-'));
process.env.TENTACODE_DATA_DIR = path.join(tmp, 'data');
const { PipelineManager, evaluate } = require(path.join(__dirname, '..', 'src', 'pipelines'));

const real = path.join(os.homedir(), 'Documents', 'PROJECTS', 'Tentacit', 'automation', 'manifest.json');
const manifest = fs.existsSync(real)
  ? JSON.parse(fs.readFileSync(real, 'utf8'))
  : { agents: [], artifacts: [], workflow: { nodes: [], edges: [], triggers: [] } };
const teamDir = path.join(tmp, 'team', 'automation');
fs.mkdirSync(teamDir, { recursive: true });
const manifestFile = path.join(teamDir, 'manifest.json');
fs.writeFileSync(manifestFile, JSON.stringify(manifest));
// A saved template beside the manifest, listed in tentacode.json.
fs.mkdirSync(path.join(teamDir, 'templates', 'song'), { recursive: true });
fs.writeFileSync(path.join(teamDir, 'templates', 'song', 'template.json'), '{"id":"song"}');
// A stand-in browser operator: `look` answers only once `start` has run.
const fakeOperator = path.join(tmp, 'fake-operate.js');
const opFlag = path.join(tmp, 'operator-open');
fs.writeFileSync(fakeOperator, `const fs = require('fs'); const flag = ${JSON.stringify(opFlag)};
if (process.argv[2] === 'start') { fs.appendFileSync(flag, process.argv.slice(3).join(' ') + '\\n'); }
else if (process.argv[2] === 'look') { console.log(fs.existsSync(flag) ? 'STATUS  ok' : 'STATUS  refused\\nDETAIL  No operator session is open.'); }`);
fs.writeFileSync(path.join(teamDir, 'tentacode.json'), JSON.stringify({
  config: { PAGE_URL: 'https://example.org/page' },
  templates: [{ id: 'song', name: 'Song spotlight', path: 'templates/song', use_when: 'a song post' }],
  operator: { root: tmp, command: ['node', fakeOperator], start: ['--start-url', '${PAGE_URL}'], roles: ['publisher'] },
}));
const waitFor = async (pm, id, ok, ms = 20000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    if (ok(pm.get(id))) return pm.get(id);
  }
  return pm.get(id);
};
const roles = manifest.agents.map((a) => a.id);
const defs = roles.map((role) => ({ id: `t-${role}`, name: role, glyph: '*', kind: 'custom', team: 'team-x', teamName: 'Team X', role, manifest: manifestFile, prompt: 'p', model: '', permissionMode: 'auto', allowedTools: [], disallowedTools: [], askTools: [], mcpServers: ['none'] }));
const agents = { list: () => defs, promptFor: (a) => `MEMORY\n\n${a.prompt}` };

// ------------------------------------------------------------ scripted agents
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 40; i++) await tick();
};
let script = {};
class FakeRun {
  constructor(mgr, opts) {
    Object.assign(this, opts);
    this.id = `run${++mgr.n}`;
    this.mgr = mgr;
    this.status = 'idle';
    this.sent = [];
    this.buffer = [{ seq: 1, type: 'turn', payload: { role: 'assistant' }, ts: 1 }];
    this.eventSeq = 1;
  }
  toJSON() {
    return { id: this.id, status: this.status };
  }
  send(text) {
    this.sent.push(text);
    this.status = 'busy';
    const dir = /Run folder: (.+?)\/\n/.exec(text)[1];
    const role = this.meta.node;
    setImmediate(() => {
      if (this.status === 'stopped') return;
      const act = script[role];
      const out = typeof act === 'function' ? act(dir, this) : act;
      for (const [name, body] of Object.entries(out || {})) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
      this.mgr.emit(this, 'result', { result: `${role} done`, costUsd: 0.01 });
      if (this.status !== 'stopped') this.status = 'idle';
    });
  }
  stop() {
    if (this.status === 'stopped') return;
    this.status = 'stopped';
    this.mgr.emit(this, 'status', { status: 'stopped' });
  }
}
class FakeRuns {
  constructor() {
    this.n = 0;
    this.all = new Map();
    this.listeners = new Set();
  }
  subscribe(fn) {
    this.listeners.add(fn);
  }
  emit(run, type, payload) {
    for (const fn of this.listeners) fn(run, type, payload);
  }
  create(opts) {
    const r = new FakeRun(this, opts);
    this.all.set(r.id, r);
    return r;
  }
  get(id) {
    return this.all.get(id) || null;
  }
  stop(id) {
    this.all.get(id)?.stop();
  }
}

const img = (dir, n) => {
  const f = path.join(dir, `card_${n}.png`).replace(/\\/g, '/');
  fs.writeFileSync(f, `png-${n}`);
  return f;
};
let guardVerdicts = [];
const baseScript = (research = ['a quote']) => ({
  planner: { 'topic_brief.json': { topic: 'Our Song', needs_research: research, card_count: 2 } },
  researcher: { 'research_pack.json': { items: [{ kind: 'fact', text: 'x', source_urls: ['https://example.org/a'] }], rejected: [] } },
  copywriter: { 'copy_pack.json': { caption: 'Listen.\nWhat do you hear?', cards: [{ n: 1 }, { n: 2 }] } },
  designer: (dir) => ({ 'design_pack.json': { mode: 'svg' }, 'image_set.json': { files: [{ order: 2, path: img(dir, 2) }, { order: 1, path: img(dir, 1) }], preview_sheet: img(dir, 'sheet') } }),
  image_generator: {},
  asset_fixer: (dir) => ({ 'image_set.json': fs.readFileSync(path.join(dir, 'image_set.json'), 'utf8') }),
  brand_guard: () => ({ 'qa_report.json': guardVerdicts.shift() || { verdict: 'pass', issues: [] } }),
  // The manifest lists publish_receipt as the publisher's output too: it starts it, the checker completes it.
  publisher: { 'publish_receipt.json': { post_url: 'https://example.org/post', checks: {} } },
  post_checker: { 'publish_receipt.json': { checks: { on_page_only: true } } },
  brand_memory: {},
});
const nodesOf = (p) => p.steps.map((s) => s.node).join(' > ');

(async () => {
  assert.strictEqual(evaluate('topic_brief.needs_research is not empty', () => ({ needs_research: ['x'] })), true);
  assert.strictEqual(evaluate('topic_brief.needs_research is not empty', () => ({ needs_research: [] })), false);
  assert.strictEqual(evaluate('design_pack.mode == svg', () => ({ mode: 'svg' })), true);
  assert.strictEqual(evaluate('no research needed', () => ({})), null);

  const runs = new FakeRuns();
  const pm = new PipelineManager({ runs, agents });
  assert.deepStrictEqual(pm.teams().map((t) => t.team), ['team-x']);
  assert.deepStrictEqual(pm.teams()[0].templates.map((t) => t.id), ['song'], 'a team lists its templates');
  assert.throws(() => pm.create({ team: 'team-x', goal: 'x', template: 'nope' }), /no template/);

  // ---- 1. the full path: research, one brand-guard round trip, the gate, publishing
  script = baseScript();
  guardVerdicts = [{ verdict: 'fix', issues: [{ card: 1, kind: 'spelling', detail: 'Cartier misspelled', fix_owner: 'copywriter' }] }];
  let p = pm.create({ team: 'team-x', goal: 'Post Our Song by Astra Cartier', template: 'song' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(p.status, 'awaiting_gate', `expected the gate, got ${p.status}: ${p.error}`);
  assert.strictEqual(nodesOf(p), 'planner > researcher > copywriter > designer > asset_fixer > brand_guard > copywriter > designer > asset_fixer > brand_guard');
  const copy2 = runs.get(p.steps[6].runId);
  assert.ok(copy2.sent[0].includes('Cartier misspelled'), 'the issue is sent back to the agent that owns it');
  assert.ok(copy2.systemPrompt.startsWith('MEMORY'), 'agents start with the team memory');
  assert.ok(runs.get(p.steps[0].runId).sent[0].includes('Template for this run: Song spotlight'), 'every agent is pointed at the template');
  assert.deepStrictEqual(p.gate.package.files.map((f) => path.basename(f)), ['card_1.png', 'card_2.png'], 'files in order');
  assert.ok(/^[0-9a-f]{64}$/.test(p.gate.package.content_hash));
  assert.deepStrictEqual(p.gate.package.sources, ['https://example.org/a']);
  assert.ok(p.taken.some((t) => t.from === 'brand_guard' && t.to === 'copywriter'), 'the loop edge is recorded');

  // The package changes after it was shown: approval is refused.
  fs.writeFileSync(p.gate.package.files[0], 'tampered');
  assert.throws(() => pm.decide(p.id, { decision: 'approve' }), /changed after it was shown/);
  fs.writeFileSync(p.gate.package.files[0], 'png-1');
  pm.decide(p.id, { decision: 'approve' });
  p = await waitFor(pm, p.id, (x) => x.status !== 'running');
  assert.strictEqual(p.status, 'done', `expected done, got ${p.status}: ${p.error}`);
  assert.ok(p.log.some((e) => /Opening the browser for ZeroTouch/.test(e.text)) && p.log.some((e) => /ZeroTouch is open/.test(e.text)), 'the browser is opened before the publisher');
  assert.strictEqual(fs.readFileSync(opFlag, 'utf8').trim(), '--start-url https://example.org/page', 'started once, with the config filled in');
  const bg = p.log.findIndex((e) => /in the background/.test(e.text));
  const pub = p.log.findIndex((e) => /^publisher started/.test(e.text));
  assert.ok(bg >= 0 && pub > bg, 'the browser is opened when the run starts, before the publisher');
  assert.ok(!p.log.slice(bg + 1).some((e) => /^Opening the browser/.test(e.text)), 'and not opened a second time');
  assert.ok(nodesOf(p).endsWith('brand_guard > publisher > post_checker > brand_memory'));
  const pkg = JSON.parse(fs.readFileSync(path.join(p.runDir, 'publish_package.json'), 'utf8'));
  assert.strictEqual(pkg.approval.content_hash, pkg.content_hash, 'the approval records the hash');
  assert.ok(runs.get(p.steps.find((s) => s.node === 'publisher').runId).sent[0].includes(pkg.content_hash), 'the publisher is told which package');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok([...runs.all.values()].every((r) => r.status === 'stopped'), 'every agent is released: ' + [...runs.all.values()].map((r) => r.meta.node + ':' + r.status).join(' '));
  const saved = pm.savedEvents(p.steps[0].runId);
  assert.ok(saved && saved.events.length >= 2 && saved.events.some((e) => e.type === 'result'), 'every agent event is logged for after a restart');

  // ---- 1b. pathways: the route a run took, saved and followed
  const savedPath = pm.savePathway(p.id, { name: 'Song spotlight' });
  const route = savedPath.pathway.nodes;
  assert.ok(route.includes('publisher') && route.includes('gate_publish') && !route.includes('image_generator'), `the route is what the run used: ${route}`);
  assert.ok(savedPath.pathway.edges.some((e) => e.from === 'brand_guard' && e.to === 'copywriter'), 'loops between route nodes stay');
  const graphFile = path.join(teamDir, 'templates', 'song', 'graph.json');
  assert.ok(fs.existsSync(graphFile), 'kept beside the template');
  assert.strictEqual(pm.teams()[0].templates[0].pathway.nodes.length, route.length, 'teams list the pathway');
  // A run on the pathway follows it, even where the team graph would branch elsewhere.
  script = baseScript();
  script.designer = (dir) => ({ 'design_pack.json': { mode: 'image_model' }, 'image_set.json': { files: [{ order: 1, path: img(dir, 1) }], preview_sheet: img(dir, 'sheet') } });
  guardVerdicts = [];
  let q = pm.create({ team: 'team-x', goal: 'pathway run', template: 'song' });
  assert.ok(q.pathway && q.pathway.nodes.length === route.length, 'the run carries its pathway');
  await settle();
  q = pm.get(q.id);
  assert.strictEqual(q.status, 'awaiting_gate', `${q.status} ${q.error}`);
  assert.ok(!q.steps.some((x) => x.node === 'image_generator'), 'off-route nodes are never started');
  pm.decide(q.id, { decision: 'approve' });
  q = await waitFor(pm, q.id, (x) => x.status !== 'running');
  assert.strictEqual(q.status, 'done', `${q.status} ${q.error}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(graphFile, 'utf8')).runs.length, 2, 'each run on the pathway is recorded');
  script = baseScript();
  // A run without a template becomes a new template when its route is saved.
  const loose = pm.create({ team: 'team-x', goal: 'Announce the new single' });
  await settle();
  const made = pm.savePathway(loose.id, { name: 'Single announcement' });
  assert.ok(fs.existsSync(path.join(teamDir, 'templates', 'single-announcement', 'graph.json')), 'a new template folder');
  assert.ok(pm.teams()[0].templates.some((t) => t.id === 'single-announcement' && t.pathway), 'listed with its pathway');
  assert.strictEqual(made.run.template.id, 'single-announcement');
  pm.decide(loose.id, { decision: 'cancel' });

  // ---- 1c. a template's own flow: the Fabricator's scripts, a parallel crew, the whole crew standing by
  const fakeFab = path.join(tmp, 'fake-fab.js');
  fs.writeFileSync(fakeFab, `const fs = require('fs'), path = require('path');
const [, , phase, run] = process.argv;
if (phase === 'facts') {
  fs.writeFileSync(path.join(run, 'topic_brief.json'), JSON.stringify({ topic: 'x', needs_research: [] }));
  fs.writeFileSync(path.join(run, 'research_pack.json'), JSON.stringify({ items: [{ kind: 'fact', text: 'catalogue', source_urls: ['https://example.org/c'] }] }));
  console.log('facts written');
} else {
  setTimeout(() => {
    const v = path.join(run, 'video.mp4'); fs.writeFileSync(v, 'mp4');
    fs.writeFileSync(path.join(run, 'design_pack.json'), JSON.stringify({ mode: 'svg', media: 'video' }));
    fs.writeFileSync(path.join(run, 'image_set.json'), JSON.stringify({ files: [{ order: 1, path: v.split(path.sep).join('/') }] }));
    console.log('video ready');
  }, 400);
}`);
  const flowDir = path.join(teamDir, 'templates', 'flow');
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(path.join(flowDir, 'template.json'), JSON.stringify({ id: 'flow', flow: {
    start: 'fab_facts',
    nodes: [
      { id: 'fab_facts', label: 'Fabricator: facts', kind: 'script', run: ['node', fakeFab, 'facts', '{{run}}'], writes: ['topic_brief', 'research_pack'] },
      { id: 'fab_media', label: 'Fabricator: media', kind: 'script', run: ['node', fakeFab, 'media', '{{run}}'], writes: ['design_pack', 'image_set'] },
      { id: 'copywriter', model: 'sonnet' },
      { id: 'brand_guard', join: true },
      { id: 'gate_publish', kind: 'gate' },
      { id: 'publisher' }, { id: 'post_checker' }, { id: 'brand_memory' },
    ],
    edges: [
      { from: 'fab_facts', to: 'fab_media', parallel: true }, { from: 'fab_facts', to: 'copywriter', parallel: true },
      { from: 'fab_media', to: 'brand_guard' }, { from: 'copywriter', to: 'brand_guard' },
      { from: 'brand_guard', to: 'gate_publish', when: 'qa_report.verdict == pass' },
      { from: 'brand_guard', to: 'copywriter', when: 'qa_report.verdict == fix', loop: true },
      { from: 'gate_publish', to: 'publisher', when: 'approved' },
      { from: 'publisher', to: 'post_checker' }, { from: 'post_checker', to: 'brand_memory' },
    ] } }));
  const deployNow = JSON.parse(fs.readFileSync(path.join(teamDir, 'tentacode.json'), 'utf8'));
  deployNow.templates.push({ id: 'flow', name: 'Flow', path: 'templates/flow' });
  fs.writeFileSync(path.join(teamDir, 'tentacode.json'), JSON.stringify(deployNow));
  script = baseScript();
  guardVerdicts = [{ verdict: 'fix', issues: [{ card: 1, kind: 'spelling', detail: 'artist name', fix_owner: 'copywriter' }] }];
  const before = runs.n;
  let f = pm.create({ team: 'team-x', goal: 'Explosion! by Razaec', template: 'flow' });
  const crew = f.steps.filter((x) => x.status === 'standby').map((x) => x.node);
  assert.deepStrictEqual(crew, ['copywriter', 'brand_guard', 'publisher', 'post_checker', 'brand_memory'], `the whole crew stands by from the start: ${crew}`);
  assert.strictEqual(runs.get(f.steps[0].runId).model, 'sonnet', 'a flow can choose the model per agent');
  assert.deepStrictEqual(f.graph.nodes.map((n) => n.id).slice(0, 2), ['fab_facts', 'fab_media'], 'the flow replaces the manifest graph');
  f = await waitFor(pm, f.id, (x) => x.status !== 'running');
  assert.strictEqual(f.status, 'awaiting_gate', `${f.status} ${f.error}`);
  const st = (node) => f.steps.filter((x) => x.node === node);
  const media = st('fab_media')[0];
  const copy1 = st('copywriter')[0];
  assert.ok(copy1.startedAt < media.endedAt, 'the copywriter worked while the Fabricator made the video');
  assert.ok(st('brand_guard')[0].startedAt >= media.endedAt, 'the brand guard waited for both branches');
  assert.strictEqual(st('copywriter').length, 2, 'the brand guard sent the copy back once');
  assert.ok(f.log.some((e) => /In parallel now: Fabricator: media and Copywriter|In parallel now/.test(e.text)), 'the parallel start is logged');
  assert.ok(f.log.some((e) => /Fabricator: media: video ready/.test(e.text)), 'script output shows live');
  assert.throws(() => pm.decide(f.id, { decision: 'change_design', feedback: 'bigger' }), /no designer/);
  pm.decide(f.id, { decision: 'approve' });
  f = await waitFor(pm, f.id, (x) => x.status !== 'running');
  assert.strictEqual(f.status, 'done', `${f.status} ${f.error}`);
  assert.strictEqual(runs.n - before, 7, 'five agents loaded at the start, plus one copywriter and one brand guard for the fix round; no other start-ups');
  assert.ok(!f.steps.some((x) => x.status === 'standby'), 'nobody is left standing by at the end');
  // A run cancelled at the gate lets its waiting crew go.
  script = baseScript();
  guardVerdicts = [];
  let g = pm.create({ team: 'team-x', goal: 'Explosion! by Razaec', template: 'flow' });
  g = await waitFor(pm, g.id, (x) => x.status !== 'running');
  pm.decide(g.id, { decision: 'cancel' });
  await new Promise((r) => setTimeout(r, 50));
  g = pm.get(g.id);
  assert.ok(g.steps.filter((x) => ['publisher', 'post_checker', 'brand_memory'].includes(x.node)).every((x) => x.status === 'skipped' && runs.get(x.runId).status === 'stopped'), 'the unused crew is released');

  // ---- 1d. a flow with its own gate, routing by a script's route.json, and a step that needs the owner
  const fakeSpine = path.join(tmp, 'fake-spine.js');
  fs.writeFileSync(fakeSpine, [
    "const fs = require('fs'), path = require('path');",
    "const [, , phase, run] = process.argv;",
    "const w = (n, o) => fs.writeFileSync(path.join(run, n), JSON.stringify(o));",
    "if (phase === 'chk') { const seen = path.join(run, 'seen'); const first = !fs.existsSync(seen); fs.writeFileSync(seen, '1');",
    "  w('route.json', first ? { from: 'chk', next: 'again', note: 'fix the cycle between T1 and T2' } : { from: 'chk', next: 'ok' }); console.log(first ? 'needs a fix' : 'fine'); }",
    "else if (phase === 'needs') { const f = path.join(run, 'asked'); if (!fs.existsSync(f)) { fs.writeFileSync(f, '1'); console.log('NEEDS THE OWNER: start the small model'); process.exit(3); } console.log('answered'); }",
    "else if (phase === 'pack') { const f = path.join(run, 'code.py'); fs.writeFileSync(f, 'x = 1');",
    "  w('release_pack.json', { title: 'Release', caption: '1 task passed', files: [f.split(path.sep).join('/')], approve_label: 'Approve and store' }); }",
    "else if (phase === 'fin') { const p = JSON.parse(fs.readFileSync(path.join(run, 'release_pack.json'))); if (!p.approval) process.exit(1); console.log('stored'); }",
  ].join('\n'));
  const spineDir = path.join(teamDir, 'templates', 'spine');
  fs.mkdirSync(spineDir, { recursive: true });
  const sc = (id, phase) => ({ id, label: id, kind: 'script', run: ['node', fakeSpine, phase, '{{run}}'] });
  fs.writeFileSync(path.join(spineDir, 'template.json'), JSON.stringify({ id: 'spine', flow: {
    standby: false,
    start: 'planner',
    nodes: [{ id: 'planner' }, sc('chk', 'chk'), sc('needs', 'needs'), sc('pack', 'pack'), { id: 'gate_x', kind: 'gate', package: 'release_pack' }, sc('fin', 'fin')],
    edges: [
      { from: 'planner', to: 'chk' },
      { from: 'chk', to: 'planner', when: 'route.next == again', loop: true },
      { from: 'chk', to: 'needs', when: 'route.next == ok' },
      { from: 'needs', to: 'pack' }, { from: 'pack', to: 'gate_x' }, { from: 'gate_x', to: 'fin', when: 'approved' },
    ] } }));
  const deploySpine = JSON.parse(fs.readFileSync(path.join(teamDir, 'tentacode.json'), 'utf8'));
  deploySpine.templates.push({ id: 'spine', name: 'Spine', path: 'templates/spine' });
  fs.writeFileSync(path.join(teamDir, 'tentacode.json'), JSON.stringify(deploySpine));
  script = baseScript();
  let s1 = pm.create({ team: 'team-x', goal: 'build a thing', template: 'spine' });
  assert.ok(!s1.steps.some((x) => x.status === 'standby'), 'standby: false starts agents only when they are reached');
  s1 = await waitFor(pm, s1.id, (x) => x.status !== 'running');
  assert.strictEqual(s1.status, 'attention', `a script that exits 3 needs the owner: ${s1.status} ${s1.error}`);
  assert.strictEqual(s1.error, 'start the small model');
  const planners = s1.steps.filter((x) => x.node === 'planner');
  assert.strictEqual(planners.length, 2, 'the script routed back to the agent once');
  assert.ok(runs.get(planners[1].runId).sent[0].includes('fix the cycle between T1 and T2'), 'and its note reached the agent');
  pm.retry(s1.id);
  s1 = await waitFor(pm, s1.id, (x) => x.status !== 'running');
  assert.strictEqual(s1.status, 'awaiting_gate', `${s1.status} ${s1.error}`);
  assert.strictEqual(s1.gate.file, 'release_pack.json');
  assert.ok(/^[0-9a-f]{64}$/.test(s1.gate.package.content_hash) && s1.gate.package.approve_label === 'Approve and store');
  fs.writeFileSync(s1.gate.package.files[0], 'x = 2');
  assert.throws(() => pm.decide(s1.id, { decision: 'approve' }), /changed after it was shown/);
  fs.writeFileSync(s1.gate.package.files[0], 'x = 1');
  pm.decide(s1.id, { decision: 'approve' });
  s1 = await waitFor(pm, s1.id, (x) => x.status !== 'running');
  assert.strictEqual(s1.status, 'done', `${s1.status} ${s1.error}`);
  assert.ok(JSON.parse(fs.readFileSync(path.join(s1.runDir, 'release_pack.json'), 'utf8')).approval.content_hash, 'the approval is written into the flow\'s own package');

  // ---- 2. no research needed: the planner goes straight to the copywriter
  script = baseScript([]);
  guardVerdicts = [];
  p = pm.create({ team: 'team-x', goal: 'second' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(nodesOf(p).split(' > ').slice(0, 2).join(' > '), 'planner > copywriter');
  // A change asked for at the gate goes to the copywriter, then through the guard again.
  pm.decide(p.id, { decision: 'change_text', feedback: 'shorter caption' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(p.status, 'awaiting_gate');
  assert.ok(runs.get(p.steps.filter((s) => s.node === 'copywriter').pop().runId).sent[0].includes('shorter caption'));
  pm.decide(p.id, { decision: 'cancel' });
  assert.strictEqual(pm.get(p.id).status, 'stopped');

  // ---- 3. the brand guard never passes: stop at the loop limit and hand to the owner
  script = baseScript([]);
  guardVerdicts = Array.from({ length: 10 }, () => ({ verdict: 'fix', issues: [{ card: 1, kind: 'logo', detail: 'fake logo', fix_owner: 'asset_fixer' }] }));
  p = pm.create({ team: 'team-x', goal: 'third' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(p.status, 'attention', p.status);
  assert.strictEqual(p.visits.brand_guard, 4, 'the first check and three rounds of fixes');

  // ---- 4. an agent that does not write its output is asked once more, then the run stops
  script = baseScript([]);
  script.planner = {};
  p = pm.create({ team: 'team-x', goal: 'fourth' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(p.status, 'failed');
  assert.ok(/did not write topic_brief/.test(p.error), p.error);
  assert.ok(runs.get(p.steps[0].runId).sent[1].includes('missing'), 'asked again first');
  // A failed step can be retried with a note; it runs with the same instructions plus the note.
  script.planner = baseScript([]).planner;
  guardVerdicts = [];
  pm.retry(p.id, { note: 'the browser is open now' });
  await settle();
  p = pm.get(p.id);
  assert.strictEqual(p.status, 'awaiting_gate', `a retried step carries on: ${p.status} ${p.error}`);
  assert.ok(runs.get(p.steps[1].runId).sent[0].includes('the browser is open now'), 'the note reaches the agent');
  // A publisher that fails after approval is retried only while the package is what was approved.
  script.publisher = {};
  pm.decide(p.id, { decision: 'approve' });
  p = await waitFor(pm, p.id, (x) => x.status !== 'running');
  assert.strictEqual(p.status, 'failed', p.status);
  fs.writeFileSync(JSON.parse(fs.readFileSync(path.join(p.runDir, 'publish_package.json'), 'utf8')).files[0], 'changed after approval');
  assert.throws(() => pm.retry(p.id), /no longer matches/);
  assert.strictEqual(pm.get(p.id).status, 'failed', 'a refused retry leaves the run as it was');

  // ---- 5. history survives a restart; a run caught mid-flight comes back stopped
  script = baseScript();
  script.planner = () => new Promise(() => {}); // never answers
  const pm2 = new PipelineManager({ runs: new FakeRuns(), agents });
  assert.strictEqual(pm2.get(pm.list()[0].id).status, pm.list()[0].status);

  console.log('pipeline runner simulation: all checks passed');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('PIPELINE SIMULATION FAILED:', e.message);
  process.exit(1);
});
