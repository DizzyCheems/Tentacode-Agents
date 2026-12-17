// Acceptance check for task 3 (code-index.js: a real scanner for where a definition ends, plus
// Markdown and JSON). The crew never saw this file. Each case is a small piece of code whose
// definitions and line ranges are known by construction.
//   node accept-3-index.js <folder with the crew's work> <folder with the original>
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CAND = path.resolve(process.argv[2]);
const ORIG = path.resolve(process.argv[3]);
process.env.TENTACODE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'accept3-data-'));
const results = [];
let area = '';
const t = (name, fn) => {
  let pass = false;
  let detail = '';
  try {
    detail = fn() || '';
    pass = true;
  } catch (err) {
    detail = String(err && err.message ? err.message : err).slice(0, 400);
  }
  results.push({ area, name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${area}] ${name}${detail ? `\n      ${detail.replace(/\n/g, '\n      ')}` : ''}`);
};

let I = null;
let O = null;
area = 'loads';
t('server/src/code-index.js loads, with the same exports as before', () => {
  O = require(path.join(ORIG, 'server', 'src', 'code-index.js'));
  I = require(path.join(CAND, 'server', 'src', 'code-index.js'));
  const a = Object.keys(O).sort().join(',');
  const b = Object.keys(I).sort().join(',');
  if (a !== b) throw new Error(`exports now: ${b}\nbefore:      ${a}`);
});
if (!I) {
  fs.writeFileSync(path.join(__dirname, 'accept-3-result.json'), JSON.stringify({ passed: 0, total: 1, results }, null, 1));
  process.exit(0);
}

// A case: blocks of code, each with the definitions it holds as [name, first line in the block, last line in the block].
const B = (lines, defs) => ({ lines, defs });
const JS = {
  plain: B(['function plainOne(a, b) {', '  return a + b;', '}'], [['plainOne', 1, 3]]),
  'parameters over several lines': B(['function manyParams(', '  first,', '  second,', ') {', '  return first + second;', '}'], [['manyParams', 1, 6]]),
  'a template literal with lines at column 0, braces in it and a nested template': B(['function withTemplate(name) {', '  const text = `', 'line at column zero }', "${name ? `inner ${name} {` : '}'}", '`;', '  return text;', '}'], [['withTemplate', 1, 7]]),
  'braces inside strings and comments': B(['function trickyStrings() {', "  const a = '}';", '  const b = "{{";', '  // } not the end', '  /* } nor this { */', '  return a + b;', '}'], [['trickyStrings', 1, 7]]),
  'a regular expression with braces and quotes, beside divisions': B(['function withRegex(s) {', '  const n = s.length / 2;', "  return s.replace(/[{}'\"`]/g, '') + n / 1;", '}'], [['withRegex', 1, 4]]),
  'a body that is not indented': B(['function flatBody(x) {', 'if (x) {', 'return 1;', '}', 'return 2;', '}'], [['flatBody', 1, 6]]),
  'a class and a method in it': B(['class Shape {', '  constructor(w) {', '    this.w = w;', '  }', '', '  area() {', '    return this.w * this.w;', '  }', '}'], [['Shape', 1, 9], ['area', 6, 8]]),
  'an arrow function with a body in braces': B(['const arrowBody = (a) => {', '  const twice = a * 2;', '  return twice;', '};'], [['arrowBody', 1, 4]]),
  'an arrow function with a body in parentheses': B(['const arrowParen = (a) => (', '  a + 1', ');'], [['arrowParen', 1, 3]]),
  'a list over several lines': B(['const LIST_OF_THINGS = [', "  'one',", "  'two }',", '];'], [['LIST_OF_THINGS', 1, 4]]),
  'a function inside a function': B(['function outerOne() {', '  function innerOne() {', '    return `}`;', '  }', '  return innerOne();', '}'], [['outerOne', 1, 6], ['innerOne', 2, 4]]),
  'export default function': B(['export default function ExportedThing({ title }) {', '  return title;', '}'], [['ExportedThing', 1, 3]]),
  'a definition on one line': B(['const SMALL = 5;', 'function oneLiner(a) { return a * 2; }'], [['SMALL', 1, 1], ['oneLiner', 2, 2]]),
};
const JSX = {
  'JSX text with an apostrophe': B(['function Greeting({ name }) {', '  return (', '    <p className="hi">Don\'t worry, {name}</p>', '  );', '}', '', 'function AfterGreeting() {', '  return null;', '}'], [['Greeting', 1, 5], ['AfterGreeting', 7, 9]]),
};
const OTHER = [
  ['x/OrderController.php', 'PHP with the brace on its own line: the class and two methods', B(['<?php', 'class OrderController', '{', '    public function store($request)', '    {', '        $x = "{$request}";', '        return $x;', '    }', '', '    private function helper()', '    {', "        return '}';", '    }', '}'], [['OrderController', 2, 14], ['store', 4, 8], ['helper', 10, 13]])],
  ['x/Cart.cs', 'C# with the brace on its own line: the namespace and the class', B(['namespace Shop', '{', '    public class Cart', '    {', '        public int Total(int a, int b)', '        {', '            return a + b;', '        }', '    }', '}'], [['Shop', 1, 10], ['Cart', 3, 9]])],
  ['x/lib.rs', 'Rust with a where clause before the body', B(['pub fn compute<T>(items: &[T]) -> usize', 'where', '    T: Clone,', '{', '    let s = "}";', '    items.len() + s.len()', '}'], [['compute', 1, 7]])],
  ['x/handle.go', 'Go, indented with tabs', B(['func Handle(w int) int {', '\tif w > 0 {', '\t\treturn w', '\t}', '\treturn 0', '}'], [['Handle', 1, 6]])],
  ['x/tool.py', 'Python keeps the indentation method', B(['def py_func(a):', '    if a:', '        return 1', '', '    return 2', '', 'def py_next():', '    return 3'], [['py_func', 1, 5], ['py_next', 7, 8]])],
];
function check(rel, block, offset = 0, symbols = null) {
  const syms = symbols || I.parseFile(rel, block.lines.join('\n')).symbols;
  const wrong = [];
  for (const [name, a, b] of block.defs) {
    const s = syms.find((x) => x.name === name && x.line === a + offset) || syms.find((x) => x.name === name);
    if (!s) wrong.push(`${name}: not found`);
    else if (s.line !== a + offset || s.end !== b + offset) wrong.push(`${name}: lines ${s.line - offset}-${s.end - offset}, expected ${a}-${b}`);
  }
  if (wrong.length) throw new Error(wrong.join('; '));
}

area = 'JavaScript, one case per file';
for (const [name, block] of Object.entries(JS)) t(name, () => check('x/case.js', block));
for (const [name, block] of Object.entries(JSX)) t(name, () => check('x/case.jsx', block));

area = 'JavaScript, all cases in one file';
t('the same definitions, one after another in one file, each with its own range', () => {
  const lines = [];
  const wants = [];
  for (const block of Object.values(JS)) {
    wants.push({ block, offset: lines.length });
    lines.push(...block.lines, '');
  }
  const syms = I.parseFile('x/all.js', lines.join('\n')).symbols;
  const wrong = [];
  for (const w of wants) {
    try {
      check('x/all.js', w.block, w.offset, syms);
    } catch (err) {
      wrong.push(err.message);
    }
  }
  if (wrong.length) throw new Error(`${wrong.length} of ${wants.length} blocks wrong: ${wrong.join(' | ').slice(0, 330)}`);
});

area = 'other languages';
for (const [rel, name, block] of OTHER) t(name, () => check(rel, block));
t('CSS is unchanged', () => {
  const css = ['/* buttons */', '.btn {', '  color: red;', '}', '', '@media (max-width: 600px) {', '  .btn { color: blue; }', '}'].join('\n');
  const a = JSON.stringify(O.parseFile('x/a.css', css).symbols);
  const b = JSON.stringify(I.parseFile('x/a.css', css).symbols);
  if (a !== b) throw new Error(`now ${b.slice(0, 160)}`);
});

area = 'Markdown';
const MD = ['# Title', '', 'Intro text.', '', '## Install', '', 'Steps here.', '', '```bash', '# not a heading', 'npm install', '```', '', '### Windows', '', 'Notes.', '', '## Usage', '', 'Last line.'];
const md = () => I.parseFile('docs/guide.md', MD.join('\n'));
const mdSym = (name) => md().symbols.find((s) => s.name === name);
const range = (s, a, b, what) => {
  if (!s) throw new Error(`${what}: not found`);
  if (s.line !== a || s.end !== b) throw new Error(`${what}: lines ${s.line}-${s.end}, expected ${a}-${b}`);
};
t('headings are symbols of kind "section", lang "md"', () => {
  const p = md();
  if (p.lang !== 'md') throw new Error(`lang is ${p.lang}`);
  const names = p.symbols.filter((s) => s.kind === 'section').map((s) => s.name);
  if (JSON.stringify(names) !== JSON.stringify(['Title', 'Install', 'Windows', 'Usage'])) throw new Error(`sections: ${JSON.stringify(p.symbols.map((s) => `${s.kind} ${s.name}`))}`);
});
t('a # line inside a fenced code block is not a heading', () => {
  if (md().symbols.some((s) => /not a heading/.test(s.name))) throw new Error('it was listed');
});
t('a section ends on the last non-blank line before the next heading of the same or a higher level', () => {
  range(mdSym('Install'), 5, 16, 'Install');
  range(mdSym('Windows'), 14, 16, 'Windows');
});
t('the first heading spans the file; the last ends on the last line', () => {
  range(mdSym('Title'), 1, 20, 'Title');
  range(mdSym('Usage'), 18, 20, 'Usage');
});

area = 'JSON';
const JSON_TEXT = ['{', '  "name": "demo",', '  "scripts": {', '    "test": "node --test",', '    "brace": "}{"', '  },', '  "files": [', '    "a",', '    "b"', '  ],', '  "private": true', '}'];
const js = () => I.parseFile('package.json', JSON_TEXT.join('\n'));
t('top-level keys are symbols of kind "key", lang "json"; deeper keys are not listed', () => {
  const p = js();
  if (p.lang !== 'json') throw new Error(`lang is ${p.lang}`);
  const names = p.symbols.map((s) => `${s.kind} ${s.name}`);
  if (JSON.stringify(names) !== JSON.stringify(['key name', 'key scripts', 'key files', 'key private'])) throw new Error(`symbols: ${JSON.stringify(names)}`);
});
t('each key runs from its line to the line where its value ends (a brace inside a string does not count)', () => {
  const s = (n) => js().symbols.find((x) => x.name === n);
  range(s('name'), 2, 2, 'name');
  range(s('scripts'), 3, 6, 'scripts');
  range(s('files'), 7, 10, 'files');
  range(s('private'), 11, 11, 'private');
});

area = 'listing';
t('listSource lists .md in every folder, and still no JSON data file from a subfolder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accept3-proj-'));
  fs.mkdirSync(path.join(dir, 'docs', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Top\n');
  fs.writeFileSync(path.join(dir, 'docs', 'deep', 'guide.md'), MD.join('\n'));
  fs.writeFileSync(path.join(dir, 'data', 'big.json'), '{"rows":[1,2,3]}');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON_TEXT.join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), JS.plain.lines.join('\n'));
  const listed = I.listSource(dir).map((f) => f.path).sort();
  const want = ['README.md', 'docs/deep/guide.md', 'package.json', 'src/a.js'];
  if (JSON.stringify(listed) !== JSON.stringify(want)) throw new Error(`listed: ${JSON.stringify(listed)}`);
  const idx = I.projectIndex(dir, { maxAgeMs: 0 });
  const guide = idx.files.get('docs/deep/guide.md');
  if (!guide || !guide.symbols.some((s) => s.name === 'Install')) throw new Error('the project index has no sections for docs/deep/guide.md');
  const out = I.outline(dir, 'docs/deep/guide.md');
  if (!/Install/.test(out) || !/Usage/.test(out)) throw new Error(`outline does not show the headings: ${out.slice(0, 200)}`);
});

area = 'nothing else broke';
const srcDir = path.join(ORIG, 'server', 'src');
const files = fs.readdirSync(srcDir).filter((f) => /\.(js|css|html)$/.test(f));
let regress = null;
t('on the 30-odd real files of server/src: every name, kind and first line as before', () => {
  let total = 0;
  let sameEnd = 0;
  const lost = [];
  const ends = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(srcDir, f), 'utf8');
    const a = O.parseFile(`server/src/${f}`, text).symbols;
    const b = I.parseFile(`server/src/${f}`, text).symbols;
    const key = (s) => `${s.kind}|${s.name}|${s.line}`;
    const bm = new Map(b.map((s) => [key(s), s]));
    for (const s of a) {
      total++;
      const n = bm.get(key(s));
      if (!n) lost.push(`${f}:${s.line} ${s.kind} ${s.name.slice(0, 30)}`);
      else if (n.end === s.end) sameEnd++;
      else ends.push({ file: f, name: s.name.slice(0, 40), line: s.line, before: s.end, now: n.end });
    }
    const am = new Set(a.map(key));
    for (const s of b) if (!am.has(key(s))) lost.push(`${f}:${s.line} NEW ${s.kind} ${s.name.slice(0, 30)}`);
  }
  regress = { total, sameEnd, ends };
  if (lost.length) throw new Error(`${lost.length} definitions lost or added: ${lost.slice(0, 8).join('; ')}`);
  return `${total} definitions; ${sameEnd} have the same last line as before, ${ends.length} moved (listed in accept-3-result.json for a look by hand)`;
});
t('it stays fast: all of server/src parsed in under 1.5 s (and under 8 times the old time)', () => {
  const texts = files.map((f) => [`server/src/${f}`, fs.readFileSync(path.join(srcDir, f), 'utf8')]);
  const time = (M) => {
    const t0 = process.hrtime.bigint();
    for (const [p, x] of texts) M.parseFile(p, x);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(O);
  time(I);
  const a = time(O);
  const b = time(I);
  if (b > 1500 || b > Math.max(a * 8, 200)) throw new Error(`now ${b.toFixed(0)} ms, before ${a.toFixed(0)} ms`);
  return `now ${b.toFixed(0)} ms, before ${a.toFixed(0)} ms`;
});
t('their own tests exist and pass: node --test server/test/code-index.test.js', () => {
  if (!fs.existsSync(path.join(CAND, 'server', 'test', 'code-index.test.js'))) throw new Error('server/test/code-index.test.js does not exist');
  const r = spawnSync(process.execPath, ['--test', 'server/test/code-index.test.js'], { cwd: CAND, encoding: 'utf8', timeout: 120000, env: { ...process.env, TENTACODE_DATA_DIR: process.env.TENTACODE_DATA_DIR } });
  const tail = String(r.stdout + r.stderr).trim().split('\n').filter((l) => /^# (tests|pass|fail)/.test(l.trim())).join(' ');
  if (r.status !== 0) throw new Error(`exit ${r.status} ${tail}`);
  return tail;
});
t('no other file of server/src was changed', () => {
  const changed = spawnSync('git', ['status', '--short'], { cwd: CAND, encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/server\/src\/code-index\.js$|server\/test\/|server\/package\.json$/.test(l));
  if (changed.length) throw new Error(changed.join(' | '));
});

const passed = results.filter((r) => r.pass).length;
const byArea = {};
for (const r of results) {
  byArea[r.area] = byArea[r.area] || { passed: 0, total: 0 };
  byArea[r.area].total++;
  if (r.pass) byArea[r.area].passed++;
}
console.log(`\n${passed} of ${results.length} acceptance checks pass.  ${Object.entries(byArea).map(([k, v]) => `${k} ${v.passed}/${v.total}`).join(', ')}`);
fs.writeFileSync(path.join(__dirname, 'accept-3-result.json'), JSON.stringify({ passed, total: results.length, byArea, regress, results }, null, 1));
process.exit(0);
