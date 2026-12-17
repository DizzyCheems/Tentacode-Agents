// The score sheet of the two UI runs: time, cost, loops per step, and what the change contains.
//   node uieval.js <ui-result-*.json>
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const arms = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : `${Math.round(n / 1e3)}K`);
const usd = (n) => `$${Number(n || 0).toFixed(n < 0.01 ? 4 : 3)}`;
for (const a of arms) {
  console.log(`\n================ ${a.name} ================`);
  if (a.error) {
    console.log('ERROR', a.error);
    continue;
  }
  const r = a.audit.reports?.[a.audit.reports.length - 1];
  const cwd = path.join(__dirname, 'ui', a.name);
  console.log(`coders: ${a.coders.size} x ${a.coders.chain.map((w) => `${w.model}${w.effort ? ` (${w.effort})` : ''}`).join(' > ')}`);
  console.log(`time: ${Math.round(a.wallMs / 1000)} s wall${r ? ` (the turn itself ${Math.round(r.durationMs / 1000)} s)` : ''}`);
  if (r) {
    const t = r.totals;
    console.log(`cost: ${usd(t.costUsd)} in all = Claude ${usd(t.costUsd - (t.workerCostUsd || 0))} + workers ${usd(t.workerCostUsd)}${t.workerUnpriced ? ' (workers on a subscription: no price)' : ''}; the same tokens at Opus prices ${usd(t.opusUsd)}`);
    console.log(`tokens: ${k(t.tokens)} in all, worker tokens ${k(t.workerTokens || 0)}`);
    for (const g of r.agents) console.log(`   ${g.agent.padEnd(34)} ${String(g.model).padEnd(26)} requests ${String(g.messages).padStart(3)}  in ${k(g.input + g.cacheRead + g.cacheWrite5m + g.cacheWrite1h).padStart(6)}  out ${k(g.output).padStart(5)}  ${usd(g.costUsd)}${g.step ? `  steps ${g.step}` : ''}`);
    const L = r.loop;
    if (L) {
      console.log(`loop: ${L.passed} of ${L.steps} steps pass; ${L.attempts} checks run, ${L.failed} failed, ${L.timeouts} timed out, ${L.unavailable} unavailable`);
      for (const s of L.detail?.steps || []) {
        const byCoder = s.attempts.filter((x) => x.by === 'coder');
        const fails = byCoder.filter((x) => !x.pass).length;
        console.log(`   ${s.id.padEnd(4)} ${String(s.files).padEnd(44)} coder tries ${byCoder.length} (${fails} failed)  ${s.attempts.map((x) => `${x.by[0]}:${x.kind}`).join(' ')}  ${s.coder ? s.coder.model : ''}`);
      }
    }
    // The pool's own record: how long each request took.
    const calls = (r.actions || []).filter((x) => x.role === 'worker');
    if (calls.length) console.log(`worker requests: ${calls.length}`);
  }
  console.log(`lead: ${a.lead.map((x) => `+${x.at}s ${x.label}`).join(' | ')}`);
  console.log(`permissions asked: ${a.permissions.length ? a.permissions.join(', ') : 'none'}`);
  console.log(`build: ${a.build.ok ? 'ok' : 'FAILED'}${a.build.ok ? '' : `\n   ${a.build.tail.join('\n   ')}`}`);
  console.log(`changed:\n   ${a.changed.join('\n   ')}`);
  // What the change contains, counted on the added lines only.
  const diff = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--cached', '-U0', '--', '.', ':(exclude)test', ':(exclude)web/test', ':(exclude)**/*.test.js'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '';
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1));
  const removed = diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  const count = (re) => added.filter((l) => re.test(l)).length;
  console.log(`added ${added.length} lines, removed ${removed.length} (tests not counted)`);
  console.log(`   transition: ${count(/\btransition(-\w+)?\s*:/)} | @keyframes: ${count(/@keyframes/)} | animation: ${count(/\banimation(-\w+)?\s*:/)} | prefers-reduced-motion: ${count(/prefers-reduced-motion/)} | :focus-visible: ${count(/focus-visible/)} | box-shadow: ${count(/box-shadow/)}`);
  console.log(`   mentions of dropdown/menu/popover/select in added lines: ${count(/dropdown|menu|popover|select/i)}`);
  console.log(`   characters outside plain text in added lines (emoji check): ${added.filter((l) => /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(l)).length}`);
}
