'use strict';

/**
 * A small MCP server (stdio) that lets a crew's coder hand the writing of a file to a cheaper
 * model outside Claude: DeepSeek through Ollama, a Gemini model, anything that speaks the OpenAI
 * chat API. One tool, `write_file`: the coder says which file and what it must contain, a worker
 * model writes the whole file, this server saves it, and the coder checks the result.
 *
 * The workers are tried in the order of the crew's template (TENTACODE_WORKER_CHAIN). One that is
 * not set up or does not answer is skipped; when none answers the tool says so, and the coder (a
 * Claude model) writes the file itself. So a crew always works: the template decides who is tried
 * first, never whether the job gets done.
 *
 * Workers are described in ~/.tentacode/workers.json (created with the defaults on first use):
 *   { "deepseek": { "label", "url", "model", "apiKeyEnv"?, "max_tokens"?, "extra"? }, ... }
 * A worker with an empty `url` or `model` is "not set up".
 *
 * Only files inside the conversation's folder (TENTACODE_RUN_CWD) are written.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const WORKERS_FILE = path.join(DATA_DIR, 'workers.json');
const { getSecret } = require('./secrets');

const OLLAMA = /^https?:\/\/(127\.0\.0\.1|localhost):11434/;
const DEFAULTS = {
  deepseek: {
    label: 'DeepSeek V4.1 flash',
    _about: "DeepSeek's own API, with the key pasted on the Keys page (kept in secrets.json, never here). The Keys page fills in the model id the API really uses.",
    url: 'https://api.deepseek.com/v1',
    model: 'deepseek-v4.1-flash',
    secret: 'deepseek',
    max_tokens: 32000,
    // $ per million tokens, from the owner's guide of 2026-12-15 (not checked against DeepSeek's
    // own price page): half price outside the peak hours, Monday to Friday 01-04 and 06-10 UTC.
    // Per million tokens, from DeepSeek's pricing page (read 2026-12-15): `cache` is input it had already seen.
    price: { in: 0.15, out: 0.6, cache: 0.003, peak: { in: 0.3, out: 1.2, cache: 0.006 }, peakUtc: [[1, 4], [6, 10]] },
    timeout_s: 300,
  },
  'deepseek-ollama': {
    label: 'DeepSeek V4.1 flash (Ollama)',
    _about: "DeepSeek through the owner's Ollama subscription: the fallback when the API key is missing. Ollama must be running and signed in.",
    url: 'http://127.0.0.1:11434/v1',
    model: 'deepseek-v4.1-flash:cloud',
    max_tokens: 8192,
  },
  agy: {
    label: 'Gemini (Google AI Pro)',
    _about:
      "Google's Antigravity CLI (agy), run as it is, signed in by the owner with the Google account that has the AI Pro subscription: the coder's requests then use that subscription, not an API key. Tentacode only starts the program and reads what it prints; it never handles the sign-in. Measured on this machine with agy 1.5.31 (2026-12-15): started afresh per request with the owner's settings, a one-word answer took 46 s (30-60 s of it waiting for the owner's Antigravity MCP servers); kept open (streamArgs) with a settings folder of its own (ownHome), 4.6 s.",
    cli: 'agy',
    // One program per coder step, kept open: each request is one line on its input, each answer a
    // line on its output, with the tokens it used. Nothing typed by a model or a user is ever put
    // on the command line.
    streamArgs: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print='],
    // A settings folder of Tentacode's own (under its data folder): none of the owner's MCP
    // servers to wait for, and these requests stay out of the owner's Antigravity history. The
    // sign-in is the program's own (the system keyring), so it still works. false = the owner's folder.
    ownHome: true,
    homeFlag: '--gemini_dir',
    // Run headless, the program runs any shell command its model asks for, without asking anyone
    // (tried on 2026-12-16: it did). This session rule refuses its command tool; its file tools stay.
    guardArgs: ['--settings', '{"permissions":{"deny":["command(*)"]}}'],
    // It can work a module as an agent (deep-agent.js): it edits the files itself.
    agent: true,
    // The old way, used when the program refuses the stream flags: {file} is a text file holding the whole request.
    args: ['-p', 'Read the file {file} and do exactly what it says. Your whole reply must be what that file asks for, nothing else.', '--output-format', 'text'],
    modelFlag: '--model',
    effortFlag: '--effort',
    model: '',
    effort: 'medium',
    timeout_s: 300,
  },
  gemini: {
    label: 'Gemini 3.5 Flash Lite',
    _about: "Google's Gemini through its OpenAI-compatible address, with the key pasted on the Keys page. The model id is filled in from what the key can use; until then this worker is not set up.",
    url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: '',
    secret: 'gemini',
    max_tokens: 8192,
  },
};

function workers() {
  try {
    const file = JSON.parse(fs.readFileSync(WORKERS_FILE, 'utf8'));
    const table = { ...DEFAULTS, ...file };
    // From before DeepSeek had a key of its own: "deepseek" was the Ollama route. It keeps working
    // under its new name, and "deepseek" becomes the API.
    if (file.deepseek && OLLAMA.test(file.deepseek.url || '')) {
      if (!file['deepseek-ollama']) table['deepseek-ollama'] = { ...DEFAULTS['deepseek-ollama'], ...file.deepseek, label: DEFAULTS['deepseek-ollama'].label };
      table.deepseek = DEFAULTS.deepseek;
    }
    // The blank Gemini entry older versions wrote (no address): the new default takes its place.
    if (file.gemini && !file.gemini.url) table.gemini = DEFAULTS.gemini;
    // 8192 was the output limit every worker was first saved with. For DeepSeek (which allows
    // 384K) it cut off every file of more than about 30 KB, and left nothing when the model
    // thought first: found in the UI run of 2026-12-15. A limit the owner set stays.
    // A price saved before cache hits were counted: the cache price is added to it.
    const dp = table.deepseek && table.deepseek.price;
    if (dp && dp.cache === undefined && Number(dp.in) === 0.15) table.deepseek = { ...table.deepseek, price: { ...dp, cache: 0.003, ...(dp.peak ? { peak: { ...dp.peak, cache: 0.006 } } : {}) } };
    if (table.deepseek && table.deepseek.max_tokens === 8192) table.deepseek = { ...table.deepseek, max_tokens: DEFAULTS.deepseek.max_tokens, timeout_s: DEFAULTS.deepseek.timeout_s };
    // A built-in command-line worker: how the program is started is ours (it changes between
    // versions of Tentacode); the file keeps only the owner's choices.
    for (const id of Object.keys(DEFAULTS)) {
      if (!DEFAULTS[id].cli || !file[id]) continue;
      table[id] = { ...DEFAULTS[id] };
      for (const k of ['model', 'effort', 'ownHome', 'label']) if (file[id][k] !== undefined) table[id][k] = file[id][k];
    }
    return table;
  } catch {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(WORKERS_FILE, `${JSON.stringify(DEFAULTS, null, 2)}\n`, { flag: 'wx' });
    } catch {
      /* the defaults still apply */
    }
    return DEFAULTS;
  }
}

const CHAIN = String(process.env.TENTACODE_WORKER_CHAIN || '').split(',').map((s) => s.trim()).filter(Boolean);
const ROOT = path.resolve(process.env.TENTACODE_RUN_CWD || process.cwd());
const MAX_FILE = 200 * 1024;
const MAX_CONTEXT = 60 * 1024;

const inside = (abs) => {
  const rel = path.relative(ROOT, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

function clean(text) {
  let out = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const fence = /^```[\w+#.-]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(out);
  if (fence) out = fence[1];
  return out;
}

/** The key a worker's requests carry: the one pasted on the Keys page, or an environment variable. */
function keyOf(worker) {
  if (worker.secret) return getSecret(worker.secret);
  return worker.apiKeyEnv ? process.env[worker.apiKeyEnv] || null : null;
}
const local = (worker) => /^https?:\/\/(127\.0\.0\.1|localhost)/.test(worker.url || '');
/** Why a worker cannot be used now, or null when it can be tried. */
function notUsable(worker) {
  if (worker && worker.cli) return findCli(worker.cli) ? null : `the program "${worker.cli}" is not installed (see the Keys page)`;
  if (!worker || !worker.url || !worker.model) return 'not set up';
  if ((worker.secret || worker.apiKeyEnv) && !keyOf(worker) && !local(worker)) return worker.secret ? 'no key yet: paste it on the Keys page' : `no key in ${worker.apiKeyEnv}`;
  return null;
}

/** Where a command-line worker's program is, or null. Looked up once a minute at most. */
const cliSeen = new Map();
function findCli(name) {
  const hit = cliSeen.get(name);
  if (hit && Date.now() - hit.at < 60000) return hit.path;
  let found = null;
  try {
    const r = require('child_process').spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (r.status === 0) found = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || null;
  } catch {
    /* not there */
  }
  cliSeen.set(name, { path: found, at: Date.now() });
  return found;
}

/** Run a command-line worker's program with fixed arguments; what it printed comes back. */
function runCli(exe, args, { cwd, timeoutS = 60 } = {}) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    // A .cmd or .bat launcher needs the shell on Windows; the arguments are ours (never a model's
    // or a user's text), quoted here.
    const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);
    const child = viaShell ? spawn(`"${exe}" ${args.map(quote).join(' ')}`, { cwd, windowsHide: true, shell: true }) : spawn(exe, args, { cwd, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutS * 1000);
    child.on('error', (e) => (clearTimeout(timer), resolve({ code: -1, out, err: String(e.message || e), timedOut })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ code: code ?? -1, out, err, timedOut })));
    try {
      child.stdin.end();
    } catch {
      /* no stdin */
    }
  });
}

/** The settings folder a command-line worker runs with, or null for the owner's own. */
function cliHome(worker) {
  if (!worker.ownHome || !worker.homeFlag) return null;
  const dir = path.join(DATA_DIR, 'cli-home', String(worker.cli).replace(/[^\w.-]/g, '_'), '.gemini');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// What this version of a program turned out not to accept: { noStream, noHome }. Found once, then remembered.
const cliQuirks = new Map();
const quirks = (worker) => {
  if (!cliQuirks.has(worker.cli)) cliQuirks.set(worker.cli, {});
  return cliQuirks.get(worker.cli);
};

// The programs start one after another (see CliSession.start).
let startGate = Promise.resolve();

/**
 * A command-line worker kept open: one program, one conversation, a request per line in and an
 * answer per line out. Starting the program is paid once (about 2.5 s, measured), a second
 * request on the same step is answered with the first one still in mind, and each answer says
 * how many tokens it used.
 */
class CliSession {
  constructor(worker, { cwd } = {}) {
    this.worker = worker;
    this.cwd = cwd || ROOT;
    this.turns = 0;
    this.sent = 0; // how many of the caller's messages this program has seen
    this.total = { in: 0, out: 0 };
    this.buf = '';
    this.err = '';
    this.waiting = null;
    this.dead = null;
  }

  /**
   * Start the program; resolves when it says it is ready. One program starts at a time: measured
   * on this machine, three started together each took 19 s to get ready, one alone 2.5 s (the
   * start is heavy work for the processor, the requests afterwards are not).
   */
  start() {
    if (this.ready) return this.ready;
    const before = startGate;
    this.ready = before.then(
      () =>
        new Promise((resolve) => {
          if (this.closed) return resolve();
          this.onReady = resolve;
          setTimeout(resolve, 20000).unref();
          try {
            this.spawn();
          } catch (err) {
            this.dead = String(err.message || err);
            resolve();
          }
        }),
    );
    startGate = this.ready;
    return this.ready;
  }

  spawn() {
    const w = this.worker;
    const exe = findCli(w.cli);
    if (!exe) throw new Error(`the program "${w.cli}" is not installed (see the Keys page)`);
    const args = [];
    const home = quirks(w).noHome ? null : cliHome(w);
    if (home) args.push(w.homeFlag, home);
    args.push(...w.streamArgs);
    if (w.guardArgs) args.push(...w.guardArgs);
    if (w.model && w.modelFlag) args.push(w.modelFlag, w.model);
    if (w.effort && w.effortFlag) args.push(w.effortFlag, w.effort);
    const { spawn } = require('child_process');
    this.usedHome = Boolean(home);
    this.child = spawn(exe, args, { cwd: this.cwd, windowsHide: true });
    this.child.stdout.on('data', (d) => this.read(d));
    this.child.stderr.on('data', (d) => (this.err = (this.err + d).slice(-2000)));
    const end = (why) => {
      if (this.dead) return;
      this.dead = why;
      if (this.onReady) this.onReady();
      if (this.waiting) this.settle(new Error(`${w.cli} stopped: ${why}`));
    };
    this.child.on('error', (e) => end(String(e.message || e)));
    this.child.on('close', (code) => end(`code ${code}${this.err.trim() ? `: ${this.err.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` : ''}`));
    this.child.stdin.on('error', () => {});
  }

  settle(err, value) {
    const w = this.waiting;
    if (!w) return;
    this.waiting = null;
    clearTimeout(w.timer);
    if (err) w.reject(err);
    else w.resolve(value);
  }

  read(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let e = null;
      try {
        e = JSON.parse(line);
      } catch {
        continue; // not one of its messages
      }
      if (e.event === 'init' && this.onReady) this.onReady();
      if (e.event !== 'result' || !e.result) continue;
      const r = e.result;
      // The program counts for the whole conversation: this request's share is the difference.
      const u = r.usage || {};
      const total = { in: Number(u.input_tokens || 0) + Number(u.cache_read_tokens || 0), out: Number(u.output_tokens || 0), cached: Number(u.cache_read_tokens || 0) };
      const used = { in: Math.max(0, total.in - this.total.in), out: Math.max(0, total.out - this.total.out), cached: Math.max(0, total.cached - (this.total.cached || 0)) };
      this.total = total;
      if (r.status !== 'SUCCESS') this.settle(new Error(`${this.worker.cli} answered ${r.status}: ${String(r.error || '').slice(0, 300)}`));
      else this.settle(null, { text: String(r.response || ''), tokens: used.out || null, promptTokens: used.in || null, cached: used.cached || 0 });
    }
  }

  /** One request, one answer. */
  async turn(text, timeoutS) {
    await this.start();
    if (this.dead || !this.child) throw new Error(`${this.worker.cli} stopped: ${this.dead || 'it was closed before it started'}`);
    const limit = Number(timeoutS || this.worker.timeout_s || 300);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(new Error(`${this.worker.cli} did not answer in ${limit} s`));
        this.close(true);
      }, limit * 1000);
      this.waiting = { resolve, reject, timer };
      this.turns += 1;
      this.child.stdin.write(`${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`);
    });
  }

  /** Let the program end (closing its input is how it is told), or stop it. */
  close(hard = false) {
    this.closed = true;
    if (!this.child) return;
    try {
      this.child.stdin.end();
    } catch {
      /* already closed */
    }
    const child = this.child;
    if (hard) child.kill();
    else setTimeout(() => child.exitCode == null && child.kill(), 10000).unref();
  }
}

// A program started ahead of its first request, one per (program, folder, model, effort): the
// Scheduler starts one while the lead is still thinking, for the first step. Measured: started
// ahead, it answers 2.6 s after a one-word request; started with the request, 4.6 s. Only that
// one: starting the next step's program while a coder waits for its answer was tried and made
// things worse (three alternating runs each way on 2026-12-15: the step after was 1 s faster,
// the step in progress 3.5 s slower).
const spares = new Map();
const spareKey = (worker, cwd) => [worker.cli, path.resolve(cwd || ROOT), worker.model || '', worker.effort || ''].join('|');
function warmCli(worker, { cwd } = {}) {
  if (!worker || !worker.cli || !worker.streamArgs || worker.spare === false || process.env.TENTACODE_CLI_SPARE === '0' || quirks(worker).noStream) return;
  const key = spareKey(worker, cwd);
  const have = spares.get(key);
  if (have && !have.dead) return;
  try {
    const s = new CliSession(worker, { cwd });
    s.start().catch(() => {});
    spares.set(key, s);
  } catch {
    /* the request then starts its own */
  }
}
function takeSpare(worker, cwd) {
  const key = spareKey(worker, cwd);
  const s = spares.get(key);
  spares.delete(key);
  return s && !s.dead ? s : null;
}
/** End the programs nobody used (a program whose input closes ends by itself; this is the tidy way). */
function endSpares() {
  for (const s of spares.values()) s.close(true);
  spares.clear();
}
process.on('exit', endSpares);

/**
 * One request to a command-line worker through a kept-open program. `keep` (an object the caller
 * holds for as long as the work lasts, and ends with endCli) keeps the same program for the next
 * request: it is then sent only what is new. Without it the program is started for this one request.
 */
async function askCliStream(worker, messages, { raw = false, cwd, keep } = {}) {
  let session = keep && keep.session && !keep.session.dead ? keep.session : null;
  const fresh = !session;
  if (fresh) session = takeSpare(worker, cwd) || new CliSession(worker, { cwd });
  if (keep) keep.session = session;
  // A program that already has the conversation is sent what came after its last answer; a new
  // one is sent all of it.
  const todo = messages.slice(fresh ? 0 : session.sent).filter((m) => fresh || m.role !== 'assistant');
  const text = todo.map((m) => (m.role === 'assistant' ? `[What you answered before]\n${m.content}` : m.content)).join('\n\n');
  try {
    const got = await session.turn(text);
    session.sent = messages.length + 1; // and its own answer, which the caller adds next
    const answer = raw ? got.text : clean(got.text);
    if (!answer.trim()) throw new Error('it answered with nothing');
    return { ...got, text: answer };
  } catch (err) {
    session.close(true);
    if (keep) keep.session = null;
    // A version of the program that does not know these flags says so at once, before any request.
    const said = `${err.message} ${session.err}`;
    // (Or one that cannot be started this way at all: a .cmd launcher.)
    if (session.turns <= 1 && /not defined|unknown flag|took .{0,40} as its prompt|missing the "event"|EINVAL|ENOENT/i.test(said)) {
      const q = quirks(worker);
      if (session.usedHome && /gemini[-_]dir/i.test(said)) q.noHome = true;
      else q.noStream = true;
      err.retry = true;
    }
    throw err;
  } finally {
    if (!keep) session.close();
  }
}

/** A program opened for a piece of work of several requests (an agent on a module): turn(text), then close(). */
function openCli(worker, { cwd } = {}) {
  if (!worker || !worker.cli || !worker.streamArgs || quirks(worker).noStream) throw new Error(`${worker && worker.cli ? worker.cli : 'this worker'} cannot be kept open for several requests`);
  return takeSpare(worker, cwd) || new CliSession(worker, { cwd });
}

/** End the program a caller kept for its requests. */
function endCli(keep) {
  if (keep && keep.session) keep.session.close();
  if (keep) keep.session = null;
}

/** One request to a command-line worker. */
async function askCli(worker, messages, opts = {}) {
  for (let i = 0; i < 3 && worker.streamArgs && !quirks(worker).noStream; i++) {
    try {
      return await askCliStream(worker, messages, opts);
    } catch (err) {
      if (!err.retry) throw err;
    }
  }
  return askCliFile(worker, messages, opts);
}

/** The old way: the program is started for one request, the messages go into a file it is told to read. */
async function askCliFile(worker, messages, { raw = false, cwd } = {}) {
  const exe = findCli(worker.cli);
  if (!exe) throw new Error(`the program "${worker.cli}" is not installed (see the Keys page)`);
  const text = messages.map((m) => (m.role === 'assistant' ? `[What you answered before]\n${m.content}` : m.content)).join('\n\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tentacode-cli-'));
  const file = path.join(dir, 'request.txt');
  fs.writeFileSync(file, text);
  const args = (worker.args || []).map((a) => String(a).split('{file}').join(file));
  const home = quirks(worker).noHome ? null : cliHome(worker);
  if (home) args.unshift(worker.homeFlag, home);
  if (worker.guardArgs) args.push(...worker.guardArgs);
  if (worker.model && worker.modelFlag) args.push(worker.modelFlag, worker.model);
  if (worker.effort && worker.effortFlag) args.push(worker.effortFlag, worker.effort);
  try {
    const r = await runCli(exe, args, { cwd: cwd || ROOT, timeoutS: Number(worker.timeout_s || 420) });
    if (r.timedOut) throw new Error(`${worker.cli} did not answer in ${worker.timeout_s || 420} s`);
    if (r.code !== 0) throw new Error(`${worker.cli} ended with code ${r.code}: ${(r.err || r.out).trim().split('\n').slice(-3).join(' | ').slice(0, 300)}`);
    const answer = raw ? String(r.out || '') : clean(r.out);
    if (!answer.trim()) throw new Error('it answered with nothing');
    // A subscription CLI does not say how many tokens it used.
    return { text: answer, tokens: null, promptTokens: null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function ask(worker, messages, { raw = false, maxTokens, cwd, keep } = {}) {
  if (worker && worker.cli) return askCli(worker, messages, { raw, cwd, keep });
  const headers = { 'Content-Type': 'application/json' };
  const why = notUsable(worker);
  if (why) throw new Error(why);
  const key = keyOf(worker);
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${worker.url.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: worker.model, messages, temperature: 0.2, max_tokens: maxTokens || worker.max_tokens || 8192, stream: false, ...(worker.extra || {}) }),
    signal: AbortSignal.timeout(Number(worker.timeout_s || 240) * 1000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  const text = raw ? String(content || '').replace(/<think>[\s\S]*?<\/think>/g, '') : clean(content);
  // An answer that hit the output limit is not an answer: a file without its end, or nothing at
  // all when the limit went to the model's thinking. Said as what it is, so the caller does not
  // ask the same thing again (measured: 12 such requests of 8,192 tokens each in one run).
  if (data?.choices?.[0]?.finish_reason === 'length' && (!maxTokens || !text.trim())) {
    const err = new Error(`its answer was cut off at the output limit (${maxTokens || worker.max_tokens || 8192} tokens)`);
    err.cut = true;
    throw err;
  }
  if (!text.trim()) throw new Error('it answered with nothing');
  return { text, tokens: data?.usage?.completion_tokens ?? null, promptTokens: data?.usage?.prompt_tokens ?? null };
}

/**
 * One round of a worker that works with tools (deep-agent.js): the conversation so far goes in,
 * the model's message comes back whole, with the tools it wants called. Only for a worker that
 * speaks the chat API; a command-line worker has tools of its own.
 */
async function chat(worker, messages, { tools, maxTokens } = {}) {
  if (!worker || worker.cli) throw new Error('this worker cannot be given tools');
  const why = notUsable(worker);
  if (why) throw new Error(why);
  const headers = { 'Content-Type': 'application/json' };
  const key = keyOf(worker);
  if (key) headers.Authorization = `Bearer ${key}`;
  const limit = maxTokens || worker.max_tokens || 8192;
  const res = await fetch(`${worker.url.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: worker.model, messages, temperature: 0.2, max_tokens: limit, stream: false, ...(tools ? { tools, tool_choice: 'auto' } : {}), ...(worker.extra || {}) }),
    signal: AbortSignal.timeout(Number(worker.timeout_s || 240) * 1000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const choice = data?.choices?.[0] || {};
  const message = choice.message || {};
  if (choice.finish_reason === 'length' && !(message.tool_calls || []).length) {
    const err = new Error(`its answer was cut off at the output limit (${limit} tokens)`);
    err.cut = true;
    throw err;
  }
  return { message, finish: choice.finish_reason || null, tokens: data?.usage?.completion_tokens ?? null, promptTokens: data?.usage?.prompt_tokens ?? null, cached: data?.usage?.prompt_cache_hit_tokens ?? null };
}

async function writeFile(args) {
  const target = path.resolve(ROOT, String(args.path || ''));
  const instructions = String(args.instructions || '').trim();
  if (!args.path || !instructions) return { isError: true, text: 'Give `path` (the file to write) and `instructions` (everything the file must do).' };
  if (!inside(target)) return { isError: true, text: `Refused: ${target} is outside this conversation's folder (${ROOT}).` };

  let current = null;
  try {
    const stat = fs.statSync(target);
    if (stat.size > MAX_FILE) return { isError: true, text: `${target} is ${stat.size} bytes: too large to rewrite whole. Edit it yourself with your own tools.` };
    current = fs.readFileSync(target, 'utf8');
  } catch {
    /* a new file */
  }
  const context = [];
  for (const p of (Array.isArray(args.context_files) ? args.context_files : []).slice(0, 6)) {
    const abs = path.resolve(ROOT, String(p));
    try {
      context.push(`Another file, for reference only (${abs}):\n<<<\n${fs.readFileSync(abs, 'utf8').slice(0, MAX_CONTEXT)}\n>>>`);
    } catch {
      context.push(`(${abs} could not be read)`);
    }
  }
  const messages = [
    { role: 'system', content: 'You write exactly one file. Reply with the complete content of that file and nothing else: no explanation before or after it, no code fences.' },
    {
      role: 'user',
      content: [
        `File to write: ${target}`,
        `What it must do:\n${instructions}`,
        current != null ? `Its current content (change only what the instructions need, keep the rest as it is):\n<<<\n${current}\n>>>` : 'The file does not exist yet.',
        ...context,
      ].join('\n\n'),
    },
  ];

  const table = workers();
  const tried = [];
  for (const name of CHAIN) {
    const worker = table[name];
    if (!worker || !worker.url || !worker.model) {
      tried.push(`${name}: not set up`);
      continue;
    }
    try {
      const started = Date.now();
      const got = await ask(worker, messages);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, got.text.endsWith('\n') ? got.text : `${got.text}\n`);
      const lines = got.text.split('\n').length;
      const note = tried.length ? ` (after: ${tried.join('; ')})` : '';
      // The Audit reads this line to count the worker's tokens.
      const tokens = got.tokens != null || got.promptTokens != null ? ` tokens: in ${got.promptTokens ?? 0}, out ${got.tokens ?? 0}.` : '';
      return {
        text: `Written by ${worker.label || name} (${worker.model}) in ${((Date.now() - started) / 1000).toFixed(1)} s${note}: ${target}, ${lines} lines${current != null ? ', replacing the previous content' : ', a new file'}.${tokens}\nYou are responsible for it: read the file, run what proves it works, and call this tool again with corrections if it is wrong.`,
      };
    } catch (err) {
      tried.push(`${name}: ${String(err.message || err).slice(0, 140)}`);
    }
  }
  return { isError: true, text: `No worker model could write it (${tried.join('; ') || 'none is configured for this crew'}). Write this file yourself with your own Write or Edit tool.` };
}

const TOOL = {
  name: 'write_file',
  description: 'Have a cheaper worker model write one whole file for you. Give the path, complete instructions, and up to six other files it should read first. It writes the file and tells you which model wrote it. If it says no worker could do it, write the file yourself.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: "The file to write, absolute or relative to this conversation's folder." },
      instructions: { type: 'string', description: 'Everything the file must do, as if to someone who sees nothing else: behaviour, names, edge cases, style.' },
      context_files: { type: 'array', items: { type: 'string' }, description: 'Up to six other files the worker should read first (for the interfaces it must match).' },
    },
    required: ['path', 'instructions'],
  },
};

// ------------------------------------------------------------ MCP over stdio

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

async function handle(msg) {
  if (msg.id === undefined) return; // a notification: nothing to answer
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  try {
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'workers', version: '1.0.0' } });
    }
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({ tools: [TOOL] });
    if (msg.method === 'tools/call') {
      if (msg.params?.name !== TOOL.name) return reply({ content: [{ type: 'text', text: `unknown tool ${msg.params?.name}` }], isError: true });
      const out = await writeFile(msg.params.arguments || {});
      return reply({ content: [{ type: 'text', text: out.text }], isError: Boolean(out.isError) });
    }
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  } catch (err) {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err.message || err) } });
  }
}

if (require.main === module) {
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

module.exports = { DEFAULTS, workers, WORKERS_FILE, ask, chat, openCli, endCli, warmCli, endSpares, keyOf, notUsable, findCli, runCli };
