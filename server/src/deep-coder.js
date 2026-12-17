'use strict';

/**
 * A coder that is a worker model itself (DeepSeek V4.1 flash, or anything that speaks the OpenAI
 * chat API): no Claude agent briefs it or checks its files. The Scheduler hands it a plan step;
 * it answers with the step's files, whole; they are written; the step's check runs; and when the
 * check fails the output goes back to it for a corrected version. That is the whole loop:
 *
 *     step + request + the files as they are  ->  model  ->  files  ->  check  ->  PASS
 *                                                   ^                    |
 *                                                   +---- the output ----+   (FAIL)
 *
 * The model answers in plain blocks, not tool calls, so any chat model can do it and a step costs
 * one request per attempt:
 *
 *     === FILE: src/money.js ===
 *     ...the whole file...
 *     === END ===
 *
 * It may write only the files its step names, inside the conversation's folder. Workers are tried
 * in the order of the chain (the DeepSeek API first, then DeepSeek through Ollama); one that
 * cannot be used is skipped for the rest of this step.
 */

const fs = require('fs');
const path = require('path');
const { workers, ask, endCli, notUsable } = require('./worker-mcp');

const MAX_FILE = 200 * 1024;
const MAX_CONTEXT = 48 * 1024;

const SYSTEM = [
  'You are a coder. You are given ONE step of a plan: the files to write, a spec, the command that will check your work, and the user\'s request the step comes from.',
  'Answer with every file the step names, each one WHOLE, in exactly this form and nothing else (no explanation, no code fences):',
  '=== FILE: <path as given> ===',
  '<the complete content of the file>',
  '=== END ===',
  'Do exactly the step: the names, exports and behaviour the spec and the request state, every edge case they name, and nothing more. Write only the files listed. When a check fails you are shown its output: answer with the corrected files in the same form (again whole, again every file you change).',
].join('\n');

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/** The file blocks of an answer: [{ path, content }]. */
function parseFiles(text) {
  const out = [];
  const re = /^=== FILE: (.+?) ===[ \t]*\r?\n([\s\S]*?)\r?\n=== END ===[ \t]*$/gm;
  let m;
  while ((m = re.exec(text))) {
    let content = m[2];
    // A model that fences the content anyway: take what is inside.
    const fence = /^```[\w+#.-]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(content.trim());
    if (fence) content = fence[1];
    out.push({ path: norm(m[1]), content });
  }
  return out;
}

function readFor(root, rel, cap = MAX_CONTEXT) {
  try {
    const abs = path.resolve(root, rel);
    const stat = fs.statSync(abs);
    if (stat.size > MAX_FILE) return { tooLarge: stat.size };
    // A file the coder is to rewrite (cap = MAX_CONTEXT) must be shown whole, or it comes back cut short.
    if (cap === MAX_CONTEXT && stat.size > MAX_CONTEXT) return { tooLarge: stat.size };
    return { text: fs.readFileSync(abs, 'utf8').slice(0, cap) };
  } catch {
    return null;
  }
}

/** What the coder is told: the step, the request, and the code it has to fit. */
function firstMessage({ step, request, root, steps }) {
  const parts = [`STEP ${step.id}: ${step.title}`, `Files to write: ${step.files.join(', ')}`, '', 'Spec:', step.spec, '', `Your work is checked with: ${step.check}`];
  if (step.test) parts.push('', `Your code must pass this test file, ${step.test.path}. It is read-only: do not send it back, change your code instead.`, '<<<', step.test.content, '>>>');
  if (request) parts.push('', "The user's request, in their own words (do only your step of it):", '<<<', request.slice(0, 12000), '>>>');
  for (const f of step.files) {
    const cur = readFor(root, f);
    if (cur?.text != null) parts.push('', `${f} as it is now (change what the step needs, keep the rest):`, '<<<', cur.text, '>>>');
  }
  // The code this step leans on: files it was told to read, and the files of the steps it comes after.
  const lean = new Set((step.reads || []).map(norm));
  for (const a of step.after || []) for (const f of steps.find((x) => x.id === a)?.files || []) lean.add(norm(f));
  for (const f of [...lean].filter((x) => !step.files.map(norm).includes(x)).slice(0, 8)) {
    const cur = readFor(root, f, 16 * 1024);
    if (cur?.text != null) parts.push('', `${f} (for reference, do not rewrite it):`, '<<<', cur.text, '>>>');
    else if ((step.after || []).length) parts.push('', `${f} is being written by another coder right now: rely on the names and signatures in your spec.`);
  }
  return parts.join('\n');
}

/**
 * Work one step to the end of its loop.
 *
 * @param {object} o
 * @param {object} o.step            the plan step (id, title, files, spec, check, after, reads)
 * @param {string[]} o.chain         worker names, in order of preference
 * @param {string} o.root            the conversation's folder
 * @param {string} o.request         the user's message, as typed
 * @param {object[]} o.steps         every step of the plan (to find the files of steps it comes after)
 * @param {function} o.check         () => Promise<{ text }>: runs the step's check, as run_check does
 * @param {function} [o.log]         (event) => void: for the Audit and the map
 * @returns {Promise<{ result: 'pass'|'held'|'queued'|'blocked'|'no-worker'|'error', attempts: number, worker: string|null, note: string }>}
 */
async function codeStep(o) {
  // A command-line worker's program stays open for the whole step (its second try is asked of the
  // program that made the first), and is ended with the step.
  const kept = new Map();
  try {
    return await workStep(o, kept);
  } finally {
    for (const k of kept.values()) endCli(k);
  }
}

async function workStep({ step, chain, root, request, steps, check, log = () => {} }, kept) {
  const table = workers();
  const allowed = new Set(step.files.map(norm));
  for (const f of step.files) {
    const cur = readFor(root, f);
    // Not "no worker": the workers are fine, this file is not for them. The step is held for the lead.
    if (cur?.tooLarge) return { result: 'error', attempts: 0, worker: null, note: `${f} is ${cur.tooLarge} bytes: too large for a worker coder to rewrite whole` };
  }
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: firstMessage({ step, request, root, steps }) },
  ];
  const dead = new Map();
  let used = null;
  let attempts = 0;
  for (let round = 0; round < 6; round++) {
    // One request to the first worker that answers.
    let got = null;
    const asked = Date.now();
    for (const name of chain) {
      if (dead.has(name)) continue;
      const worker = table[name];
      const why = notUsable(worker);
      if (why) {
        dead.set(name, why);
        continue;
      }
      const started = Date.now();
      try {
        if (!kept.has(name)) kept.set(name, {});
        got = await ask(worker, messages, { raw: true, cwd: root, keep: kept.get(name) });
        used = { name, label: worker.label || name, model: worker.model };
        log({ t: 'call', step: step.id, worker: used.label, model: used.model, in: got.promptTokens || 0, out: got.tokens || 0, ms: Date.now() - started, round });
        break;
      } catch (err) {
        // Cut off at the output limit: asking again gives the same. The step is held for the lead
        // with the reason (the file is too long for a worker to write whole), the worker stays in use.
        if (err.cut) return { result: 'error', attempts, worker: worker.label || name, note: `${String(err.message)}: ${step.files.join(', ')} is too long for a worker coder to write whole. Split it, or send a Claude coder with "STEP ${step.id}"` };
        dead.set(name, String(err.message || err).slice(0, 160));
        log({ t: 'down', step: step.id, worker: worker.label || name, why: dead.get(name) });
      }
    }
    if (!got) return { result: 'no-worker', attempts, worker: used?.label || null, note: [...dead].map(([n, w]) => `${n}: ${w}`).join('; ') || 'no worker is set up' };

    const files = parseFiles(got.text);
    const wrong = files.filter((f) => !allowed.has(f.path));
    const mine = files.filter((f) => allowed.has(f.path));
    messages.push({ role: 'assistant', content: got.text });
    // An agent program (a subscription CLI) may have written the step's files itself in the
    // folder instead of printing them: that is the work done, and the check judges it.
    const direct = !mine.length && step.files.some((f) => {
      try {
        return fs.statSync(path.resolve(root, f)).mtimeMs >= asked - 1000;
      } catch {
        return false;
      }
    });
    if (direct) log({ t: 'wrote', step: step.id, worker: used.label, files: step.files, direct: true });
    if (!mine.length && !direct) {
      messages.push({ role: 'user', content: `I found no file block I can use. Answer with the files ${step.files.join(', ')} in exactly this form:\n=== FILE: <path> ===\n<whole content>\n=== END ===` });
      continue;
    }
    for (const f of mine) {
      const abs = path.resolve(root, f.path);
      const rel = path.relative(root, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // never outside the folder
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content.endsWith('\n') ? f.content : `${f.content}\n`);
    }
    log({ t: 'wrote', step: step.id, worker: used.label, files: mine.map((f) => f.path) });

    const res = await check();
    attempts++;
    const head = String(res.text || '').split('\n')[0];
    if (/^PASS\b/.test(head)) return { result: 'pass', attempts, worker: used.label, note: head };
    if (/^BLOCKED\b/.test(head)) return { result: 'blocked', attempts, worker: used.label, note: head };
    if (/^(TIMEOUT|UNAVAILABLE)\b/.test(head)) return { result: 'queued', attempts, worker: used.label, note: head };
    if (/^WAITING\b/.test(head)) {
      attempts--; // the check has not run: ask again without bothering the model
      const again = await check();
      const h2 = String(again.text || '').split('\n')[0];
      if (/^PASS\b/.test(h2)) return { result: 'pass', attempts: attempts + 1, worker: used.label, note: h2 };
      if (!/^FAIL\b/.test(h2)) return { result: 'blocked', attempts, worker: used.label, note: h2 };
      res.text = again.text;
      attempts++;
    }
    if (/\bLIMIT:/.test(res.text)) return { result: 'held', attempts, worker: used.label, note: head };
    messages.push({
      role: 'user',
      content: `The check failed. Its output:\n<<<\n${String(res.text).slice(0, 4000)}\n>>>\n${wrong.length ? `(You also sent ${wrong.map((f) => f.path).join(', ')}: not written, your step names only ${step.files.join(', ')}.)\n` : ''}Fix the code, not the check, and answer with the corrected files, whole, in the same form.`,
    });
  }
  return { result: 'error', attempts, worker: used?.label || null, note: 'no usable answer after six rounds' };
}

module.exports = { codeStep, parseFiles };
