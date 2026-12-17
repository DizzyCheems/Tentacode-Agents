// The code index on a real project: how long, what it finds.   node indextest.js <code-index.js> <project root> [file to outline] [name to find]
const path = require('path');
process.env.TENTACODE_DATA_DIR = path.join(__dirname, 'index-data');
const I = require(process.argv[2]);
const root = process.argv[3];
let t = Date.now();
const idx = I.projectIndex(root, { maxAgeMs: 0 });
console.log(`cold (or from disk): ${Date.now() - t} ms, ${idx.files.size} files, ${idx.read} read now, ${[...idx.files.values()].reduce((n, e) => n + e.symbols.length, 0)} symbols`);
t = Date.now();
const again = I.projectIndex(root, { maxAgeMs: 0 });
console.log(`again: ${Date.now() - t} ms, ${again.read} read`);
const withHead = [...idx.files.values()].filter((e) => e.head).length;
console.log(`files with an opening comment: ${withHead} of ${idx.files.size}`);
const by = {};
for (const e of idx.files.values()) by[e.lang] = (by[e.lang] || 0) + 1;
console.log('languages:', JSON.stringify(by));
for (const [p, e] of [...idx.files].slice(0, 400)) {
  if (process.argv[6] !== 'all') break;
  console.log(`${p} (${e.lines}) ${e.head ? `| ${e.head.slice(0, 90)}` : ''}\n    exports: ${e.symbols.filter((s) => s.exported).map(I.short).join(', ').slice(0, 200)}\n    uses: ${e.uses.join(', ').slice(0, 160)}`);
}
if (process.argv[4]) {
  t = Date.now();
  const o = I.outline(root, process.argv[4], { filter: process.argv[7] || '' });
  console.log(`\n--- outline (${Date.now() - t} ms, ${o.length} chars)\n${o}`);
}
if (process.argv[5]) {
  t = Date.now();
  const f = I.find(root, process.argv[5]);
  console.log(`\n--- find ${process.argv[5]} (${Date.now() - t} ms, ${f.length} chars)\n${f}`);
}
