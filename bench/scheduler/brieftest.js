// Index speed on a project, and what a coder's first message now holds (no model).   node brieftest.js <server/src> <project>
const path = require('path');
process.env.TENTACODE_DATA_DIR = path.join(__dirname, `index-data-${Date.now()}`);
const I = require(path.join(process.argv[2], 'code-index.js'));
const A = require(path.join(process.argv[2], 'deep-agent.js'));
const root = path.resolve(process.argv[3]);
let t = Date.now();
const idx = I.projectIndex(root, { maxAgeMs: 0 });
console.log('index, nothing kept:', Date.now() - t, 'ms,', idx.files.size, 'files,', idx.read, 'read');
t = Date.now();
I.projectIndex(root, { maxAgeMs: 0 });
console.log('index again:', Date.now() - t, 'ms');
const real = require('../bench/ui2-result-1797392341257.json').find((x) => x.name === 'agents').dispatch;
for (const id of ['m2', 'm6']) {
  const m = real.modules.find((x) => x.id === id);
  const step = { id: m.id, title: m.title, files: m.owns, reads: m.reads, spec: m.task, check: real.check, agent: true };
  for (const ownWhole of [false, true]) {
    t = Date.now();
    const msg = A.firstMessage({ step, request: '(request)', root, steps: [step], ownWhole });
    console.log(`${id} ${ownWhole ? 'chat coder' : 'cli coder '} first message: ${msg.length} chars, ${Date.now() - t} ms`);
    if (id === 'm6' && !ownWhole) {
      const i = msg.indexOf('The code your task names');
      console.log(i < 0 ? '(no named code)' : msg.slice(i, i + 700));
      const j = msg.indexOf('OUTLINE');
      console.log(j < 0 ? '(no outline)' : msg.slice(j, j + 600));
    }
  }
}
