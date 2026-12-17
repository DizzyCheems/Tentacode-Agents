'use strict';

/**
 * Pipelines: a team working one request through its manifest's workflow.
 *
 * A mission (missions.js) plans its own tasks. A pipeline does not: the steps
 * are fixed by the team's manifest -- `workflow.nodes` and `workflow.edges` --
 * and this runner walks them. Each agent node is an ordinary Run of that
 * team's agent; each `gate_*` node stops and waits for the owner. Agents hand
 * work on as files in one run folder, the manifest's typed artifacts.
 *
 *   planner -> researcher? -> copywriter -> designer -> asset_fixer | image_generator
 *           -> brand_guard (loops back with issues) -> gate_publish (the owner)
 *           -> publisher -> post_checker -> brand_memory
 *
 * Which edge to take is decided here, by code, from the artifacts:
 *  - `X.field is not empty`, `X.field == value`  evaluated against the artifact files;
 *  - an edge whose condition cannot be read is the "otherwise" branch;
 *  - the brand guard's report routes itself: a pass goes to the gate, every
 *    issue names the agent that must fix it (`fix_owner`).
 * Loops are counted against the manifest's `loop_limits`; at the limit the
 * pipeline stops and hands the state to the owner.
 *
 * The package the owner approves is assembled here, not by an agent: caption,
 * files in order, preview, sources and a content hash over the caption and the
 * files' bytes. Approval records that hash; anything changed afterwards no
 * longer matches, and the publisher is told to refuse.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { OperatorKeeper, operatorConf } = require('./operator');
const { spawn } = require('child_process');

const DIR = path.join(config.DATA_DIR, 'pipelines');
const LOG_LIMIT = 300;
const ACTIVE = new Set(['running', 'awaiting_gate']);
/** Nodes that belong to other triggers or to a later phase, left out of a post run. */
const OTHER_FLOWS = new Set(['post_editor', 'gate_edit', 'engagement', 'gate_reply', 'insights']);

const slugify = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'post';
const today = () => new Date().toLocaleDateString('en-CA');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** A dotted field of an object, e.g. `needs_research` or `mode`. */
function field(obj, dotted) {
  return String(dotted)
    .split('.')
    .reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

/**
 * Read one edge condition against the artifacts. Returns true/false, or null
 * when the condition is prose the runner cannot evaluate (that edge is then
 * the "otherwise" branch).
 */
function evaluate(when, artifact) {
  if (!when) return true;
  let m = /^([a-z_]+)\.([a-z_.]+)\s+is not empty$/i.exec(when.trim());
  if (m) {
    const v = field(artifact(m[1]), m[2]);
    return Array.isArray(v) ? v.length > 0 : Boolean(v && String(v).trim());
  }
  m = /^([a-z_]+)\.([a-z_.]+)\s*==\s*['"]?([\w-]+)['"]?$/i.exec(when.trim());
  if (m) return String(field(artifact(m[1]), m[2])) === m[3];
  return null;
}

class PipelineManager {
  constructor({ runs, agents, onUpdate, operator }) {
    this.runs = runs;
    this.agents = agents;
    this.onUpdate = onUpdate || (() => {});
    /** @type {Map<string, object>} */
    this.pipelines = new Map();
    /** runId -> { pipelineId, node, step } */
    this.roles = new Map();
    this.released = new Set();
    this.load();
    this.logDirs = new Set();
    /** Script steps (the Fabricator) running now: `${pipelineId}:${node}` -> child process. */
    this.scripts = new Map();
    this.operator = operator || new OperatorKeeper();
    this.logSeq = new Map();
    runs.subscribe((run, type, payload, seq) => this.onRunEvent(run, type, payload, seq));
  }

  // ------------------------------------------------------------- persistence

  load() {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
        const p = readJson(path.join(DIR, file));
        if (!p) continue;
        if (p.status === 'running') {
          // Its agents were processes of a server that is gone.
          p.status = 'stopped';
          for (const s of p.steps) if (s.status === 'working') s.status = 'stopped';
          this.note(p, 'The server restarted while this run was working; it was stopped.');
        }
        this.pipelines.set(p.id, p);
      }
    } catch {
      /* no history yet */
    }
  }

  save(p) {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, `${p.id}.json`), JSON.stringify(p, null, 2));
    } catch (err) {
      console.error('[pipelines] could not save:', err.message);
    }
  }

  changed(p) {
    this.save(p);
    this.onUpdate(this.toJSON(p));
  }

  note(p, text) {
    p.log.push({ ts: Date.now(), text });
    if (p.log.length > LOG_LIMIT) p.log.splice(0, p.log.length - LOG_LIMIT);
  }

  toJSON(p) {
    return { ...p, log: p.log.slice(-80) };
  }

  list() {
    return [...this.pipelines.values()].sort((a, b) => b.createdAt - a.createdAt).map((p) => this.toJSON(p));
  }

  get(id) {
    const p = this.pipelines.get(id);
    return p ? this.toJSON(p) : null;
  }

  need(id) {
    const p = this.pipelines.get(id);
    if (!p) throw Object.assign(new Error('run not found'), { status: 404 });
    return p;
  }

  // ------------------------------------------------------------------ teams

  /** The teams that came from a manifest, and so can be run. */
  teams() {
    const out = new Map();
    for (const a of this.agents.list()) {
      if (!a.team || !a.manifest || !fs.existsSync(a.manifest)) continue;
      if (!out.has(a.team)) out.set(a.team, { team: a.team, name: a.teamName || a.team, manifest: a.manifest, agents: 0, templates: templatesOf(a.manifest) });
      out.get(a.team).agents++;
    }
    return [...out.values()];
  }

  agentFor(p, node) {
    return this.agents.list().find((a) => a.team === p.team && a.role === node) || null;
  }

  // ------------------------------------------------------------------- start

  create({ team, goal, slug, template } = {}) {
    const info = this.teams().find((t) => t.team === team);
    if (!info) throw new Error(`no team "${team}" made from a manifest`);
    const tpl = template ? info.templates.find((t) => t.id === template) : null;
    if (template && !tpl) throw new Error(`the team has no template "${template}"`);
    // A template with a saved pathway (graph.json beside it) is a route through the team's graph:
    // the run follows that route only, and records itself in the pathway's history when it ends.
    const saved = tpl ? readJson(path.join(path.dirname(tpl.file), 'graph.json')) : null;
    const text = String(goal || '').trim();
    if (!text) throw new Error('say what this run should do');
    const manifest = readJson(info.manifest);
    if (!manifest || !manifest.workflow) throw new Error(`cannot read the workflow in ${info.manifest}`);
    const deploy = readJson(path.join(path.dirname(info.manifest), 'tentacode.json')) || {};
    const runsRoot = (deploy.config && deploy.config.RUNS_DIR) || path.join(path.dirname(info.manifest), 'runs');
    const name = `${today()}_${slugify(slug || text.split(/\s+/).slice(0, 6).join(' '))}`;
    const runDir = path.join(runsRoot.replace(/^~(?=[\\/])/, os.homedir()), name).replace(/\\/g, '/');
    fs.mkdirSync(runDir, { recursive: true });

    // The post flow: every node and edge outside the other triggers and later phases.
    const v2 = new Set((manifest.agents || []).filter((a) => a.phase && a.phase !== 'v1').map((a) => a.id));
    const keep = (n) => !OTHER_FLOWS.has(n) && !v2.has(n);
    const nodes = (manifest.workflow.nodes || []).filter(keep).map((id) => {
      const def = (manifest.agents || []).find((a) => a.id === id);
      return { id, label: def ? def.name : id.replace(/^gate_/, 'Owner: ').replace(/_/g, ' '), kind: id.startsWith('gate_') ? 'gate' : 'agent' };
    });
    const edges = (manifest.workflow.edges || [])
      .filter((e) => keep(e.from) && keep(e.to) && !e.phase)
      .map((e) => ({ from: e.from, to: e.to, when: e.when || '', loop: Boolean(e.loop), carries: e.carries || '' }));
    let start = ((manifest.workflow.triggers || []).find((t) => t.id === 't_manual') || {}).starts || nodes[0].id;
    // A template can bring its own flow: script steps (the Fabricator), steps that run side by side,
    // and the crew it needs -- in place of the manifest's whole graph, for that kind of task.
    const flow = tpl ? (readJson(tpl.file) || {}).flow : null;
    let flowNodes = null;
    if (flow && Array.isArray(flow.nodes) && flow.nodes.length) {
      const agentName = (id) => ((manifest.agents || []).find((a) => a.id === id) || {}).name;
      flowNodes = flow.nodes.map((n) => ({
        id: n.id,
        label: n.label || agentName(n.id) || n.id.replace(/^gate_/, 'Owner: ').replace(/_/g, ' '),
        kind: n.kind || (n.id.startsWith('gate_') ? 'gate' : 'agent'),
        run: n.run || null,
        writes: n.writes || [],
        model: n.model || null,
        join: Boolean(n.join),
        package: n.package || null,
      }));
      nodes.length = 0;
      nodes.push(...flowNodes.map(({ id, label, kind, join }) => ({ id, label, kind, join })));
      edges.length = 0;
      edges.push(...(flow.edges || []).map((e) => ({ from: e.from, to: e.to, when: e.when || '', loop: Boolean(e.loop), parallel: Boolean(e.parallel), carries: e.carries || '' })));
      start = flow.start || nodes[0].id;
    }

    const p = {
      id: crypto.randomUUID(),
      team: info.team,
      teamName: info.name,
      manifest: info.manifest,
      cwd: path.dirname(path.dirname(info.manifest)).replace(/\\/g, '/'),
      goal: text.slice(0, 4000),
      template: tpl,
      flow: flowNodes,
      pathway: null,
      pathwayFile: null,
      runDir,
      status: 'running',
      createdAt: Date.now(),
      finishedAt: null,
      graph: { nodes, edges, start },
      limits: manifest.workflow.loop_limits || {},
      artifacts: (manifest.artifacts || []).map((a) => a.id),
      steps: [],
      visits: {},
      taken: [],
      gate: null,
      costUsd: 0,
      log: [],
      error: null,
    };
    if (!flowNodes && saved && Array.isArray(saved.nodes) && saved.nodes.length) {
      const known = new Set(nodes.map((n) => n.id));
      p.pathway = { name: saved.name || tpl.name, nodes: saved.nodes.filter((n) => known.has(n)) };
      p.pathwayFile = path.join(path.dirname(tpl.file), 'graph.json').replace(/\\/g, '/');
    }
    this.pipelines.set(p.id, p);
    this.note(p, `Run started in ${runDir}.${p.pathway ? ` It follows the pathway "${p.pathway.name}" (${p.pathway.nodes.length} steps).` : ''}`);
    // A run that will need the browser operator opens it now, in the background, so the
    // browser is ready by the time those agents start instead of making them wait for it.
    const opConf = operatorConf(deploy);
    if (opConf && nodes.some((n) => opConf.roles.includes(n.id))) {
      this.operator
        .ensure(opConf, (text) => {
          this.note(p, text.replace('…', ' in the background, ready for later steps.'));
          this.changed(p);
        })
        .then((res) => {
          if (res.started && res.ok) this.note(p, 'ZeroTouch is open and waiting.');
          else if (!res.ok) this.note(p, `ZeroTouch could not be opened in advance (${res.detail}); it will be tried again when it is needed.`);
          this.changed(p);
        });
    }
    if (flowNodes && flow.standby !== false) this.standBy(p);
    this.go(p, start, null);
    this.changed(p);
    return this.toJSON(p);
  }

  // ------------------------------------------------------------------- crew

  /** A flow node's settings (model, script, join), or {} for a manifest run. */
  flowNode(p, node) {
    return (p.flow || []).find((n) => n.id === node) || {};
  }

  /** Start an agent's process for a node: loaded with its instructions, waiting for work. */
  spawnAgent(p, node, agent) {
    const model = this.flowNode(p, node).model || agent.model || undefined;
    const effort = this.flowNode(p, node).effort || agent.effort || undefined;
    return this.runs.create({
      cwd: p.cwd,
      model,
      effort,
      permissionMode: agent.permissionMode || undefined,
      title: `${agent.name} · ${p.goal.replace(/\s+/g, ' ').slice(0, 70)}`,
      systemPrompt: this.agents.promptFor ? this.agents.promptFor(agent) : agent.prompt,
      allowedTools: agent.allowedTools,
      disallowedTools: agent.disallowedTools,
      askTools: agent.askTools,
      mcpServers: agent.mcpServers,
      meta: { pipelineId: p.id, node, kind: 'pipeline', agent: { id: agent.id, name: agent.name, glyph: agent.glyph } },
    });
  }

  /**
   * The whole crew on stage from the first second: every agent of the flow gets its process now,
   * loaded and visible on the Map ("standing by"), and is handed its work when its turn comes -- no
   * start-up wait at each step. An agent that is not reached (a cancelled gate) is let go at the end.
   */
  standBy(p) {
    for (const n of p.flow) {
      if (n.kind !== 'agent') continue;
      const agent = this.agentFor(p, n.id);
      if (!agent) continue;
      try {
        const run = this.spawnAgent(p, n.id, agent);
        const step = { n: p.steps.length + 1, node: n.id, agentId: agent.id, agentName: agent.name, glyph: agent.glyph, runId: run.id, status: 'standby', startedAt: null, endedAt: null, outputs: [], summary: null, context: null };
        p.steps.push(step);
        this.roles.set(run.id, { pipelineId: p.id, node: n.id, step: step.n });
      } catch (err) {
        this.note(p, `${agent.name} could not be loaded in advance (${err.message}); it will start when its turn comes.`);
      }
    }
    const crew = p.steps.filter((s) => s.status === 'standby').map((s) => s.agentName);
    if (crew.length) this.note(p, `On stage: ${crew.join(', ')} (loaded and standing by).`);
  }

  /** Let go of the crew that was never needed. */
  releaseStandby(p) {
    for (const s of p.steps) {
      if (s.status !== 'standby') continue;
      s.status = 'skipped';
      this.release(s.runId);
    }
  }

  // ---------------------------------------------------------------- scripts

  /** A step that runs a command, not an agent: the Fabricator. Its output lines show live on the Map. */
  runScript(p, node, context) {
    const def = this.flowNode(p, node);
    const label = def.label || node;
    const step = { n: p.steps.length + 1, node, kind: 'script', agentId: null, agentName: label, glyph: '⚙', runId: null, status: 'working', startedAt: Date.now(), endedAt: null, outputs: def.writes || [], summary: null, context: context ? String(context).slice(0, 600) : null, now: 'starting…' };
    p.steps.push(step);
    const fill = (a) => String(a).replace(/\{\{run\}\}/g, p.runDir).replace(/\{\{goal\}\}/g, p.goal).replace(/\{\{automation\}\}/g, path.dirname(p.manifest).replace(/\\/g, '/'));
    const [cmd, ...args] = (def.run || []).map(fill);
    if (!cmd) return this.fail(p, `${label} has no command to run`);
    this.note(p, `${label} started.`);
    const child = spawn(cmd, args, { cwd: p.cwd, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    const key = `${p.id}:${node}`;
    this.scripts.set(key, child);
    let tail = '';
    const onLine = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        step.now = line.slice(0, 160);
        tail = line;
        this.note(p, `${label}: ${line.slice(0, 200)}`);
      }
      this.changed(p);
    };
    child.stdout.on('data', onLine);
    child.stderr.on('data', (c) => {
      tail = String(c).trim().split(/\r?\n/).pop() || tail;
    });
    child.on('error', (err) => {
      tail = err.message;
    });
    child.on('close', (code) => {
      this.scripts.delete(key);
      step.endedAt = Date.now();
      if (!ACTIVE.has(p.status)) return this.changed(p);
      const missing = (def.writes || []).filter((w) => !readJson(path.join(p.runDir, `${w}.json`)));
      if (code === 0 && !missing.length) {
        step.status = 'done';
        step.now = null;
        this.note(p, `${label} finished in ${((step.endedAt - step.startedAt) / 1000).toFixed(1)} s.`);
        this.next(p, node);
      } else if (code === 3) {
        // The script's way of saying "this needs the owner": not a fault. Retry runs the step again.
        step.status = 'failed';
        this.attention(p, tail.replace(/^NEEDS THE OWNER:\s*/, '') || `${label} needs the owner`);
      } else {
        step.status = 'failed';
        this.fail(p, `${label} stopped: ${missing.length ? `did not write ${missing.join(', ')}; ` : ''}${tail || `exit code ${code}`}`);
      }
      this.changed(p);
    });
  }

  // ------------------------------------------------------------------ moving

  /** Take an edge and do what the node it leads to needs. */
  go(p, node, from, context = null) {
    if (!ACTIVE.has(p.status)) return;
    if (from) p.taken.push({ from, to: node, at: Date.now() });
    p.visits[node] = (p.visits[node] || 0) + 1;
    if (p.flow && p.visits[node] > Number(p.limits.max_visits || 40)) {
      return this.attention(p, `"${node}" was reached ${p.visits[node]} times: the run is going in circles and was stopped.`);
    }
    const def = p.graph.nodes.find((n) => n.id === node);
    if (!def) return this.fail(p, `the workflow leads to "${node}", which is not part of this run`);
    if (def.kind === 'gate') return this.openGate(p, node, context);
    if (def.join || this.flowNode(p, node).join) {
      // A join starts once no step leading into it is still at work; the branch that finishes last starts it.
      const into = p.graph.edges.filter((e) => e.to === node && !e.loop).map((e) => e.from);
      const busy = p.steps.filter((s) => into.includes(s.node) && s.status === 'working');
      if (busy.length) {
        p.visits[node] -= 1; // arriving at a join is not a visit until the step starts
        this.note(p, `${def.label} waits for ${busy.map((s) => s.agentName).join(', ')}.`);
        return this.changed(p);
      }
      if (p.steps.some((s) => s.node === node && s.status === 'working')) return;
    }
    if (def.kind === 'script') return this.runScript(p, node, context);
    // An agent that works in the browser gets an open operator session first.
    const conf = operatorConf(readJson(path.join(path.dirname(p.manifest), 'tentacode.json')));
    if (conf && conf.roles.includes(node)) {
      p.preparing = { node, text: 'opening the browser…', at: Date.now() };
      this.changed(p);
      this.operator
        .ensure(conf, (text) => {
          this.note(p, text);
          this.changed(p);
        })
        .then((res) => {
          p.preparing = null;
          if (!ACTIVE.has(p.status)) return this.changed(p);
          if (res.started) this.note(p, 'ZeroTouch is open.');
          if (!res.ok) this.note(p, `The browser could not be prepared (${res.detail}); ${def.label} will try.`);
          this.startStep(p, node, res.ok ? context : [context, `Tentacode could not open the browser operator: ${res.detail}.`].filter(Boolean).join('\n\n'));
          this.changed(p);
        });
      return;
    }
    this.startStep(p, node, context);
  }

  startStep(p, node, context) {
    const agent = this.agentFor(p, node);
    if (!agent) return this.fail(p, `the team has no agent for "${node}"`);
    const manifest = readJson(p.manifest) || {};
    const def = (manifest.agents || []).find((a) => a.id === node) || {};
    const outputs = (def.outputs || []).map((o) => String(o).replace(/\s*\(.*\)$/, '').replace(/\?$/, '')).filter((o) => p.artifacts.includes(o));
    const inputs = (def.inputs || [])
      .map((i) => String(i).replace(/\s*\(.*\)$/, '').replace(/\?$/, ''))
      .filter((i) => p.artifacts.includes(i) && fs.existsSync(path.join(p.runDir, `${i}.json`)));
    const step = {
      n: p.steps.length + 1,
      node,
      agentId: agent.id,
      agentName: agent.name,
      glyph: agent.glyph,
      runId: null,
      status: 'working',
      startedAt: Date.now(),
      endedAt: null,
      outputs,
      summary: null,
      context: context ? String(context).slice(0, 600) : null,
    };
    // The agent standing by for this node takes the work; otherwise one is started now.
    const ready = p.steps.find((s) => s.node === node && s.status === 'standby');
    let run = ready && this.runs.get(ready.runId);
    if (ready && run && !['stopped', 'error'].includes(run.status)) {
      Object.assign(ready, { status: 'working', startedAt: Date.now(), outputs, context: step.context });
    } else {
      if (ready) ready.status = 'skipped';
      try {
        run = this.spawnAgent(p, node, agent);
      } catch (err) {
        return this.fail(p, `could not start ${agent.name}: ${err.message}`);
      }
      step.runId = run.id;
      p.steps.push(step);
      this.roles.set(run.id, { pipelineId: p.id, node, step: step.n });
    }
    const lines = [
      `The owner's request for this run:\n${p.goal}`,
      `Run folder: ${p.runDir}/`,
      p.template ? `Template for this run: ${p.template.name}, ${p.template.file}. Read it first and do your part as its "steps" entry for your role says; change only what the owner's request asks to change.` : null,
      inputs.length ? `Read these inputs there: ${inputs.map((i) => `${i}.json`).join(', ')}.` : 'There are no input files yet; work from the owner\'s request and the team memory.',
      outputs.length ? `Write these outputs there: ${outputs.map((o) => `${o}.json`).join(', ')}, each matching its schema.` : null,
      context ? `Why you are being run again:\n${context}` : null,
      'When your outputs are written, reply with a short summary of what you did and anything the owner should know.',
    ];
    run.send(lines.filter(Boolean).join('\n\n'));
    this.note(p, `${agent.name} started${p.visits[node] > 1 ? ' again' : ''}${context ? ', with notes from earlier in the run' : ''}.`);
  }

  // ------------------------------------------------------------------ events

  onRunEvent(run, type, payload, seq) {
    const role = this.roles.get(run.id);
    if (!role) return;
    const p = this.pipelines.get(role.pipelineId);
    if (!p) return;
    this.logEvent(p, run, type, payload, seq);
    const step = p.steps.find((s) => s.n === role.step);

    if (type === 'result') {
      if (typeof payload.costUsd === 'number') p.costUsd += payload.costUsd;
      if (!step || step.status !== 'working') return;
      if (payload.isError) {
        step.status = 'failed';
        step.endedAt = Date.now();
        this.release(run.id);
        this.fail(p, `${step.agentName}'s turn ended with an error (${payload.subtype || 'error'})`);
        this.changed(p);
        return;
      }
      const missing = step.outputs.filter((o) => !fs.existsSync(path.join(p.runDir, `${o}.json`)) || !readJson(path.join(p.runDir, `${o}.json`)));
      if (missing.length && !step.askedAgain) {
        step.askedAgain = true;
        try {
          run.send(`These outputs are missing or are not valid JSON in ${p.runDir}/: ${missing.map((m) => `${m}.json`).join(', ')}. Write them now.`);
          this.note(p, `${step.agentName} was asked again for ${missing.join(', ')}.`);
          this.changed(p);
          return;
        } catch {
          /* fall through */
        }
      }
      step.summary = String(payload.result || '').slice(0, 3000);
      step.endedAt = Date.now();
      if (missing.length) {
        step.status = 'failed';
        this.release(run.id);
        this.fail(p, `${step.agentName} did not write ${missing.join(', ')}`);
      } else {
        step.status = 'done';
        this.release(run.id);
        this.note(p, `${step.agentName} finished.`);
        this.next(p, step.node);
      }
      this.changed(p);
      return;
    }

    if (type === 'status' && (payload.status === 'stopped' || payload.status === 'error')) {
      if (this.released.has(run.id)) return;
      if (step && step.status === 'working') {
        step.status = 'failed';
        step.endedAt = Date.now();
        this.fail(p, `${step.agentName} ended early: ${payload.status === 'error' ? run.lastError || 'the process failed' : 'it was stopped'}`);
        this.changed(p);
      }
    }
  }

  /** Choose the edge out of a finished node. */
  /** Whether a node is on the run's pathway (every node is, for a run without one). */
  onPath(p, node) {
    return !p.pathway || p.pathway.nodes.includes(node);
  }

  next(p, node) {
    const out = p.graph.edges.filter((e) => e.from === node && this.onPath(p, e.to));
    if (out.length === 0) return this.finish(p);
    // Side by side: every parallel edge out of a step starts its branch now.
    const side = out.filter((e) => e.parallel);
    if (side.length && side.length === out.length) {
      this.note(p, `In parallel now: ${side.map((e) => (p.graph.nodes.find((n) => n.id === e.to) || {}).label || e.to).join(' and ')}.`);
      for (const e of side) this.go(p, e.to, node);
      return;
    }
    const artifact = (id) => readJson(path.join(p.runDir, `${id}.json`)) || {};

    if (node === 'brand_guard' || out.some((e) => /qa_report\.verdict/.test(e.when))) {
      const qa = artifact('qa_report');
      if (qa.verdict === 'pass') {
        const gate = out.find((e) => /verdict\s*==\s*pass/.test(e.when)) || out.find((e) => e.to.startsWith('gate_'));
        return this.go(p, gate.to, node);
      }
      const retries = (p.visits[node] || 0) - 1;
      const limit = Number(p.limits.brand_guard_retries || 3);
      if (retries >= limit || qa.verdict === 'reject') {
        return this.attention(p, qa.verdict === 'reject' ? 'The brand guard rejected the work outright.' : `The brand guard still finds problems after ${limit} rounds of fixes.`);
      }
      const owners = new Set((qa.issues || []).map((i) => i.fix_owner).filter(Boolean));
      // Words first: a text fix can change the cards, so the designer may follow.
      let to = ['copywriter', 'designer', 'asset_fixer'].find((o) => owners.has(o)) || 'designer';
      if (!p.graph.nodes.some((n) => n.id === to)) {
        // In a flow the pictures come from the Fabricator's scripts: running them again changes nothing.
        if (owners.has('copywriter') && p.graph.nodes.some((n) => n.id === 'copywriter')) to = 'copywriter';
        else return this.attention(p, `The brand guard wants changes the Fabricator's scripts cannot make (${[...owners].join(', ') || 'design'}): see qa_report.json.`);
      }
      const issues = (qa.issues || []).filter((i) => !i.fix_owner || i.fix_owner === to);
      return this.go(p, to, node, `The brand guard sent these issues back to you (qa_report.json, verdict "${qa.verdict}"). Fix only these, then write your outputs again:\n${issues.map((i) => `- card ${i.card ?? '?'} [${i.kind}]: ${i.detail}`).join('\n')}`);
    }

    // A script step can leave a note for whoever is routed to next (route.json {from, next, note}).
    const routed = artifact('route');
    const note = routed && routed.from === node && routed.note ? String(routed.note) : null;
    if (out.length === 1) return this.go(p, out[0].to, node, note);
    const readable = out.map((e) => ({ e, v: evaluate(e.when, artifact) }));
    const hit = readable.find((r) => r.v === true) || readable.find((r) => r.v === null && !readable.some((x) => x.v === true));
    if (!hit) return this.attention(p, `No way forward from ${node}: none of its conditions held (${out.map((e) => e.when).join('; ')}).`);
    this.go(p, hit.e.to, node, note);
  }

  // ------------------------------------------------------------------- gates

  /** Assemble what the owner approves, and stop. */
  openGate(p, node, context) {
    const artifact = (id) => readJson(path.join(p.runDir, `${id}.json`)) || {};
    const named = this.flowNode(p, node).package;
    if (named) {
      // A flow's own gate: a step before it wrote <package>.json {caption, files, ...}; the owner approves exactly that.
      const pkg = artifact(named);
      const files = (pkg.files || []).map(String);
      const gone = files.filter((f) => !fs.existsSync(f));
      if (!pkg.caption || gone.length) {
        return this.attention(p, `The package ${named}.json is incomplete: ${!pkg.caption ? 'no summary; ' : ''}${gone.length ? `missing files: ${gone.join(', ')}` : ''}`);
      }
      const h = crypto.createHash('sha256');
      h.update(String(pkg.caption), 'utf8');
      for (const f of files) h.update(fs.readFileSync(f));
      const shown = { ...pkg, files, sources: pkg.sources || [], target: p.teamName, content_hash: h.digest('hex') };
      delete shown.approval;
      fs.writeFileSync(path.join(p.runDir, `${named}.json`), JSON.stringify(shown, null, 2));
      const checks = pkg.checks || {};
      p.gate = { node, openedAt: Date.now(), file: `${named}.json`, package: shown, qa: { verdict: checks.verdict || 'pass', issues: checks.issues || 0 }, revisions: 0, context: context || null };
      p.status = 'awaiting_gate';
      this.note(p, 'Waiting for the owner: approve or cancel.');
      return;
    }
    const copy = artifact('copy_pack');
    const images = artifact('image_set');
    const research = artifact('research_pack');
    const qa = artifact('qa_report');
    const files = (images.files || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0)).map((f) => f.path);
    const missing = files.filter((f) => !fs.existsSync(f));
    if (!copy.caption || files.length === 0 || missing.length) {
      return this.attention(p, `The package is incomplete: ${!copy.caption ? 'no caption; ' : ''}${files.length === 0 ? 'no pictures; ' : ''}${missing.length ? `missing files: ${missing.join(', ')}` : ''}`);
    }
    const hash = crypto.createHash('sha256');
    hash.update(copy.caption, 'utf8');
    for (const f of files) hash.update(fs.readFileSync(f));
    const pkg = {
      caption: copy.caption,
      files,
      audience: 'Public',
      target: p.teamName,
      preview_sheet: images.preview_sheet || null,
      sources: [...new Set((research.items || []).flatMap((i) => i.source_urls || []))],
      content_hash: hash.digest('hex'),
    };
    fs.writeFileSync(path.join(p.runDir, 'publish_package.json'), JSON.stringify(pkg, null, 2));
    p.gate = { node, openedAt: Date.now(), package: pkg, qa: { verdict: qa.verdict, issues: (qa.issues || []).length }, revisions: (p.gate && p.gate.revisions) || 0, context: context || null };
    p.status = 'awaiting_gate';
    this.note(p, 'Waiting for the owner: approve, ask for changes, or cancel.');
  }

  /** The owner's decision at a gate. */
  decide(id, { decision, feedback } = {}) {
    const p = this.need(id);
    if (p.status !== 'awaiting_gate' || !p.gate) throw new Error('this run is not waiting for a decision');
    const node = p.gate.node;
    const text = String(feedback || '').trim();
    if (decision === 'cancel') {
      p.status = 'stopped';
      p.finishedAt = Date.now();
      p.gate = null;
      this.releaseStandby(p);
      this.note(p, 'The owner cancelled the run at the gate. Nothing was published.');
      this.changed(p);
      return this.toJSON(p);
    }
    if (decision === 'approve') {
      // Approval holds only for exactly what was shown.
      const gateFile = p.gate.file || 'publish_package.json';
      const pkgFile = path.join(p.runDir, gateFile);
      const pkg = readJson(pkgFile) || {};
      const hash = crypto.createHash('sha256');
      hash.update(String(pkg.caption || ''), 'utf8');
      for (const f of pkg.files || []) hash.update(fs.readFileSync(f));
      if (hash.digest('hex') !== p.gate.package.content_hash) throw new Error('the package changed after it was shown; it must be shown again');
      pkg.approval = { by: 'owner', at: new Date().toISOString(), content_hash: p.gate.package.content_hash, via: 'Tentacode gate' };
      fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
      p.status = 'running';
      p.gate = null;
      p.gateFile = gateFile;
      this.note(p, 'The owner approved the package.');
      const fromGate = p.graph.edges.filter((e) => e.from === node && this.onPath(p, e.to));
      const go = fromGate.find((e) => /approve/.test(e.when)) || fromGate.find((e) => !e.loop);
      this.go(p, go.to, node, `The owner approved ${gateFile} at the gate (content_hash ${pkg.approval.content_hash}). ${gateFile === 'publish_package.json' ? 'Publish exactly that package.' : 'Carry out exactly that.'}`);
      this.changed(p);
      return this.toJSON(p);
    }
    if (decision === 'change_text' || decision === 'change_design') {
      if (!text) throw new Error('say what should change');
      p.gate.revisions = (p.gate.revisions || 0) + 1;
      const limit = Number(p.limits.gate_revisions || 5);
      if (p.gate.revisions > limit) throw new Error(`the gate has sent this back ${limit} times; start a new run`);
      const to = decision === 'change_text' ? 'copywriter' : 'designer';
      if (!p.graph.nodes.some((n) => n.id === to)) throw new Error(`this run has no ${to}: its ${to === 'designer' ? 'video and pictures are made by the Fabricator from the template' : 'words come from the template'}`);
      const edge = p.graph.edges.find((e) => e.from === node && e.to === to);
      p.status = 'running';
      p.gate = null;
      this.note(p, `The owner asked for a change (${to}): ${text.slice(0, 200)}`);
      this.go(p, edge ? edge.to : to, node, `At the gate the owner asked for this change:\n${text}\nMake it, then write your outputs again.`);
      this.changed(p);
      return this.toJSON(p);
    }
    throw new Error('decision must be approve, change_text, change_design or cancel');
  }

  /**
   * Run the step that failed once more, with the same instructions and an
   * optional note on what changed (a browser that is now open, say). A step
   * after the owner's gate only runs again while the package still hashes to
   * what the owner approved: a retry never publishes anything they did not see.
   */
  retry(id, { note } = {}) {
    const p = this.need(id);
    if (!['failed', 'attention', 'stopped'].includes(p.status)) throw new Error('only a run that has stopped can be retried');
    const last = p.steps[p.steps.length - 1];
    // A run that stopped for the owner after a finished step (no way forward, say):
    // once the owner has fixed what was missing, carry on from that step.
    if (last && last.status === 'done' && p.status === 'attention') {
      p.status = 'running';
      p.error = null;
      p.finishedAt = null;
      this.note(p, `Continuing after ${last.agentName}${note ? `: ${String(note).trim().slice(0, 200)}` : ''}.`);
      this.next(p, last.node);
      this.changed(p);
      return this.toJSON(p);
    }
    if (!last || !['failed', 'stopped'].includes(last.status)) throw new Error('the last step did not fail, so there is nothing to retry');
    if (p.taken.some((t) => t.to === last.node && t.from.startsWith('gate_'))) {
      const pkg = readJson(path.join(p.runDir, p.gateFile || 'publish_package.json')) || {};
      const hash = crypto.createHash('sha256');
      hash.update(String(pkg.caption || ''), 'utf8');
      for (const f of pkg.files || []) hash.update(fs.readFileSync(f));
      if (!pkg.approval || pkg.approval.content_hash !== hash.digest('hex')) {
        throw new Error('the package no longer matches what the owner approved; it has to go back to the gate');
      }
    }
    const extra = String(note || '').trim();
    p.status = 'running';
    p.error = null;
    p.finishedAt = null;
    this.note(p, `Retrying ${last.agentName}${extra ? `: ${extra.slice(0, 200)}` : ''}.`);
    const context = [last.context, extra ? `This is a retry. Since the last attempt:\n${extra}` : 'This is a retry of a step that failed.'].filter(Boolean).join('\n\n');
    this.go(p, last.node, null, context);
    this.changed(p);
    return this.toJSON(p);
  }

  // ------------------------------------------------------------------ ending

  finish(p) {
    p.status = 'done';
    p.finishedAt = Date.now();
    this.releaseStandby(p);
    this.note(p, 'Run finished.');
    this.recordOnPathway(p);
  }

  // ---------------------------------------------------------------- pathways

  /** How a run went, as a pathway's history keeps it. */
  static runRecord(p) {
    const gate = p.log.find((e) => /Waiting for the owner/.test(e.text));
    return {
      run: p.id,
      goal: p.goal.slice(0, 160),
      startedAt: new Date(p.createdAt).toISOString(),
      status: p.status,
      steps: p.steps.length,
      costUsd: Math.round(p.costUsd * 100) / 100,
      toGateSeconds: gate ? Math.round((gate.ts - p.createdAt) / 1000) : null,
      totalSeconds: p.finishedAt ? Math.round((p.finishedAt - p.createdAt) / 1000) : null,
    };
  }

  recordOnPathway(p) {
    if (!p.pathwayFile) return;
    const g = readJson(p.pathwayFile);
    if (!g) return;
    g.runs = (g.runs || []).filter((r) => r.run !== p.id).concat(PipelineManager.runRecord(p));
    try {
      fs.writeFileSync(p.pathwayFile, JSON.stringify(g, null, 2));
    } catch {
      /* the run itself is unaffected */
    }
  }

  /**
   * Save the route a run took as a pathway: the nodes it visited (in first-visit order)
   * and every edge of the team's graph between them, loops included -- the brand guard's
   * fix rounds stay possible. It is kept as graph.json in the run's template folder; a run
   * without a template gets a new template named after it, listed in tentacode.json.
   */
  savePathway(id, { name } = {}) {
    const p = this.need(id);
    if (!p.steps.length) throw new Error('this run has no steps to save yet');
    const order = [];
    const add = (n) => {
      if (n && !order.includes(n) && p.graph.nodes.some((x) => x.id === n)) order.push(n);
    };
    add(p.graph.start);
    for (const t of p.taken) {
      add(t.from);
      add(t.to);
    }
    for (const s of p.steps) add(s.node);
    // A run stopped at the gate has not been past it yet: keep what the workflow does after an approval.
    if (p.gate || p.status === 'awaiting_gate') {
      for (let i = 0; i < order.length; i++) {
        for (const e of p.graph.edges) if (e.from === order[i] && !e.loop && /approve/.test(e.when || '')) add(e.to);
      }
    }
    const edges = p.graph.edges.filter((e) => order.includes(e.from) && order.includes(e.to));

    const teamDir = path.dirname(p.manifest);
    let tpl = p.template;
    const label = String(name || (tpl && tpl.name) || p.goal.split(/\s+/).slice(0, 6).join(' ')).trim().slice(0, 80);
    if (!tpl) {
      const deployFile = path.join(teamDir, 'tentacode.json');
      const deploy = readJson(deployFile) || {};
      const tid = slugify(label) || `pathway-${Date.now()}`;
      const dir = path.join(teamDir, 'templates', tid);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'template.json');
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, JSON.stringify({ id: tid, name: label, version: 1, use_when: p.goal.slice(0, 400), made_from: { run: p.id, run_folder: p.runDir }, steps: {} }, null, 2));
      }
      deploy.templates = (deploy.templates || []).filter((t) => t.id !== tid).concat({ id: tid, name: label, path: `templates/${tid}`, use_when: p.goal.slice(0, 200) });
      fs.writeFileSync(deployFile, JSON.stringify(deploy, null, 2));
      tpl = { id: tid, name: label, file: file.replace(/\\/g, '/') };
      p.template = tpl;
    }
    const graphFile = path.join(path.dirname(tpl.file), 'graph.json');
    const prev = readJson(graphFile) || {};
    const graph = {
      id: tpl.id,
      name: label,
      team: p.team,
      teamName: p.teamName,
      start: p.graph.start,
      nodes: order,
      edges,
      savedFrom: p.id,
      savedAt: new Date().toISOString(),
      runs: (prev.runs || []).filter((r) => r.run !== p.id).concat(PipelineManager.runRecord(p)),
    };
    fs.writeFileSync(graphFile, JSON.stringify(graph, null, 2));
    p.pathway = { name: label, nodes: order };
    p.pathwayFile = graphFile.replace(/\\/g, '/');
    this.note(p, `Saved as the pathway "${label}" (${order.length} steps).`);
    this.changed(p);
    return { pathway: graph, run: this.toJSON(p) };
  }

  attention(p, why) {
    p.status = 'attention';
    p.finishedAt = Date.now();
    this.releaseStandby(p);
    p.error = why;
    this.note(p, `Needs the owner: ${why}`);
    this.recordOnPathway(p);
  }

  fail(p, why) {
    p.status = 'failed';
    p.finishedAt = Date.now();
    this.releaseStandby(p);
    for (const [key, child] of this.scripts) if (key.startsWith(`${p.id}:`)) child.kill();
    p.error = why;
    this.note(p, `Stopped: ${why}`);
  }

  release(runId) {
    if (!runId || this.released.has(runId)) return;
    this.released.add(runId);
    setImmediate(() => this.runs.stop(runId));
  }

  /**
   * Append one of an agent's events to its log on disk, in the shape
   * `/runs/:id/events` serves. Runs live in the server's memory -- in a ring
   * buffer that drops the start of a long step -- so without this a restart (or
   * the desktop app updating) would leave the Map with a graph and no work
   * under it. Streaming fragments are left out: the finished messages carry the
   * same text and tool calls.
   */
  logEvent(p, run, type, payload, seq) {
    if (type === 'message' && payload && payload.event && payload.event.type === 'stream_event') return;
    try {
      const dir = path.join(DIR, p.id);
      if (!this.logDirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        this.logDirs.add(dir);
      }
      const n = seq || (this.logSeq.get(run.id) || 0) + 1;
      this.logSeq.set(run.id, n);
      fs.appendFileSync(path.join(dir, `${run.id}.jsonl`), `${JSON.stringify({ seq: n, type, payload, ts: Date.now() })}\n`);
    } catch {
      /* the live view still works; only the replay after a restart is lost */
    }
  }

  /** An agent's logged events (see logEvent), or null. */
  /**
   * The team run a recorded conversation belongs to, or null. Each agent of a team run writes a
   * transcript of its own, and in the list of conversations those look like separate one-agent
   * sessions; this ties one back to its run, so a view can show the whole crew instead.
   */
  ofSession(sessionId) {
    if (!sessionId) return null;
    if (!this.sessionIndex) this.sessionIndex = new Map(); // run id -> session id, once known
    for (const p of this.pipelines.values()) {
      for (const step of p.steps) {
        if (!step.runId) continue;
        let sid = this.sessionIndex.get(step.runId);
        if (sid === undefined) {
          sid = this.runs.get(step.runId)?.sessionId || null;
          if (!sid) {
            try {
              // The run's saved events start with its `init`, which names the session.
              const head = fs.readFileSync(path.join(DIR, p.id, `${step.runId}.jsonl`), 'utf8').slice(0, 20000);
              const m = /"sessionId":"([0-9a-f-]{36})"/.exec(head);
              sid = m ? m[1] : null;
            } catch {
              sid = null;
            }
          }
          // An agent still starting has no session yet: ask again next time.
          if (sid || step.status === 'done' || step.status === 'failed') this.sessionIndex.set(step.runId, sid);
        }
        if (sid === sessionId) return { pipelineId: p.id, node: step.node, agentName: step.agentName };
      }
    }
    return null;
  }

  savedEvents(runId) {
    for (const p of this.pipelines.values()) {
      const step = p.steps.find((s) => s.runId === runId);
      if (!step) continue;
      const base = path.join(DIR, p.id, runId);
      let events = null;
      try {
        events = fs
          .readFileSync(`${base}.jsonl`, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      } catch {
        // Runs from before the log existed were saved whole.
        const whole = readJson(`${base}.json`);
        if (whole) return whole;
        return null;
      }
      return {
        run: { id: runId, status: step.status === 'working' ? 'busy' : 'stopped', title: step.agentName, cwd: p.cwd, meta: { pipelineId: p.id, node: step.node } },
        cursor: events.length ? events[events.length - 1].seq : 0,
        events,
      };
    }
    return null;
  }

  stop(id) {
    const p = this.need(id);
    if (!ACTIVE.has(p.status)) return this.toJSON(p);
    for (const s of p.steps) {
      if (s.status === 'working') s.status = 'stopped';
      if (s.status === 'standby') s.status = 'skipped';
      if (s.runId) this.release(s.runId);
    }
    for (const [key, child] of this.scripts) if (key.startsWith(`${p.id}:`)) child.kill();
    p.status = 'stopped';
    p.finishedAt = Date.now();
    p.gate = null;
    this.note(p, 'Stopped by the owner.');
    this.changed(p);
    return this.toJSON(p);
  }

  remove(id) {
    const p = this.pipelines.get(id);
    if (!p) return false;
    if (ACTIVE.has(p.status)) throw new Error('stop the run before removing it');
    this.pipelines.delete(id);
    fs.rmSync(path.join(DIR, `${id}.json`), { force: true });
    fs.rmSync(path.join(DIR, id), { recursive: true, force: true });
    return true;
  }

  /** A file of a run, for the gate's preview. Only inside the run folder or a file the package lists. */
  file(id, wanted) {
    const p = this.need(id);
    const abs = path.resolve(String(wanted || ''));
    const inRun = abs.toLowerCase().startsWith(path.resolve(p.runDir).toLowerCase() + path.sep);
    const pkg = readJson(path.join(p.runDir, 'publish_package.json')) || {};
    const listed = [...(pkg.files || []), pkg.preview_sheet].filter(Boolean).some((f) => path.resolve(f).toLowerCase() === abs.toLowerCase());
    const deploy = readJson(path.join(path.dirname(p.manifest), 'tentacode.json')) || {};
    const live = (deploy.live_views || []).some((f) => path.resolve(String(f).replace(/^~(?=[\\/])/, os.homedir())).toLowerCase() === abs.toLowerCase());
    if (!inRun && !listed && !live) throw Object.assign(new Error('not a file of this run'), { status: 403 });
    if (!fs.existsSync(abs)) throw Object.assign(new Error('no such file'), { status: 404 });
    return abs;
  }
}

/** The templates a team's tentacode.json lists (see import-manifest.js), with their files resolved. */
function templatesOf(manifest) {
  const deploy = readJson(path.join(path.dirname(manifest), 'tentacode.json')) || {};
  return (deploy.templates || [])
    .map((t) => {
      const file = path.join(path.dirname(manifest), t.path || '', 'template.json').replace(/\\/g, '/');
      const g = readJson(path.join(path.dirname(file), 'graph.json'));
      const pathway = g && Array.isArray(g.nodes) ? { name: g.name, nodes: g.nodes, runs: (g.runs || []).length, savedAt: g.savedAt } : null;
      return { id: t.id, name: t.name || t.id, use_when: t.use_when || '', file, pathway };
    })
    .filter((t) => t.id && fs.existsSync(t.file));
}

module.exports = { PipelineManager, evaluate };
