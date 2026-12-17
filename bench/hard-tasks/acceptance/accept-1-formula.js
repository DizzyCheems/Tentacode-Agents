// Acceptance check for task 1 (a spreadsheet formula engine built from nothing).
// The crew never saw this file. Every check below follows from a sentence of the task text.
//   node accept-1-formula.js <folder with the crew's work>
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(process.argv[2]);
const results = [];
let area = '';
const t = (name, fn) => {
  let pass = false;
  let detail = '';
  try {
    fn();
    pass = true;
  } catch (err) {
    detail = String(err && err.message ? err.message : err).split('\n')[0].slice(0, 260);
  }
  results.push({ area, name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${area}] ${name}${detail ? `\n      ${detail}` : ''}`);
};
const show = (v) => JSON.stringify(v);
const eq = (got, want) => {
  const same = typeof want === 'number' && typeof got === 'number' ? Math.abs(got - want) < 1e-9 : JSON.stringify(got) === JSON.stringify(want);
  if (!same) throw new Error(`got ${show(got)}, expected ${show(want)}`);
};
const err = (got, code) => {
  if (!got || typeof got !== 'object' || got.error !== code) throw new Error(`got ${show(got)}, expected { error: "${code}" }`);
};
const tidy = (f) => String(f).replace(/\s+/g, '').toUpperCase();

let createSheet;
area = 'loads';
t('src/index.js exports createSheet', () => {
  ({ createSheet } = require(path.join(ROOT, 'src', 'index.js')));
  if (typeof createSheet !== 'function') throw new Error('createSheet is not a function');
});
if (!createSheet) {
  console.log('\n0 checks could run: the library does not load.');
  fs.writeFileSync(path.join(__dirname, 'accept-1-result.json'), JSON.stringify({ passed: 0, total: 1, results }, null, 1));
  process.exit(0);
}
/** The value of one formula on a sheet prepared with `cells`. */
const calc = (formula, cells = {}) => {
  const s = createSheet();
  for (const [k, v] of Object.entries(cells)) s.set(k, v);
  s.set('Z99', formula);
  return s.get('Z99');
};

area = 'cells';
t('a number, text, a boolean, a numeric string, an empty cell', () => {
  const s = createSheet();
  s.set('A1', 5);
  s.set('A2', 'hello');
  s.set('A3', true);
  s.set('A4', '12.5');
  eq(s.get('A1'), 5);
  eq(s.get('A2'), 'hello');
  eq(s.get('A3'), true);
  eq(s.get('A4'), 12.5);
  eq(s.get('B7'), null);
});
t('"" and null empty a cell; refs in either case', () => {
  const s = createSheet();
  s.set('a1', 5);
  eq(s.get('A1'), 5);
  s.set('A1', '');
  eq(s.get('A1'), null);
  s.set('ab12', 3);
  eq(s.get('AB12'), 3);
  s.set('AB12', null);
  eq(s.get('ab12'), null);
});
t('input() gives the formula text, the plain value, or null', () => {
  const s = createSheet();
  s.set('A1', 2);
  s.set('B1', '=A1*3');
  eq(tidy(s.input('B1')), '=A1*3');
  eq(s.input('A1'), 2);
  eq(s.input('C1'), null);
  eq(s.get('B1'), 6);
});

area = 'operators';
t('precedence: 1+2*3, (1+2)*3, 10-4-3, 2*3^2', () => {
  eq(calc('=1+2*3'), 7);
  eq(calc('=(1+2)*3'), 9);
  eq(calc('=10-4-3'), 3);
  eq(calc('=2*3^2'), 18);
});
t('^ is right-associative: 2^3^2 is 512', () => eq(calc('=2^3^2'), 512));
t('unary minus binds tighter than ^: -2^2 is 4, and 2^-1 is 0.5', () => {
  eq(calc('=-2^2'), 4);
  eq(calc('=2^-1'), 0.5);
});
t('percent: 50% is 0.5, 200*10% is 20', () => {
  eq(calc('=50%'), 0.5);
  eq(calc('=200*10%'), 20);
});
t('number forms: .5, 1e3, 1.5', () => eq(calc('=.5+1e3+1.5'), 1002));
t('& joins text, looser than +: "a"&1+2 is "a3"', () => {
  eq(calc('="a"&1+2'), 'a3');
  eq(calc('=1&"x"&TRUE'), '1xTRUE');
});
t('comparisons give booleans, looser than &', () => {
  eq(calc('=1+1=2'), true);
  eq(calc('=3<>3'), false);
  eq(calc('=2<=2'), true);
  eq(calc('="a"&"b"="AB"'), true);
});
t('text with a doubled quote inside', () => eq(calc('="say ""hi"""'), 'say "hi"'));
t('$A$1 means A1; references in lower case', () => eq(calc('=$A$1+a1', { A1: 4 }), 8));

area = 'values';
t('an empty cell is 0 in arithmetic and "" in a join', () => {
  eq(calc('=B5+1'), 1);
  eq(calc('="x"&B5&"y"'), 'xy');
});
t('TRUE is 1, numeric text is a number: TRUE+1 is 2, "3"+1 is 4', () => {
  eq(calc('=TRUE+1'), 2);
  eq(calc('="3"+1'), 4);
});
t('other text in arithmetic is #VALUE!', () => err(calc('="abc"+1'), '#VALUE!'));
t('division by zero is #DIV/0!', () => err(calc('=1/0'), '#DIV/0!'));
t('an unknown function is #NAME?', () => err(calc('=NOPE(1)'), '#NAME?'));
t('a formula that cannot be read is #ERROR!', () => {
  err(calc('=1+'), '#ERROR!');
  err(calc('=(1+2'), '#ERROR!');
});
t('an error in an operand is the result (the leftmost one)', () => {
  err(calc('=1+A1', { A1: '=1/0' }), '#DIV/0!');
  err(calc('=A1+A2', { A1: '=1/0', A2: '="x"+1' }), '#DIV/0!');
});

area = 'functions';
const grid = { A1: 1, A2: 2, A3: 'text', A4: true, A6: 4 };
t('SUM, COUNT, COUNTA over a range with text, a boolean and an empty cell', () => {
  eq(calc('=SUM(A1:A6)', grid), 7);
  eq(calc('=COUNT(A1:A6)', grid), 3);
  eq(calc('=COUNTA(A1:A6)', grid), 5);
});
t('AVERAGE, MIN, MAX over the same range', () => {
  eq(calc('=AVERAGE(A1:A6)', grid), 7 / 3);
  eq(calc('=MIN(A1:A6)', grid), 1);
  eq(calc('=MAX(A1:A6)', grid), 4);
});
t('AVERAGE of no numbers is #DIV/0!; MIN and MAX of none are 0', () => {
  err(calc('=AVERAGE(C1:C3)'), '#DIV/0!');
  eq(calc('=MIN(C1:C3)'), 0);
  eq(calc('=MAX(C1:C3)'), 0);
});
t('SUM takes several arguments and a rectangle', () => eq(calc('=sum(A1:B2, 10, C1)', { A1: 1, B1: 2, A2: 3, B2: 4, C1: 5 }), 25));
t('IF chooses, and gives FALSE without an else', () => {
  eq(calc('=IF(1>2,"y","n")'), 'n');
  eq(calc('=IF(2>1,"y","n")'), 'y');
  eq(calc('=IF(1>2,"y")'), false);
});
t('IF does not evaluate the branch it does not choose', () => eq(calc('=IF(TRUE,1,1/0)'), 1));
t('AND, OR, NOT', () => {
  eq(calc('=AND(TRUE,1>0)'), true);
  eq(calc('=AND(TRUE,FALSE)'), false);
  eq(calc('=OR(FALSE,2>1)'), true);
  eq(calc('=NOT(1=1)'), false);
});
t('ROUND and ABS', () => {
  eq(calc('=ROUND(3.14159,2)'), 3.14);
  eq(calc('=ROUND(2.5,0)'), 3);
  eq(calc('=ABS(-4.5)'), 4.5);
});
t('LEN, UPPER, LOWER, CONCAT', () => {
  eq(calc('=LEN("hello")'), 5);
  eq(calc('=UPPER("aB")'), 'AB');
  eq(calc('=LOWER("aB")'), 'ab');
  eq(calc('=CONCAT("a",1,"b")'), 'a1b');
});
t('IFERROR gives the value, or the fallback on an error', () => {
  eq(calc('=IFERROR(1/0,"none")'), 'none');
  eq(calc('=IFERROR(4/2,"none")'), 2);
  eq(calc('=IFERROR(NOPE(1),0)'), 0);
});
const table = { A1: 'apple', B1: 3, C1: 'red', A2: 'pear', B2: 5, C2: 'green' };
t('VLOOKUP finds the row and the column, and gives #N/A when there is none', () => {
  eq(calc('=VLOOKUP("pear",A1:C2,2)', table), 5);
  eq(calc('=VLOOKUP("apple",A1:C2,3)', table), 'red');
  err(calc('=VLOOKUP("plum",A1:C2,2)', table), '#N/A');
});
t('functions nest: SUM(IF(...), MAX(...))', () => eq(calc('=SUM(IF(A1>0,10,20),MAX(A1:A2))*2', { A1: 1, A2: 7 }), 34));

area = 'recalculation';
t('a dependent follows its source through two levels', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('B1', '=A1+1');
  s.set('C1', '=B1*2');
  eq(s.get('C1'), 4);
  s.set('A1', 5);
  eq(s.get('C1'), 12);
});
t('onChange lists the changed cells, a cell after what it depends on, and leaves others out', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('B1', '=A1+1');
  s.set('C1', '=B1*2');
  s.set('D1', 5);
  s.set('E1', '=D1+1');
  const seen = [];
  s.onChange((refs) => seen.push(refs));
  s.set('A1', 2);
  if (seen.length !== 1) throw new Error(`called ${seen.length} times, expected once`);
  eq([...seen[0]].sort(), ['A1', 'B1', 'C1']);
  if (seen[0].indexOf('B1') > seen[0].indexOf('C1') || seen[0].indexOf('A1') > seen[0].indexOf('B1')) throw new Error(`order ${show(seen[0])}`);
});
t('onChange leaves out a cell whose value came out the same, and is not called when nothing changed', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('B1', '=A1>0');
  s.set('C1', '=IF(B1,"pos","neg")');
  const seen = [];
  s.onChange((refs) => seen.push(refs));
  s.set('A1', 2);
  eq(seen, [['A1']]);
  s.set('A1', 2);
  eq(seen.length, 1);
});
t('a set evaluates only the dependents, each once: a chain of 40 beside 40 unrelated formulas', () => {
  const s = createSheet();
  s.set('A1', 1);
  for (let i = 2; i <= 41; i++) s.set(`A${i}`, `=A${i - 1}+1`);
  s.set('C1', 1);
  for (let i = 2; i <= 41; i++) s.set(`C${i}`, `=C${i - 1}+1`);
  const before = s.stats().evaluations;
  s.set('A1', 10);
  eq(s.stats().evaluations - before, 40);
  eq(s.get('A41'), 50);
});
t('a diamond evaluates its end once: B1 and C1 from A1, D1 from both (3 evaluations)', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('B1', '=A1+1');
  s.set('C1', '=A1+2');
  s.set('D1', '=B1+C1');
  const before = s.stats().evaluations;
  s.set('A1', 2);
  eq(s.stats().evaluations - before, 3);
  eq(s.get('D1'), 7);
});
t('a formula over a range follows a cell set inside the range later', () => {
  const s = createSheet();
  s.set('B1', '=SUM(A1:A3)');
  eq(s.get('B1'), 0);
  s.set('A2', 7);
  eq(s.get('B1'), 7);
});
t('a formula is replaced: the old dependency is gone', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('A2', 100);
  s.set('B1', '=A1+1');
  s.set('B1', '=A2+1');
  const before = s.stats().evaluations;
  s.set('A1', 50);
  eq(s.stats().evaluations - before, 0);
  eq(s.get('B1'), 101);
});

area = 'cycles';
t('a cell that refers to itself is #CYCLE!', () => err(calc('=Z99+1'), '#CYCLE!'));
t('a cycle of three, and a cell that depends on it', () => {
  const s = createSheet();
  s.set('A1', '=C1+1');
  s.set('B1', '=A1+1');
  s.set('C1', '=B1+1');
  s.set('D1', '=A1*2');
  s.set('E1', 9);
  for (const r of ['A1', 'B1', 'C1', 'D1']) err(s.get(r), '#CYCLE!');
  eq(s.get('E1'), 9);
});
t('breaking the cycle makes them compute again', () => {
  const s = createSheet();
  s.set('A1', '=C1+1');
  s.set('B1', '=A1+1');
  s.set('C1', '=B1+1');
  s.set('D1', '=A1*2');
  s.set('C1', 10);
  eq(s.get('A1'), 11);
  eq(s.get('B1'), 12);
  eq(s.get('D1'), 22);
});
t('a cycle of two cells, and the sheet does not hang', () => {
  const s = createSheet();
  s.set('A1', '=B1');
  s.set('B1', '=A1');
  err(s.get('A1'), '#CYCLE!');
  err(s.get('B1'), '#CYCLE!');
});

area = 'rows';
t('insertRow moves cells down and references follow', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('A2', 2);
  s.set('A3', 3);
  s.set('B3', '=A2+A3');
  s.insertRow(2);
  eq(s.get('A2'), null);
  eq(s.get('A3'), 2);
  eq(s.get('A4'), 3);
  eq(tidy(s.input('B4')), '=A3+A4');
  eq(s.get('B4'), 5);
  eq(s.get('B3'), null);
});
t('insertRow inside a range makes it grow; a new value in the new row counts', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('A2', 2);
  s.set('A3', 3);
  s.set('C1', '=SUM(A1:A3)');
  s.insertRow(2);
  eq(tidy(s.input('C1')), '=SUM(A1:A4)');
  eq(s.get('C1'), 6);
  s.set('A2', 10);
  eq(s.get('C1'), 16);
});
t('insertRow below a reference leaves it alone', () => {
  const s = createSheet();
  s.set('A1', 4);
  s.set('B1', '=A1*2');
  s.insertRow(5);
  eq(tidy(s.input('B1')), '=A1*2');
  eq(s.get('B1'), 8);
});
t('deleteRow moves cells up and references follow', () => {
  const s = createSheet();
  s.set('A1', 1);
  s.set('A2', 2);
  s.set('A3', 3);
  s.set('B3', '=A3*10');
  s.deleteRow(2);
  eq(s.get('A2'), 3);
  eq(s.get('A3'), null);
  eq(tidy(s.input('B2')), '=A2*10');
  eq(s.get('B2'), 30);
});
t('deleteRow: a reference to the removed row becomes #REF!', () => {
  const s = createSheet();
  s.set('A2', 2);
  s.set('B1', '=A2+1');
  s.deleteRow(2);
  eq(tidy(s.input('B1')), '=#REF!+1');
  err(s.get('B1'), '#REF!');
});
t('deleteRow: a range loses the row (middle, first, last), and is #REF! when nothing is left', () => {
  const mk = (f) => {
    const s = createSheet();
    for (let i = 1; i <= 4; i++) s.set(`A${i}`, i);
    s.set('C1', f);
    return s;
  };
  let s = mk('=SUM(A1:A4)');
  s.deleteRow(2);
  eq(tidy(s.input('C1')), '=SUM(A1:A3)');
  eq(s.get('C1'), 8);
  s = mk('=SUM(A2:A4)');
  s.deleteRow(2);
  eq(tidy(s.input('C1')), '=SUM(A2:A3)');
  eq(s.get('C1'), 7);
  s = mk('=SUM(A3:A4)');
  s.deleteRow(4);
  eq(tidy(s.input('C1')), '=SUM(A3:A3)');
  eq(s.get('C1'), 3);
  s = mk('=SUM(A2:A2)');
  s.deleteRow(2);
  eq(tidy(s.input('C1')), '=SUM(#REF!)');
  err(s.get('C1'), '#REF!');
});
t('text that looks like a reference is not rewritten: ="A2"&A2', () => {
  const s = createSheet();
  s.set('A2', 'x');
  s.set('B1', '="A2"&A2');
  s.insertRow(1);
  eq(tidy(s.input('B2')), '="A2"&A3');
  eq(s.get('B2'), 'A2x');
});

area = 'saving';
t('toJSON and createSheet(saved) give the same inputs and values', () => {
  const s = createSheet();
  s.set('A1', 2);
  s.set('A2', 'note');
  s.set('B1', '=A1*21');
  s.set('B2', '=A2&"!"');
  const again = createSheet(JSON.parse(JSON.stringify(s.toJSON())));
  eq(again.get('B1'), 42);
  eq(again.get('B2'), 'note!');
  eq(tidy(again.input('B1')), '=A1*21');
  eq(again.get('A1'), 2);
  again.set('A1', 3);
  eq(again.get('B1'), 63);
});

area = 'command';
const cli = (csv) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accept1-'));
  const file = path.join(dir, 'in.csv');
  fs.writeFileSync(file, csv);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'sheet.js'), file], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${String(r.stderr).split('\n')[0]}`);
  return r.stdout.replace(/\r\n/g, '\n').replace(/\n+$/, '');
};
t('bin/sheet.js computes a CSV: numbers, a formula across cells, an error, an empty field', () => eq(cli('1,2,=A1+B1\n=A1/0,,=SUM(A1:C1)\n'), '1,2,3\n#DIV/0!,,6'));
t('bin/sheet.js reads quoted fields (a comma, a doubled quote) and quotes text that needs it', () => eq(cli('"a,b","say ""hi""",plain\n"=A1&""!""",=LEN(C1),TRUE\n'), '"a,b","say ""hi""",plain\n"a,b!",5,TRUE'));

area = 'project';
t('npm test passes', () => {
  const r = spawnSync('npm test', { cwd: ROOT, shell: true, encoding: 'utf8', timeout: 180000 });
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${String(r.stdout + r.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 200)}`);
});
t('the source is split into modules under src/ (at least 4 files, none above 600 lines)', () => {
  const files = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => String(f).endsWith('.js'));
  const big = files.filter((f) => fs.readFileSync(path.join(ROOT, 'src', String(f)), 'utf8').split('\n').length > 600);
  if (files.length < 4 || big.length) throw new Error(`${files.length} files${big.length ? `, too long: ${big.join(', ')}` : ''}`);
});
t('no dependencies, and a README.md', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
  if (deps.length) throw new Error(`dependencies: ${deps.join(', ')}`);
  if (!fs.existsSync(path.join(ROOT, 'README.md'))) throw new Error('no README.md');
});

const passed = results.filter((r) => r.pass).length;
const byArea = {};
for (const r of results) {
  byArea[r.area] = byArea[r.area] || { passed: 0, total: 0 };
  byArea[r.area].total++;
  if (r.pass) byArea[r.area].passed++;
}
console.log(`\n${passed} of ${results.length} acceptance checks pass.  ${Object.entries(byArea).map(([k, v]) => `${k} ${v.passed}/${v.total}`).join(', ')}`);
fs.writeFileSync(path.join(__dirname, 'accept-1-result.json'), JSON.stringify({ passed, total: results.length, byArea, results }, null, 1));
process.exit(0);
