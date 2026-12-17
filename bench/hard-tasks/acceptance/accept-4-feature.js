// Acceptance check for task 4 (a feature added to the formula engine while a project manager wrote
// to the crew). The crew never saw this file. Every check follows from a sentence of the task text,
// except the last area, which follows from the message the project manager sent during the work.
//   node accept-4-feature.js <folder with the crew's work>
const fs = require('fs');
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
const throws = (fn, what) => {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`${what}: no error was thrown`);
};
const { createSheet } = require(path.join(ROOT, 'src', 'index.js'));
const sheet = (cells) => {
  const s = createSheet();
  for (const [k, v] of Object.entries(cells)) s.set(k, v);
  return s;
};

area = 'columns';
t('insertColumn moves cells right and references follow', () => {
  const s = sheet({ A1: 1, B1: 2, C1: 3, D1: '=B1+C1' });
  s.insertColumn('B');
  eq(s.get('B1'), null);
  eq(s.get('C1'), 2);
  eq(s.get('D1'), 3);
  eq(tidy(s.input('E1')), '=C1+D1');
  eq(s.get('E1'), 5);
});
t('insertColumn inside a range makes it grow; lower-case letter; a value in the new column counts', () => {
  const s = sheet({ A1: 1, B1: 2, C1: 3, A2: '=SUM(A1:C1)' });
  s.insertColumn('b');
  eq(tidy(s.input('A2')), '=SUM(A1:D1)');
  eq(s.get('A2'), 6);
  s.set('B1', 10);
  eq(s.get('A2'), 16);
});
t('insertColumn right of a reference leaves it alone', () => {
  const s = sheet({ A1: 4, B1: '=A1*2' });
  s.insertColumn('E');
  eq(tidy(s.input('B1')), '=A1*2');
  eq(s.get('B1'), 8);
});
t('deleteColumn moves cells left and references follow', () => {
  const s = sheet({ A1: 1, B1: 2, C1: 3, D1: '=C1*10' });
  s.deleteColumn('B');
  eq(s.get('B1'), 3);
  eq(tidy(s.input('C1')), '=B1*10');
  eq(s.get('C1'), 30);
  eq(s.get('D1'), null);
});
t('deleteColumn: a reference to the removed column becomes #REF!', () => {
  const s = sheet({ B1: 2, A2: '=B1+1' });
  s.deleteColumn('B');
  eq(tidy(s.input('A2')), '=#REF!+1');
  err(s.get('A2'), '#REF!');
});
t('deleteColumn: a range loses the column (middle, first, last), and is #REF! when nothing is left', () => {
  const mk = (f) => sheet({ A1: 1, B1: 2, C1: 3, D1: 4, A3: f });
  let s = mk('=SUM(A1:D1)');
  s.deleteColumn('B');
  eq(tidy(s.input('A3')), '=SUM(A1:C1)');
  eq(s.get('A3'), 8);
  s = mk('=SUM(B1:D1)');
  s.deleteColumn('B');
  eq(tidy(s.input('A3')), '=SUM(B1:C1)');
  eq(s.get('A3'), 7);
  s = mk('=SUM(C1:D1)');
  s.deleteColumn('D');
  eq(tidy(s.input('A3')), '=SUM(C1:C1)');
  eq(s.get('A3'), 3);
  s = mk('=SUM(B1:B1)');
  s.deleteColumn('B');
  eq(tidy(s.input('A3')), '=SUM(#REF!)');
  err(s.get('A3'), '#REF!');
});
t('column operations do not call onChange; rows still work after them', () => {
  const s = sheet({ A1: 1, B1: '=A1+1' });
  let calls = 0;
  s.onChange(() => calls++);
  s.insertColumn('A');
  s.deleteColumn('A');
  eq(calls, 0);
  s.insertRow(1);
  eq(tidy(s.input('B2')), '=A2+1');
  eq(s.get('B2'), 2);
});

area = 'conditional functions';
const data = { A1: 'apple', B1: 5, A2: 'pear', B2: 12, A3: 'Apple', B3: 7, A4: 'plum', B4: 'n/a', A5: 'apple', B6: 100 };
const calc = (f, cells = data) => {
  const s = sheet(cells);
  s.set('Z99', f);
  return s.get('Z99');
};
t('COUNTIF with a number, a text (any case), and comparisons', () => {
  eq(calc('=COUNTIF(B1:B6,12)'), 1);
  eq(calc('=COUNTIF(A1:A6,"APPLE")'), 3);
  eq(calc('=COUNTIF(B1:B6,">5")'), 3);
  eq(calc('=COUNTIF(B1:B6,"<=7")'), 2);
  eq(calc('=COUNTIF(B1:B6,"=7")'), 1);
});
t('a comparison against a number matches only numbers; an empty cell never matches', () => {
  eq(calc('=COUNTIF(B1:B6,">0")'), 4);
  eq(calc('=COUNTIF(A1:A6,"<>apple")'), 2);
});
t('a text cell is compared as text, so "<>5" matches it (the numbers 12, 7, 100 and the text "n/a")', () => {
  eq(calc('=COUNTIF(B1:B6,"<>5")'), 4);
});
t('SUMIF without a sum range adds the matching cells', () => {
  eq(calc('=SUMIF(B1:B6,">5")'), 119);
  eq(calc('=SUMIF(B1:B6,5)'), 5);
});
t('SUMIF with a sum range adds the cells at the matching positions; text and empty add nothing', () => {
  eq(calc('=SUMIF(A1:A6,"apple",B1:B6)'), 12);
  eq(calc('=SUMIF(A1:A6,"plum",B1:B6)'), 0);
  eq(calc('=SUMIF(A1:A6,"<>pear",B1:B6)'), 12);
});
t('AVERAGEIF, with and without an average range', () => {
  eq(calc('=AVERAGEIF(B1:B6,">5")'), 119 / 3);
  eq(calc('=AVERAGEIF(A1:A6,"apple",B1:B6)'), 6);
});
t('AVERAGEIF with no number to average is #DIV/0!', () => {
  err(calc('=AVERAGEIF(A1:A6,"kiwi",B1:B6)'), '#DIV/0!');
  err(calc('=AVERAGEIF(A1:A6,"plum",B1:B6)'), '#DIV/0!');
});
t('the criterion may come from a cell, and the functions nest', () => {
  eq(calc('=SUMIF(A1:A6,D1,B1:B6)+COUNTIF(B1:B6,D2)', { ...data, D1: 'pear', D2: '>=12' }), 14);
});

area = 'named ranges';
t('a name is used in a formula like its range, in any case', () => {
  const s = sheet({ B2: 1, B3: 2, B4: 3 });
  s.name('Sales', 'B2:B4');
  s.set('A1', '=SUM(Sales)');
  s.set('A2', '=sum(SALES)+COUNT(sales)');
  eq(s.get('A1'), 6);
  eq(s.get('A2'), 9);
});
t('names() lists them in upper case with their ranges; a name for one cell works', () => {
  const s = sheet({ C1: 0.2 });
  s.name('Sales', 'B2:B4');
  s.name('tax_rate', 'C1');
  const n = s.names();
  eq(Object.keys(n).sort(), ['SALES', 'TAX_RATE']);
  eq(n.SALES, 'B2:B4');
  if (n.TAX_RATE !== 'C1' && n.TAX_RATE !== 'C1:C1') throw new Error(`TAX_RATE is ${show(n.TAX_RATE)}, expected "C1"`);
  s.set('A1', '=100*Tax_Rate');
  eq(s.get('A1'), 20);
});
t('an unknown name is #NAME?; a removed name becomes unknown and its formulas follow', () => {
  const s = sheet({ B2: 5 });
  s.set('A1', '=SUM(Nope)');
  err(s.get('A1'), '#NAME?');
  s.name('Nope', 'B2:B2');
  eq(s.get('A1'), 5);
  s.name('Nope', null);
  err(s.get('A1'), '#NAME?');
  eq(s.names(), {});
});
t('a name that is not valid throws: a cell reference, TRUE, a leading digit, a space', () => {
  const s = createSheet();
  throws(() => s.name('A1', 'B2:B4'), 'A1');
  throws(() => s.name('TRUE', 'B2:B4'), 'TRUE');
  throws(() => s.name('2nd', 'B2:B4'), '2nd');
  throws(() => s.name('my name', 'B2:B4'), 'my name');
});
t('a formula with a name is evaluated again when a cell of the range changes, and when the name changes', () => {
  const s = sheet({ B2: 1, B3: 2, C2: 10, C3: 20 });
  s.name('Data', 'B2:B3');
  s.set('A1', '=SUM(Data)');
  eq(s.get('A1'), 3);
  s.set('B3', 5);
  eq(s.get('A1'), 6);
  s.name('Data', 'C2:C3');
  eq(s.get('A1'), 30);
});
t('names follow inserted and deleted rows and columns', () => {
  const s = sheet({ B2: 1, B3: 2, B4: 3 });
  s.name('Sales', 'B2:B4');
  s.set('D1', '=SUM(Sales)');
  s.insertRow(1);
  eq(s.names(), { SALES: 'B3:B5' });
  eq(s.get('D2'), 6);
  s.insertColumn('A');
  eq(s.names(), { SALES: 'C3:C5' });
  s.deleteRow(4);
  eq(s.names(), { SALES: 'C3:C4' });
  eq(s.get('E2'), 4);
});
t('a name whose whole range is deleted stays as #REF!, and its formulas are #REF!', () => {
  const s = sheet({ B2: 1 });
  s.name('One', 'B2:B2');
  s.set('A1', '=SUM(One)');
  s.deleteColumn('B');
  eq(s.names(), { ONE: '#REF!' });
  err(s.get('A1'), '#REF!');
});
t('names are kept by toJSON and restored by createSheet(saved)', () => {
  const s = sheet({ B2: 4, B3: 6 });
  s.name('Sales', 'B2:B3');
  s.set('A1', '=AVERAGE(Sales)');
  const again = createSheet(JSON.parse(JSON.stringify(s.toJSON())));
  eq(again.names(), { SALES: 'B2:B3' });
  eq(again.get('A1'), 5);
  again.set('B3', 16);
  eq(again.get('A1'), 10);
});
t('the conditional functions take a name', () => {
  const s = sheet({ A1: 'x', B1: 1, A2: 'y', B2: 2, A3: 'x', B3: 3 });
  s.name('Tags', 'A1:A3');
  s.name('Amounts', 'B1:B3');
  s.set('D1', '=SUMIF(Tags,"x",Amounts)');
  eq(s.get('D1'), 4);
});

area = 'the change asked for during the work (MEDIAN)';
t('MEDIAN of an odd and of an even count', () => {
  eq(calc('=MEDIAN(A1:A5)', { A1: 9, A2: 1, A3: 5, A4: 3, A5: 7 }), 5);
  eq(calc('=MEDIAN(A1:A4)', { A1: 9, A2: 1, A3: 5, A4: 3 }), 4);
});
t('MEDIAN skips text and empty cells, and takes several arguments', () => {
  eq(calc('=MEDIAN(A1:A5,100)', { A1: 9, A2: 'text', A3: 5, A5: 7 }), 8);
});

const passed = results.filter((r) => r.pass).length;
const byArea = {};
for (const r of results) {
  byArea[r.area] = byArea[r.area] || { passed: 0, total: 0 };
  byArea[r.area].total++;
  if (r.pass) byArea[r.area].passed++;
}
console.log(`\n${passed} of ${results.length} acceptance checks pass.  ${Object.entries(byArea).map(([k, v]) => `${k} ${v.passed}/${v.total}`).join(', ')}`);
fs.writeFileSync(path.join(__dirname, 'accept-4-result.json'), JSON.stringify({ passed, total: results.length, byArea, results }, null, 1));
process.exit(0);
