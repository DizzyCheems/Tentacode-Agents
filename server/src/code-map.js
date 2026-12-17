'use strict';

/**
 * The map of a project for the lead: every source file with what it is for, what it hands to other
 * files and who uses it, so the lead plans without opening files.
 *
 * Where each part comes from (changed on 2026-12-16, after a slow coder model took 5m50s to describe
 * 54 files):
 *   - what a file defines, exports and imports: the code index (code-index.js). No model, exact
 *     names and line numbers, a whole project in about a second and in milliseconds after that;
 *   - what a file is for: its own opening comment when it has one (its author's words, free);
 *   - only for a file without such a comment, one sentence from a model, and always from the
 *     fastest one that can be reached: a chat model with a key (DeepSeek), whoever the crew's coders
 *     are. A command-line coder is never asked: it is the slow one. With no chat model at all the
 *     map is still complete in structure, and those files simply have no sentence.
 *
 * The model's sentences are kept per project in <data folder>/maps/, keyed by each file's content,
 * so a file is described once. The map never waits long for them: past the budget it is returned
 * as it is, and the rest arrives in the keep for the next call.
 *
 * What is never read: folders of dependencies and build output, anything that is not source (so no
 * .env, no keys, no data files), and files too large to be source.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { workers, ask, notUsable } = require('./worker-mcp');
const { projectIndex, listSource, short, MAX_FILES } = require('./code-index');

const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const PER_FILE_CHARS = 5000;
const BATCH_CHARS = 40000;
const BATCH_FILES = 16;
const BUDGET_MS = 25000;

const sha = (text) => crypto.createHash('sha1').update(text).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SYSTEM = [
  'You are given source files: the beginning of each and the list of what it defines. An engineer will plan changes from your answer without opening them.',
  'For EVERY file answer with exactly one line, in this form and nothing else:',
  '<path as given> :: <one sentence: what this file is for>',
  'Be exact with names: copy them from the code. No other text.',
].join('\n');

/** The model's answer: path -> sentence. */
function parseMap(text) {
  const out = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*[-*`]*\s*(.+?)`?\s+::\s+(.+?)\s*$/.exec(line);
    if (m) out.set(m[1].trim().replace(/\\/g, '/'), m[2].slice(0, 300));
  }
  return out;
}

const cacheFile = (root) => path.join(DATA_DIR, 'maps', `${sha(path.resolve(root).toLowerCase())}.json`);
function readCache(root) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(root), 'utf8')).files || {};
  } catch {
    return {};
  }
}
function writeCache(root, files) {
  try {
    fs.mkdirSync(path.dirname(cacheFile(root)), { recursive: true });
    fs.writeFileSync(cacheFile(root), JSON.stringify({ root: path.resolve(root), at: new Date().toISOString(), files }));
  } catch {
    /* the sentences are then written again next time */
  }
}

// A model that refused for a reason asking again will not change (no credit left, a bad key) is
// left alone for six hours, across conversations: on 2026-12-16 every new conversation asked
// DeepSeek four more times after its credit had run out.
const OFF_FILE = path.join(DATA_DIR, 'maps', 'reader-off.json');
const OFF_MS = 6 * 3600 * 1000;
function readOff() {
  try {
    return JSON.parse(fs.readFileSync(OFF_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function setOff(name, why) {
  try {
    fs.mkdirSync(path.dirname(OFF_FILE), { recursive: true });
    fs.writeFileSync(OFF_FILE, JSON.stringify({ ...readOff(), [name]: { until: Date.now() + OFF_MS, why: String(why).slice(0, 120) } }));
  } catch {
    /* it is then asked again next time */
  }
}

/** The models that may write the sentences, fastest first: chat models only. */
function readers(chain) {
  const table = workers();
  const off = readOff();
  const names = [...chain, ...Object.keys(table).filter((n) => !chain.includes(n) && table[n] && table[n].secret)];
  return names.map((name) => ({ name, worker: table[name] })).filter((x) => x.worker && !x.worker.cli && !notUsable(x.worker) && !(off[x.name] && off[x.name].until > Date.now()));
}

const builds = new Map(); // root -> the build in flight, or the last one

function startBuild({ root, chain = [], parallel = 5, log = () => {} }) {
  const key = path.resolve(root);
  const flying = builds.get(key);
  if (flying && !flying.done) return flying;
  const started = Date.now();
  const index = projectIndex(root, { maxAgeMs: 0 });
  const cache = readCache(root);
  const b = { index, kept: {}, started, indexMs: Date.now() - started, read: 0, fromComment: 0, fromCache: 0, requests: 0, todo: 0, down: null, done: false, ms: 0 };
  const todo = [];
  for (const [p, e] of index.files) {
    const known = cache[p];
    if (e.head) {
      b.kept[p] = { hash: e.hash, purpose: e.head };
      b.fromComment++;
    } else if (known && known.hash === e.hash && known.purpose) {
      b.kept[p] = { hash: e.hash, purpose: known.purpose, model: true };
      b.fromCache++;
    } else todo.push(e);
  }
  b.todo = todo.length;
  const usable = todo.length ? readers(chain) : [];
  if (todo.length && !usable.length) b.down = 'no chat model with a key is set up to write them (a command-line coder is not asked: it is too slow at this)';

  const batches = [];
  let cur = [];
  let chars = 0;
  for (const e of usable.length ? todo : []) {
    let text = '';
    try {
      text = fs.readFileSync(path.resolve(root, e.path), 'utf8');
    } catch {
      continue;
    }
    const defines = e.symbols.filter((s) => s.kind !== 'var' && s.kind !== 'section').slice(0, 40).map((s) => s.name.slice(0, 40)).join(', ');
    const item = { path: e.path, hash: e.hash, text: `=== FILE: ${e.path} (${e.lines} lines) ===\ndefines: ${defines || '(nothing the index lists)'}\n${text.length > PER_FILE_CHARS ? `${text.slice(0, PER_FILE_CHARS)}\n[... ${text.length - PER_FILE_CHARS} more characters not shown]` : text}\n=== END OF ${e.path} ===` };
    if (cur.length && (chars + item.text.length > BATCH_CHARS || cur.length >= BATCH_FILES)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(item);
    chars += item.text.length;
  }
  if (cur.length) batches.push(cur);
  b.requests = batches.length;

  let next = 0;
  const one = async () => {
    for (;;) {
      const i = next++;
      if (i >= batches.length || b.down) return;
      const batch = batches[i];
      let got = null;
      for (const { name, worker } of usable) {
        const t0 = Date.now();
        try {
          got = await ask(worker, [{ role: 'system', content: SYSTEM }, { role: 'user', content: batch.map((f) => f.text).join('\n\n') }], { raw: true, maxTokens: 3000 });
          log({ t: 'call', step: 'map', kind: 'map', files: batch.length, worker: worker.label || name, model: worker.model, in: got.promptTokens || 0, cached: got.cached || 0, out: got.tokens || 0, ms: Date.now() - t0 });
          break;
        } catch (err) {
          log({ t: 'down', step: 'map', worker: worker.label || name, why: String(err.message || err).slice(0, 160) });
          if (/HTTP 40[123]\b/.test(String(err.message || err))) setOff(name, String(err.message || err).replace(/\s*\(request_id[^)]*\)/, ''));
          // The last model to try, and it refuses: on the first request, or for a reason that will
          // not change by asking again (no credit, a bad key). The map goes on without sentences.
          if (name === usable[usable.length - 1].name && (i === 0 || /HTTP 40[123]\b/.test(String(err.message || err)))) b.down = String(err.message || err).replace(/\s*\(request_id[^)]*\)/, '').slice(0, 120);
        }
      }
      if (!got) continue;
      const parsed = parseMap(got.text);
      for (const f of batch) {
        const purpose = parsed.get(f.path);
        if (purpose) {
          b.kept[f.path] = { hash: f.hash, purpose, model: true };
          b.read++;
        }
      }
    }
  };
  b.work = Promise.all(Array.from({ length: Math.max(0, Math.min(parallel, batches.length)) }, one))
    .catch(() => {})
    .then(() => {
      b.done = true;
      b.ms = Date.now() - started;
      // Only what a model wrote needs keeping: a comment is read again for free.
      const keep = {};
      for (const [p, k] of Object.entries(b.kept)) if (k.model) keep[p] = { hash: k.hash, purpose: k.purpose };
      if (b.read || Object.keys(keep).length !== Object.keys(cache).length) writeCache(root, keep);
    });
  builds.set(key, b);
  return b;
}

/**
 * Build (or bring up to date) the map of a project. Calls while one is being built share it.
 *
 * @param {object} o
 * @param {string} o.root
 * @param {string[]} o.chain       the crew's workers, in order of preference
 * @param {number} [o.parallel]    requests at a time
 * @param {number} [o.budgetMs]    how long to wait for the model's sentences
 * @param {function} [o.log]       (event) => void
 * @returns {Promise<{ files: object[], stats: object }>}
 */
async function buildMap(o) {
  const b = startBuild(o);
  await Promise.race([b.work, sleep(o.budgetMs ?? BUDGET_MS)]);
  const files = [...b.index.files.values()].map((e) => ({
    path: e.path,
    lines: e.lines,
    size: e.size,
    lang: e.lang,
    purpose: b.kept[e.path]?.purpose || '',
    symbols: e.symbols,
    uses: e.uses || [],
    usedBy: b.index.usedBy.get(e.path) || [],
  }));
  const described = files.filter((f) => f.purpose).length;
  return {
    files,
    stats: { files: files.length, described, read: b.read, fromComment: b.fromComment, fromCache: b.fromCache, requests: b.requests, ms: b.done ? b.ms : Date.now() - b.started, indexMs: b.indexMs, down: b.down, pending: b.done ? 0 : b.todo - b.read, capped: files.length >= MAX_FILES },
  };
}

const base = (p) => path.posix.basename(p);

/** What a file hands to others, in a line. */
function handsOut(f, cap = 420) {
  if (f.lang === 'css') {
    const rules = f.symbols.filter((s) => s.kind === 'rule' || s.kind === 'at').length;
    const sections = f.symbols.filter((s) => s.kind === 'section' && s.name.length <= 40).map((s) => s.name);
    return rules ? `${rules} rules${sections.length ? `; parts: ${sections.slice(0, 24).join(', ')}` : ''}`.slice(0, cap) : '';
  }
  let list = f.symbols.filter((s) => s.exported);
  if (!list.length) list = f.symbols.filter((s) => s.kind === 'route');
  const text = list.map(short).join(', ');
  return text.length > cap ? `${text.slice(0, text.lastIndexOf(',', cap))}, ... (${list.length} in all)` : text;
}

/** The map as the lead reads it: a line or two per file, grouped by folder. `focus` narrows it. */
function renderMap({ files, stats }, { focus = '', cap = 60000 } = {}) {
  const words = String(focus || '').toLowerCase().split(/[\s,]+/).filter((w) => w.length > 1);
  const hitSyms = (f) => (words.length ? f.symbols.filter((s) => s.kind !== 'var' && words.some((w) => s.name.toLowerCase().includes(w))) : []);
  const hit = (f) => !words.length || words.some((w) => `${f.path} ${f.purpose}`.toLowerCase().includes(w)) || hitSyms(f).length > 0;
  const shown = files.filter(hit);
  const how = [stats.fromComment ? `${stats.fromComment} from the file's own opening comment` : null, stats.read ? `${stats.read} written just now by the worker model (${stats.requests} request(s))` : null, stats.fromCache ? `${stats.fromCache} kept from before` : null].filter(Boolean).join(', ');
  const head = [
    `MAP OF THE PROJECT: ${stats.files} source file(s)${stats.capped ? ` (the first ${MAX_FILES})` : ''}, built in ${(stats.ms / 1000).toFixed(1)} s. What each file defines, exports and uses is read from the code itself (exact). What it is for: ${how || 'not described'}.`,
    stats.pending ? `${stats.pending} file(s) are still being described: they are listed with what they define, and will have their sentence on the next call.` : null,
    stats.down && stats.files > stats.described ? `${stats.files - stats.described} file(s) have no sentence (${stats.down}): they are listed with what they define.` : null,
    words.length ? `Narrowed to "${focus}": ${shown.length} file(s), with the lines of the definitions that match. Call map again without focus for all of it.` : 'Narrow it with focus (a word, a folder, a function or CSS class name) to get one area with line numbers. Open a file only when you must quote it.',
    '',
  ].filter((x) => x !== null);
  const lines = [];
  let dir = null;
  let used = head.join('\n').length;
  let left = 0;
  for (const f of shown) {
    const d = path.posix.dirname(f.path);
    const out = handsOut(f);
    let row = `  ${base(f.path)} (${f.lines})${f.purpose ? `: ${f.purpose}` : ''}`;
    if (out) row += `\n      ${f.lang === 'css' ? 'holds' : 'exports'}: ${out}`;
    if (f.usedBy.length) row += `\n      used by: ${f.usedBy.slice(0, 8).map(base).join(', ')}${f.usedBy.length > 8 ? ` and ${f.usedBy.length - 8} more` : ''}`;
    if (words.length) {
      if (f.uses.length) row += `\n      uses: ${f.uses.slice(0, 10).join(', ')}`;
      const syms = hitSyms(f);
      if (syms.length) row += `\n      matching: ${syms.slice(0, 14).map((s) => `${s.name.slice(0, 50)} (lines ${s.line}-${s.end})`).join('; ')}${syms.length > 14 ? `; and ${syms.length - 14} more` : ''}`;
    }
    const add = (d !== dir ? `${d === '.' ? '(top folder)' : d}/\n` : '') + row;
    if (used + add.length > cap) {
      left++;
      continue;
    }
    if (d !== dir) dir = d;
    lines.push(add);
    used += add.length + 1;
  }
  if (left) lines.push(`\n[${left} more file(s) not shown: narrow with focus]`);
  return [...head, ...lines].join('\n');
}

module.exports = { buildMap, renderMap, listSource, parseMap, readers };
