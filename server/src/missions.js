'use strict';

/**
 * Missions: several agents working one goal.
 *
 *   goal ──▶ Planner ──▶ plan (a queue of tasks) ──▶ you approve
 *                                   │
 *            ┌──────────────────────┴───────────────────────┐
 *            ▼                                              ▼
 *        Builder (task 1)                              Builder (task 2)      … in parallel,
 *            │ "done"                                       │                 when their files
 *            ▼                                              ▼                 do not overlap
 *        Verifier (fresh context, assumes a bug)        Verifier
 *            │ pass ─▶ done                                 │
 *            └ fail ─▶ back to the same Builder with the issues, up to N attempts
 *
 * Three rules shape it:
 *
 *  1. The agent that does the work never verifies the work. Each review is a new
 *     process that has not seen the builder's reasoning, only the task and the
 *     result on disk.
 *  2. A task is finished when its check passes, not when an agent says so. The
 *     loop is: build, verify, and if it fails, the issues go back and it runs
 *     again. Only a pass -- or running out of attempts -- ends it.
 *  3. Two builders never share files. Parallel builders work in the same folder,
 *     so a task starts only when nothing running has claimed any of its files.
 *
 * Every agent is an ordinary Run (see runs.js): the Live tab can open it, the
 * Map can draw it, and a permission prompt reaches the user the same way. The
 * engine is a state machine driven by those runs' events; it holds no timers
 * and does nothing between events.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const DIR = path.join(config.DATA_DIR, 'missions');
const MAX_TASKS = 8;
const LOG_LIMIT = 200;

const MISSION = {
  UNDERSTANDING: 'understanding', // the goal is being said back in the crew's own words
  CONFIRMING: 'awaiting_understanding', // that reading is waiting for a yes, or a correction
  PLANNING: 'planning', // the planner is reading the project
  AWAITING: 'awaiting_approval', // a plan exists; nothing is built until you say so
  RUNNING: 'running',
  DONE: 'done', // every task passed its review
  ATTENTION: 'attention', // finished, but at least one task did not pass
  STOPPED: 'stopped',
  FAILED: 'failed', // no usable plan
};
const TASK = {
  TODO: 'todo',
  BUILDING: 'building',
  VERIFYING: 'verifying',
  DONE: 'done',
  FAILED: 'failed', // out of attempts: needs a person
  BLOCKED: 'blocked', // something it depends on failed
};
const ACTIVE = new Set([MISSION.UNDERSTANDING, MISSION.CONFIRMING, MISSION.PLANNING, MISSION.AWAITING, MISSION.RUNNING]);

// --------------------------------------------------------------- the protocol
// The reply formats live here, not in the agent definitions: a user can rewrite
// a role's instructions freely without being able to break what the engine parses.

const PLAN_FORMAT = `Reply with the plan as ONE JSON object in a \`\`\`json code block, and nothing after it:

\`\`\`json
{
  "summary": "one or two sentences: what will exist when this is done",
  "questions": ["only if the goal is ambiguous in a way that changes what is built"],
  "tasks": [
    {
      "id": "t1",
      "title": "short imperative title",
      "spec": "what to build, precisely enough that an agent who has not read this conversation can do it",
      "verify": "the observable pass/fail check",
      "files": ["relative/path/it/creates/or/changes.js"],
      "dependsOn": [],
      "agent": "the id of the builder that should do this task, from the list of builders if one is given"
    }
  ]
}
\`\`\`

Use between 1 and ${MAX_TASKS} tasks.`;

const VERDICT_FORMAT = `End your reply with your verdict as ONE JSON object in a \`\`\`json code block, and nothing after it:

\`\`\`json
{ "verdict": "pass", "summary": "what you checked and what you saw", "issues": [] }
\`\`\`

"verdict" is "pass" or "fail". On a fail, "issues" lists each problem: the file, what is wrong, what would be right.`;

/** The last JSON object in a reply: a fenced block if there is one, else the last balanced braces. */
function extractJson(text) {
  const src = String(text || '');
  const fenced = [...src.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const candidate of fenced.reverse()) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object') return value;
    } catch {
      /* try the next one */
    }
  }
  for (let end = src.lastIndexOf('}'); end >= 0; end = src.lastIndexOf('}', end - 1)) {
    let depth = 0;
    for (let i = end; i >= 0; i--) {
      if (src[i] === '}') depth++;
      else if (src[i] === '{' && --depth === 0) {
        try {
          const value = JSON.parse(src.slice(i, end + 1));
          if (value && typeof value === 'object') return value;
        } catch {
          /* not this span */
        }
        break;
      }
    }
  }
  return null;
}

const normFile = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();

/** Two tasks collide if either lists nothing (unknown reach), or one's path is, or contains, the other's. */
function filesOverlap(a, b) {
  if (!a.length || !b.length) return true;
  return a.some((x) => b.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
}

function parsePlan(text, builders = []) {
  const json = extractJson(text);
  if (!json || !Array.isArray(json.tasks)) throw new Error('the reply has no JSON object with a "tasks" list');
  const raw = json.tasks.filter((t) => t && typeof t === 'object' && (t.title || t.spec)).slice(0, MAX_TASKS);
  if (raw.length === 0) throw new Error('the plan has no tasks');
  const ids = new Map();
  raw.forEach((t, i) => ids.set(String(t.id || `t${i + 1}`), `t${i + 1}`));
  const tasks = raw.map((t, i) => ({
    id: `t${i + 1}`,
    title: String(t.title || t.spec).replace(/\s+/g, ' ').trim().slice(0, 140),
    spec: String(t.spec || t.title).trim().slice(0, 6000),
    verify: String(t.verify || '').trim().slice(0, 2000),
    files: (Array.isArray(t.files) ? t.files : []).map(normFile).filter(Boolean).slice(0, 40),
    dependsOn: (Array.isArray(t.dependsOn) ? t.dependsOn : [])
      .map((d) => ids.get(String(d)))
      .filter((d) => d && d !== `t${i + 1}`),
    // The builder the planner chose for this task; anything that is not a
    // known builder is dropped, and the mission's default builder does it.
    agent: builders.includes(String(t.agent || '').trim()) ? String(t.agent).trim() : null,
    status: TASK.TODO,
    attempts: 0,
    builderRunId: null,
    verifierRunId: null,
    builderSummary: null,
    verdicts: [],
    error: null,
  }));
  return {
    summary: String(json.summary || '').trim().slice(0, 1000),
    questions: (Array.isArray(json.questions) ? json.questions : []).map((q) => String(q).trim()).filter(Boolean).slice(0, 8),
    tasks,
  };
}

class MissionManager {
  /**
   * @param {object} opts
   * @param {import('./runs').RunManager} opts.runs
   * @param {import('./agents').AgentStore} opts.agents
   * @param {(mission: object) => void} [opts.onUpdate] called with the mission's JSON on every change
   */
  constructor({ runs, agents, onUpdate }) {
    this.runs = runs;
    this.agents = agents;
    this.onUpdate = onUpdate || (() => {});
    /** @type {Map<string, object>} */
    this.missions = new Map();
    /** runId -> { missionId, kind, taskId } for every run a mission started */
    this.roles = new Map();
    /** Runs the engine let go of itself. Whatever state they end in is not a task failure. */
    this.released = new Set();
    this.load();
    runs.subscribe((run, type, payload) => this.onRunEvent(run, type, payload));
  }

  // ------------------------------------------------------------- persistence

  load() {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      for (const file of fs.readdirSync(DIR)) {
        if (!file.endsWith('.json')) continue;
        try {
          const mission = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
          // Its agents were processes of a server that is gone.
          if (ACTIVE.has(mission.status)) {
            mission.status = MISSION.STOPPED;
            for (const t of mission.tasks || []) {
              if (t.status === TASK.BUILDING || t.status === TASK.VERIFYING) t.status = TASK.TODO;
            }
            this.note(mission, 'The server restarted while this mission was running; it was stopped.');
          }
          this.missions.set(mission.id, mission);
        } catch {
          /* an unreadable history file is not worth failing startup over */
        }
      }
    } catch {
      /* no history yet */
    }
  }

  save(mission) {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, `${mission.id}.json`), JSON.stringify(mission, null, 2));
    } catch (err) {
      console.error('[missions] could not save:', err.message);
    }
  }

  // ------------------------------------------------------------------ public

  list() {
    return [...this.missions.values()].sort((a, b) => b.createdAt - a.createdAt).map((m) => this.toJSON(m));
  }

  get(id) {
    const mission = this.missions.get(id);
    return mission ? this.toJSON(mission) : null;
  }

  create({ cwd, goal, maxParallel, maxAttempts, autoApprove, restate, roles } = {}) {
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const text = String(goal || '').trim();
    if (!text) throw new Error('a mission needs a goal');
    const pick = (kind) => {
      const agent = this.agents.forKind(kind, roles?.[kind]);
      if (!agent) throw new Error(`no ${kind} agent is defined`);
      return agent.id;
    };
    // "In My Own Words": on unless asked not to, and only if such an agent exists.
    const interpreter = restate === false ? null : this.agents.forKind('interpreter', roles?.interpreter);
    const mission = {
      id: crypto.randomUUID(),
      cwd,
      goal: text.slice(0, 8000),
      status: interpreter ? MISSION.UNDERSTANDING : MISSION.PLANNING,
      createdAt: Date.now(),
      finishedAt: null,
      settings: {
        maxParallel: Math.min(3, Math.max(1, Number(maxParallel) || 2)),
        maxAttempts: Math.min(4, Math.max(1, Number(maxAttempts) || 2)),
        autoApprove: Boolean(autoApprove),
        restate: Boolean(interpreter),
        roles: { interpreter: interpreter ? interpreter.id : null, planner: pick('planner'), builder: pick('builder'), verifier: pick('verifier') },
      },
      /** How the crew read the goal: { text, confirmed, rounds }. Null when that step was skipped. */
      understanding: null,
      interpreterRunId: null,
      plan: null,
      planRetries: 0,
      plannerRunId: null,
      tasks: [],
      /** Every run this mission has used, in order: what the Map draws as lanes. */
      runs: [],
      costUsd: 0,
      log: [],
      error: null,
    };
    this.missions.set(mission.id, mission);
    if (interpreter) {
      this.note(mission, 'Mission started. First the goal is said back in the crew’s own words.');
      try {
        const run = this.startAgent(mission, 'interpreter', null, `Understand: ${mission.goal}`);
        mission.interpreterRunId = run.id;
        run.send(`This is what I was asked, exactly as it was written:\n\n${mission.goal}\n\nProject folder: ${mission.cwd}\n\nSay back, in your own words, how you understand it.`);
      } catch (err) {
        // The restating is a help, never a dependency: without it, plan from the goal as written.
        this.note(mission, `Could not start In My Own Words (${err.message}); planning from the goal as written.`);
        this.startPlanning(mission);
      }
    } else {
      this.note(mission, 'Mission started.');
      this.startPlanning(mission);
    }
    this.changed(mission);
    return this.toJSON(mission);
  }

  /** Hand the goal -- and the confirmed reading of it, if there is one -- to the planner. */
  startPlanning(mission) {
    mission.status = MISSION.PLANNING;
    const read = mission.understanding && mission.understanding.confirmed ? mission.understanding.text : null;
    this.note(mission, 'The planner is reading the project.');
    try {
      const run = this.startAgent(mission, 'planner', null, `Plan: ${mission.goal}`);
      mission.plannerRunId = run.id;
      run.send(
        `Goal, as it was written:\n${mission.goal}\n\n${
          read ? `How the crew understood it. The person who asked has read this and confirmed it, so where it is more specific than the goal, follow it:\n${read}\n\n` : ''
        }Project folder: ${mission.cwd}\n\n${this.builderList()}Explore the project as far as you need to, then plan.\n\n${PLAN_FORMAT}`,
      );
    } catch (err) {
      mission.status = MISSION.FAILED;
      mission.error = err.message;
      mission.finishedAt = Date.now();
      this.note(mission, `Could not start the planner: ${err.message}`);
    }
  }

  /** "Yes, that is what I mean": planning starts from the confirmed reading. */
  confirmUnderstanding(id) {
    const mission = this.need(id);
    if (mission.status !== MISSION.CONFIRMING) throw new Error('this mission has no reading waiting to be confirmed');
    mission.understanding.confirmed = true;
    this.release(mission.interpreterRunId);
    this.note(mission, 'You confirmed how the crew understood the goal.');
    this.startPlanning(mission);
    this.changed(mission);
    return this.toJSON(mission);
  }

  /** "No, not quite": the same agent says it again with the correction. */
  correctUnderstanding(id, feedback) {
    const mission = this.need(id);
    if (mission.status !== MISSION.CONFIRMING) throw new Error('this mission has no reading waiting to be confirmed');
    const text = String(feedback || '').trim();
    if (!text) throw new Error('say what was misunderstood');
    const run = this.runs.get(mission.interpreterRunId);
    if (!run) throw new Error('In My Own Words is no longer running; start a new mission');
    run.send(`That is not quite what I meant:\n\n${text}\n\nSay the whole thing again, corrected.`);
    mission.status = MISSION.UNDERSTANDING;
    this.note(mission, `You corrected the reading: ${text.slice(0, 200)}`);
    this.changed(mission);
    return this.toJSON(mission);
  }

  /** Accept the plan: from here the builders start. */
  approve(id) {
    const mission = this.need(id);
    if (mission.status !== MISSION.AWAITING) throw new Error('this mission has no plan waiting for approval');
    this.begin(mission);
    return this.toJSON(mission);
  }

  /** Send the plan back to the planner with what should change. */
  revise(id, feedback) {
    const mission = this.need(id);
    if (mission.status !== MISSION.AWAITING) throw new Error('this mission has no plan waiting for approval');
    const text = String(feedback || '').trim();
    if (!text) throw new Error('say what should change');
    const planner = this.runs.get(mission.plannerRunId);
    if (!planner) throw new Error('the planner is no longer running; start a new mission');
    planner.send(`I reviewed the plan and want changes:\n\n${text}\n\nReply with the full revised plan.\n\n${PLAN_FORMAT}`);
    mission.status = MISSION.PLANNING;
    this.note(mission, `Plan sent back for changes: ${text.slice(0, 200)}`);
    this.changed(mission);
    return this.toJSON(mission);
  }

  stop(id) {
    const mission = this.need(id);
    if (!ACTIVE.has(mission.status)) return this.toJSON(mission);
    this.releaseAll(mission);
    for (const t of mission.tasks) {
      if (t.status === TASK.BUILDING || t.status === TASK.VERIFYING) t.status = TASK.TODO;
    }
    mission.status = MISSION.STOPPED;
    mission.finishedAt = Date.now();
    this.note(mission, 'Mission stopped. Its agents were stopped with it.');
    this.changed(mission);
    return this.toJSON(mission);
  }

  /** Give a task that did not pass another full set of attempts, with a new builder. */
  retryTask(id, taskId) {
    const mission = this.need(id);
    const task = mission.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('no such task');
    if (task.status !== TASK.FAILED && task.status !== TASK.TODO) throw new Error('only a task that did not pass can be retried');
    task.status = TASK.TODO;
    task.attempts = 0;
    task.error = null;
    task.builderRunId = null;
    task.verifierRunId = null;
    for (const t of mission.tasks) if (t.status === TASK.BLOCKED) t.status = TASK.TODO;
    mission.status = MISSION.RUNNING;
    mission.finishedAt = null;
    this.note(mission, `Retrying "${task.title}".`);
    this.schedule(mission);
    this.changed(mission);
    return this.toJSON(mission);
  }

  /** Forget a finished mission. */
  remove(id) {
    const mission = this.missions.get(id);
    if (!mission) return false;
    if (ACTIVE.has(mission.status)) throw new Error('stop the mission before removing it');
    this.missions.delete(id);
    try {
      fs.unlinkSync(path.join(DIR, `${id}.json`));
    } catch {
      /* never saved, or already gone */
    }
    return true;
  }

  // ---------------------------------------------------------------- internals

  need(id) {
    const mission = this.missions.get(id);
    if (!mission) {
      const err = new Error('mission not found');
      err.status = 404;
      throw err;
    }
    return mission;
  }

  note(mission, text) {
    mission.log.push({ ts: Date.now(), text });
    if (mission.log.length > LOG_LIMIT) mission.log.splice(0, mission.log.length - LOG_LIMIT);
  }

  changed(mission) {
    this.save(mission);
    this.onUpdate(this.toJSON(mission));
  }

  toJSON(mission) {
    return { ...mission, tasks: mission.tasks.map((t) => ({ ...t })), log: mission.log.slice(-60) };
  }

  /** The builders a planner may hand tasks to. */
  builders() {
    return this.agents.list().filter((a) => a.kind === 'builder');
  }

  /** That list as the planner is shown it; nothing when there is only one to choose from. */
  builderList() {
    const builders = this.builders();
    if (builders.length < 2) return '';
    return `Builders available (give each task to the one that fits it best, by id in the task's "agent"):\n${builders
      .map((a) => `- ${a.id}: ${a.description}`)
      .join('\n')}\n\n`;
  }

  /** Start one agent of a role for this mission, as an ordinary run. */
  startAgent(mission, kind, task, title) {
    // A task carries the builder the planner chose for it; the role's default
    // serves every other case, including a chosen builder that has since gone.
    const chosen = kind === 'builder' && task && task.agent ? this.agents.get(task.agent) : null;
    const agent = chosen && chosen.kind === 'builder' ? chosen : this.agents.forKind(kind, mission.settings.roles[kind]);
    if (!agent) throw new Error(`no ${kind} agent is defined`);
    const run = this.runs.create({
      cwd: mission.cwd,
      model: agent.model || undefined,
      effort: agent.effort || undefined,
      permissionMode: agent.permissionMode || undefined,
      title: `${agent.name} · ${String(title).replace(/\s+/g, ' ').slice(0, 90)}`,
      // The crew's identity, then this agent's role (see AgentStore.promptFor).
      systemPrompt: this.agents.promptFor ? this.agents.promptFor(agent) : agent.prompt,
      allowedTools: agent.allowedTools,
      disallowedTools: agent.disallowedTools,
      askTools: agent.askTools,
      mcpServers: agent.mcpServers,
      meta: {
        missionId: mission.id,
        taskId: task ? task.id : null,
        kind,
        agent: { id: agent.id, name: agent.name, glyph: agent.glyph },
      },
    });
    this.roles.set(run.id, { missionId: mission.id, kind, taskId: task ? task.id : null });
    mission.runs.push({
      runId: run.id,
      kind,
      taskId: task ? task.id : null,
      agent: { id: agent.id, name: agent.name, glyph: agent.glyph },
      startedAt: Date.now(),
    });
    return run;
  }

  /**
   * Stop a run the mission is finished with.
   *
   * Deferred, because this is usually called from inside that run's own `result`
   * event: stopping it there and then is undone a line later, when the run
   * finishes handling the event and marks itself idle -- after which its exit
   * reads as a crash. Marked released first and for good, so nothing the run
   * does on its way out is mistaken for the task failing.
   */
  release(runId) {
    if (!runId || this.released.has(runId)) return;
    this.released.add(runId);
    setImmediate(() => this.runs.stop(runId));
  }

  releaseAll(mission) {
    for (const r of mission.runs) this.release(r.runId);
  }

  begin(mission) {
    // The planner's job is over; its process would only hold one of the slots.
    this.release(mission.plannerRunId);
    mission.status = MISSION.RUNNING;
    this.note(mission, `Plan approved: ${mission.tasks.length} task${mission.tasks.length === 1 ? '' : 's'}.`);
    this.schedule(mission);
    this.changed(mission);
  }

  /** Start whatever can start now; close the mission if nothing is left. */
  schedule(mission) {
    if (mission.status !== MISSION.RUNNING) return;
    const byId = new Map(mission.tasks.map((t) => [t.id, t]));

    // A task whose dependency did not pass can never start.
    let moved = true;
    while (moved) {
      moved = false;
      for (const t of mission.tasks) {
        if (t.status !== TASK.TODO) continue;
        const dead = t.dependsOn.some((d) => [TASK.FAILED, TASK.BLOCKED].includes(byId.get(d)?.status));
        if (dead) {
          t.status = TASK.BLOCKED;
          moved = true;
        }
      }
    }

    const active = () => mission.tasks.filter((t) => t.status === TASK.BUILDING || t.status === TASK.VERIFYING);
    for (const task of mission.tasks) {
      if (active().length >= mission.settings.maxParallel) break;
      if (task.status !== TASK.TODO) continue;
      if (!task.dependsOn.every((d) => byId.get(d)?.status === TASK.DONE)) continue;
      // Builders share one working folder, so file claims must not collide.
      if (active().some((other) => filesOverlap(task.files, other.files))) continue;
      try {
        this.startBuild(mission, task);
      } catch (err) {
        // Most likely the run cap. Leave it queued: the next finished run reschedules.
        this.note(mission, `"${task.title}" is waiting to start: ${err.message}`);
        break;
      }
    }

    if (active().length === 0 && !mission.tasks.some((t) => t.status === TASK.TODO)) {
      const unfinished = mission.tasks.filter((t) => t.status !== TASK.DONE).length;
      mission.status = unfinished ? MISSION.ATTENTION : MISSION.DONE;
      mission.finishedAt = Date.now();
      this.releaseAll(mission);
      this.note(
        mission,
        unfinished
          ? `Finished with ${unfinished} task${unfinished === 1 ? '' : 's'} that did not pass review.`
          : 'Finished: every task passed its review.',
      );
    }
  }

  taskBrief(mission, task) {
    return [
      `Mission goal (for context only; other agents handle the other tasks):\n${mission.goal}`,
      `Your task: ${task.title}`,
      `Specification:\n${task.spec}`,
      task.files.length ? `Files this task owns:\n${task.files.map((f) => `- ${f}`).join('\n')}` : null,
      task.verify ? `The check it must pass:\n${task.verify}` : null,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  startBuild(mission, task) {
    const run = this.startAgent(mission, 'builder', task, task.title);
    task.builderRunId = run.id;
    task.status = TASK.BUILDING;
    task.attempts = 1;
    task.error = null;
    run.send(`${this.taskBrief(mission, task)}\n\nBuild this task now.`);
    this.note(mission, `Builder started on "${task.title}".`);
  }

  startVerify(mission, task) {
    const run = this.startAgent(mission, 'verifier', task, task.title);
    task.verifierRunId = run.id;
    task.status = TASK.VERIFYING;
    run.send(
      `${this.taskBrief(mission, task)}\n\nThe builder reports it is finished. Its summary (do not take it on trust):\n${task.builderSummary || '(no summary given)'}\n\nReview the work now.\n\n${VERDICT_FORMAT}`,
    );
    this.note(mission, `Verifier started on "${task.title}" (attempt ${task.attempts}).`);
  }

  failTask(mission, task, reason) {
    task.status = TASK.FAILED;
    task.error = reason;
    this.release(task.builderRunId);
    this.release(task.verifierRunId);
    this.note(mission, `"${task.title}" needs you: ${reason}`);
  }

  // ------------------------------------------------------------------- events

  onRunEvent(run, type, payload) {
    const role = this.roles.get(run.id);
    if (!role) return;
    const mission = this.missions.get(role.missionId);
    if (!mission) return;

    if (type === 'result') {
      if (typeof payload.costUsd === 'number') mission.costUsd += payload.costUsd;
      if (role.kind === 'interpreter') this.onUnderstood(mission, payload);
      else if (role.kind === 'planner') this.onPlan(mission, run, payload);
      else if (role.kind === 'builder') this.onBuilt(mission, role, payload);
      else if (role.kind === 'verifier') this.onVerdict(mission, role, run, payload);
      this.changed(mission);
      return;
    }

    // A run that died, or that someone stopped from the Live tab, mid-task.
    if (type === 'status' && (payload.status === 'stopped' || payload.status === 'error')) {
      if (this.released.has(run.id)) return;
      if (!ACTIVE.has(mission.status)) return;
      const why = payload.status === 'error' ? run.lastError || 'the agent process failed' : 'the agent was stopped';
      if (role.kind === 'interpreter') {
        // Losing the restating must not lose the mission: plan from the goal as written.
        if (mission.status === MISSION.UNDERSTANDING || mission.status === MISSION.CONFIRMING) {
          this.note(mission, `In My Own Words ended early (${why}); planning from the goal as written.`);
          this.startPlanning(mission);
        }
      } else if (role.kind === 'planner') {
        if (mission.status === MISSION.PLANNING || mission.status === MISSION.AWAITING) {
          mission.status = MISSION.FAILED;
          mission.error = `The planner ended before a plan was approved: ${why}`;
          mission.finishedAt = Date.now();
          this.note(mission, mission.error);
        }
      } else {
        const task = mission.tasks.find((t) => t.id === role.taskId);
        const mine = task && (task.builderRunId === run.id || task.verifierRunId === run.id);
        if (mine && (task.status === TASK.BUILDING || task.status === TASK.VERIFYING)) {
          this.failTask(mission, task, `${role.kind} ended early: ${why}`);
          this.schedule(mission);
        }
      }
      this.changed(mission);
    }
  }

  onUnderstood(mission, payload) {
    if (mission.status !== MISSION.UNDERSTANDING) return;
    const text = payload.isError ? '' : String(payload.result || '').trim();
    if (!text) {
      this.note(mission, 'In My Own Words gave no reading; planning from the goal as written.');
      this.release(mission.interpreterRunId);
      this.startPlanning(mission);
      return;
    }
    mission.understanding = { text: text.slice(0, 8000), confirmed: false, rounds: (mission.understanding ? mission.understanding.rounds : 0) + 1 };
    mission.status = MISSION.CONFIRMING;
    this.note(mission, 'The goal has been said back. Nothing is planned until you confirm or correct it.');
  }

  onPlan(mission, run, payload) {
    if (mission.status !== MISSION.PLANNING) return;
    try {
      if (payload.isError) throw new Error(`the planner's turn ended with an error (${payload.subtype || 'error'})`);
      const plan = parsePlan(payload.result, this.builders().map((a) => a.id));
      mission.plan = { summary: plan.summary, questions: plan.questions };
      mission.tasks = plan.tasks;
      this.note(mission, `Plan ready: ${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'}.`);
      // A planner that has questions is asking not to be run unattended.
      if (mission.settings.autoApprove && plan.questions.length === 0) this.begin(mission);
      else mission.status = MISSION.AWAITING;
    } catch (err) {
      if (mission.planRetries < 1) {
        mission.planRetries++;
        this.note(mission, `The plan could not be read (${err.message}); asking the planner again.`);
        try {
          run.send(`Your reply could not be used: ${err.message}.\n\n${PLAN_FORMAT}`);
          return;
        } catch {
          /* fall through to failing the mission */
        }
      }
      mission.status = MISSION.FAILED;
      mission.error = `No usable plan: ${err.message}`;
      mission.finishedAt = Date.now();
      this.release(mission.plannerRunId);
      this.note(mission, mission.error);
    }
  }

  onBuilt(mission, role, payload) {
    const task = mission.tasks.find((t) => t.id === role.taskId);
    if (!task || task.status !== TASK.BUILDING) return;
    if (payload.isError) {
      this.failTask(mission, task, `the builder's turn ended with an error (${payload.subtype || 'error'})`);
      this.schedule(mission);
      return;
    }
    task.builderSummary = String(payload.result || '').slice(0, 6000);
    try {
      this.startVerify(mission, task);
    } catch (err) {
      this.failTask(mission, task, `could not start a verifier: ${err.message}`);
      this.schedule(mission);
    }
  }

  onVerdict(mission, role, run, payload) {
    const task = mission.tasks.find((t) => t.id === role.taskId);
    if (!task || task.status !== TASK.VERIFYING || task.verifierRunId !== run.id) return;

    const json = payload.isError ? null : extractJson(payload.result);
    const verdict = json && typeof json.verdict === 'string' ? json.verdict.toLowerCase() : null;
    if (verdict !== 'pass' && verdict !== 'fail') {
      // No verdict is not a pass. Ask once more, then hand the task to a person.
      if (!run.askedAgain && !payload.isError) {
        run.askedAgain = true;
        try {
          run.send(`Your reply did not contain a verdict I can read.\n\n${VERDICT_FORMAT}`);
          return;
        } catch {
          /* fall through */
        }
      }
      this.failTask(mission, task, 'the verifier gave no verdict');
      this.schedule(mission);
      return;
    }

    const record = {
      attempt: task.attempts,
      verdict,
      summary: String(json.summary || '').slice(0, 2000),
      issues: (Array.isArray(json.issues) ? json.issues : []).map((i) => String(i).slice(0, 1000)).slice(0, 12),
      ts: Date.now(),
    };
    task.verdicts.push(record);
    // Each review is a fresh process; this one has given its answer.
    this.release(task.verifierRunId);

    if (verdict === 'pass') {
      task.status = TASK.DONE;
      this.release(task.builderRunId);
      this.note(mission, `"${task.title}" passed review${task.attempts > 1 ? ` on attempt ${task.attempts}` : ''}.`);
      this.schedule(mission);
      return;
    }

    if (task.attempts >= mission.settings.maxAttempts) {
      this.failTask(mission, task, `failed review ${task.attempts} time${task.attempts === 1 ? '' : 's'}`);
      this.schedule(mission);
      return;
    }

    // Back to the same builder: it still holds the context of what it did.
    const builder = this.runs.get(task.builderRunId);
    try {
      if (!builder) throw new Error('its builder is gone');
      task.attempts++;
      task.status = TASK.BUILDING;
      builder.send(
        `An independent reviewer rejected this work.\n\nReviewer's summary:\n${record.summary || '(none)'}\n\nIssues to fix:\n${
          record.issues.length ? record.issues.map((i) => `- ${i}`).join('\n') : '- (none listed; re-check the task against its specification)'
        }\n\nFix every issue, run the check again, then give a new summary. It will be reviewed again by a fresh reviewer.`,
      );
      this.note(mission, `"${task.title}" failed review; sent back to its builder (attempt ${task.attempts}).`);
    } catch (err) {
      this.failTask(mission, task, `could not send the review back: ${err.message}`);
      this.schedule(mission);
    }
  }
}

module.exports = { MissionManager, MISSION, TASK, extractJson, parsePlan, filesOverlap };
