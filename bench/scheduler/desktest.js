// The progress desk on its own: the real records of hard test 1 (formula engine), replayed at four
// moments of that run, with a project manager's messages put to a real desk (Haiku kept open).
//   node desktest.js <server/src>
const fs = require('fs');
const os = require('os');
const path = require('path');
const SRC = path.resolve(process.argv[2]);
const RES = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests', 'results', '1-formula-engine');
process.env.TENTACODE_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cache-'));
const P = require(path.join(SRC, 'progress.js'));
const full = JSON.parse(fs.readFileSync(path.join(RES, 'scheduler-state.json'), 'utf8'));
const pool = fs.readFileSync(path.join(RES, 'coders-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const recorded = JSON.parse(fs.readFileSync(path.join(RES, 'run.json'), 'utf8'));
const t0 = pool.find((e) => e.t === 'claim').at; // the dispatch
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-loop-'));
const loopFile = path.join(dir, 'loop.json');
fs.writeFileSync(`${loopFile}.request.txt`, fs.readFileSync(path.join(RES, 'task.txt'), 'utf8'));

const emitted = [];
const run = {
  loopFile,
  meta: null,
  queue: [],
  busySince: 0,
  leadLog: [],
  emit: (type, payload) => emitted.push({ type, payload }),
  unqueue(id) {
    this.queue = this.queue.filter((q) => q.id !== id);
  },
};

/** The files as they stood `secs` seconds after the dispatch. */
function at(secs) {
  const T = t0 + secs * 1000;
  const state = { ...full, attempts: full.attempts.filter((a) => Date.parse(a.at) <= T), queue: [] };
  const log = pool.filter((e) => e.at <= T);
  // The module that was held at the failure limit, until it was dispatched again.
  const held = pool.find((e) => e.t === 'end' && e.result === 'held');
  const again = held ? pool.find((e) => e.t === 'claim' && e.step === held.step && e.at > held.at) : null;
  if (held && held.at <= T && (!again || again.at > T)) state.queue.push({ step: held.step, reason: 'limit', due: null, note: held.note });
  fs.writeFileSync(loopFile, JSON.stringify(state));
  fs.writeFileSync(`${loopFile}.pool.jsonl`, log.map((e) => JSON.stringify({ ...e, at: e.at + (Date.now() - T) })).join('\n'));
  // Attempt times are not used by the board; the coders' log is shifted so "for 40 s" is right now.
  run.busySince = Date.now() - (secs * 1000 + (t0 - recorded.started));
  run.leadLog = [{ at: Date.now() - secs * 1000, what: `handed out 5 part(s) to the coders: ${full.steps.map((s) => `"${s.title}"`).join(', ')}` }];
  if (secs > 110) run.leadLog.push({ at: Date.now() - (secs - 105) * 1000, what: 'is waiting for the coders to finish' });
}

async function ask(text) {
  const item = { id: `q${Math.random().toString(36).slice(2, 8)}`, text, images: [], at: Date.now() };
  run.queue.push(item);
  const r = await P.answer(run, item);
  const stayed = run.queue.some((q) => q.id === item.id);
  run.queue = [];
  console.log(`\n  PM: "${text}"\n  -> first words ${r.firstMs == null ? '?' : (r.firstMs / 1000).toFixed(1)} s, done ${(r.ms / 1000).toFixed(1)} s, ${r.model || 'NO MODEL (the board itself)'}, ${r.forLead ? 'LEFT FOR THE LEAD' : 'answered by the desk'}${stayed !== Boolean(r.forLead) ? '  [QUEUE STATE WRONG]' : ''}\n  ${String(r.text).replace(/\n+/g, '\n  ')}`);
  return r;
}

(async () => {
  const ms = [];
  const firsts = [];
  const w0 = Date.now();
  P.warm(run);
  while (!run.desk.ready && Date.now() - w0 < 30000) await new Promise((r) => setTimeout(r, 100));
  console.log(`desk ready ${Date.now() - w0} ms after the lead started (it is started with the turn, so this is not waited for)`);
  const moments = [
    [60, 'one minute after the dispatch', ['How is it going?']],
    [150, 'two and a half minutes after', ['Any problems? What is blocking?', 'When will it be done?']],
    [230, 'after one part was sent back to the lead', ['Is the CSV command finished?', 'Please also add a MEDIAN function while you are at it.']],
    [330, 'at the end', ['Are we done?']],
  ];
  for (const [secs, label, questions] of moments) {
    at(secs);
    const b = P.board(run);
    console.log(`\n================ ${label} (board: ${b.text.length} chars; ${JSON.stringify(b.facts)})`);
    if (secs === 150) console.log(b.text.split('\n').map((l) => `  | ${l.slice(0, 250)}`).join('\n'));
    for (const q of questions) { const r = await ask(q); ms.push(r.ms); firsts.push(r.firstMs); }
  }
  console.log(`\nfirst words after: ${firsts.map((x) => (x == null ? '?' : `${(x / 1000).toFixed(1)} s`)).join(', ')}`);
  console.log(`partial updates sent to the page: ${emitted.filter((e) => e.payload?.event?.partial).length}; final replies: ${emitted.filter((e) => e.payload?.event?.type === 'assistant' && !e.payload.event.partial).length}`);
  console.log(`reply times: ${ms.map((x) => `${(x / 1000).toFixed(1)} s`).join(', ')}; desk cost so far $${run.desk.costUsd.toFixed(4)}`);
  console.log(`events for the page: ${emitted.map((e) => `${e.type}${e.payload.event ? `:${e.payload.event.type}` : ''}`).join(' ')}`);
  console.log('note for the lead with its next message:\n', (P.notesForLead(run) || '(none)').slice(0, 500));
  P.stop(run);
  setTimeout(() => process.exit(0), 300);
})();
