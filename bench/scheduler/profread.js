// Reads a CPU profile of the engine: where its one thread spent its time, and what it was doing in
// each long stretch without a pause (those are the stalls the page feels).
//   node profread.js <file.cpuprofile> [stall threshold ms]
const fs = require('fs');
const path = require('path');
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const STALL = Number(process.argv[3] || 200) * 1000;
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const parent = new Map();
for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id);
const name = (n) => `${n.callFrame.functionName || '(anonymous)'} ${path.basename(n.callFrame.url || '') || '(native)'}${n.callFrame.lineNumber >= 0 ? `:${n.callFrame.lineNumber + 1}` : ''}`;
const idle = (n) => ['(idle)', '(program)'].includes(n.callFrame.functionName);
/** The nearest frame of the app's own code on a sample's stack (the cause, not the native leaf). */
const ownFrame = (id) => {
  for (let cur = id; cur != null; cur = parent.get(cur)) {
    const n = byId.get(cur);
    const url = n.callFrame.url || '';
    if (url && !url.startsWith('node:') && !/node_modules/.test(url)) return name(n);
  }
  return name(byId.get(id));
};
const self = new Map();
const own = new Map();
let busy = 0;
let total = 0;
// Stretches of work with no idle sample between them.
const stalls = [];
let run = null;
for (let i = 0; i < p.samples.length; i++) {
  const dt = p.timeDeltas[i] || 0;
  const n = byId.get(p.samples[i]);
  total += dt;
  if (idle(n)) {
    if (run && run.us >= STALL) stalls.push(run);
    run = null;
    continue;
  }
  busy += dt;
  const k = name(n);
  self.set(k, (self.get(k) || 0) + dt);
  const o = ownFrame(p.samples[i]);
  own.set(o, (own.get(o) || 0) + dt);
  if (!run) run = { at: total, us: 0, own: new Map() };
  run.us += dt;
  run.own.set(o, (run.own.get(o) || 0) + dt);
}
if (run && run.us >= STALL) stalls.push(run);
const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([f, us]) => `  ${(us / 1000).toFixed(0).padStart(7)} ms  ${f}`).join('\n');
console.log(`profile: ${(total / 1e6).toFixed(1)} s, busy ${(busy / 1e6).toFixed(1)} s (${((busy / total) * 100).toFixed(0)}% of one thread)`);
console.log(`stretches of ${STALL / 1000} ms or more without a pause: ${stalls.length}, ${(stalls.reduce((n, s) => n + s.us, 0) / 1e6).toFixed(1)} s in all, the longest ${(Math.max(0, ...stalls.map((s) => s.us)) / 1000).toFixed(0)} ms`);
console.log("\nby the app's own function that was running (time including what it calls):");
console.log(top(own, 14));
console.log('\nby the exact function on top (self time):');
console.log(top(self, 12));
console.log('\nthe longest stalls, and what ran in each:');
for (const s of stalls.sort((a, b) => b.us - a.us).slice(0, 8)) console.log(`  at ${(s.at / 1e6).toFixed(1)} s, ${(s.us / 1000).toFixed(0)} ms: ${[...s.own].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f, us]) => `${f} ${(us / 1000).toFixed(0)}ms`).join(' | ')}`);
