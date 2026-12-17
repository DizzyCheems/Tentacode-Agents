'use strict';

/**
 * A coder that works like an engineer on one module (the owner's design of 2026-12-16): the lead
 * only says which module goes to which coder; the coder, a worker model with tools, reads the
 * code, edits its files in place, runs the check and fixes what fails.
 *
 *     module + request  ->  model  ->  read / search / edit / write / run_check ...  ->  done
 *
 * It replaces, for these crews, the coder of deep-coder.js (which answers with whole files against
 * a test the lead wrote). Measured on 2026-12-15, that one spent 21 s and 10,000 tokens to change
 * three lines in a 42 KB file, and the lead spent minutes writing a test per file.
 *
 * What keeps several of them safe in one folder at the same time:
 *   - a coder may change only the files its module owns (the lead assigns them; no file is in two
 *     modules), and may read anything inside the conversation's folder, nothing outside it;
 *   - it runs no command of its own: run_check runs the module's check, a command the lead wrote.
 */

const fs = require('fs');
const path = require('path');
const { workers, chat, openCli, notUsable } = require('./worker-mcp');
const codeIndex = require('./code-index');

// Reading by the index (2026-12-16): a coder asks where a name is and gets its lines, instead of
// paging through files; and it starts with the outline of its long files and the code its task
// names. TENTACODE_FAST_READ=0 switches all of it off, to measure the difference.
const FAST = process.env.TENTACODE_FAST_READ !== '0';

// Measured on 2026-12-16: on a 69 KB stylesheet a coder needed more than 40 rounds, most of them
// reads of 400 lines each. A longer read and more rounds; each round also sends the conversation again.
const MAX_ROUNDS = 60;
const READ_LINES = 900;
const READ_CHARS = 56 * 1024;
const PREVIEW_CHARS = 12 * 1024;
const PREVIEW_TOTAL = 36 * 1024;
// A chat-model coder gets the files it owns whole in its first message, long ones too. Measured on
// 2026-12-16: given only the first 12 KB, a coder read its 69 KB stylesheet anyway, in pieces over
// 13 requests, each sending the conversation again (321,000 tokens in all). Whole and up front it
// is 20,000 tokens once, then a cache hit; and nothing is fetched by guess, so nothing is missed.
const OWN_WHOLE = 120 * 1024;
const OWN_TOTAL = 200 * 1024;
const WRITE_WHOLE_MAX = 48 * 1024;
const SKIP = /(^|\/)(node_modules|\.git|dist|build|out|release|\.next|\.cache|coverage|vendor)(\/|$)/;
const TEXT = /\.(jsx?|tsx?|mjs|cjs|css|scss|html?|json|md|py|rs|go|java|kt|php|rb|cs|c|h|cpp|hpp|sh|ya?ml|toml|vue|svelte|sql|txt)$/i;

const SYSTEM = [
  'You are a coder working on ONE module of a larger change. Other coders work on other modules at the same time, in the same folder.',
  'Work as a careful engineer does: read the code you have to fit before you change it; make the smallest edits that do the job (edit_file for an existing file; write_file only for a new file, or a small file you rewrite whole); then call run_check and fix what it shows. Do not narrate: call tools. Each message of yours takes time, so call several tools in ONE message whenever they do not depend on each other: every file you need to read, several edits to different places.',
  'You may change ONLY the files your module owns (listed in your task). You may read any file of the project. If something outside your files has to change, do not change it: say so in your report.',
  'run_check runs the check for your work. Other coders are editing their own files meanwhile, so a failure that is entirely inside a file you do not own is theirs: do not try to fix it, call run_check again a little later, and if it stays, finish and say so.',
  'When the check passes, or you are certain you cannot get further, call done with a report of at most four lines: what you changed, the check result, and anything left open. Keep to your task: no refactoring, no extra features.',
  FAST
    ? 'Finding code, the fast way. Never page through a long file from the top. `find` takes a name (a function, class, component, CSS class, id or custom property) and answers in one go where it is defined, with its code when that is short, and every place that uses it. `outline` lists what a file defines, with the lines of each. `read_file` with `symbol` reads just that definition; with start and end, just those lines. `search` is for text that is not a name, and `context` shows the lines around each match. Your first message already holds your own files (whole, or the outline of one too long to show) and the code your task names: start from those, and do not read again what you were given.'
    : null,
]
  .filter(Boolean)
  .join('\n');

const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const TOOLS = [
  FAST
    ? fn('read_file', `Read a file of the project, with line numbers: all of it (at most ${READ_LINES} lines per call), the lines from start to end, or just one definition (symbol).`, { path: { type: 'string' }, start: { type: 'integer', description: 'first line, from 1' }, end: { type: 'integer', description: 'last line' }, symbol: { type: 'string', description: 'instead of start and end: the name of a function, class or CSS selector defined in the file' } }, ['path'])
    : fn('read_file', `Read a file of the project, with line numbers. At most ${READ_LINES} lines per call: give start and end for a part of a longer file.`, { path: { type: 'string' }, start: { type: 'integer', description: 'first line, from 1' }, end: { type: 'integer', description: 'last line' } }, ['path']),
  FAST ? fn('find', 'Everything about a name in one answer: where it is defined (file and lines, with the code when short) and every place in the project that uses it. For a function, class, component, CSS class (.name), id (#name) or custom property (--name).', { name: { type: 'string' } }, ['name']) : null,
  FAST ? fn('outline', 'What a file defines and on which lines (functions, classes, routes; for a stylesheet its rules, grouped). `filter` keeps only the names that contain it.', { path: { type: 'string' }, filter: { type: 'string' } }, ['path']) : null,
  FAST
    ? fn('search', 'Search the project text files for a regular expression (for text that is not a name; for a name use find). Returns up to 80 matches as path:line [the definition it is in]: text.', { pattern: { type: 'string' }, path: { type: 'string', description: 'a folder or file to search in; default the whole project' }, context: { type: 'integer', description: 'lines to show before and after each match, 0 to 4' } }, ['pattern'])
    : fn('search', 'Search the project text files for a regular expression. Returns up to 80 matches as path:line: text.', { pattern: { type: 'string' }, path: { type: 'string', description: 'a folder or file to search in; default the whole project' } }, ['pattern']),
  fn('list_files', 'List the files of a folder of the project (not node_modules or build output).', { dir: { type: 'string' } }),
  fn('edit_file', 'Replace an exact piece of text in one of YOUR files. `old` must be copied exactly from the file and must occur once (add lines around it until it does), unless `all` is true.', { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean' } }, ['path', 'old', 'new']),
  fn('write_file', 'Write one of YOUR files whole: a new file, or a small one you replace. For a change inside an existing file use edit_file.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  fn('run_check', 'Run the check for your module and see its output.', {}),
  fn('done', 'Finish. Give your report (at most four lines).', { report: { type: 'string' } }, ['report']),
].filter(Boolean);

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/** Does this module own the file? An entry is a file, a folder ("src/ui/"), or a pattern with *. */
function ownerOf(owns) {
  const tests = owns.map(norm).map((o) => {
    if (o.endsWith('/')) return (rel) => rel.startsWith(o);
    if (o.includes('*')) {
      const re = new RegExp(`^${o.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
      return (rel) => re.test(rel);
    }
    return (rel) => rel === o;
  });
  return (rel) => tests.some((t) => t(rel));
}

function walk(root, dir, out, limit) {
  let list = [];
  try {
    list = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of list) {
    if (out.length >= limit) break;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (SKIP.test(rel)) continue;
    if (e.isDirectory()) walk(root, rel, out, limit);
    else out.push(rel);
  }
  return out;
}

/** The tools, bound to one module in one folder. */
function toolbox({ root, step, check, log }) {
  const owns = ownerOf(step.files);
  const state = { edited: false, checked: null, done: null, wrote: new Set() };
  const inside = (p) => {
    const rel = norm(path.relative(root, path.resolve(root, norm(p))));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  const mine = (p) => {
    const rel = inside(p);
    if (!rel) return { error: `${p} is outside the project folder: refused.` };
    if (!owns(rel)) return { error: `${rel} is not one of your files (yours: ${step.files.join(', ')}). Do not change it: if it has to change, say so in your report.` };
    return { rel, abs: path.resolve(root, rel) };
  };
  const calls = {
    read_file({ path: p, start, end, symbol }) {
      const rel = inside(p);
      if (!rel) return `${p} is outside the project folder: refused.`;
      let text;
      try {
        text = fs.readFileSync(path.resolve(root, rel), 'utf8');
      } catch {
        return `${rel} does not exist.`;
      }
      const lines = text.split(/\r?\n/);
      if (FAST && symbol && !start) {
        const defs = codeIndex.definitions(root, symbol, { only: rel, limit: 12 });
        if (!defs.length) return `Nothing named "${symbol}" is defined in ${rel}. ${codeIndex.outline(root, rel, { filter: String(symbol).replace(/^[.#]/, '').slice(0, 24), cap: 3000 })}`;
        const parts = [];
        let room = READ_CHARS;
        for (const d of defs) {
          const ex = codeIndex.excerpt(root, rel, d.symbol.line, d.symbol.end, { max: READ_LINES });
          if (!ex || ex.text.length > room) continue;
          room -= ex.text.length;
          parts.push(`lines ${ex.from}-${ex.to}${ex.cut ? ` (it goes on to line ${d.symbol.end}: read the rest with start and end)` : ''}:\n${ex.text}`);
        }
        return `${rel} (${lines.length} lines), "${symbol}", ${defs.length} definition(s):\n${parts.join('\n\n')}`;
      }
      const from = Math.max(1, Math.round(Number(start) || 1));
      const to = Math.min(lines.length, Math.round(Number(end) || from + READ_LINES - 1), from + READ_LINES - 1);
      let body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n');
      if (body.length > READ_CHARS) body = `${body.slice(0, READ_CHARS)}\n[cut: ask for fewer lines]`;
      return `${rel}, lines ${from}-${to} of ${lines.length}:\n${body}`;
    },
    search({ pattern, path: p, context }) {
      let re;
      try {
        re = new RegExp(String(pattern), 'i');
      } catch (err) {
        return `Not a valid regular expression: ${err.message}`;
      }
      const base = p ? inside(p) : '';
      if (p && !base) return `${p} is outside the project folder: refused.`;
      let files = [];
      try {
        files = base && fs.statSync(path.resolve(root, base)).isFile() ? [base] : walk(root, base || '', [], 4000);
      } catch {
        return `${base} does not exist.`;
      }
      const around = FAST ? Math.max(0, Math.min(4, Math.round(Number(context) || 0))) : 0;
      const most = around ? 30 : 80;
      const hits = [];
      let count = 0;
      for (const rel of files) {
        if (!TEXT.test(rel)) continue;
        let lines;
        try {
          if (fs.statSync(path.resolve(root, rel)).size > 400 * 1024) continue;
          lines = FAST ? codeIndex.linesOf(root, rel) : fs.readFileSync(path.resolve(root, rel), 'utf8').split(/\r?\n/);
        } catch {
          continue;
        }
        if (!lines) continue;
        let entry;
        let shownTo = 0;
        for (let i = 0; i < lines.length && count < most; i++) {
          if (lines[i].length > 4000 || !re.test(lines[i])) continue;
          count++;
          if (!FAST) {
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            continue;
          }
          if (entry === undefined) entry = codeIndex.entryOf(root, rel);
          const within = codeIndex.symbolAt(entry, i + 1);
          const tag = within && within.line !== i + 1 ? ` [in ${within.name.slice(0, 40)}]` : '';
          if (!around) hits.push(`${rel}:${i + 1}${tag}: ${lines[i].trim().slice(0, 200)}`);
          else {
            const from = Math.max(shownTo + 1, i + 1 - around);
            const to = Math.min(lines.length, i + 1 + around);
            if (from > shownTo + 1 || !shownTo) hits.push(`--- ${rel}${tag}`);
            for (let n = from; n <= to; n++) hits.push(`${n}${n === i + 1 ? ':' : ' '}\t${lines[n - 1].slice(0, 220)}`);
            shownTo = to;
          }
        }
        if (count >= most) break;
      }
      return hits.length ? `${hits.join('\n')}${count >= most ? '\n[more matches not shown: narrow the pattern or the path]' : ''}` : 'No match.';
    },
    find({ name }) {
      return codeIndex.find(root, String(name || ''));
    },
    outline({ path: p, filter }) {
      const rel = inside(p);
      if (!rel) return `${p} is outside the project folder: refused.`;
      return codeIndex.outline(root, rel, { filter: String(filter || '') });
    },
    list_files({ dir }) {
      const base = dir ? inside(dir) : '';
      if (dir && !base) return `${dir} is outside the project folder: refused.`;
      const files = walk(root, base || '', [], 300);
      return files.length ? files.join('\n') : 'No files there.';
    },
    edit_file({ path: p, old, new: fresh, all }) {
      const m = mine(p);
      if (m.error) return m.error;
      let text;
      try {
        text = fs.readFileSync(m.abs, 'utf8');
      } catch {
        return `${m.rel} does not exist yet: create it with write_file.`;
      }
      // The file's own line endings: a model writes "\n", a Windows file has "\r\n".
      const crlf = text.includes('\r\n');
      const eol = (x) => (crlf ? String(x).replace(/\r?\n/g, '\r\n') : String(x).replace(/\r\n/g, '\n'));
      const a = eol(old);
      const b = eol(fresh);
      if (!a) return '`old` is empty: give the exact text to replace.';
      const count = text.split(a).length - 1;
      if (!count) return `That text is not in ${m.rel}. Copy it exactly from read_file (without the line numbers), spaces and all.`;
      if (count > 1 && !all) return `That text occurs ${count} times in ${m.rel}: add lines around it until it is unique, or pass all: true to replace every one.`;
      fs.writeFileSync(m.abs, all ? text.split(a).join(b) : text.replace(a, () => b));
      state.edited = true;
      state.wrote.add(m.rel);
      log({ t: 'wrote', step: step.id, files: [m.rel], edit: true });
      return `Edited ${m.rel} (${count} place${count > 1 ? 's' : ''}).`;
    },
    write_file({ path: p, content }) {
      const m = mine(p);
      if (m.error) return m.error;
      try {
        if (fs.statSync(m.abs).size > WRITE_WHOLE_MAX) return `${m.rel} is a large existing file: change it with edit_file, not by rewriting it whole.`;
      } catch {
        /* a new file */
      }
      const text = String(content ?? '');
      fs.mkdirSync(path.dirname(m.abs), { recursive: true });
      fs.writeFileSync(m.abs, text.endsWith('\n') ? text : `${text}\n`);
      state.edited = true;
      state.wrote.add(m.rel);
      log({ t: 'wrote', step: step.id, files: [m.rel] });
      return `Wrote ${m.rel} (${text.split('\n').length} lines).`;
    },
    async run_check() {
      // (Whether it changed anything since its last check matters when the check is shared with
      // other modules: see sharedCheck in loop-mcp.js.)
      const res = await check({ changed: state.edited });
      state.edited = false;
      state.checked = String(res.text || '');
      return state.checked.slice(0, 6000);
    },
    done({ report }) {
      state.done = String(report || '').trim().slice(0, 900) || '(no report)';
      return 'Noted.';
    },
  };
  return { calls, state };
}

/** What the coder is told: its module, its files, the check, the request, and the code it starts from. */
function firstMessage({ step, request, root, steps, ownWhole = false }) {
  const parts = [`MODULE ${step.id}: ${step.title || ''}`.trim(), `Your files (only these may be changed or created): ${step.files.join(', ')}`, '', 'Your task:', step.spec, '', `The check that run_check runs: ${step.check}`];
  const others = steps.filter((x) => x.id !== step.id && x.agent);
  if (others.length) parts.push('', 'The other modules being worked on now (not yours, for orientation):', ...others.map((x) => `- ${x.id} ${x.title || ''}: ${x.files.join(', ')}`));
  if (request) parts.push('', "The user's request, in their own words (do only your module of it):", '<<<', request.slice(0, 8000), '>>>');
  // The files it will most likely open first, shown now: a round saved for each.
  let room = PREVIEW_TOTAL;
  let outlines = 16 * 1024;
  let ownRoom = ownWhole && FAST ? OWN_TOTAL : 0;
  const whole = [];
  const show = (rel, why) => {
    try {
      const abs = path.resolve(root, rel);
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return;
      if ((stat.size > PREVIEW_CHARS || stat.size > room) && why.startsWith('(yours)') && stat.size <= OWN_WHOLE && stat.size <= ownRoom) {
        ownRoom -= stat.size;
        whole.push(rel);
        const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        parts.push('', `${rel} (yours), as it is now: all ${lines.length} lines. Each line has its number and a tab in front, which are NOT in the file: leave them out of the text you give edit_file. You have the whole file here: do not read it again.`, '<<<', lines.map((l, i) => `${i + 1}\t${l}`).join('\n'), '>>>');
        return;
      }
      if (stat.size > PREVIEW_CHARS || stat.size > room) {
        // Too long to show: what it defines and where, so the coder reads the right lines at once.
        const map = FAST && outlines > 2000 ? codeIndex.outline(root, rel, { cap: Math.min(9000, outlines) }) : '';
        outlines -= map.length;
        parts.push('', `${rel} ${why}: ${stat.size} bytes, too long to show here. ${map ? 'Read the lines you need (read_file with start and end, or with symbol). What it holds:' : 'Read the parts you need with read_file or search.'}`);
        if (map) parts.push(map);
        return;
      }
      room -= stat.size;
      whole.push(rel);
      parts.push('', `${rel} ${why}, as it is now:`, '<<<', fs.readFileSync(abs, 'utf8'), '>>>');
    } catch {
      if (why.startsWith('(yours)')) parts.push('', `${rel} (yours) does not exist yet: you create it.`);
    }
  };
  const mine = step.files.map(norm).filter((f) => !f.endsWith('/') && !f.includes('*'));
  const reads = (step.reads || []).map(norm).filter((f) => !mine.includes(f));
  for (const f of mine) show(f, '(yours)');
  for (const f of reads) show(f, '(for reference, not yours)');
  if (FAST) {
    // The code the task names, found by exact name: the lines a coder would otherwise search for.
    try {
      const found = codeIndex.relevant(root, `${step.title || ''}\n${step.spec || ''}`, { near: [...mine, ...reads], skip: whole });
      if (found.blocks.length) parts.push('', `The code your task names, as it is now (found by exact name in the project; the numbers are the real line numbers${found.left ? `; ${found.left} more match(es) not shown: use find` : ''}):`, ...found.blocks.flatMap((b) => ['', b]));
    } catch {
      /* the coder then looks for it itself */
    }
  }
  return parts.join('\n');
}

// ------------------------------------------------------------------ a command-line program as the coder
//
// Google's Antigravity CLI has tools of its own: run in the folder, it reads and edits the files
// itself. So it gets no tools from us; it gets the module, works a turn, and the Scheduler runs the
// check and sends the output back for the next turn. Its command tool is switched off for the
// session (worker.guardArgs: found on 2026-12-16 that, run headless, it otherwise runs any shell
// command without asking). What we cannot do is stop it writing a file it does not own, so after
// each turn the folder is compared with what it was: its own files are booked as written, and a
// change to a file no module owns is reported (to the coder, and to the lead in the diff), never
// undone: it could be the owner's own edit.

const CLI_RULES = [
  'You are a coder working on ONE module of a larger change. Other coders work on other modules at the same time, in this same folder.',
  'Use your own file tools: read the code you have to fit, then make the smallest edits that do the job, in place. Change ONLY the files your module owns (listed below); you may read any file of the project. If something outside your files has to change, do not change it: say so in your reply.',
  FAST ? 'Below you are given the outline of your long files and the code your task names, with the real line numbers: read only the lines you need, never a long file from the top.' : null,
  'You cannot run commands here (a command is refused): do not try. When your edits are made, end your turn with a reply of at most four lines saying what you changed and anything left open. The check is then run for you, and if it fails you get its output to fix. A failure that is entirely inside a file you do not own is another coder\'s: say so instead of fixing it.',
]
  .filter(Boolean)
  .join('\n');

function stamp(root) {
  const map = new Map();
  for (const rel of walk(root, '', [], 6000)) {
    try {
      const st = fs.statSync(path.resolve(root, rel));
      map.set(rel, `${st.mtimeMs}:${st.size}`);
    } catch {
      /* gone meanwhile */
    }
  }
  return map;
}
const stamps = new Map(); // root -> the folder as it was last looked at

/** What changed in the folder since it was last looked at: { mine, others, stray }. */
function changedSince(root, step, steps) {
  const before = stamps.get(root) || new Map();
  const now = stamp(root);
  stamps.set(root, now);
  const own = ownerOf(step.files);
  const anyone = steps.filter((x) => x.id !== step.id).map((x) => ownerOf(x.files));
  const out = { mine: [], stray: [] };
  for (const [rel, sig] of now) {
    if (before.get(rel) === sig) continue;
    if (own(rel)) out.mine.push(rel);
    else if (!anyone.some((o) => o(rel))) out.stray.push(rel);
  }
  return out;
}

async function workModuleCli({ step, name, worker, root, request, steps, allSteps, check, log }) {
  const label = worker.label || name;
  if (!stamps.has(root)) stamps.set(root, stamp(root));
  const session = openCli(worker, { cwd: root, agent: true });
  let attempts = 0;
  let idle = 0;
  let said = '';
  let text = `${CLI_RULES}\n\n${firstMessage({ step, request, root, steps })}`;
  try {
    for (let turn = 0; turn < 8; turn++) {
      const started = Date.now();
      let got;
      try {
        got = await session.turn(text, 600);
      } catch (err) {
        log({ t: 'down', step: step.id, worker: label, why: String(err.message || err).slice(0, 200) });
        if (!turn) return { result: 'no-worker', attempts, worker: label, note: `${name}: ${String(err.message || err).slice(0, 160)}` };
        return { result: 'error', attempts, worker: label, note: `the coder stopped after ${turn} turn(s): ${String(err.message || err).slice(0, 200)}` };
      }
      said = String(got.text || '').trim().slice(0, 600);
      log({ t: 'call', step: step.id, worker: label, model: worker.model, in: got.promptTokens || 0, cached: got.cached || 0, out: got.tokens || 0, ms: Date.now() - started, round: turn });
      // Who owns what is read from the plan as it is now, not as it was when this coder started.
      let now = steps;
      try {
        if (allSteps) now = allSteps() || steps;
      } catch {
        /* the plan as it was */
      }
      const changed = changedSince(root, step, now);
      if (changed.mine.length) log({ t: 'wrote', step: step.id, worker: label, files: changed.mine, direct: true });
      if (changed.stray.length) log({ t: 'stray', step: step.id, worker: label, files: changed.stray });
      attempts++;
      const info = { changed: changed.mine.length > 0, said };
      let res = await check(info);
      let head = String(res.text || '').split('\n')[0];
      if (/^WAITING\b/.test(head)) {
        res = await check(info);
        head = String(res.text || '').split('\n')[0];
      }
      const stray = changed.stray.length ? `\nAlso: ${changed.stray.join(', ')} changed during your turn and belongs to no module. If you changed it, put it back as it was.` : '';
      if (/^PASS\b/.test(head)) return { result: 'pass', attempts, worker: label, note: `${head}${said ? ` | ${said.split('\n')[0].slice(0, 160)}` : ''}${changed.stray.length ? ` | changed outside any module: ${changed.stray.join(', ')}` : ''}` };
      if (/^BLOCKED\b/.test(head)) return { result: 'blocked', attempts, worker: label, note: head };
      if (/^(TIMEOUT|UNAVAILABLE)\b/.test(head)) return { result: 'queued', attempts, worker: label, note: head };
      if (/\bLIMIT:/.test(res.text)) return { result: 'held', attempts, worker: label, note: `${head} | the coder's last report: ${said.slice(0, 300)}` };
      // A turn that changed nothing cannot make the same check pass. Measured on 2026-12-16: a coder
      // answered "the failure is not in my files" four turns running, twice, until the six-failure
      // limit (about a minute and a half each time), and once it was wrong: the bug was in its own
      // call of the other module's function. So: after one such turn it is told to look at its own
      // side of the call; after a second the lead is told, with its report.
      idle = changed.mine.length ? 0 : idle + 1;
      if (idle >= 2) return { result: 'error', attempts, worker: label, note: `it changed nothing in two turns and says the cause is not in its files | ${head} | its report: ${said.slice(0, 500)}` };
      if (idle === 1) {
        text = `The check still fails and you changed nothing. Its output:\n<<<\n${String(res.text).slice(0, 5000)}\n>>>\nYou may not change another module's file, so look at your own side of it first: open the function of the other file that the failure points at, and compare exactly how YOUR code uses it (the arguments you pass, what it expects of them, what it returns). If it is your code that does not fit, fix your code. If after that you are certain the fault is not in your files, change nothing and say in two lines which file and line is wrong and what it should do instead: the lead is told at once.${stray}`;
        continue;
      }
      text = `The check for your module fails. Its output:\n<<<\n${String(res.text).slice(0, 5000)}\n>>>\nIf the failure is in your files, fix it (edit in place) and end your turn with a short report. If it is entirely in files you do not own, change nothing and say exactly that.${stray}`;
    }
    return { result: 'error', attempts, worker: label, note: `the check still fails after 8 turns | the coder's last report: ${said.slice(0, 300)}` };
  } finally {
    session.close();
  }
}

/**
 * Work one module to the end.
 * Same contract as deep-coder's codeStep, so the Scheduler's pool runs either.
 */
async function workModule({ step, chain, root, request, steps, allSteps, check, log = () => {} }) {
  const table = workers();
  // The first worker of the chain that can work as an agent: a chat model (our tools), or a
  // command-line program that has tools of its own.
  const name = chain.find((n) => table[n] && (!table[n].cli || table[n].agent) && !notUsable(table[n]));
  if (!name) {
    const why = chain.map((n) => `${n}: ${table[n] ? (table[n].cli && !table[n].agent ? 'a command-line program that cannot work as an agent' : notUsable(table[n])) : 'unknown'}`).join('; ');
    return { result: 'no-worker', attempts: 0, worker: null, note: why || 'no worker is set up' };
  }
  const worker = table[name];
  if (worker.cli) return workModuleCli({ step, name, worker, root, request, steps, allSteps, check, log });
  const label = worker.label || name;
  const { calls, state } = toolbox({ root, step, check, log: (e) => log({ ...e, worker: label }) });
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: firstMessage({ step, request, root, steps, ownWhole: true }) },
  ];
  let attempts = 0;
  let nudges = 0;
  let doneFailing = 0;
  const headOf = () => String(state.checked || '').split('\n')[0];
  const over = () => {
    const head = headOf();
    if (/^PASS\b/.test(head)) return { result: 'pass', attempts, worker: label, note: `${head}${state.done ? ` | ${state.done.split('\n')[0].slice(0, 160)}` : ''}` };
    if (/^BLOCKED\b/.test(head)) return { result: 'blocked', attempts, worker: label, note: head };
    if (/^(TIMEOUT|UNAVAILABLE)\b/.test(head)) return { result: 'queued', attempts, worker: label, note: head };
    if (/\bLIMIT:/.test(state.checked || '')) return { result: 'held', attempts, worker: label, note: `${head}${state.done ? ` | ${state.done.slice(0, 300)}` : ''}` };
    return null;
  };

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const started = Date.now();
    let got;
    try {
      got = await chat(worker, messages, { tools: TOOLS });
    } catch (err) {
      log({ t: 'down', step: step.id, worker: label, why: String(err.message || err).slice(0, 200) });
      // Nothing written yet and the service does not answer: the step stays free for another way.
      if (!round) return { result: 'no-worker', attempts, worker: label, note: `${name}: ${String(err.message || err).slice(0, 160)}` };
      return { result: 'error', attempts, worker: label, note: `the coder stopped after ${round} round(s): ${String(err.message || err).slice(0, 200)}` };
    }
    const msg = got.message || {};
    const wanted = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    log({ t: 'call', step: step.id, worker: label, model: worker.model, in: got.promptTokens || 0, cached: got.cached || 0, out: got.tokens || 0, ms: Date.now() - started, round, tools: wanted.map((c) => c.function?.name).filter(Boolean) });
    // The model's message goes back as it came (its tool calls, and its reasoning where the
    // service returns it: some require it within one piece of work).
    const back = { role: 'assistant', content: msg.content || '' };
    if (wanted.length) back.tool_calls = wanted;
    if (msg.reasoning_content) back.reasoning_content = msg.reasoning_content;
    messages.push(back);

    if (!wanted.length) {
      // Words instead of tools: once, it is told how to go on; then what it said is its report.
      if (nudges++ < 2 && !state.done) {
        messages.push({ role: 'user', content: 'Use the tools: make your edits, call run_check, and when you are finished call done with your report.' });
        continue;
      }
      state.done = state.done || String(msg.content || '').trim().slice(0, 900);
    }
    for (const c of wanted) {
      const tool = c.function?.name;
      let args = {};
      let out;
      try {
        args = c.function?.arguments ? JSON.parse(c.function.arguments) : {};
      } catch {
        out = 'The arguments were not valid JSON: call the tool again.';
      }
      if (out === undefined) {
        try {
          if (!calls[tool]) out = `No such tool: ${tool}.`;
          else {
            if (tool === 'run_check') attempts++;
            out = await calls[tool](args || {});
            if (tool === 'run_check' && /^WAITING\b/.test(String(out))) attempts--; // the check has not run
          }
        } catch (err) {
          out = `The tool failed: ${String(err.message || err).slice(0, 300)}`;
        }
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content: String(out) });
    }

    // The step's loop is over when the Scheduler says so (it holds the step, or queued it).
    const ended = over();
    if (ended && ended.result !== 'pass') return ended;
    if (state.done) {
      // Its last word is not the proof: the check is, and it must have run after the last edit.
      if (state.edited || !state.checked) {
        attempts++;
        await calls.run_check();
        if (/^WAITING\b/.test(headOf())) {
          attempts--;
          await calls.run_check();
          attempts++;
        }
      }
      const final = over();
      if (final) return final;
      if (/^FAIL\b/.test(headOf()) && doneFailing++ < 1 && round < MAX_ROUNDS - 4) {
        const said = state.done;
        state.done = null;
        messages.push({ role: 'user', content: `You said you were done ("${said.split('\n')[0].slice(0, 120)}"), but the check fails:\n<<<\n${String(state.checked).slice(0, 5000)}\n>>>\nIf the failure is in your files, fix it and call run_check. If it is entirely in files you do not own, call done again and say exactly that.` });
        nudges = 0;
        continue;
      }
      return { result: 'error', attempts, worker: label, note: `the check does not pass: ${headOf()} | the coder's report: ${state.done.slice(0, 300)}` };
    }
  }
  return { result: 'error', attempts, worker: label, note: `not finished after ${MAX_ROUNDS} rounds${state.checked ? `: ${headOf()}` : ''}` };
}

module.exports = { workModule, ownerOf, firstMessage, TOOLS };
