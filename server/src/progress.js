'use strict';

/**
 * The progress desk: quick answers for whoever asks how the work is going, while the crew works.
 *
 * A conversation is one agent process, and while its lead works on a turn (minutes, for a crew) a
 * new message only waits in the queue. That is right for "also add X", and wrong for "how is it
 * going?": the project manager waits minutes for a sentence, and the expensive lead is then spent
 * on writing it.
 *
 * So a crew conversation gets a desk: a small Claude model (Haiku) kept open beside the lead, with
 * no tools. A message that arrives while the lead is busy is shown to the desk together with the
 * BOARD, which this file builds from facts the app already has (the Scheduler's plan and every
 * check attempt, the coders' log, what the lead has done and said). The desk either answers it, in
 * the conversation, within a few seconds, and the message never reaches the lead; or it sees that
 * the message changes the work (a new requirement, a correction, "stop") and leaves it in the queue
 * for the lead, telling the sender so.
 *
 * Measured on 2026-12-16: a Haiku process started for each reply answers in about 10 s (most of it
 * the program starting); one kept open answers in 1.8 to 3.2 s. Hence one per conversation, started
 * when the lead starts working. It costs nothing while nobody asks.
 *
 * The lead is told, with the next message that does reach it, what was asked and answered.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const config = require('./config');

const OFF = process.env.TENTACODE_PROGRESS_DESK === '0';
const MODEL = process.env.TENTACODE_PROGRESS_MODEL || 'haiku';
const REPLY_TIMEOUT_MS = 20000;
const START_TIMEOUT_MS = 75000; // a desk program that has not answered its first message by then is taken for dead
const FOR_LEAD = /^\s*FOR THE LEAD\b[:.]?\s*/i;

const SYSTEM = [
  'You are the progress desk of a software crew. A lead engineer and several coders are working on a request right now. The project manager writes to the crew while it works, and the lead must not be interrupted for a question about progress: you answer it, from the BOARD you are given with each message. The BOARD is fact, current to the second. Nothing else is known to you.',
  '',
  'How to answer:',
  '- Answer what was asked, first, in plain words a manager reads at a glance. At most 90 words. No code, no file contents. Name a part by its title, not by its id.',
  '- Start with the answer itself. Never say what kind of message it is, that you are answering it, or who you are.',
  '- Use the numbers on the board: how many parts are done of how many, how long the crew has been at it, what is being worked on now, what failed and what was done about it.',
  '- Say plainly when something is failing, held or waiting, and what it waits for. Do not soften it and do not add reassurance.',
  '- Asked when it will be done: give no date and no promise. Say what is left, and if the board shows a pace (how long finished parts took), a rough range marked as an estimate.',
  '- If the board does not hold the answer, say that it does not, in one sentence, and give what it does hold.',
  '- Never say a part is done unless the board says its check passes.',
  '- What a coder reported is that coder\'s own view and may be wrong: pass it on as "the coder reports that ...", never as the cause.',
  '',
  'When the message is not a question about progress but changes the work (a new requirement, a correction, a decision, an order to stop or to wait), you must not answer it yourself. Then your first line is exactly: FOR THE LEAD',
  'and after it one or two sentences for the project manager: that the message is passed to the lead, who gets it the next time it looks at the coders (usually within a minute; the coders are not stopped), and where the work stands now. A message that both asks about progress and changes the work is FOR THE LEAD too.',
].join('\n');

const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(s % 60).padStart(2, '0')} s`;
};
const clip = (t, n) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)} ...` : s;
};
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * What the lead has just done or said, kept for the board: called from the run for every event of
 * its own agent (not its sub-agents').
 */
function noteEvent(run, payload) {
  const event = payload?.event;
  if (!event || event.progress || event.parent_tool_use_id) return;
  if (event.type !== 'assistant' && event.type !== 'user') return;
  const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
  const log = (run.leadLog = run.leadLog || []);
  for (const b of blocks) {
    let what = null;
    if (event.type === 'assistant' && b.type === 'tool_use') {
      const name = String(b.name || '').replace(/^mcp__loop__/, '').replace(/^mcp__/, '');
      const mods = Array.isArray(b.input?.modules) ? b.input.modules : null;
      if (mods) what = `handed out ${mods.length} part(s) to the coders: ${mods.map((m) => `"${clip(m.title || m.id, 60)}"`).join(', ')}`;
      else if (name === 'next_batch') what = 'is waiting for the coders to finish';
      else if (name === 'map') what = 'looked at the map of the code';
      else if (name === 'Agent' || name === 'Task') what = `sent its own ${b.input?.subagent_type || 'agent'}: ${clip(b.input?.description || b.input?.prompt, 100)}`;
      else what = `used ${name}${b.input?.file_path ? ` on ${path.basename(String(b.input.file_path))}` : ''}`;
      run.leadToolAt = Date.now();
    } else if (event.type === 'assistant' && b.type === 'text' && b.text?.trim()) what = `said: "${clip(b.text, 260)}"`;
    else if (event.type === 'user' && b.type === 'tool_result') {
      const text = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join(' ');
      const first = clip(String(text).split('\n')[0], 180);
      if (/^(Scheduler|POOL WORKING|PASS|FAIL|HELD)/.test(first)) what = `was told by the Scheduler: ${first}`;
    }
    if (what) log.push({ at: Date.now(), what });
  }
  if (log.length > 14) log.splice(0, log.length - 14);
}

/** The state of the work, as plain lines of fact. */
function board(run) {
  const now = Date.now();
  const lines = [`BOARD, as of this second. The crew has been at this request for ${dur(now - (run.busySince || now))}.`];
  let request = '';
  try {
    request = run.loopFile ? fs.readFileSync(`${run.loopFile}.request.txt`, 'utf8') : '';
  } catch {
    /* none kept */
  }
  if (request) lines.push(`The request (shortened): ${clip(request, 420)}`);
  const state = run.loopFile ? readJson(run.loopFile) : null;
  const steps = Array.isArray(state?.steps) ? state.steps : [];
  const facts = { parts: steps.length, done: 0, working: 0, held: 0, waiting: 0, notStarted: 0, checkRuns: 0, failedRuns: 0, earlierRounds: 0, earlierFailedRuns: 0 };
  if (!steps.length) lines.push('No plan is recorded yet: the lead is still reading the request and the code, or writing the plan. No coder has started.');
  else {
    const attempts = Array.isArray(state.attempts) ? state.attempts : [];
    let pool = [];
    try {
      pool = fs
        .readFileSync(`${run.loopFile}.pool.jsonl`, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      /* no coder has started */
    }
    const lastOf = (id) => [...attempts].reverse().find((a) => a.step === id);
    const passing = (id) => Boolean(lastOf(id)?.pass);
    const took = [];
    const rows = [];
    for (const s of steps) {
      const mine = attempts.filter((a) => a.step === s.id && a.by !== 'verify');
      const fails = mine.filter((a) => !a.pass && (!a.kind || a.kind === 'fail')).length;
      facts.checkRuns += mine.length;
      facts.failedRuns += fails;
      const events = pool.filter((e) => e.step === s.id);
      const claim = [...events].reverse().find((e) => e.t === 'claim');
      const end = [...events].reverse().find((e) => e.t === 'end');
      const working = claim && (!end || end.at < claim.at);
      const held = (state.queue || []).find((q) => q.step === s.id && !q.due);
      const open = (s.after || []).filter((a) => !passing(a));
      const name = `"${clip(s.title || s.id, 70)}" (${s.id}; files: ${clip((s.files || []).join(', '), 110)})`;
      const checks = mine.length ? `${mine.length} check run(s), ${fails} failed` : 'its check has not run yet';
      let row;
      if (passing(s.id) && !working) {
        facts.done++;
        if (claim && end && end.at >= claim.at) took.push(end.at - claim.at);
        row = `DONE, its check passes (${checks}${claim && end ? `; took ${dur(end.at - claim.at)}` : ''})`;
      } else if (working) {
        facts.working++;
        const turns = events.filter((e) => e.t === 'call' && e.at >= claim.at).length;
        const last = lastOf(s.id);
        row = `A CODER IS WORKING ON IT, for ${dur(now - claim.at)} (${turns} turn(s) finished; ${checks})${last && !last.pass && last.tail ? `. Its last check failed with: ${clip(String(last.tail).split('\n').filter((l) => l.trim()).slice(-2).join(' / '), 220)}` : ''}`;
      } else if (held) {
        facts.held++;
        row = `HELD: the coder could not finish it and it is back with the lead for a decision (${checks})${held.note ? `. The coder's own report (not confirmed by anyone): ${clip(held.note, 300)}` : ''}`;
      } else if (open.length) {
        facts.waiting++;
        row = `WAITING: it comes after ${open.map((a) => `"${clip(steps.find((x) => x.id === a)?.title || a, 50)}"`).join(' and ')}, not done yet`;
      } else {
        facts.notStarted++;
        row = `NOT STARTED (${checks})`;
      }
      // A part handed out again starts a new count in the plan; what went before is in the coders'
      // log. Without it the desk said "0 failures" of a part whose first round had failed three checks.
      const before = claim ? events.filter((e) => e.t === 'end' && e.at < claim.at && e.result !== 'pass') : [];
      if (before.length) {
        // (A round that only waited for another part ran no check of its own.)
        const runs = before.reduce((n, e) => n + (e.result === 'error' || e.result === 'held' ? e.attempts || 0 : 0), 0);
        facts.earlierRounds += before.length;
        facts.earlierFailedRuns += runs;
        row += `. Before that, ${before.length} earlier round(s) on this part ended without passing (${runs} failed check run(s)), and the lead handed it out again`;
      }
      rows.push(`- ${name}: ${row}`);
    }
    lines.push(`The plan has ${steps.length} part(s): ${facts.done} done, ${facts.working} being worked on, ${facts.waiting} waiting for another part, ${facts.held} held for the lead, ${facts.notStarted} not started. Check runs so far: ${facts.checkRuns}, of which ${facts.failedRuns} failed.`);
    if (facts.earlierRounds) lines.push(`Earlier rounds, not in the counts above: ${facts.earlierRounds} round(s) of parts ended without passing (${facts.earlierFailedRuns} failed check run(s)) and were handed out again by the lead.`);
    if (took.length) lines.push(`Pace: the ${took.length} finished part(s) took ${dur(Math.min(...took))} to ${dur(Math.max(...took))} each.`);
    lines.push('The parts:', ...rows);
    const wrote = [...new Set(pool.filter((e) => e.t === 'wrote').flatMap((e) => e.files || []))];
    if (wrote.length) lines.push(`Files written or changed so far (${wrote.length}): ${clip(wrote.join(', '), 500)}`);
    if (facts.done === steps.length) lines.push('Every part passes its check. What is left is the lead reading the result against the request and writing its answer.');
  }
  const log = run.leadLog || [];
  if (log.length) lines.push('What the lead engineer has done, oldest first:', ...log.slice(-9).map((n) => `- ${dur(now - n.at)} ago, it ${n.what}`));
  else lines.push('The lead engineer has not done anything visible yet: it is thinking.');
  if (run.queue.length > 1) lines.push(`Messages waiting for the lead: ${run.queue.length}.`);
  return { text: lines.join('\n'), facts };
}

/** The board in one line, for the moment before any model has answered. */
function glance(run, b) {
  const f = b.facts;
  const since = `The crew has been at it for ${dur(Date.now() - (run.busySince || Date.now()))}.`;
  if (!f.parts) return `No plan is recorded yet: the lead is still reading and planning. ${since}`;
  const rest = [f.working ? `${f.working} being worked on` : null, f.held ? `${f.held} held for the lead` : null, f.waiting ? `${f.waiting} waiting for another part` : null, f.notStarted ? `${f.notStarted} not started` : null].filter(Boolean);
  return `${f.done} of ${f.parts} part(s) done${rest.length ? `, ${rest.join(', ')}` : ''}. ${f.checkRuns} check run(s) so far, ${f.failedRuns + f.earlierFailedRuns} failed. ${since}`;
}

/** The reply when no model answers: the board's own summary, which is always true. */
function plainReply(b) {
  const rows = b.text.split('\n');
  const keep = rows.filter((l) => /^The plan has|^No plan is recorded|^- "|^Every part passes/.test(l)).map((l) => l.replace(/^- /, ''));
  return [rows[0].replace(/^BOARD, as of this second\. /, ''), ...keep].join('\n\n');
}

/** One small model kept open beside a conversation. */
class Desk {
  constructor(run) {
    this.run = run;
    this.child = null;
    this.waiting = null;
    this.chain = Promise.resolve();
    this.costUsd = 0;
    this.answered = 0;
    this.pending = 0; // questions in hand or waiting for this process
    this.startedAt = 0;
    this.ready = false;
  }

  start() {
    if (OFF || this.child) return;
    const dir = path.join(config.CACHE_DIR, 'progress-desk');
    const mcp = path.join(dir, 'no-mcp.json');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(mcp, '{"mcpServers":{}}');
    } catch {
      return;
    }
    // Its own folder, no tools, no MCP servers, nothing saved: it only ever reads the board it is handed.
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', MODEL, '--tools', '', '--strict-mcp-config', '--mcp-config', mcp, '--no-session-persistence', '--system-prompt', SYSTEM];
    this.startedAt = Date.now();
    let child;
    try {
      child = spawn(config.CLAUDE_BIN, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch {
      return;
    }
    this.child = child;
    child.on('error', () => this.gone(child));
    child.on('exit', () => this.gone(child));
    child.stderr.on('data', () => {});
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.type === 'system' && e.subtype === 'init') this.ready = true;
      // The reply as it is being written, word by word.
      if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta' && this.waiting?.onText) {
        try {
          this.waiting.onText(e.event.delta.text || '');
        } catch {
          /* the whole reply still comes at the end */
        }
      }
      if (e.type === 'result' && this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        if (typeof e.total_cost_usd === 'number') this.costUsd = e.total_cost_usd;
        w.done(e.is_error ? null : String(e.result || '').trim());
      }
    });
  }

  gone(child) {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w.done(null);
    }
  }

  /** One question, one answer (questions are answered in the order they came). */
  ask(text, onText = null, { opening = false } = {}) {
    const turn = () =>
      new Promise((resolve) => {
        this.start();
        if (!this.child) return resolve(null);
        const timer = setTimeout(() => {
          if (this.waiting && this.waiting.done === done) this.waiting = null;
          // Late and of no use any more: a fresh one is started for the next question.
          this.stop();
          resolve(null);
          // A program still starting up is given the time that takes (measured on 2026-12-16: started
          // together with the lead's own program and a second desk, none had answered after 20 s, each
          // was stopped as dead, and the question got no model at all).
        }, opening ? START_TIMEOUT_MS : this.ready ? REPLY_TIMEOUT_MS : Math.max(REPLY_TIMEOUT_MS, START_TIMEOUT_MS - (Date.now() - this.startedAt)));
        const done = (answer) => {
          clearTimeout(timer);
          resolve(answer);
        };
        this.waiting = { done, onText };
        try {
          this.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`);
        } catch {
          this.waiting = null;
          done(null);
        }
      });
    this.pending++;
    const next = this.chain.then(turn, turn).finally(() => {
      this.pending--;
    });
    this.chain = next.catch(() => null);
    return next;
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, 1500).unref();
  }
}

/**
 * A conversation has two desk processes (the owner's note of 2026-12-16: "an extra process for the
 * desk on standby, just in case a quick reply is needed"). The second one answers when two messages
 * come at once, and takes over a question the first has not begun to answer after HEDGE_MS: the
 * slowest replies measured were slow before their first word (5.0 s once, against 1.4 to 2.7 s).
 */
const HEDGE_MS = 3200;
// Asking both at once was measured on 2026-12-16 (12 replies each way): first words after 2.66 s on
// average against 2.78 s with one, and the slow replies (4 s and more) were slow on both at the same
// time. So it is off: the standby is for two messages at once and for a desk that has stopped.
const RACE = process.env.TENTACODE_PROGRESS_RACE === '1';
function desksOf(run) {
  if (!run.desks) run.desks = [new Desk(run), new Desk(run)];
  run.desk = run.desks[0];
  return run.desks;
}

/** Ask the desk with nothing in hand; if it has not said a word in time, ask the standby too. The first to speak is shown. */
function askDesks(run, prompt, onText) {
  const order = [...desksOf(run)].sort((a, b) => Number(b.ready) - Number(a.ready) || a.pending - b.pending);
  return new Promise((resolve) => {
    let winner = null;
    let settled = false;
    let open = 0;
    let hedged = false;
    let timer = null;
    const finish = (raw) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ raw, hedged, by: winner ? run.desks.indexOf(winner) + 1 : 0 });
    };
    const start = (desk) => {
      open++;
      desk
        .ask(prompt, (piece) => {
          if (!winner) winner = desk;
          if (winner === desk) onText(piece);
        })
        .then((raw) => {
          open--;
          if (winner === desk) return finish(raw);
          if (!winner && raw) {
            winner = desk;
            return finish(raw);
          }
          // It gave nothing (it had died, or ran out of time): the standby is asked at once.
          if (!winner && !hedged && order[1]) {
            hedged = true;
            clearTimeout(timer);
            return start(order[1]);
          }
          if (!winner && open === 0) finish(null);
          return null;
        });
    };
    start(order[0]);
    timer = setTimeout(() => {
      if (winner || hedged || !order[1]) return;
      hedged = true;
      start(order[1]);
      // Both free: both are asked at once and the first to speak is shown (a reply costs under a
      // tenth of a cent). The standby busy with another message: it joins only if the first is slow.
    }, RACE && order[1] && order[1].pending === 0 ? 0 : HEDGE_MS);
  });
}

/** Does this conversation get a desk? A crew conversation of the user's own, not an agent of a team run. */
const wanted = (run) => !OFF && Boolean(run.loopFile) && !run.meta?.side && !run.meta?.parentRunId && !run.meta?.missionId && !run.meta?.pipelineId;

/**
 * The lead starts working: have the desk ready by the time somebody asks. The program only connects
 * to the model with its first message, so it is sent one word to answer now (measured: the first
 * real reply took 4.6 s without this, the later ones 2.1 to 3.1 s).
 */
function warm(run) {
  if (!wanted(run)) return;
  desksOf(run);
  const OPEN = 'No message yet. This is only to say the desk is open: answer with the single word READY.';
  // Only the first desk is opened here. Each desk program holds about 430 MB (measured on
  // 2026-12-17: 430 and 437 MB of private memory), so the standby is opened only when it is
  // needed (a second message while the first is being answered, or a first desk that gives
  // nothing), and both are closed when the lead has been idle for a while (rest, below).
  const open = (desk) => {
    if (desk.child) return Promise.resolve();
    desk.start();
    return desk.child ? desk.ask(OPEN, null, { opening: true }).catch(() => null) : Promise.resolve();
  };
  clearTimeout(run.deskRest);
  run.deskRest = null;
  if (run.desksOpening) return;
  run.desksOpening = open(run.desks[0])
    .catch(() => null)
    .then(() => {
      run.desksOpening = null;
    });
}

/**
 * A message arrived while the lead is busy (it is already in the queue as `item`). Show it, let the
 * desk answer it, and take it out of the queue again unless it is for the lead.
 */
async function answer(run, item) {
  if (!wanted(run) || !item.text) return null;
  const t0 = Date.now();
  const tag = `progress-${item.id}`;
  const asked = new Date().toISOString();
  const b = board(run);
  desksOf(run);
  const wasReady = run.desks.some((d) => d.ready);
  const model = `claude-${MODEL}-progress-desk`;
  // The reply is shown while it is being written: the first words are on the page as soon as the
  // model gives them (measured before this: first word after 1.3 to 2.6 s, whole reply after 2 to 7 s).
  let text = '';
  let kind = null; // 'desk' answers it, 'lead' passes it on; not known until the first words are in
  let gone = false; // the lead took the message itself before the desk had a word
  let firstMs = null;
  let lastShown = 0;
  let shownQuestion = false;
  let handed = false; // put in the Scheduler's inbox for the lead
  const bodyOf = () => text.replace(FOR_LEAD, '').trim();
  const show = (final, head) => {
    if (gone || kind === null) return;
    // A message the desk answers is shown in the conversation with its answer (until then it is in
    // the queue strip). One that stays for the lead is shown as the user's own when the lead takes
    // it, so here it is only quoted.
    if (kind === 'desk' && !shownQuestion) {
      shownQuestion = true;
      run.emit('message', { event: { type: 'user', progress: true, uuid: `${tag}-q`, timestamp: asked, message: { role: 'user', content: [{ type: 'text', text: item.text }] } } });
    }
    const quote = kind === 'lead' ? `> ${clip(item.text, 300)}\n\n` : '';
    run.emit('message', { event: { type: 'assistant', progress: true, partial: !final, uuid: `${tag}-a`, timestamp: asked, message: { role: 'assistant', model, content: [{ type: 'text', text: `${head}\n\n${quote}${bodyOf()}${final ? '' : ' ...'}` }] } } });
    lastShown = Date.now();
  };
  const decide = () => {
    if (kind !== null || gone) return;
    const start = text.trimStart();
    // "FOR THE LEAD" on the first line means it is not the desk's to answer: wait until that much is in.
    if (start.length < 12 && 'FOR THE LEAD'.startsWith(start.toUpperCase())) return;
    kind = FOR_LEAD.test(start) ? 'lead' : 'desk';
    if (kind === 'lead' && run.loopFile && run.queue.some((q) => q.id === item.id) && !(item.images || []).length) {
      try {
        fs.appendFileSync(`${run.loopFile}.inbox.jsonl`, `${JSON.stringify({ id: item.id, text: item.text, at: Date.now() })}\n`);
        handed = true;
      } catch {
        /* it then waits in the queue for the lead's turn to end, as before */
      }
    }
    if (kind === 'desk') {
      // From this moment it is the desk's: the lead must not take it as well.
      try {
        run.unqueue(item.id);
      } catch {
        gone = true;
      }
    } else if (!run.queue.some((q) => q.id === item.id)) gone = true;
  };
  const onText = (piece) => {
    text += piece;
    decide();
    if (kind === null || gone) return;
    if (firstMs === null && bodyOf()) firstMs = Date.now() - t0;
    if (bodyOf() && Date.now() - lastShown >= 300) show(false, `*Progress desk (${MODEL}) · ${kind === 'lead' ? 'passing your message to the lead' : 'answering from the crew\'s board'} ...*`);
  };
  // At once, before any model has said a word: the board's own count, which is always true. The
  // desk's answer takes its place as it is written.
  const glanceText = glance(run, b);
  const instantMs = Date.now() - t0;
  run.emit('message', { event: { type: 'assistant', progress: true, partial: true, uuid: `${tag}-a`, timestamp: asked, message: { role: 'assistant', model, content: [{ type: 'text', text: `*Progress desk · the board this second, while your message is being read ...*\n\n${glanceText}` }] } } });
  const asked2 = await askDesks(run, `${b.text}\n\nThe project manager writes: "${item.text.slice(0, 2000)}"`, onText);
  const raw = asked2.raw;
  const ms = Date.now() - t0;
  if (raw) text = raw;
  else if (kind === null) text = plainReply(b); // no model answered: the board itself, which is always true
  decide();
  if (kind === null) kind = 'desk';
  if (gone) {
    // The lead finished its step before the desk had a word, and has the message itself now.
    run.emit('message', { event: { type: 'assistant', progress: true, partial: false, uuid: `${tag}-a`, timestamp: asked, message: { role: 'assistant', model, content: [{ type: 'text', text: `*Progress desk · the lead has just finished its step and is answering your message itself*\n\n${glanceText}` }] } } });
    return { skipped: true, ms };
  }
  const forLead = kind === 'lead';
  const body = bodyOf();
  const by = raw || firstMs !== null ? `Progress desk (${MODEL})` : 'Progress desk (no model answered in time: this is the board itself)';
  show(true, `*${by} · ${firstMs !== null ? `first words after ${(firstMs / 1000).toFixed(1)} s, done in ` : ''}${(ms / 1000).toFixed(1)} s · ${forLead ? 'your message is passed to the lead, who has not been interrupted' : 'answered from the crew\'s board, the lead was not interrupted'}*`);
  if (!forLead) {
    run.deskNotes = run.deskNotes || [];
    run.deskNotes.push({ asked: clip(item.text, 300), told: clip(body, 500) });
    if (run.deskNotes.length > 8) run.deskNotes.shift();
  }
  run.desk.answered++;
  const deskCost = run.desks.reduce((n, d) => n + (d.costUsd || 0), 0);
  run.emit('progress', { id: item.id, ms, firstMs, instantMs, forLead, model: raw ? MODEL : null, wasReady, hedged: asked2.hedged, desk: asked2.by, handedToLead: handed, facts: b.facts, costUsd: deskCost, question: clip(item.text, 300), reply: body });
  return { ms, firstMs, instantMs, glance: glanceText, forLead, text: body, model: raw ? MODEL : null };
}

/**
 * The Scheduler has given the lead a message from the inbox (it says so in <loop file>.inbox.taken):
 * it leaves the queue, so the lead does not get it a second time when its turn ends, and it is shown
 * in the conversation as the user's own message, at the moment the lead received it.
 */
function syncInbox(run) {
  if (!run.loopFile || !run.queue.length) return;
  let taken;
  try {
    taken = new Set(fs.readFileSync(`${run.loopFile}.inbox.taken`, 'utf8').split('\n').filter(Boolean));
  } catch {
    return;
  }
  const mine = run.queue.filter((q) => taken.has(q.id));
  if (!mine.length) return;
  run.queue = run.queue.filter((q) => !taken.has(q.id));
  run.emitQueue();
  for (const q of mine) run.emit('message', { event: { type: 'user', progress: true, uuid: `progress-${q.id}-q`, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: q.text }] } } });
  run.emit('progress', { taken: mine.map((q) => q.id), waitedMs: mine.map((q) => Date.now() - q.at) });
}

/** For the lead, with the next message that reaches it: what was asked and answered meanwhile. */
function notesForLead(run) {
  const notes = run.deskNotes || [];
  if (!notes.length) return null;
  run.deskNotes = [];
  return `[For your information: while you were working, the user asked about progress and was answered from the board by the progress desk, without interrupting you. You need not answer these again.]\n\n${notes.map((n, i) => `${i + 1}. Asked: "${n.asked}"\n   Told: ${n.told}`).join('\n\n')}\n\n[End of the progress notes.]`;
}

/**
 * The lead's turn has ended: nobody can be kept waiting by it now (a message goes straight to the
 * lead), so the desk is closed after a while and its memory given back. It is opened again when
 * the next turn starts.
 */
const REST_MS = 120000;
function rest(run) {
  if (!run.desks) return;
  clearTimeout(run.deskRest);
  run.deskRest = setTimeout(() => {
    run.deskRest = null;
    for (const desk of run.desks || []) if (!desk.pending) desk.stop();
  }, REST_MS);
  run.deskRest.unref?.();
}

function stop(run) {
  clearTimeout(run.deskRest);
  for (const desk of run.desks || (run.desk ? [run.desk] : [])) desk.stop();
}

module.exports = { warm, answer, stop, rest, board, noteEvent, notesForLead, syncInbox, askDesks, plainReply, wanted, Desk, SYSTEM };
