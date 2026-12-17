'use strict';

/**
 * The crew's loop, as an MCP server (stdio) given to every crew conversation.
 *
 *   submit_plan   the planner records the plan: steps, each with the files it touches, an exact
 *                 spec a low-effort model can follow, and a check command that exits 0 only when
 *                 the step is right.
 *   run_check     a coder (or the tester) runs a step's check. Every run is an attempt: PASS ends
 *                 the step's loop, FAIL sends the coder back to fix it, and after LOOP_MAX failures
 *                 in a row the coder stops and reports to the lead, who re-plans or re-dispatches.
 *   plan_status   the lead (or anyone) sees every step's state.
 *   next_batch    the Scheduler: which steps the lead can send now (all in one message), which wait
 *                 for another step, which are queued for a retry and which are held for the lead.
 *
 * The Scheduler keeps code failures and "not available" apart. A check that times out, or cannot
 * reach something it needs (a refused connection, a rate limit, a busy database), is not the
 * coder's failure: it does not count towards the limit, and the step goes into the retry queue
 * with a growing delay (RETRY_MAX times), after which it is held for the lead. A step whose
 * "after" steps do not pass yet waits in the queue; the lead's gate refuses to send it early.
 *
 * The plan and the attempts live in one JSON file per run (TENTACODE_LOOP_FILE), which the lead's
 * gate also reads: a coder is only dispatched onto a step of the recorded plan. The calls themselves
 * are what the map's Loop view draws, so nothing else has to report progress.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');

const FILE = process.env.TENTACODE_LOOP_FILE || '';
const CWD = process.env.TENTACODE_RUN_CWD || process.cwd();
const LOOP_MAX = Math.max(1, Number(process.env.TENTACODE_LOOP_MAX) || 3);
const CHECK_TIMEOUT_S = 300;
const OUT_CHARS = 3000;
const RETRY_MAX = Math.max(0, Number(process.env.TENTACODE_LOOP_RETRIES ?? 2));
const RETRY_BASE_MS = Math.max(1000, Number(process.env.TENTACODE_LOOP_RETRY_MS) || 20000);
// Output that says the check could not reach something, rather than that the code is wrong.
const UNAVAILABLE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|Too Many Requests|Service Unavailable|Bad Gateway|Gateway Timeout|rate.?limit|EADDRINUSE|EBUSY|database is locked|could not start the check/i;

function load() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    s.queue = Array.isArray(s.queue) ? s.queue : [];
    return s;
  } catch {
    return { version: 0, goal: '', steps: [], attempts: [], queue: [] };
  }
}

// Coders at work, one marker file per step. Two ways one gets there: the lead's gate writes it when
// it lets a coder go onto a named step (removed by the server when that coder reports), and
// claim_step writes it when a pool coder takes the step (removed here when the step's check ends
// its loop). Creating the file is the claim: it either exists or it does not, so two coders never
// get the same step. A marker nobody removed (a coder that died) stops counting after STALE_MS.
const STALE_MS = 25 * 60 * 1000;
// A pool coder that took a step and then left it (measured 2026-12-14: one moved on after a failed
// check, and the step that needed it waited eight minutes) must not hold the plan up.
const POOL_IDLE_MS = Math.max(5000, Number(process.env.TENTACODE_LOOP_IDLE_MS) || 5 * 60 * 1000);
const markerOf = (id) => path.join(`${FILE}.inflight`, `${id}.json`);
function inflight() {
  const out = {};
  if (!FILE) return out;
  try {
    for (const f of fs.readdirSync(`${FILE}.inflight`)) {
      try {
        const e = JSON.parse(fs.readFileSync(path.join(`${FILE}.inflight`, f), 'utf8'));
        const limit = e?.pool && !e.checking ? POOL_IDLE_MS : STALE_MS;
        if (e?.step && Date.now() - (e.at || 0) < limit) out[e.step] = e;
      } catch {
        /* half written */
      }
    }
  } catch {
    /* none */
  }
  return out;
}
function mark(id, extra) {
  try {
    fs.mkdirSync(`${FILE}.inflight`, { recursive: true });
    const old = inflight()[id];
    if (!old) fs.rmSync(markerOf(id), { force: true }); // a stale one
    fs.writeFileSync(markerOf(id), JSON.stringify({ step: id, at: Date.now(), ...extra }), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}
const unmark = (id) => fs.rmSync(markerOf(id), { force: true });
/** A pool coder is alive on its step: keep its claim. */
function touch(id, checking) {
  try {
    const e = JSON.parse(fs.readFileSync(markerOf(id), 'utf8'));
    if (e?.pool) fs.writeFileSync(markerOf(id), JSON.stringify({ ...e, at: Date.now(), checking: Boolean(checking) }));
  } catch {
    /* no claim to keep */
  }
}

// A plan built with add_step is open while a planner is still adding steps. The server closes it
// (a marker file) when the last planner has reported.
// While a planner is at work the server keeps a ".planning" marker, so coders sent in the same
// message as the planner wait for its first step rather than find no plan and leave.
const planning = () => fs.existsSync(`${FILE}.planning`);
const closedMark = () => fs.existsSync(`${FILE}.closed`);
const isOpen = (state) => planning() || (Boolean(state.open) && !closedMark());

/** The line of a check's output that says what went wrong, for the Audit to compare failures by. */
function signature(out) {
  const lines = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /(error|assert|expected|fail|cannot|undefined|not ok|exception|traceback|refused|timed? ?out|stopped after)/i.test(l));
  return (hit || lines[lines.length - 1] || '').slice(0, 200);
}

const lastAttempt = (state, id) => {
  const mine = state.attempts.filter((a) => a.step === id);
  return mine[mine.length - 1] || null;
};
const passing = (state, id) => Boolean(lastAttempt(state, id)?.pass);

function save(state) {
  if (!FILE) return;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
}

// ------------------------------------------------------------------- plan

const ID = /^[A-Za-z0-9_-]{1,24}$/;

/**
 * A check that can never pass, whatever the code: its shell quoting does not close, or the script
 * inside `node -e` / `python -c` does not parse. Measured 2026-12-14: a planner tested a name
 * with an apostrophe, the apostrophe broke the quoting, and three coders and two re-plans were
 * spent on correct code. Parsing happens before anything runs, so the inline script is tried as it
 * stands: a missing module or a failed assertion is the check working; a SyntaxError is not.
 */
function tryShell(args, timeoutMs) {
  return new Promise((resolve) => {
    const { cmd } = shell();
    let out = '';
    let err = '';
    const child = spawn(cmd, args, { cwd: CWD, windowsHide: true });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', () => (clearTimeout(timer), resolve({ status: -1, out, err })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ status: code ?? -1, out, err })));
  });
}

async function brokenCheck(check) {
  if (!/bash|\/sh$/i.test(shell().cmd)) return null;
  try {
    const at = check.search(/\b(node\s+(-e|--eval|-p)|python3?\s+-c)\s/);
    const [syntax, inline] = await Promise.all([tryShell(['-n', '-c', check], 10000), at < 0 ? null : tryShell(['-c', check.slice(at)], 15000)]);
    if (syntax.status !== 0 && /syntax error|unexpected EOF|unexpected end of file/i.test(syntax.err)) return syntax.err.trim().split('\n')[0].slice(0, 160);
    const out = inline ? `${inline.err}\n${inline.out}` : '';
    if (/SyntaxError/.test(out) && /\[eval\]|\[stdin\]|File "<string>"/.test(out)) return (out.split('\n').find((l) => /SyntaxError/.test(l)) || 'SyntaxError in the inline script').trim().slice(0, 160);
  } catch {
    /* could not try it: let the step through */
  }
  return null;
}
const BROKEN = (where, why) =>
  `${where}: the check itself is broken, before any code exists (${why}). No code can pass it. The usual cause is a quote inside quotes (an apostrophe in a test string): keep such cases in the step's test file, or write the inline script with double quotes only, inside a single-quoted node -e`;

/** The command that runs a test file, by its kind. */
function runnerFor(p) {
  if (/\.(test|spec)\.(c|m)?js$|\.(c|m)?js$/.test(p)) return `node --test "${p}"`;
  if (/\.py$/.test(p)) return `python -m pytest -q "${p}"`;
  if (/\.(test|spec)\.tsx?$/.test(p)) return `npx vitest run "${p}"`;
  if (/\.php$/.test(p)) return `php vendor/bin/phpunit "${p}"`;
  return '';
}

/** Put a step's test file in place. Returns true when it had to be written (it was missing or had been changed). */
function placeTest(step) {
  if (!step.test) return false;
  const abs = path.resolve(CWD, step.test.path);
  try {
    if (crypto.createHash('sha256').update(fs.readFileSync(abs, 'utf8')).digest('hex') === step.test.hash) return false;
  } catch {
    /* not there yet */
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, step.test.content);
  return true;
}

/** A JavaScript test file that does not parse can never pass: say so when the step is recorded. */
async function brokenTest(step) {
  if (!step.test || !/\.(c|m)?js$/.test(step.test.path)) return null;
  const r = await new Promise((resolve) => {
    let err = '';
    const child = spawn(process.execPath, ['--check', path.resolve(CWD, step.test.path)], { cwd: CWD, windowsHide: true });
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill(), 15000);
    child.on('error', () => (clearTimeout(timer), resolve({ status: 0, err: '' })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ status: code ?? 0, err })));
  });
  if (r.status !== 0 && /SyntaxError/.test(r.err)) return (r.err.split('\n').find((l) => /SyntaxError/.test(l)) || 'SyntaxError').trim().slice(0, 160);
  return null;
}

/** One step as given, cleaned; what is wrong with it goes into `problems`. */
function cleanStep(s, fallbackId, problems) {
  const id = String(s?.id || fallbackId).trim();
  const where = `step ${id}`;
  if (!ID.test(id)) problems.push(`${where}: the id must be short letters/digits (like s1)`);
  const files = (Array.isArray(s?.files) ? s.files : [s?.files]).map((f) => String(f || '').trim()).filter(Boolean);
  if (!files.length) problems.push(`${where}: name the file(s) it changes`);
  let spec = String(s?.spec || '').trim();
  // With a test file the test IS the plan (the owner's design, 2026-12-15: plan text was 27% of what
  // the lead wrote, repeated the test in words, and once told the coder to do the wrong thing).
  // A spec is then only a note for what a test cannot show.
  const tested = Boolean(s?.test?.content);
  if (!tested && spec.length < 40) problems.push(`${where}: the spec is too short for a low-effort coder to follow (say exactly what to write: names, signatures, behaviour, edge cases)`);
  let check = String(s?.check || '').trim();
  // The step's test as a FILE, written by whoever wrote the plan (the guide's "locked executable
  // tests"): the Scheduler saves it, the check runs it, and nobody may change it afterwards. A
  // test in a file cannot be broken by shell quoting, which an inline check can.
  let test = null;
  if (s?.test && (s.test.path || s.test.content)) {
    const tp = String(s.test.path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const content = String(s.test.content || '');
    const rel = path.relative(CWD, path.resolve(CWD, tp));
    if (!tp || !content.trim()) problems.push(`${where}: a test needs both a path and its content`);
    else if (rel.startsWith('..') || path.isAbsolute(rel)) problems.push(`${where}: the test file must be inside the project folder`);
    else if (files.map((x) => x.replace(/\\/g, '/').replace(/^\.\//, '')).includes(tp)) problems.push(`${where}: the test file is yours, not the coder's: leave ${tp} out of "files"`);
    else {
      test = { path: tp, content: content.endsWith('\n') ? content : `${content}\n` };
      test.hash = crypto.createHash('sha256').update(test.content).digest('hex');
      if (!check) check = runnerFor(tp);
      if (!check) problems.push(`${where}: give the check command that runs ${tp} (no test runner is known for that kind of file)`);
    }
  } else if (!check) problems.push(`${where}: give a test file ("test": path and content) or a check command that exits 0 only when this step is right`);
  const after = (Array.isArray(s?.after) ? s.after : s?.after ? [s.after] : []).map(String);
  const timeout = Math.round(Number(s?.timeout_s));
  if (tested && spec) spec = `Note from the lead: ${spec}`;
  if (tested) spec = `${spec ? `${spec}\n` : ''}The test file is the specification: write ${files.join(', ')} so that it passes. Names, exports and behaviour are exactly what the test uses and what the request says for this part; where they leave something open, choose the simplest correct thing.`;
  const step = { id, title: String(s?.title || '').trim() || (tested ? files.map((x) => x.split('/').pop()).join(', ') : spec.slice(0, 60)), files, spec, check, after };
  if (test) step.test = test;
  const reads = (Array.isArray(s?.reads) ? s.reads : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8);
  if (reads.length) step.reads = reads;
  if (timeout >= 5 && timeout <= 1800) step.timeout_s = timeout;
  return step;
}

/**
 * The planner records one step, and a waiting pool coder takes it at once: coders work while the
 * rest of the plan is still being written. Several planners may add to the same plan.
 *
 * Which plan it lands in: a plan whose steps all pass is finished work, so the next step starts a
 * new plan; otherwise it joins the current one (and replaces a step of the same id: a re-plan).
 * "after" may name a step another planner has not recorded yet; the step waits for it.
 */
const WHOLE_FILE_MAX = 48 * 1024;
async function addStep(args) {
  const problems = [];
  const step = cleanStep(args, '', problems);
  if (args.agent) step.agent = true; // a module for an agent coder (dispatch): it edits in place
  const broken = step.check && !problems.length ? await brokenCheck(step.check) : null;
  if (broken) problems.push(BROKEN(`step ${step.id}`, broken));
  // A worker coder answers with the whole file and is shown at most WHOLE_FILE_MAX of it: a
  // longer file would come back cut short (found on 2026-12-15 before it happened: Tentacode's
  // own styles.css is 69 KB).
  if (POOL_CHAIN.length && !args.agent) {
    for (const f of step.files || []) {
      let size = 0;
      try {
        size = fs.statSync(path.resolve(CWD, f)).size;
      } catch {
        /* a new file */
      }
      if (size > WHOLE_FILE_MAX) problems.push(`step ${step.id}: ${f} is ${Math.round(size / 1024)} KB, and a worker coder rewrites a file whole: it cannot do one over ${WHOLE_FILE_MAX / 1024} KB. Put the new code in a NEW file (imported from a small file), or give a change inside this file to the builder (order "BUILD")`);
    }
  }
  if (step.test && !problems.length) {
    placeTest(step);
    const bad = await brokenTest(step);
    if (bad) {
      fs.rmSync(path.resolve(CWD, step.test.path), { force: true });
      problems.push(`step ${step.id}: the test file ${step.test.path} does not parse (${bad}): no code can pass it. Fix the test and add the step again`);
    }
  }
  if (!step.id) problems.push('give the step an id (s1, s2...)');
  if (step.after.includes(step.id)) problems.push(`step ${step.id}: it cannot come after itself`);
  if (problems.length) return { isError: true, text: `Step not recorded. Fix and add it again:\n- ${problems.join('\n- ')}` };
  let state = load();
  // A closed plan is finished work when all its steps pass, or when the user has since sent a new
  // message (the server leaves a ".fresh" marker at the start of each turn): the next step then
  // starts a new plan instead of joining leftovers.
  const closed = !state.open || closedMark();
  const fresh = fs.existsSync(`${FILE}.fresh`);
  fs.rmSync(`${FILE}.fresh`, { force: true });
  const finished = state.steps.length > 0 && closed && (fresh || state.steps.every((s) => passing(state, s.id)));
  if (!state.steps.length || finished) state = { version: (state.version || 0) + 1, goal: '', steps: [], attempts: [], queue: [], defects: state.defects || [], at: new Date().toISOString() };
  for (const d of state.defects || []) d.open = false;
  fs.rmSync(`${FILE}.closed`, { force: true });
  state.open = true;
  if (args.goal && !state.goal) state.goal = String(args.goal).trim();
  const at = state.steps.findIndex((s) => s.id === step.id);
  let note = '';
  if (at >= 0) {
    state.steps[at] = step;
    state.attempts = state.attempts.filter((a) => a.step !== step.id);
    state.queue = state.queue.filter((q) => q.step !== step.id);
    unmark(step.id);
    note = ' (replacing the earlier step of that id: its attempts start again)';
  } else state.steps.push(step);
  save(state);
  setImmediate(pump);
  const unknown = step.after.filter((a) => !state.steps.some((s) => s.id === a));
  return {
    text: `Step ${step.id} recorded in plan v${state.version}${note}: ${state.steps.length} step(s) so far. A waiting coder takes it now.${unknown.length ? ` It waits for ${unknown.join(', ')}, not recorded yet: make sure that step is added.` : ''}\nAdd the next step. When every step is added, answer the lead in a few lines (the step ids, the risks or open questions): the plan closes when you report.`,
  };
}

async function submitPlan(args) {
  const steps = Array.isArray(args.steps) ? args.steps : [];
  const problems = [];
  if (!steps.length) problems.push('the plan has no steps');
  const seen = new Set();
  const clean = steps.map((s, i) => {
    const step = cleanStep(s, `s${i + 1}`, problems);
    if (seen.has(step.id)) problems.push(`step ${step.id}: the id is used twice`);
    seen.add(step.id);
    return step;
  });
  for (const s of clean) for (const a of s.after) if (!seen.has(a)) problems.push(`step ${s.id}: "after" names ${a}, which is not a step`);
  const tried = problems.length ? [] : await Promise.all(clean.map((st) => (st.check ? brokenCheck(st.check) : null)));
  tried.forEach((why, i) => why && problems.push(BROKEN(`step ${clean[i].id}`, why)));
  if (!problems.length)
    for (const st of clean) {
      if (!st.test) continue;
      placeTest(st);
      const bad = await brokenTest(st);
      if (bad) problems.push(`step ${st.id}: the test file ${st.test.path} does not parse (${bad}): no code can pass it`);
    }
  if (problems.length) return { isError: true, text: `Plan not recorded. Fix and submit again:\n- ${problems.join('\n- ')}` };

  const prev = load();
  const state = { version: (prev.version || 0) + 1, goal: String(args.goal || '').trim(), steps: clean, attempts: [], queue: [], open: false, at: new Date().toISOString() };
  fs.rmSync(`${FILE}.closed`, { force: true });
  fs.rmSync(`${FILE}.fresh`, { force: true });
  save(state);
  setImmediate(pump);
  const lines = clean.map((s) => `${s.id}  ${s.title}  [${s.files.join(', ')}]${s.after.length ? `  after ${s.after.join(', ')}` : ''}`);
  return {
    text: [
      `Plan v${state.version} recorded: ${clean.length} step(s).`,
      ...lines,
      '',
      'For the lead: call mcp__loop__next_batch: the Scheduler names the steps to send now. Send each to a coder with "STEP <id>" at the start of its prompt, the whole batch in ONE message (they run at the same time). Each coder loops on its step\'s check until it passes.',
    ].join('\n'),
  };
}

// ------------------------------------------------------------------ check

function shell() {
  if (process.platform !== 'win32') return { cmd: '/bin/sh', flag: '-c' };
  const candidates = [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].filter(Boolean);
  const bash = candidates.find((p) => fs.existsSync(p));
  return bash ? { cmd: bash, flag: '-c' } : { cmd: process.env.ComSpec || 'cmd.exe', flag: '/c' };
}

function runCommand(command, timeoutS = CHECK_TIMEOUT_S) {
  return new Promise((resolve) => {
    const { cmd, flag } = shell();
    const started = Date.now();
    let out = '';
    let timedOut = false;
    const child = spawn(cmd, [flag, command], { cwd: CWD, windowsHide: true, env: process.env });
    const add = (d) => {
      out += d;
      if (out.length > 200000) out = out.slice(-100000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      out += `\n[check stopped after ${timeoutS} s]`;
      child.kill();
    }, timeoutS * 1000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: `could not start the check: ${err.message}`, ms: Date.now() - started, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out, ms: Date.now() - started, timedOut });
    });
  });
}

/** What a finished check means: the code is right, wrong, or the check could not do its job. */
function kindOf(res) {
  if (res.code === 0 && !res.timedOut) return 'pass';
  if (res.timedOut) return 'timeout';
  return UNAVAILABLE.test(res.out) ? 'unavailable' : 'fail';
}

/**
 * The Scheduler's part of a check: keep the step's queue entry in line with what just happened.
 * Returns the entry (or null) so the reply can say what was queued.
 */
// An agent on a module fixes in small steps and shares the project's check with the other
// agents (a failure may be theirs): it gets more tries than a coder with a test of its own.
const AGENT_LOOP_MAX = Math.max(1, Number(process.env.TENTACODE_AGENT_LOOP_MAX) || 6);
const limitOf = (state, id) => (state.steps.find((x) => x.id === id)?.agent ? AGENT_LOOP_MAX : LOOP_MAX);

// One run of a command at a time: two agents whose check is the same build must not run it
// together (they write the same output folder). `reuse` (verify_all) runs each command once.
const cmdLocks = new Map();
async function runLocked(command, timeoutS, reuse) {
  const before = cmdLocks.get(command) || Promise.resolve();
  let release;
  const mine = new Promise((r) => (release = r));
  cmdLocks.set(command, before.then(() => mine));
  await before;
  try {
    if (reuse && reuse.has(command)) return reuse.get(command);
    const res = await runCommand(command, timeoutS);
    if (reuse) reuse.set(command, res);
    return res;
  } finally {
    release();
  }
}

function schedule(state, id, kind, failsInRow) {
  const prev = state.queue.find((q) => q.step === id) || null;
  state.queue = state.queue.filter((q) => q.step !== id);
  const at = new Date().toISOString();
  let entry = null;
  if (kind === 'timeout' || kind === 'unavailable') {
    const retries = (prev && (prev.reason === 'timeout' || prev.reason === 'unavailable') ? prev.retries || 0 : 0) + 1;
    entry = retries <= RETRY_MAX ? { step: id, reason: kind, retries, due: Date.now() + RETRY_BASE_MS * 2 ** (retries - 1), at } : { step: id, reason: 'exhausted', was: kind, retries: retries - 1, due: null, at };
  } else if (kind === 'fail' && failsInRow >= limitOf(state, id)) {
    entry = { step: id, reason: 'limit', due: null, at };
  }
  if (entry) state.queue.push(entry);
  return entry;
}

async function runCheck(args) {
  const state = load();
  const id = String(args.step || args.id || args.step_id || '').trim();
  const step = state.steps.find((s) => s.id === id);
  if (!step) {
    const ids = state.steps.map((s) => s.id).join(', ') || 'none: no plan recorded yet';
    return { isError: true, text: `No step "${id}" in the plan (steps: ${ids}). Give the step id from your STEP line.` };
  }
  const command = step.check;
  const restored = placeTest(step);
  const verifying = args.by === 'tester' || args.by === 'verify';
  // A pool coder took this step from claim_step, and goes back there when the step's loop ends.
  const pool = Boolean(inflight()[id]?.pool);
  // A step may be written while the steps it comes after are still in work: only its check waits.
  // Modules that share this very check are judged by it together (sharedCheck): one of them does
  // not wait for another of them to pass first.
  const deps = Array.isArray(args.sameCheck) ? step.after.filter((a) => !args.sameCheck.includes(a)) : step.after;
  if (!verifying && deps.length) {
    const deadline = Date.now() + DEPS_WAIT_MS;
    for (;;) {
      const st = load();
      const open = deps.filter((a) => !passing(st, a));
      if (!open.length) break;
      const stuck = open.filter((a) => st.queue.some((q) => q.step === a && !q.due));
      if (stuck.length) {
        if (pool) unmark(id);
        return { text: `BLOCKED  step ${id}: it needs ${stuck.join(', ')}, held for the lead. Not counted as a failure. ${pool ? 'Leave this step and call claim_step for another.' : 'Stop and report this line to the lead.'}` };
      }
      const at = inflight();
      const idle = open.filter((a) => !at[a] && !st.queue.some((q) => q.step === a && q.due > Date.now()));
      if (pool && idle.length) {
        unmark(id);
        return { text: `FREE AGAIN  step ${idle.join(', ')}, which step ${id} needs, is not being worked on by anyone. Step ${id} goes back to the plan (your files stay). Call claim_step now (previous: "none"): it gives you ${idle[0]} first.` };
      }
      touch(id, true);
      if (Date.now() > deadline) return { text: `WAITING  step ${id}: ${open.join(', ')} ${open.length === 1 ? 'has' : 'have'} not passed yet, so the check has not run. Not counted as a failure. Call run_check again.` };
      await sleep(1500);
    }
  }
  if (!verifying) touch(id, true);
  // `given`: the command has just been run for all the modules that share it; this records it for one.
  const res = args.given || (await runLocked(command, step.timeout_s || CHECK_TIMEOUT_S, args.reuse));
  if (!verifying) touch(id, false);
  const kind = kindOf(res);
  const pass = kind === 'pass';
  // Read again: other coders' checks ran (and saved) while this one did.
  const now = load();
  const mine = now.attempts.filter((a) => a.step === id);
  // Only real failures count towards the limit: a timeout or an unreachable service is the
  // Scheduler's to retry, not the coder's to fix.
  let streak = 0;
  for (let i = mine.length - 1; i >= 0 && !mine[i].pass; i--) if (!mine[i].kind || mine[i].kind === 'fail') streak++;
  const n = mine.length + 1;
  const failsInRow = kind === 'fail' ? streak + 1 : 0;
  const attempt = { step: id, n, pass, kind, code: res.code, ms: res.ms, by: String(args.by || ''), at: new Date().toISOString() };
  if (!pass) {
    attempt.sig = signature(res.out);
    attempt.tail = res.out.slice(-800);
  }
  now.attempts.push(attempt);
  const queued = schedule(now, id, kind, failsInRow);
  save(now);
  // The step's loop is over (it passed, or it went to the queue): a pool coder's claim ends with it.
  const over = pass || Boolean(queued);
  if (pool && over && !verifying) unmark(id);

  const secs = `${(res.ms / 1000).toFixed(1)}s`;
  const tail = res.out.length > OUT_CHARS ? `...${res.out.slice(-OUT_CHARS)}` : res.out;
  const inS = (q) => Math.max(0, Math.round((q.due - Date.now()) / 1000));
  // What the caller does when this step is over: a pool coder takes the next one, a coder sent
  // onto this step alone reports.
  const then = pool ? 'Note this line for your report, then call claim_step for your next step.' : 'Stop and report this line to the lead.';
  let head;
  let next;
  if (pass) {
    head = `PASS  step ${id}, attempt ${n} (exit 0, ${secs})`;
    next = pool ? `The step passes its check. ${then}` : 'The step passes its check. Report to the lead: files changed and this PASS line.';
  } else if (kind === 'timeout' || kind === 'unavailable') {
    head =
      kind === 'timeout'
        ? `TIMEOUT  step ${id}, attempt ${n}: the check did not finish in ${step.timeout_s || CHECK_TIMEOUT_S} s (not counted as a failure)`
        : `UNAVAILABLE  step ${id}, attempt ${n}: the check could not reach something it needs (not counted as a failure; exit ${res.code}, ${secs})`;
    next =
      queued.reason === 'exhausted'
        ? `Retries used up (${queued.retries} of ${RETRY_MAX}): the Scheduler holds step ${id} for the lead. ${then}`
        : kind === 'timeout'
          ? `If the output shows your code hangs (an endless loop, a server that never exits), fix that and call run_check again. Otherwise the Scheduler queued step ${id} for retry ${queued.retries} of ${RETRY_MAX}, due in ${inS(queued)} s. ${then}`
          : `The Scheduler queued step ${id} for retry ${queued.retries} of ${RETRY_MAX}, due in ${inS(queued)} s. ${then}`;
  } else {
    const max = limitOf(now, id);
    head = `FAIL  step ${id}, attempt ${n}, ${failsInRow} of ${max} in a row (exit ${res.code}, ${secs})`;
    next =
      failsInRow >= max
        ? `LIMIT: ${max} failed attempts in a row. Do not keep changing the code. The Scheduler holds step ${id} for the lead. ${pool ? 'Note what you tried and the output below for your report, then call claim_step for your next step.' : 'Stop here and report to the lead: what you tried and the output below.'}`
        : 'Fix the code (not the check) and call run_check again.';
  }
  if (args.brief) return { head, pass, kind, tail: tail.trim().slice(-700) };
  const lock = restored ? `\n(The test file ${step.test.path} had been changed or removed: it was put back as written. Tests are read-only: change the code.)` : '';
  return { text: `${head}\n$ ${command}\n${tail.trim() || '(no output)'}${lock}\n\n${next}` };
}

// ------------------------------------------------------------------ the pool

const DEPS_WAIT_MS = 4 * 60 * 1000;
const CLAIM_WAIT_MS = 100 * 1000;
const NO_PLAN_GRACE_MS = Math.max(0, Number(process.env.TENTACODE_LOOP_GRACE_MS ?? 20000));

// ------------------------------------------------------------------ the board
//
// What one agent would otherwise have to write out for another is kept here and read by the one
// who needs it. The server saves the user's message as it was typed (<loop file>.request.txt), the
// reviewer files its defects with `report`, and `brief` hands each role what it needs: so the
// lead's orders are one word ("PLAN", "POOL", "REVIEW", "FIX") and nobody retells anything.

const REQUEST_CHARS = 8000;
function request() {
  try {
    return fs.readFileSync(`${FILE}.request.txt`, 'utf8').trim();
  } catch {
    return '';
  }
}
function requestBlock(cap = REQUEST_CHARS) {
  const r = request();
  if (!r) return '';
  return `THE USER'S REQUEST, in their own words:\n<<<\n${r.length > cap ? `${r.slice(0, cap)}\n[cut here: call brief for all of it]` : r}\n>>>`;
}
const openDefects = (state) => (state.defects || []).filter((d) => d.open);

function brief(args) {
  const role = String(args.role || '').toLowerCase();
  const state = load();
  const req = requestBlock(60000) || 'No request text was saved for this turn: ask the lead what is wanted.';
  const files = [...new Set(state.steps.flatMap((x) => x.files))];
  const status = state.steps.length ? planStatus().text : 'No plan is recorded.';
  if (role === 'planner') {
    const d = openDefects(state);
    return {
      text: [
        req,
        '',
        d.length
          ? `DEFECTS the reviewer found in the finished work (plan the fixes: one step per file touched, re-using that file's step id, each with a check that fails on the defect):\n${d.map((x) => `${x.n}. ${x.file || '(no file named)'}${x.step ? ` [step ${x.step}]` : ''}: ${x.what}${x.input ? `\n   shown by: ${x.input}` : ''}`).join('\n')}`
          : 'No open defects: plan the request.',
        '',
        `THE PLAN SO FAR:\n${status}`,
      ].join('\n'),
    };
  }
  if (role === 'reviewer') {
    return {
      text: [
        req,
        '',
        files.length ? `FILES the crew changed (read these, with the request):\n${files.join('\n')}` : 'No plan is recorded: find the changed files yourself (the newest files in the folder).',
        '',
        `THE PLAN AND ITS CHECKS:\n${status}`,
        '',
        'File every real defect with the tool `report` (one call, all defects). Then answer the lead in ONE line: "CLEAN" or "DEFECTS <how many>".',
      ].join('\n'),
    };
  }
  if (role === 'coder') return { text: 'Your work comes from claim_step (or get_step, when your order names a step): call that.' };
  // The builder, the tester, the scout, the lead: the request and where the plan stands.
  return { text: [req, '', `THE PLAN SO FAR:\n${status}`].join('\n') };
}

/** The reviewer's defects, filed once, read by the planner through brief: nobody retypes them. */
function report(args) {
  const list = Array.isArray(args.defects) ? args.defects : [];
  const state = load();
  const clean = list
    .map((d) => ({ file: String(d?.file || '').trim(), step: String(d?.step || '').trim() || null, what: String(d?.what || '').trim(), input: String(d?.input || '').trim() }))
    .filter((d) => d.what);
  const base = (state.defects || []).length;
  state.defects = [...(state.defects || []), ...clean.map((d, i) => ({ n: base + i + 1, ...d, open: true, at: new Date().toISOString() }))];
  save(state);
  if (!clean.length) return { text: 'No defects filed. Answer the lead in one line: "CLEAN".' };
  return { text: `${clean.length} defect(s) filed for the planner. Answer the lead in one line: "DEFECTS ${clean.length}". Do not repeat them: the planner reads them from the board.` };
}

const stepText = (s) => [`STEP ${s.id}: ${s.title}`, `Files: ${s.files.join(', ')}`, s.after.length ? `After: ${s.after.join(', ')}` : null, '', 'Spec:', s.spec, '', `Check (run it with run_check, step "${s.id}"): ${s.check}`, s.test ? `\nYour code must pass this test file, ${s.test.path}. It is read-only: never change it.\n<<<\n${s.test.content}>>>` : null, requestBlock() ? `\n${requestBlock()}\nThe request is for reference: do only this step, exactly as the request and the spec say.` : null].filter((x) => x !== null).join('\n');

/**
 * Which step a free coder takes, and whether the pool is done.
 *   ready   nobody on it, not passing, not held, a queued retry is due, and every step it comes
 *           after passes;
 *   early   the same, except that the steps it comes after are still in work: it is written now,
 *           and its check waits (run_check) for them.
 * The pool is done when the plan is closed and no step is left that anyone could still take.
 */
function pickStep(state, blocked = null) {
  const running = inflight();
  const now = Date.now();
  const held = (id) => state.queue.some((q) => q.step === id && !q.due);
  const free = state.steps.filter((s) => !running[s.id] && !passing(state, s.id) && !held(s.id));
  const due = free.filter((s) => !state.queue.some((q) => q.step === s.id && q.due > now)).filter((s) => !(blocked && blocked(s)));
  const ready = due.find((s) => s.after.every((a) => passing(state, a)));
  if (ready) return { step: ready };
  const early = due.find((s) => s.after.every((a) => passing(state, a) || running[a]));
  if (early) return { step: early, early: true };
  // Nothing to take now. Could anything still come? A step can still be done if nothing it needs
  // (directly or further down) is held or missing.
  const byId = new Map(state.steps.map((s) => [s.id, s]));
  const doable = (id, seen = new Set()) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const s = byId.get(id);
    if (!s) return isOpen(state); // not recorded: only a planner still writing can bring it
    if (passing(state, id)) return true;
    if (held(id)) return false;
    return s.after.every((a) => doable(a, seen));
  };
  const pending = free.some((s) => doable(s.id));
  return { step: null, done: !isOpen(state) && !pending };
}

async function claimStep(args = {}) {
  const started = Date.now();
  const prev = String(args.previous || '').trim();
  if (prev && prev.toLowerCase() !== 'none') {
    const st = load();
    const mine = inflight()[prev];
    if (mine?.pool && st.steps.some((x) => x.id === prev) && !passing(st, prev) && !st.queue.some((q) => q.step === prev)) {
      touch(prev, false);
      return { text: `NOT YET: step ${prev} is still yours and its check has not passed. Fix the code and call run_check for ${prev} again, until it says PASS or LIMIT. If you believe the check itself is wrong, still run it: after ${LOOP_MAX} failures the step goes to the lead, who has the planner correct it. You cannot take another step before that.` };
    }
  }
  const deadline = started + CLAIM_WAIT_MS;
  for (;;) {
    const state = load();
    // No plan and no planner at work (after a moment's grace for one just sent): nothing will come.
    if (!state.steps.length && !isOpen(state)) {
      if (Date.now() - started > NO_PLAN_GRACE_MS) return { text: 'NO PLAN: no plan is recorded and no planner is at work. Report this line to the lead: the planner has to be sent (with the coders, in the same message).' };
      await sleep(1000);
      continue;
    }
    const pick = pickStep(state);
    if (pick.step) {
      if (!mark(pick.step.id, { pool: true })) continue; // another coder took it this instant
      const left = state.steps.filter((s) => !passing(state, s.id)).length - 1;
      return {
        text: `${stepText(pick.step)}\n\nThis step is yours (${left} other step(s) still open in the plan).${pick.early ? ` ${pick.step.after.filter((a) => !passing(state, a)).join(', ')} ${pick.step.after.filter((a) => !passing(state, a)).length === 1 ? 'is' : 'are'} still being written by another coder: write your files against the names and signatures in the spec; run_check waits for them.` : ''} Do it, loop on run_check until it passes, then call claim_step again.`,
      };
    }
    if (pick.done) {
      const held = state.queue.filter((q) => !q.due).map((q) => q.step);
      return { text: `NO MORE STEPS: ${state.steps.filter((s) => passing(state, s.id)).length} of ${state.steps.length} pass${held.length ? `, held for the lead: ${held.join(', ')}` : ''}; the rest are with other coders. Answer the lead now in ONE line: "DONE" and the ids of the steps you did. No summary: the checks are the record.` };
    }
    if (Date.now() > deadline) return { text: 'WAIT: no step is ready yet (the planner is still writing, or the open steps are with other coders or waiting for a retry). Call claim_step again.' };
    await sleep(1200);
  }
}

/** The map of the project (code-map.js): what each file is for, what it exports and who uses it. */
async function projectMap(args) {
  const { buildMap, renderMap } = require('./code-map');
  const map = await buildMap({ root: CWD, chain: POOL_CHAIN, parallel: POOL_SIZE, log: poolLog });
  return { text: renderMap(map, { focus: args.focus }) };
}

/** What the coders wrote, in one piece: the lead's final gate reads this instead of opening files one by one. */
/**
 * What agent coders changed, as changes: they edit existing files in place, so the lead is shown
 * the diff (from git, when the folder is a repository) and new files whole, not every file whole.
 */
// What the lead has already been sent of each file, so a second round sends only what changed
// since. Measured on 2026-12-16: after one module was fixed, all five modules' code went to the
// lead again (34,768 characters, the same as the first time but for two files).
const shownDiff = new Map();

function agentDiff(state, { onlyNew = false, only = null, partial = false } = {}) {
  const ids = new Set(state.steps.map((s) => s.id));
  const by = new Map();
  try {
    for (const line of fs.readFileSync(`${FILE}.pool.jsonl`, 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.t === 'wrote' && ids.has(e.step)) for (const f of e.files || []) by.set(f, e.step);
      if (e.t === 'stray' && ids.has(e.step)) for (const f of e.files || []) if (!by.has(f)) by.set(f, `NO MODULE: it changed while ${e.step} worked, and nobody owns it. Check it`);
    }
  } catch {
    /* nothing written yet */
  }
  const pass = state.steps.filter((x) => passing(state, x.id)).length;
  const parts = [`WHAT THE CODERS CHANGED, plan v${state.version} (${pass} of ${state.steps.length} modules pass the check).`];
  if (!by.size) return { text: `${parts[0]}\nNo file was changed.` };
  const { spawnSync } = require('child_process');
  const git = (args) => spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: CWD, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const repo = git(['rev-parse', '--is-inside-work-tree']).status === 0;
  // What the lead is sent has to fit: an answer of 70,669 characters was refused (2026-12-16).
  let room = 34000;
  const add = (text) => {
    const shown = text.slice(0, Math.max(0, room));
    room -= shown.length;
    parts.push(shown + (shown.length < text.length ? '\n[cut: Read the file for the rest]' : ''));
  };
  const same = [];
  for (const [file, step] of by) {
    if (only && !only.has(step)) continue;
    let body = null;
    if (repo) {
      const tracked = git(['ls-files', '--error-unmatch', '--', file]).status === 0;
      if (tracked) {
        const d = git(['diff', '--no-color', '-U2', '--', file]);
        body = d.status === 0 ? (d.stdout.trim() ? d.stdout.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).join('\n') : '(no difference from the last commit)') : null;
      }
    }
    if (body == null) {
      try {
        const text = fs.readFileSync(path.resolve(CWD, file), 'utf8');
        body = `(new file, ${text.split('\n').length} lines)\n${text.slice(0, 7000)}${text.length > 7000 ? '\n[cut: Read the file for the rest]' : ''}`;
      } catch {
        body = '(removed, or could not be read)';
      }
    }
    if (onlyNew && shownDiff.get(file) === body) {
      same.push(file);
      continue;
    }
    // Only what was really sent counts as seen (a file cut off by the size limit is sent again).
    if (room > Math.min(body.length, 5000)) shownDiff.set(file, body);
    add(`\n=== ${file} (module ${step}) ===\n${body.slice(0, 5000)}${body.length > 5000 ? '\n[cut: Read the file for the rest]' : ''}`);
  }
  if (same.length) parts.push(`\nNot repeated, because they are exactly as you last saw them: ${same.join(', ')}. (The diff tool shows everything again.)`);
  if (partial) return { text: parts.join('\n') };
  parts.push('', 'Read it against the request. A real defect (wrong behaviour, a part of the request not done): dispatch that module again, same id, with a task that says exactly what is wrong; its coder fixes it. Nothing wrong: answer the user.');
  return { text: parts.join('\n') };
}

function diffPack({ onlyNew = false } = {}) {
  const state = load();
  if (state.steps.some((x) => x.agent)) return agentDiff(state, { onlyNew });
  if (!state.steps.length) return { text: 'No plan recorded: nothing to review.' };
  const CAP = 7000;
  let room = 70000;
  const parts = [`WHAT THE CODERS WROTE, plan v${state.version} (${state.steps.filter((x) => passing(state, x.id)).length} of ${state.steps.length} steps pass their tests). The tests are yours and are not repeated here.`];
  for (const st of state.steps) {
    for (const file of st.files) {
      let text;
      try {
        text = fs.readFileSync(path.resolve(CWD, file), 'utf8');
      } catch {
        parts.push(`\n=== ${file} (step ${st.id}) === NOT WRITTEN`);
        continue;
      }
      const cut = text.length > CAP || text.length > room;
      const shown = text.slice(0, Math.max(0, Math.min(CAP, room)));
      room -= shown.length;
      parts.push(`\n=== ${file} (step ${st.id}, ${text.split('\n').length} lines) ===\n${shown}${cut ? '\n[cut: Read the file for the rest]' : ''}`);
    }
  }
  parts.push('', 'Read it against the request. A real defect (wrong behaviour, a case the request names that no test covers): record that step again with add_step, same id, and a test that fails on the defect; the coders fix it. Nothing wrong: answer the user.');
  return { text: parts.join('\n') };
}

/**
 * Every check again, one after another, with no model: what the tester used to spend two minutes
 * and a Sonnet on. Each run is an attempt by "verify".
 */
async function verifyAll() {
  const state = load();
  if (!state.steps.length) return { text: 'No plan recorded yet: nothing to verify.' };
  // Four checks at a time (a plan of twenty steps took ten seconds one by one). A check that
  // fails beside others is run once more alone before it counts: two tests that disturb each
  // other must not send a step back to a coder.
  const results = new Array(state.steps.length);
  const reuse = new Map(); // modules that share the project's check: it runs once
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, state.steps.length) }, async () => {
      while (next < state.steps.length) {
        const i = next++;
        results[i] = await runCheck({ step: state.steps[i].id, by: 'verify', brief: true, reuse });
      }
    }),
  );
  const lines = [];
  const failed = [];
  for (let i = 0; i < state.steps.length; i++) {
    const s = state.steps[i];
    let r = results[i];
    if (r.head && !r.pass && state.steps.length > 1) r = await runCheck({ step: s.id, by: 'verify', brief: true });
    lines.push(r.head || r.text);
    if (r.head && !r.pass) failed.push(`--- ${s.id} (${s.files.join(', ')})\n$ ${s.check}\n${r.tail || '(no output)'}`);
  }
  // The project's own check, when every module had a narrower one of its own: once, at the end.
  if (state.projectCheck && !state.steps.some((s) => s.check === state.projectCheck)) {
    const res = await runLocked(state.projectCheck, CHECK_TIMEOUT_S);
    const pass = kindOf(res) === 'pass';
    lines.push(`${pass ? 'PASS' : 'FAIL'}  the project's own check, all parts together (exit ${res.code}, ${(res.ms / 1000).toFixed(1)}s)`);
    if (!pass) failed.push(`--- the project's own check, all parts together\n$ ${state.projectCheck}\n${res.out.slice(-OUT_CHARS) || '(no output)'}`);
  }
  const ok = state.steps.length - failed.length;
  return {
    ok: !failed.length,
    text: [
      ...lines,
      '',
      failed.length
        ? `VERIFY: ${ok} of ${state.steps.length} steps pass. Send each failing step back to a coder ("STEP <id>" plus the output below), then verify again.\n${failed.join('\n')}`
        : `VERIFIED: all ${state.steps.length} steps pass their checks, run again just now. Next: send the reviewer with the order "REVIEW" (it files defects on the board), then answer the user.`,
    ].join('\n'),
  };
}

// ------------------------------------------------------------------ scheduler

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WAIT_CAP_MS = 120000;
const POOL_WAIT_MS = 100 * 1000;

function sortSteps(state) {
  const running = inflight();
  const now = Date.now();
  const out = { done: [], running: [], ready: [], retry: [], queued: [], waiting: [], held: [] };
  for (const s of state.steps) {
    const q = state.queue.find((x) => x.step === s.id);
    if (running[s.id]) out.running.push({ s, since: running[s.id].at });
    else if (passing(state, s.id)) out.done.push({ s });
    else if (q && (q.reason === 'limit' || q.reason === 'exhausted')) out.held.push({ s, q });
    else {
      const blockers = s.after.filter((a) => !passing(state, a));
      if (blockers.length) out.waiting.push({ s, blockers });
      else if (q && q.due > now) out.queued.push({ s, q });
      else if (q) out.retry.push({ s, q });
      else out.ready.push({ s });
    }
  }
  return out;
}

// ------------------------------------------------------------------ the native pool
//
// In a crew whose coders are worker models (DeepSeek V4.1 flash), the coders are not Claude agents
// the lead sends: they run here, inside the Scheduler. The moment a step is recorded, a free coder
// takes it (deep-coder.js), and takes the next when it is done, up to POOL_SIZE at once. The lead
// only waits (next_batch). When no worker can be reached the pool says so and steps stay free for
// Claude coders: the ladder's last rung.

const POOL_CHAIN = String(process.env.TENTACODE_POOL_CHAIN || '').split(',').map((x) => x.trim()).filter(Boolean);
const POOL_SIZE = Math.min(10, Math.max(1, Number(process.env.TENTACODE_POOL_SIZE) || 5));
const NO_CLAUDE = process.env.TENTACODE_POOL_NO_CLAUDE === '1';
const native = { active: new Map(), down: null, timer: null };
const poolLog = (e) => {
  try {
    fs.appendFileSync(`${FILE}.pool.jsonl`, `${JSON.stringify({ at: Date.now(), ...e })}\n`);
  } catch {
    /* the map then shows less */
  }
};

// ------------------------------------------------------------------ a check several modules share
//
// When the lead gives several modules the same check (the project's whole test suite, its build),
// that check says nothing about one module while another is half written. Measured on 2026-12-16
// (hard test 4): one coder's unfinished file failed the suite for three others; each said, rightly,
// that the failure was not in its files, each was stopped, and the lead had to hand all four out
// again in order: about 80 of 319 seconds.
//
// So the modules that share a check are judged by it together:
//   - it runs once, when every one of them that is being written has finished its turn;
//   - when it fails, each coder is shown the output once. One that changes nothing has said the
//     failure is not its own: it is not asked again and not stopped, it waits for the others;
//   - it runs again when those who did change something have finished, and a pass is everybody's;
//   - a round in which nobody changes anything goes to the lead, with what each coder said.
const shared = new Map(); // check command -> { waiting, dormant, asked, busy }
const SHARED_NOTE = (n) =>
  `This check is shared by ${n} parts that are being written at the same time, so its failure may be another part's. If it is in your files, fix it. If it is not, change nothing and say so in one line (which file and what is wrong): you are not asked again, and you pass when the others have fixed theirs.`;

function sharedCheck(stepId, info = {}) {
  const state = load();
  const step = state.steps.find((s) => s.id === stepId);
  const ids = step && step.agent ? state.steps.filter((s) => s.agent && s.check === step.check).map((s) => s.id) : [];
  if (ids.length < 2) return runCheck({ step: stepId, by: 'coder' });
  let g = shared.get(step.check);
  if (!g) {
    g = { waiting: new Map(), dormant: new Map(), asked: new Set(), busy: false };
    shared.set(step.check, g);
  }
  return new Promise((resolve) => {
    const entry = { resolve, said: String(info.said || '').slice(0, 400) };
    if (g.asked.has(stepId) && info.changed === false) g.dormant.set(stepId, entry);
    else g.waiting.set(stepId, entry);
    settleShared(step.check);
  });
}

async function settleShared(command) {
  const g = shared.get(command);
  if (!g || g.busy) return;
  const state = load();
  const ids = state.steps.filter((s) => s.agent && s.check === command).map((s) => s.id);
  // Still writing: at work in the pool and not arrived here yet.
  if (ids.some((id) => native.active.has(id) && !g.waiting.has(id) && !g.dormant.has(id))) return;
  if (!g.waiting.size) {
    if (!g.dormant.size) return;
    // Everybody has seen the failure and nobody changed anything: the lead decides.
    shared.delete(command);
    for (const [id, w] of g.dormant) {
      holdStep(id, `the check it shares with ${ids.length - 1} other part(s) still fails, and in the last round no coder changed anything: each says the cause is not in its files | its report: ${w.said || '(none)'}`);
      poolLog({ t: 'shared-held', step: id });
      w.resolve({ text: `FAIL  step ${id}: the shared check still fails and nobody changed anything\nLIMIT: held for the lead.` });
    }
    return;
  }
  g.busy = true;
  try {
    const step = state.steps.find((s) => s.agent && s.check === command);
    const here = [...g.waiting];
    g.waiting = new Map();
    const res = await runLocked(command, (step && step.timeout_s) || CHECK_TIMEOUT_S);
    const pass = kindOf(res) === 'pass';
    poolLog({ t: 'shared', steps: here.map(([id]) => id), dormant: [...g.dormant.keys()], pass, ms: res.ms });
    for (const [id, w] of here) {
      const r = await runCheck({ step: id, by: 'coder', given: res, sameCheck: ids });
      if (pass) w.resolve(r);
      else {
        g.asked.add(id);
        w.resolve({ ...r, text: `${r.text}\n\n${SHARED_NOTE(ids.length)}` });
      }
    }
    if (pass) {
      const rest = [...g.dormant];
      g.dormant = new Map();
      for (const [id, w] of rest) w.resolve(await runCheck({ step: id, by: 'coder', given: res, sameCheck: ids }));
      if (!g.waiting.size) shared.delete(command);
    }
  } finally {
    g.busy = false;
  }
  // Somebody may have arrived, or left, while the check ran.
  if (shared.has(command)) setImmediate(() => settleShared(command).catch(() => {}));
}

function holdStep(id, why) {
  const st = load();
  st.queue = st.queue.filter((q) => q.step !== id);
  st.queue.push({ step: id, reason: 'limit', due: null, at: new Date().toISOString(), note: why });
  save(st);
}

function pump() {
  if (!POOL_CHAIN.length || native.down || native.hold || !FILE) return;
  let state = load();
  // Two coders never have the same file at the same time: a part that owns a file of a part in work
  // (a change the lead added while the coders were busy) starts when that part has ended.
  const clash = (s) => {
    if (!s.agent || !native.active.size) return false;
    const { ownerOf } = require('./deep-agent');
    const tidy = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    const mine = ownerOf(s.files);
    for (const id of native.active.keys()) {
      const o = state.steps.find((x) => x.id === id);
      if (!o || o.id === s.id) continue;
      const theirs = ownerOf(o.files);
      if (s.files.some((f) => theirs(tidy(f))) || o.files.some((f) => mine(tidy(f)))) return true;
    }
    return false;
  };
  while (native.active.size < POOL_SIZE) {
    const pick = pickStep(state, clash);
    if (!pick.step) break;
    const step = pick.step;
    if (!mark(step.id, { pool: true, native: true })) {
      state = load();
      continue;
    }
    const taken = new Set([...native.active.values()].map((v) => v.slot));
    let slot = 1;
    while (taken.has(slot)) slot++;
    native.active.set(step.id, { slot, since: Date.now() });
    poolLog({ t: 'claim', step: step.id, slot, early: Boolean(pick.early) });
    const work = step.agent ? require('./deep-agent').workModule : require('./deep-coder').codeStep;
    work({ step, chain: POOL_CHAIN, root: CWD, request: request(), steps: state.steps, allSteps: () => load().steps, check: (info) => sharedCheck(step.id, info), log: (e) => poolLog({ ...e, slot }) })
      .catch((err) => ({ result: 'error', attempts: 0, worker: null, note: String(err?.message || err).slice(0, 200) }))
      .then((r) => {
        native.active.delete(step.id);
        // A coder that has left is no longer waited for by the modules that share its check.
        for (const command of [...shared.keys()]) settleShared(command).catch(() => {});
        poolLog({ t: 'end', step: step.id, slot, result: r.result, attempts: r.attempts, worker: r.worker, note: r.note });
        if (r.result === 'no-worker') {
          // Nobody to write it: the pool stops, and the step is free for a Claude coder.
          unmark(step.id);
          if (!r.attempts) native.down = r.note;
          else holdStep(step.id, r.note);
        } else if (r.result === 'error') {
          unmark(step.id);
          holdStep(step.id, r.note);
        } else if (r.result !== 'pass') {
          unmark(step.id);
          // Held at the failure limit: what the coder said goes with it, so the lead need not ask.
          if (r.result === 'held' && r.note) {
            const st = load();
            const q = st.queue.find((x) => x.step === step.id && !x.due);
            if (q && !q.note) {
              q.note = String(r.note).slice(0, 600);
              save(st);
            }
          }
        }
        pump();
      });
    state = load();
  }
  // A retry that is queued: come back when it is due.
  const due = state.queue.filter((q) => q.due && q.due > Date.now()).map((q) => q.due);
  clearTimeout(native.timer);
  if (due.length) native.timer = setTimeout(pump, Math.max(500, Math.min(...due) - Date.now() + 300));
}

/**
 * A coder that is a command-line program (the Antigravity CLI): start one ahead of the first
 * step, while the lead is still thinking. Started ahead it answers in under 3 s; started with
 * the step, in 5 to 11 s. It uses no quota until it is asked something.
 */
function warmPool() {
  try {
    const W = require('./worker-mcp');
    const w = W.workers()[POOL_CHAIN[0]];
    if (w && w.cli && !W.notUsable(w)) W.warmCli(w, { cwd: CWD });
  } catch {
    /* the first step then starts its own */
  }
  // The map of the code, begun now: by the time the lead asks for it, it is there (the index takes
  // about a second the first time in a project, milliseconds after; see code-map.js).
  setTimeout(() => {
    try {
      require('./code-map').buildMap({ root: CWD, chain: POOL_CHAIN, parallel: POOL_SIZE, log: poolLog, budgetMs: 0 }).catch(() => {});
    } catch {
      /* it is then built when the lead asks */
    }
  }, 2000); // after the handshake: reading a project for the first time holds this process for a few seconds
}

/** Is the native pool still going to change anything? */
function poolBusy(state) {
  if (!POOL_CHAIN.length || native.down) return false;
  if (native.active.size) return true;
  const pick = pickStep(state);
  return Boolean(pick.step) || !pick.done;
}

/** Why a step is held, and the last output of its check: the lines the lead is shown. */
function heldLines(state, s, q) {
  const lines = [];
  lines.push(
    q.reason === 'limit'
      ? `HELD  ${s.id}: ${q.note ? `the coder could not do it (${q.note})` : `${LOOP_MAX} failed checks in a row`}. ${s.agent ? `Dispatch it again (same id) with a task that removes the obstacle: a clearer or smaller task, or split it in two modules. If its report names another file as the cause, judge that first: when it is right, dispatch a module that owns that file with the fix, and this one again after it; when it is wrong, dispatch this one again saying what in its own files is wrong.` : `Re-plan it (the planner, order "FIX", with a line saying which step and why) or send a Claude coder with "STEP ${s.id}" and your guidance.`}`
      : `HELD  ${s.id}: still ${q.was === 'timeout' ? 'timing out' : 'unreachable'} after ${q.retries} retries. Find out why (a scout or a coder) before sending it again.`,
  );
  // Why it is held, in this same answer: the last output of its check. Measured on 2026-12-16:
  // without it the lead ran verify_all (27 s, every check again) only to see this.
  const last = s.agent ? [...state.attempts].reverse().find((t) => t.step === s.id && !t.pass && t.tail) : null;
  if (last) {
    lines.push('      the last output of its check (you need not run verify_all to see it):');
    for (const l of String(last.tail).split(/\r?\n/).filter((s) => s.trim()).slice(-14)) lines.push(`      | ${l.slice(0, 220)}`);
  }
  return lines;
}

// ------------------------------------------------------------------ while the coders work
//
// The lead used to sit in next_batch until every coder had finished, and a message from the user
// waited for the lead's whole turn to end (the owner's note of 2026-12-16: "the relay of information
// and the queueing to wait for the lead to finish is what lags"). Measured that day: in hard test 1
// four of five parts had passed 94 s after the dispatch and the lead first saw any of them at 207 s;
// in hard test 4 a change asked for at +200 s reached the lead at +274 s.
//
// So the wait now ends early, while the coders go on working, in three cases:
//   - parts have passed: their code goes to the lead at once, to be read against the request while
//     the rest is written (a defect is dispatched again without waiting for the others);
//   - a part is held: the lead decides at once;
//   - the user wrote something that is the lead's to deal with (runs.js puts it in the inbox file).
const PART_SETTLE_MS = 4000; // after a part passes, this long for others to finish with it
const inboxSeen = new Set();

function readInbox() {
  try {
    return fs
      .readFileSync(`${FILE}.inbox.jsonl`, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((m) => m && m.id && m.text);
  } catch {
    return [];
  }
}
const inboxWaiting = () => readInbox().some((m) => !inboxSeen.has(m.id));

/** The user's messages that wait for the lead, as text for it; they are then the lead's (runs.js is told). */
function takeInbox() {
  const fresh = readInbox().filter((m) => !inboxSeen.has(m.id));
  if (!fresh.length) return '';
  for (const m of fresh) inboxSeen.add(m.id);
  try {
    fs.appendFileSync(`${FILE}.inbox.taken`, fresh.map((m) => `${m.id}\n`).join(''));
  } catch {
    /* it then reaches the lead a second time, as an ordinary message */
  }
  poolLog({ t: 'inbox', ids: fresh.map((m) => m.id) });
  return [
    fresh.length > 1 ? `${fresh.length} MESSAGES FROM THE USER, sent while you were working (nobody has answered them: they are yours):` : 'A MESSAGE FROM THE USER, sent while you were working (nobody has answered it: it is yours):',
    ...fresh.map((m) => `<<<\n${String(m.text).slice(0, 4000)}\n>>>`),
    'If it changes the work, act on it now, while the coders go on: dispatch what it needs (a new part with a new id; a part that needs a file another part owns names that part in "after" and is started when that part is done). If it only wants an answer, give it in your final answer. Then call next_batch again.',
  ].join('\n');
}

const triesOf = (state, id) => state.attempts.filter((a) => a.step === id && a.by !== 'verify').length;

/** Parts that have passed or been held since the lead was last told. */
function newlyFinished(state) {
  const told = (native.told = native.told || new Set());
  const out = { passed: [], held: [] };
  for (const s of state.steps) {
    if (!s.agent || native.active.has(s.id)) continue;
    const q = state.queue.find((x) => x.step === s.id && !x.due);
    if (q) {
      const key = `h:${s.id}:${q.at}`;
      if (!told.has(key)) out.held.push({ s, q, key });
    } else if (passing(state, s.id)) {
      const key = `p:${s.id}:${triesOf(state, s.id)}`;
      if (!told.has(key)) out.passed.push({ s, key });
    }
  }
  return out;
}

function markTold(state) {
  const fresh = newlyFinished(state);
  for (const x of [...fresh.passed, ...fresh.held]) native.told.add(x.key);
}

/** The answer that hands the lead what is ready while the rest is still being written. */
function partialAnswer(state, fresh, msg) {
  for (const x of [...fresh.passed, ...fresh.held]) native.told.add(x.key);
  const pass = state.steps.filter((x) => passing(state, x.id)).length;
  const working = [...native.active.keys()];
  if (!fresh.passed.length && !fresh.held.length) return { partial: true, text: `POOL WORKING: ${pass} of ${state.steps.length} step(s) pass, ${working.length} coder(s) at work. They go on while you read this.\n\n${msg}` };
  const lines = [`PARTS READY, plan v${state.version}: ${pass} of ${state.steps.length} part(s) pass. ${working.length ? `Still being written: ${working.join(', ')}. The coders go on while you read this.` : 'No coder is at work this moment.'}`];
  if (fresh.passed.length) lines.push(`Passed since you were last told: ${fresh.passed.map((x) => `${x.s.id} "${x.s.title}"`).join(', ')}.`);
  for (const x of fresh.held) lines.push(...heldLines(state, x.s, x.q));
  if (fresh.passed.length) lines.push('', agentDiff(state, { onlyNew: true, only: new Set(fresh.passed.map((x) => x.s.id)), partial: true }).text);
  if (msg) lines.push('', msg);
  lines.push('', 'Use the wait: read what is ready against the request now. A real defect in a part that passed, or a held part: dispatch it again (same id), saying exactly what is wrong; it is worked on while the others finish. Then call next_batch again: it waits for the rest. Do not answer the user yet.');
  return { partial: true, text: lines.join('\n') };
}

/**
 * The Scheduler's answer to the lead. What the user wrote meanwhile rides with whatever it answers,
 * so it never waits for the lead's turn to end.
 */
async function nextBatch() {
  const r = await nextBatchCore();
  if (r.partial || r.isError) return r;
  if (/^POOL WORKING/.test(r.text)) {
    const msg = takeInbox();
    return msg ? { text: `${r.text}\n\n${msg}` } : r;
  }
  markTold(load());
  const msg = takeInbox();
  return msg ? { text: `${r.text}\n\n${/all \d+ step\(s\) pass/.test(r.text) ? 'BEFORE YOU ANSWER THE USER, ONE MORE THING. ' : ''}${msg}` } : r;
}

async function nextBatchCore() {
  let state = load();
  // The lead asks what is next only when the planning is over (its own, or the planner's: a
  // planner still at work keeps the ".planning" marker). So this closes the plan. Found live on
  // 2026-12-15: with the lead planning itself nothing ever closed it, and the coders went on
  // waiting for more steps after every step had passed. A step recorded later reopens it.
  if (state.open && !planning()) {
    state.open = false;
    save(state);
  }
  // A pool that could not work is tried again each time the lead asks: a key may have been pasted since.
  if (POOL_CHAIN.length && native.down && !native.active.size) native.down = null;
  if (POOL_CHAIN.length && !native.down) {
    // The DeepSeek coders are at work (or about to be): wait for them here, so the lead does not
    // have to ask again and again.
    pump();
    const until = Date.now() + POOL_WAIT_MS;
    let firstReady = 0;
    for (;;) {
      const st = load();
      if (!poolBusy(st) || Date.now() >= until) break;
      if (inboxWaiting()) break;
      const fresh = newlyFinished(st);
      if (fresh.held.length) break;
      if (fresh.passed.length) {
        if (!firstReady) firstReady = Date.now();
        if (Date.now() - firstReady >= PART_SETTLE_MS) break;
      }
      await sleep(250);
    }
    state = load();
    if (poolBusy(state)) {
      const fresh = newlyFinished(state);
      const msg = takeInbox();
      if (msg || fresh.passed.length || fresh.held.length) return partialAnswer(state, fresh, msg);
      const pass = state.steps.filter((x) => passing(state, x.id)).length;
      return { text: `POOL WORKING: ${pass} of ${state.steps.length} step(s) pass, ${native.active.size} coder(s) at work${isOpen(state) ? ', and the planner is still adding steps' : ''}. Call next_batch again: it waits for them.` };
    }
  }
  if (!state.steps.length) return { text: 'No plan recorded yet. Send the planner first: it records the steps with submit_plan.' };
  let sorted = sortSteps(state);
  // Nothing to send and nobody at work, but a retry is coming: wait for it here (up to two
  // minutes) rather than have the lead ask again and again.
  if (!sorted.ready.length && !sorted.retry.length && !sorted.running.length && sorted.queued.length) {
    const due = Math.min(...sorted.queued.map((x) => x.q.due));
    await sleep(Math.min(WAIT_CAP_MS, Math.max(0, due - Date.now()) + 200));
    state = load();
    sorted = sortSteps(state);
  }
  const { done, running, ready, retry, queued, waiting, held } = sorted;
  // The worker coders are done and every step passes: run every test again here and hand the
  // lead what was written, in this same answer. Measured on 2026-12-15: asked for separately,
  // verify_all and diff cost the lead two more turns (5 to 8 s and their tokens) for the same text.
  if (POOL_CHAIN.length && !native.down && done.length === state.steps.length) {
    // Asked twice for the same finished work (a dispatch and a next_batch sent in one message, or a
    // next_batch right after the answer): the checks are not run a second time and the code is not
    // sent a second time. Measured on 2026-12-16: the second answer cost 21 s and 34,768 characters.
    const sig = `${state.version}|${state.steps.map((x) => x.id).join(',')}|${state.attempts.filter((t) => t.by !== 'verify').length}`;
    const earlier = native.final && native.final.sig === sig && Date.now() - native.final.at < 120000 ? native.final : null;
    if (earlier) {
      const first = await earlier.promise;
      if (first.ok) return { text: `Scheduler, plan v${state.version}: all ${state.steps.length} step(s) pass (VERIFIED ${Math.round((Date.now() - earlier.at) / 1000)} s ago, and nothing has changed since). What the coders changed is in the answer you already have from that check: it is not repeated here, and nothing needs to be called again.` };
    }
    const verifying = earlier ? earlier.promise : verifyAll();
    if (!earlier) native.final = { sig, at: Date.now(), promise: verifying };
    const v = await verifying;
    if (!v.ok) return { text: `Scheduler, plan v${state.version}: the coders are done, but run again just now not every check passes.\n${v.text}\n\n${state.steps.some((x) => x.agent) ? 'Dispatch each failing module again (same id) with a task that says what the output above shows' : 'Record each failing step again with add_step (same id, the test as it should be)'}, then call next_batch.` };
    return {
      text: [
        `Scheduler, plan v${state.version}: all ${state.steps.length} step(s) pass, and every test was run again just now (VERIFIED, no model). verify_all and diff are done: do not call them.`,
        '',
        diffPack({ onlyNew: true }).text,
      ].join('\n'),
    };
  }
  const lines = [`Scheduler, plan v${state.version}: ${done.length} of ${state.steps.length} step(s) pass.`];
  const batch = [...ready.map((x) => `  ${x.s.id}  ${x.s.title}`), ...retry.map((x) => `  ${x.s.id}  ${x.s.title}  (retry ${x.q.retries} of ${RETRY_MAX} after ${x.q.reason === 'timeout' ? 'a timeout' : 'an unreachable service'})`)];
  if (native.down && NO_CLAUDE) {
    return { text: `${lines[0]}\nThe worker coders cannot work (${native.down}), and this crew has no Claude coder to step in (the owner's choice on the Keys page). Do not try another way: tell the user exactly this, and that the Keys page shows each key's state. Nothing is lost: the tests are recorded, and next_batch starts the coders again when a worker answers.` };
  }
  if (native.down) lines.push(`The worker coders cannot work (${native.down}). Send Claude coders for the steps below instead.`);
  if (batch.length)
    lines.push(
      batch.length > 2
        ? `BATCH: ${batch.length} steps can be worked now. Send up to ${batch.length} coders in ONE message, each with the prompt "POOL": they take the steps themselves, one after another, at the same time.`
        : `BATCH: send these now, one coder each ("STEP <id>"), all in ONE message (they run at the same time):`,
      ...batch,
    );
  if (isOpen(state)) lines.push('The plan is still open: a planner is adding steps.');
  for (const x of running) lines.push(`IN FLIGHT  ${x.s.id}: a coder is on it (${Math.round((Date.now() - x.since) / 1000)} s)`);
  for (const x of waiting) lines.push(`WAITING  ${x.s.id}: needs ${x.blockers.join(', ')} to pass first`);
  for (const x of queued) lines.push(`QUEUED  ${x.s.id}: retry ${x.q.retries} of ${RETRY_MAX} after ${x.q.reason === 'timeout' ? 'a timeout' : 'an unreachable service'}, due in ${Math.max(0, Math.round((x.q.due - Date.now()) / 1000))} s`);
  for (const x of held) lines.push(...heldLines(state, x.s, x.q));
  lines.push('');
  if (done.length === state.steps.length) lines.push('Every step passes. Call verify_all (it runs every check again, in seconds, with no model), then send the reviewer.');
  else if (batch.length) lines.push('Dispatch the batch now. Call next_batch again when the coders have reported.');
  else if (running.length) lines.push('Nothing new to send: wait for the coders in flight to report, then call next_batch again.');
  else if (queued.length) lines.push('Nothing is due yet. Call next_batch again: it waits for the next retry.');
  else if (held.length) lines.push('Only held steps are left: they need your decision (above).');
  return { text: lines.join('\n') };
}

/**
 * The lead hands out modules (the owner's design of 2026-12-16): which files belong to which
 * coder and what each has to achieve. Each module becomes a step worked by an agent coder
 * (deep-agent.js), up to POOL_SIZE at the same time; then this waits for them as next_batch does.
 */
async function dispatch(args = {}) {
  const table = require('./worker-mcp').workers();
  if (!POOL_CHAIN.some((n) => table[n] && (!table[n].cli || table[n].agent))) return { isError: true, text: "This crew's coders cannot work as agents on a module (they are a command-line program, or none is set up). Use add_step with a test for each file instead." };
  const modules = Array.isArray(args.modules) ? args.modules : [];
  if (!modules.length) return { isError: true, text: 'Give "modules": a list, each with id, title, owns, task (and after, reads, check where needed).' };
  const projectCheck = String(args.check || '').trim();
  const problems = [];
  const tidy = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const ownsOf = (m) => (Array.isArray(m?.owns) ? m.owns : [m?.owns]).map(tidy).filter(Boolean);
  const owned = new Map();
  const seen = new Set();
  for (const m of modules) {
    const id = String(m?.id || '').trim();
    if (seen.has(id)) problems.push(`module ${id}: the id is used twice`);
    if (native.active.has(id)) problems.push(`module ${id}: a coder is still writing it. Wait for it to pass or be held (next_batch) before dispatching it again; for something new, use a new id`);
    seen.add(id);
    const owns = ownsOf(m);
    if (!owns.length) problems.push(`module ${id}: give "owns", the files only this coder may change or create`);
    for (const f of owns) {
      const rel = path.relative(CWD, path.resolve(CWD, f));
      if (rel.startsWith('..') || path.isAbsolute(rel)) problems.push(`module ${id}: ${f} is outside the project folder`);
      if (owned.has(f)) problems.push(`${f} is in two modules (${owned.get(f)} and ${id}): one coder per file. Put it in one module, and make the other come "after" it`);
      owned.set(f, id);
    }
    if (!String(m?.check || '').trim() && !projectCheck) problems.push(`module ${id}: no check. Give "check" for the whole dispatch (one command that proves the project still works: its build, its tests) or one for this module`);
  }
  if (problems.length) return { isError: true, text: `Nothing dispatched. Fix and call dispatch again:\n- ${problems.join('\n- ')}` };
  const refused = [];
  let recorded = 0;
  // No coder starts until every module is recorded: each has to know which files the others own.
  // Found on 2026-12-16: started one by one, the first coders were told that the files of modules
  // recorded after them "belong to no module" and should be put back.
  native.hold = true;
  try {
    for (const m of modules) {
      const r = await addStep({ id: m.id, title: m.title, files: ownsOf(m), spec: String(m.task || '').trim(), check: String(m.check || '').trim() || projectCheck, after: m.after, reads: m.reads, timeout_s: m.timeout_s, agent: true });
      if (r.isError) refused.push(`module ${m.id} NOT dispatched: ${r.text.split('\n').slice(1).join(' ')}`);
      else recorded++;
    }
  } finally {
    native.hold = false;
  }
  // Kept, so that it is run once at the end even when every module has a check of its own.
  if (recorded) {
    const st = load();
    st.projectCheck = projectCheck || null;
    save(st);
  }
  pump();
  if (!recorded) return { isError: true, text: refused.join('\n') };
  const waited = await nextBatch();
  return { text: `${refused.length ? `${refused.join('\n')}\n(Dispatch those again, corrected.)\n\n` : ''}${waited.text}` };
}

function getStep(args) {
  const state = load();
  const id = String(args.step || args.id || args.step_id || '').trim();
  const s = state.steps.find((x) => x.id === id);
  if (!s) return { isError: true, text: `No step "${id}" in the plan (steps: ${state.steps.map((x) => x.id).join(', ') || 'none recorded'}).` };
  return { text: stepText(s) };
}

function planStatus() {
  const state = load();
  if (!state.steps.length) return { text: 'No plan recorded yet. Send the planner first: it records the steps with submit_plan.' };
  const rows = state.steps.map((s) => {
    const last = lastAttempt(state, s.id);
    const status = !last ? 'not started' : last.pass ? `PASS (attempt ${last.n})` : `${(last.kind || 'fail').toUpperCase()} (attempt ${last.n})`;
    const q = state.queue.find((x) => x.step === s.id);
    const note = !q ? '' : q.due ? `  [queued for retry ${q.retries}]` : '  [held for the lead]';
    return `${s.id}  ${status}  ${s.title}${note}`;
  });
  return { text: [`Plan v${state.version}${state.goal ? `: ${state.goal}` : ''}`, ...rows].join('\n') };
}

const STEP_PROPS = {
  id: { type: 'string', description: 'Short and unique: s1, s2...' },
  title: { type: 'string' },
  files: { type: 'array', items: { type: 'string' }, description: 'The files this step creates or changes. Two steps never share a file.' },
  spec: { type: 'string', description: 'With a test: leave this out, or one line for something the test cannot show (never how to implement it). Without a test: exactly what to write: names, signatures, behaviour, edge cases, the code it must fit.' },
  check: { type: 'string', description: 'One shell command, run in the project folder, that exits 0 only when this step is right.' },
  test: {
    type: 'object',
    description: 'The step\'s test as a file you write here: the Scheduler saves it, runs it as the check, and keeps it read-only. Prefer this to an inline check command.',
    properties: { path: { type: 'string', description: 'Where the test file goes, e.g. test/money.test.js' }, content: { type: 'string', description: 'The whole test file.' } },
    required: ['path', 'content'],
  },
  after: { type: 'array', items: { type: 'string' }, description: 'Ids of the steps this one needs first, if any.' },
  reads: { type: 'array', items: { type: 'string' }, description: 'Existing files the coder must see to do this step (the code it has to fit): up to eight paths. The step\'s own files and the files of its "after" steps are shown to it anyway.' },
  timeout_s: { type: 'number', description: 'Seconds the check may take (default 300). A check that runs longer is stopped and retried by the Scheduler.' },
};

const TOOLS = [
  {
    name: 'add_step',
    description:
      'Planner only. Record ONE step of the plan, as soon as its spec is ready: coders are already waiting and one starts on it the moment it is recorded, while you write the next. Record first the steps that others come after. A step with an id already in the plan replaces it (a re-plan).',
    inputSchema: { type: 'object', properties: { ...STEP_PROPS, goal: { type: 'string', description: 'The request in one sentence (with the first step).' } }, required: ['id', 'files'] },
  },
  {
    name: 'claim_step',
    description:
      'Pool coders only. Take the next step of the plan that is free: you get its id, files, exact spec and check, and it is yours until its check passes. If none is ready yet it waits; if it answers WAIT call it again; NO MORE STEPS means the plan is done for you and you report.',
    inputSchema: { type: 'object', properties: { previous: { type: 'string', description: 'The id of the step you just finished, or "none" on your first call.' } }, required: ['previous'] },
  },
  {
    name: 'brief',
    description:
      "What your role needs to start, read from the crew's board instead of being retold: the user's request in their own words, the plan and where it stands, and for the planner the reviewer's open defects, for the reviewer the files that changed. Call it first, with your role.",
    inputSchema: { type: 'object', properties: { role: { type: 'string', description: 'planner, reviewer, builder, tester, scout or coder' } }, required: ['role'] },
  },
  {
    name: 'report',
    description: 'Reviewer only. File the real defects you found, all in one call: the planner reads them from the board, so nobody retypes them. An empty list means the work is clean.',
    inputSchema: {
      type: 'object',
      properties: {
        defects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string', description: 'The file (and line) the defect is in.' },
              step: { type: 'string', description: 'The plan step that made that file, if you know it.' },
              what: { type: 'string', description: 'What is wrong, and what the request says it should be.' },
              input: { type: 'string', description: 'The input or call that shows it, with the wrong and the right result.' },
            },
            required: ['what'],
          },
        },
      },
      required: ['defects'],
    },
  },
  {
    name: 'map',
    description:
      'Lead only. The map of this project, ready at once: every source file (stylesheets and pages too) with what it is for, what it exports and which files use it, read from the code itself so the names are exact. Use it instead of opening files to learn the code. `focus` (a word, a folder, a function or CSS class name) narrows it to one area and adds what each file uses and the line numbers of the definitions that match.',
    inputSchema: { type: 'object', properties: { focus: { type: 'string', description: 'Optional: words to narrow the map to (a feature, a folder, a function or CSS class name).' } } },
  },
  {
    name: 'diff',
    description: 'Lead only, after verify_all: everything the coders wrote, in one piece, for your final review against the request.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'verify_all',
    description: "Lead only. Run every step's check again, now, with no model: one PASS or FAIL line per step, and the output of the failing ones. Use it when the coders have reported, before the reviewer.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'submit_plan',
    description:
      'Planner only. The whole plan in one call (prefer add_step, one step at a time, so coders can start early). Each step: a short id (s1, s2...), a title, the files it changes, a spec exact enough for a low-effort coder (names, signatures, behaviour, edge cases, what not to touch), and a check: one shell command, run in the project folder, that exits 0 only when this step is done right (a test, a type check, a node/python one-liner that asserts). Steps that touch different files run at the same time; use "after" for a step that needs another first.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The request, in one sentence.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
              spec: { type: 'string' },
              check: { type: 'string' },
              after: { type: 'array', items: { type: 'string' } },
              timeout_s: { type: 'number', description: 'Seconds the check may take (default 300). A check that runs longer is stopped and retried by the Scheduler.' },
            },
            required: ['id', 'files'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'run_check',
    description: "Run a plan step's check and record the attempt. PASS: the step is done. FAIL: fix the code and run it again; after 3 failures in a row stop and report to the lead.",
    inputSchema: {
      type: 'object',
      properties: {
        step: { type: 'string', description: 'The step id from your STEP line.' },
        by: { type: 'string', description: 'Your role: coder or tester.' },
      },
      required: ['step'],
    },
  },
  {
    name: 'get_step',
    description: 'The full step of the plan: its files, exact spec and check. A coder calls this first with the id from its STEP line.',
    inputSchema: { type: 'object', properties: { step: { type: 'string' } }, required: ['step'] },
  },
  {
    name: 'plan_status',
    description: 'The recorded plan and the state of every step (not started, PASS, FAIL, with the attempt number).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'dispatch',
    description:
      'Lead only, in a crew whose coders are agents: hand out the work. One call with every module: each goes to its own coder, several at the same time. A coder reads the code, edits its files in place, runs the check and fixes what fails. The call waits for them like next_batch; call next_batch while it says POOL WORKING.',
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'string', description: "ONE shell command (bash, run in the project folder) that exits 0 only when the project still works after the change: its build, its existing tests. It is each module's check unless the module has its own, and it is run once more at the end." },
        modules: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'm1, m2...' },
              title: { type: 'string' },
              owns: { type: 'array', items: { type: 'string' }, description: 'The files only this coder may change or create (paths from the project folder; "dir/" for a whole folder). No file in two modules.' },
              task: { type: 'string', description: 'What this module has to achieve, in a few lines: the behaviour, and the exact names (files, exports, props, class names) that other modules rely on. Not how to write it.' },
              after: { type: 'array', items: { type: 'string' }, description: 'Ids of the modules whose files this one uses. Its check waits for them.' },
              reads: { type: 'array', items: { type: 'string' }, description: 'Up to eight files to show the coder at the start (code it has to fit).' },
              check: { type: 'string', description: 'A check for this module alone, when one exists that is quicker or sharper than the project check.' },
            },
            required: ['id', 'owns', 'task'],
          },
        },
      },
      required: ['modules'],
    },
  },
  {
    name: 'next_batch',
    description:
      'The Scheduler. Lead only: which steps to send now (one coder each, all in one message), which wait for another step, which are queued for a retry after a timeout or an unreachable service, and which are held for your decision. Call it after the plan is recorded and again each time coders report.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ------------------------------------------------------------ MCP over stdio

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

async function handle(msg) {
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  try {
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'loop', version: '1.0.0' } });
    }
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({ tools: TOOLS });
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const a = msg.params?.arguments || {};
      const out =
        name === 'add_step'
          ? await addStep(a)
          : name === 'claim_step'
            ? await claimStep(a)
            : name === 'brief'
              ? brief(a)
              : name === 'report'
                ? report(a)
            : name === 'map'
              ? await projectMap(a)
            : name === 'diff'
              ? diffPack()
            : name === 'verify_all'
              ? await verifyAll()
              : name === 'submit_plan'
          ? await submitPlan(a)
          : name === 'run_check'
            ? await runCheck(a)
            : name === 'plan_status'
              ? planStatus()
              : name === 'get_step'
                ? getStep(a)
                : name === 'dispatch'
                  ? await dispatch(a)
                : name === 'next_batch'
                  ? await nextBatch()
                  : { isError: true, text: `unknown tool ${name}` };
      return reply({ content: [{ type: 'text', text: out.text }], isError: Boolean(out.isError) });
    }
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  } catch (err) {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err.message || err) } });
  }
}

if (require.main === module) {
  if (POOL_CHAIN.length && FILE) warmPool();
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line));
      } catch {
        /* not JSON: ignore */
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

module.exports = { dispatch, pump, native, diffPack, projectMap, submitPlan, addStep, claimStep, verifyAll, brief, report, runCheck, planStatus, nextBatch, signature, TOOLS };
