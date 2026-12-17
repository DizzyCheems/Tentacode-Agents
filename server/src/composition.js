'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Project composition: which file imports, requires or includes which.
 *
 * The Map draws these as the "composition" links between files, and uses them
 * to show knock-on effects -- when an agent edits a file, a signal travels on to
 * every file that depends on it. That needs the whole project's import graph,
 * not just the files the agent touched, because the dependents are usually the
 * files it has *not* opened.
 *
 * Best-effort and regex-based on purpose: this is a picture of the project, not
 * a compiler. It resolves only what can be resolved to a real file inside the
 * project (relative imports, Laravel `App\` classes and Blade view names); a
 * package import like `react` has no file to point at and is skipped.
 *
 * Cost is bounded: vendored and generated folders are skipped, the walk stops
 * at MAX_FILES, large files are not read, and each file's parse is cached by
 * mtime so a rebuild after an edit re-reads only what changed.
 */

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt',
  '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.gradle', '.dart_tool', 'bower_components',
  // Laravel generated output: compiled views and caches, never edited by hand.
  'storage',
]);
/** Skipped only at these exact relative paths, where the name alone is too common. */
const SKIP_PATHS = new Set(['bootstrap/cache', 'public/build', 'public/hot']);
/** Files read at once. Enough to hide disk latency without starving the server. */
const READ_CONCURRENCY = 24;
const CODE_EXT = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'vue', 'svelte', 'php', 'py', 'css', 'scss', 'less']);
const JS_RESOLVE = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.json', '.css', '.scss'];
const MAX_FILES = 4000;
const MAX_BYTES = 400 * 1024;
const MAX_DEPTH = 14;
/** A second request within this window reuses the last build outright. */
const FRESH_MS = 1500;

const norm = (p) => p.replace(/\\/g, '/');
const lower = (p) => norm(p).toLowerCase();

/** cwd -> { builtAt, files: Map(path -> {mtimeMs, deps}), result, inflight } */
const cache = new Map();

async function walk(root) {
  const files = [];
  let truncated = false;
  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const rel = norm(path.relative(root, full)).toLowerCase();
        if (!SKIP_DIRS.has(e.name) && !SKIP_PATHS.has(rel) && depth < MAX_DEPTH) stack.push([full, depth + 1]);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).slice(1).toLowerCase();
        if (CODE_EXT.has(ext)) {
          if (files.length >= MAX_FILES) {
            truncated = true;
            return { files, truncated };
          }
          files.push(full);
        }
      }
    }
  }
  return { files, truncated };
}

/**
 * Specifiers a file refers to, before resolution.
 * @returns {Array<{kind:'rel'|'php-class'|'blade'|'py-rel'|'py-abs', spec:string, level?:number}>}
 */
function extractRefs(text, ext) {
  const refs = [];
  let m;
  // Every ref remembers where it was written, so the Map can show the exact
  // import line that ties a dependent to the file that changed.
  const push = (kind, spec, extra) => spec && refs.push({ kind, spec, at: m ? m.index : 0, ...extra });

  if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'vue', 'svelte'].includes(ext)) {
    const re = /(?:\bimport\s+(?:[\w*{}\s,$]+\s+from\s+)?|\bexport\s+[\w*{}\s,$]+\s+from\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]+)['"]/g;
    while ((m = re.exec(text))) push('rel', m[1]);
  }
  if (['css', 'scss', 'less', 'vue', 'svelte'].includes(ext)) {
    const re = /@(?:import|use|forward)\s+(?:url\()?['"]([^'"\n]+)['"]/g;
    while ((m = re.exec(text))) push('rel', m[1]);
  }
  if (ext === 'php') {
    // require/include, optionally anchored on __DIR__.
    const inc = /\b(?:require|include)(?:_once)?\s*\(?\s*(__DIR__\s*\.\s*)?['"]([^'"\n]+)['"]/g;
    while ((m = inc.exec(text))) push('rel', m[1] ? `./${m[2].replace(/^\//, '')}` : m[2]);
    // Laravel / PSR-4: `use App\Models\User;` and `use App\Http\{A, B};` is rare enough to skip.
    const use = /^\s*use\s+(App\\[\w\\]+)(?:\s+as\s+\w+)?\s*;/gm;
    while ((m = use.exec(text))) push('php-class', m[1]);
    // Views referenced from PHP: view('a.b'), View::make('a.b').
    const view = /\b(?:view|View::make)\(\s*['"]([\w.\-/]+)['"]/g;
    while ((m = view.exec(text))) push('blade', m[1]);
    // Blade directives (the file is .blade.php, which lands here too).
    const blade = /@(?:extends|include|includeIf|includeWhen|component|each)\(\s*(?:[^,'"]*,\s*)?['"]([\w.\-/]+)['"]/g;
    while ((m = blade.exec(text))) push('blade', m[1]);
    const comp = /<x-([\w.\-]+)/g;
    while ((m = comp.exec(text))) push('blade', `components.${m[1]}`);
  }
  if (ext === 'py') {
    const rel = /^\s*from\s+(\.+)([\w.]*)\s+import\s+([\w, ]+)/gm;
    while ((m = rel.exec(text))) push('py-rel', m[2], { level: m[1].length, names: m[3] });
    const abs = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
    while ((m = abs.exec(text))) push('py-abs', m[1] || m[2]);
  }
  if (refs.length) {
    // Offsets -> 1-based line numbers and the text of that line.
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    for (const ref of refs) {
      // A match may begin on whitespace before the statement -- including the
      // `\r\n` of the line above, where a multiline `^` matches after `\r`.
      while (ref.at < text.length && /\s/.test(text[ref.at])) ref.at++;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= ref.at) lo = mid;
        else hi = mid - 1;
      }
      const line = lo;
      const end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
      ref.line = line + 1;
      ref.snippet = text.slice(starts[line], end).trim().slice(0, 160);
      delete ref.at;
    }
  }
  return refs;
}

/** Resolve one ref to a real project file, using the walked set (no stats). */
function resolveRef(ref, fromFile, root, known) {
  const has = (p) => known.get(lower(p)) || null;
  const dir = path.dirname(fromFile);

  if (ref.kind === 'rel') {
    let spec = ref.spec.split('?')[0];
    let base;
    if (spec.startsWith('./') || spec.startsWith('../')) base = path.resolve(dir, spec);
    else if (spec.startsWith('@/')) base = path.join(root, 'src', spec.slice(2));
    else if (spec.startsWith('~/')) base = path.join(root, spec.slice(2));
    else if (spec.startsWith('/')) base = path.join(root, spec);
    else if (/\.(php|css|scss)$/.test(spec)) base = path.resolve(dir, spec);
    else return null; // a package
    for (const suffix of JS_RESOLVE) {
      const hit = has(base + suffix);
      if (hit) return hit;
    }
    for (const suffix of JS_RESOLVE.slice(1)) {
      const hit = has(path.join(base, `index${suffix}`));
      if (hit) return hit;
    }
    // SCSS partials: `@use 'vars'` -> _vars.scss
    const partial = path.join(path.dirname(base), `_${path.basename(base)}`);
    return has(`${partial}.scss`) || null;
  }
  if (ref.kind === 'php-class') {
    const rel = ref.spec.replace(/^App\\/, 'app/').replace(/\\/g, '/');
    return has(path.join(root, `${rel}.php`));
  }
  if (ref.kind === 'blade') {
    const rel = ref.spec.replace(/\./g, '/');
    return (
      has(path.join(root, 'resources/views', `${rel}.blade.php`)) ||
      has(path.join(root, 'resources/views', rel, 'index.blade.php'))
    );
  }
  if (ref.kind === 'py-rel' || ref.kind === 'py-abs') {
    let baseDir = root;
    if (ref.kind === 'py-rel') {
      baseDir = dir;
      for (let i = 1; i < ref.level; i++) baseDir = path.dirname(baseDir);
    }
    const mod = ref.spec ? ref.spec.replace(/\./g, '/') : '';
    const candidates = [];
    if (mod) candidates.push(path.join(baseDir, `${mod}.py`), path.join(baseDir, mod, '__init__.py'));
    // `from . import x` names modules directly.
    if (ref.kind === 'py-rel' && ref.names) {
      for (const name of ref.names.split(',').map((s) => s.trim()).filter(Boolean)) {
        candidates.push(path.join(baseDir, mod, `${name}.py`));
      }
    }
    for (const c of candidates) {
      const hit = has(c);
      if (hit) return hit;
    }
  }
  return null;
}

/** Refresh one file's parsed refs if it changed since it was last read. */
async function refresh(entry, file) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return null;
  }
  let cached = entry.files.get(file);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    let refs = [];
    if (stat.size <= MAX_BYTES) {
      try {
        const text = await fs.promises.readFile(file, 'utf8');
        refs = extractRefs(text, path.extname(file).slice(1).toLowerCase());
      } catch {
        /* unreadable: no edges */
      }
    }
    cached = { mtimeMs: stat.mtimeMs, size: stat.size, refs };
    entry.files.set(file, cached);
  }
  return cached;
}

/** A full re-walk of the tree happens at most this often; between walks only named files are re-read. */
const WALK_MS = 60 * 1000;

/**
 * Build (or refresh) the import graph for a project folder.
 *
 * Asynchronous on purpose: the first build of a big project can take seconds
 * on a cold or busy disk (antivirus scanning every first read, the transcript
 * scanner reading at the same time), and a synchronous walk would freeze the
 * server -- and with it every live run's event stream -- for that long.
 * Concurrent callers for the same folder share one build.
 *
 * After the first build, a refresh is *incremental*: the caller names the files
 * that were just edited or written (`touched`), only those are re-read, and the
 * edges are recomputed from the cache. That is what keeps refreshes instant
 * while an agent edits continuously. The whole tree is re-walked only when the
 * last walk is older than WALK_MS, which also picks up files changed by
 * anything else.
 *
 * @param {string} cwd
 * @param {{ touched?: string[] }} [opts]
 * @returns {Promise<{ cwd, fileCount, truncated, buildMs, incremental, edges: Array<[string, string]> }>}
 *   edges are [importer, imported], absolute, forward slashes.
 */
async function composition(cwd, { touched = [] } = {}) {
  const root = path.resolve(cwd);
  let entry = cache.get(lower(root));
  if (entry && entry.inflight) {
    // Join the build in flight, then apply this caller's files on top of it.
    await entry.inflight.catch(() => {});
    if (touched.length && entry.result) return incremental(root, entry, touched);
    if (entry.result) return entry.result;
  }
  if (entry && entry.result) {
    if (Date.now() - entry.walkedAt < WALK_MS) {
      if (!touched.length && Date.now() - entry.builtAt < FRESH_MS) return entry.result;
      return incremental(root, entry, touched);
    }
  }
  if (!entry) {
    entry = { builtAt: 0, walkedAt: 0, files: new Map(), list: [], truncated: false, result: null, inflight: null };
    cache.set(lower(root), entry);
  }
  entry.inflight = build(root, entry).finally(() => {
    entry.inflight = null;
  });
  return entry.inflight;
}

/** Re-read just the named files, then recompute edges from the cache. */
async function incremental(root, entry, touched) {
  const started = Date.now();
  const rootKey = lower(root);
  for (const raw of touched.slice(0, 200)) {
    const file = path.resolve(raw);
    const key = lower(file);
    if (key !== rootKey && !key.startsWith(rootKey + '/')) continue;
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!CODE_EXT.has(ext)) continue;
    const cached = await refresh(entry, file);
    if (cached && !entry.list.some((f) => lower(f) === key)) entry.list.push(file);
  }
  return finish(root, entry, started, true);
}

async function build(root, entry) {
  const started = Date.now();
  const { files, truncated } = await walk(root);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      await refresh(entry, files[i]);
    }
  };
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
  const known = new Set(files.map(lower));
  // Forget files that no longer exist.
  for (const f of entry.files.keys()) if (!known.has(lower(f))) entry.files.delete(f);
  entry.list = files.filter((f) => entry.files.has(f));
  entry.truncated = truncated;
  entry.walkedAt = Date.now();
  return finish(root, entry, started, false);
}

/** Resolve every cached file's refs into edges. CPU only; no disk. */
function finish(root, entry, started, isIncremental) {
  const files = entry.list;
  const known = new Map(files.map((f) => [lower(f), f]));
  const edges = [];
  const seen = new Set();
  for (const file of files) {
    const cached = entry.files.get(file);
    if (!cached) continue;
    for (const ref of cached.refs) {
      const target = resolveRef(ref, file, root, known);
      if (!target || target === file) continue;
      const key = `${file}\0${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([norm(file), norm(target), ref.line || null, ref.snippet || null]);
    }
  }
  entry.builtAt = Date.now();
  entry.result = {
    cwd: norm(root),
    fileCount: files.length,
    truncated: entry.truncated,
    buildMs: Date.now() - started,
    incremental: isIncremental,
    edges,
  };
  return entry.result;
}

module.exports = { composition, extractRefs };
