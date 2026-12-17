// Builds RESULTS.html (and results/summary.json) in <Downloads>/Tentacode-Hydrogen-Tests from what
// each run left in results/<task>/ and the acceptance results in acceptance/.
//   node report.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const OUT = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests');
const TASKS = [
  { n: 1, dir: '1-formula-engine', kind: 'New project from an empty folder', title: 'Spreadsheet formula engine', what: 'A formula language (parser with Excel precedence, 18 functions), dependency tracking with exact recalculation counts, cycle detection, rewriting formulas when rows are inserted or deleted, a CSV command, tests.' },
  { n: 2, dir: '2-split-scheduler', kind: 'Difficult edit of real code', title: 'Split the 1,337-line Scheduler into modules', what: "Tentacode's own server/src/loop-mcp.js, split into files of at most 450 lines with shared state kept single, and not one answer of the MCP server allowed to change." },
  { n: 3, dir: '3-index-scanner', kind: 'Difficult edit of real code', title: 'A real scanner inside the code index', what: "Tentacode's own server/src/code-index.js: replace the indentation guess for where a definition ends with a scanner that understands strings, template literals, comments and regular expressions, in ten languages; add Markdown and JSON; break nothing." },
  { n: 4, dir: '4-feature-with-pm', kind: 'A feature added to existing code, while a project manager writes to the crew', title: 'Columns, conditional functions and named ranges', what: 'Three additions to the formula engine of task 1 (insertColumn and deleteColumn, SUMIF / COUNTIF / AVERAGEIF, named ranges that follow inserted and deleted rows and columns). During the work the project manager sent five messages: four questions about progress and one change to the work.' },
  { n: 5, dir: '5-formula-engine-rerun', kind: 'Task 1 again, after the changes of the same day', title: 'Spreadsheet formula engine, run again', what: 'The same request as task 1, word for word, in a new empty folder, on the app as it stood at 14:52 UTC.' },
  { n: 6, dir: '6-feature-with-pm-rerun', kind: 'Task 4 again, after the changes of the same day', title: 'Columns, conditional functions and named ranges, run again', what: 'The same request as task 4, word for word, from the same starting code, with the project manager\'s messages sent at the same times, on the app as it stood at 14:52 UTC.' },
];
const notes = fs.existsSync(path.join(__dirname, 'notes.json')) ? JSON.parse(fs.readFileSync(path.join(__dirname, 'notes.json'), 'utf8')) : {};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mmss = (s) => `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
const num = (n) => Number(n || 0).toLocaleString('en-US');
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
const md = (t) =>
  esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

const summary = [];
const sections = [];
for (const T of TASKS) {
  const res = path.join(OUT, 'results', T.dir);
  const run = JSON.parse(read(path.join(res, 'run.json')) || 'null');
  if (!run) continue;
  const acc = JSON.parse(read(path.join(OUT, 'acceptance', `accept-${T.n}-result.json`)) || 'null');
  const log = (read(path.join(res, 'coders-log.jsonl')) || '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // One report per turn of the lead: a run with a second turn has two.
  const reports = run.audit?.reports || [];
  const rep = { totals: { opusUsd: reports.reduce((n, r) => n + (r.totals?.opusUsd || 0), 0) }, models: reports.flatMap((r) => r.models || []) };
  const opus = { costUsd: rep.models.filter((m) => /opus/.test(m.model)).reduce((n, m) => n + (m.costUsd || 0), 0) };
  const gem = (rep.models || []).filter((m) => m.worker);
  const opusCost = run.turns ? run.turns.reduce((n, t) => n + (t.costUsd || 0), 0) : run.result?.costUsd ?? opus.costUsd ?? 0;
  const pm = run.pm || [];
  const pmHtml = pm.length
    ? `<h3>The project manager's messages during the work</h3>
<table><thead><tr><th>When</th><th>Message</th><th>Reply after</th><th>Who dealt with it</th><th>The reply</th></tr></thead><tbody>
${pm
  .map((m) => `<tr><td class="r">+${mmss(m.at)}</td><td>${esc(m.text)}</td><td class="r">${m.skipped ? '' : m.replyMs ? `<b>${(m.replyMs / 1000).toFixed(1)} s</b>` : m.sentIdle ? 'the lead, at once' : 'no reply'}</td><td>${m.skipped ? `not sent: ${esc(m.skipped)}` : m.sentIdle ? 'the lead (it was free)' : m.forLead ? 'desk: passed to the lead' : m.replyMs ? `desk${m.model ? '' : ' (no model, the board itself)'}` : ''}</td><td><small>${esc(m.reply || '')}${m.facts ? `<br><i>board at that moment: ${m.facts.done} of ${m.facts.parts} parts done, ${m.facts.working} being worked on, ${m.facts.held} held, ${m.facts.waiting} waiting, ${m.facts.notStarted} not started; ${m.facts.failedRuns} of ${m.facts.checkRuns} check runs failed</i>` : ''}</small></td></tr>`)
  .join('\n')}
</tbody></table>`
    : '';
  const gemTokens = gem.reduce((n, m) => n + m.input + m.cacheRead + m.output, 0);
  const gemNew = gem.reduce((n, m) => n + m.input + m.output, 0);
  const wall = Math.round((run.wallMs || 0) / 1000);
  // The coders, module by module, in the order they were handed out.
  const mods = [];
  let round = 0;
  const lastOf = new Map();
  for (const d of run.dispatches) {
    round++;
    for (const m of d.input.modules) {
      const row = { round, id: m.id, title: m.title || '', owns: m.owns, after: m.after || [], task: m.task, check: m.check || d.input.check, turns: 0, modelMs: 0, in: 0, out: 0, checks: 0, result: 'not finished', notes: [] };
      mods.push(row);
      lastOf.set(m.id, row);
    }
  }
  const t0 = log.length ? log[0].at : 0;
  const order = mods.slice();
  const cursor = new Map();
  const rowFor = (id, at) => {
    // An event belongs to the latest dispatch of that module that had already been made.
    const rows = order.filter((r) => r.id === id);
    if (!rows.length) return null;
    const rel = (at - (run.started || t0)) / 1000;
    let pick = rows[0];
    for (const r of rows) if (run.dispatches[r.round - 1].at <= rel + 5) pick = r;
    cursor.set(id, pick);
    return pick;
  };
  let strays = 0;
  for (const e of log) {
    const r = e.step && e.step !== 'map' ? rowFor(e.step, e.at) : null;
    if (e.t === 'stray') strays++;
    if (!r) continue;
    if (e.t === 'call') {
      r.turns++;
      r.modelMs += e.ms || 0;
      r.in += (e.in || 0);
      r.out += e.out || 0;
    } else if (e.t === 'end') {
      r.checks += e.attempts || 0;
      r.result = e.result;
      r.notes.push(String(e.note || '').split(' | ')[0].slice(0, 120));
    }
  }
  const failedChecks = mods.reduce((n, r) => n + Math.max(0, r.checks - (r.result === 'pass' ? 1 : 0)), 0);
  const stat = (run.changed || []).slice(-1)[0] || '';
  summary.push({ n: T.n, task: T.title, kind: T.kind, seconds: wall, time: mmss(wall), finished: run.finished, opusUsd: +opusCost.toFixed(2), opusAloneEstimateUsd: +(rep.totals?.opusUsd || 0).toFixed(2), geminiTokens: gemTokens, geminiNewTokens: gemNew, dispatches: run.dispatches.length, modules: new Set(mods.map((m) => m.id)).size, coderTurns: mods.reduce((n, r) => n + r.turns, 0), failedChecks, acceptance: acc ? `${acc.passed} of ${acc.total}` : 'not run', accPassed: acc?.passed, accTotal: acc?.total, changed: stat.trim() });

  const failed = acc ? acc.results.filter((r) => !r.pass) : [];
  const n = notes[T.n] || {};
  sections.push(`
<section id="t${T.n}">
<h2>${T.n}. ${esc(T.title)}</h2>
<p class="kind">${esc(T.kind)}. ${esc(T.what)}</p>
<div class="tiles">
  <div><b>${mmss(wall)}</b><span>from request to the lead's answer</span></div>
  <div><b>$${opusCost.toFixed(2)}</b><span>Opus (the lead${run.turns && run.turns.length > 1 ? `, ${run.turns.length} turns` : ''})</span></div>
  <div><b>${num(gemTokens)}</b><span>Gemini tokens, on the Google subscription (${num(gemNew)} not from cache)</span></div>
  <div class="${acc && acc.passed === acc.total ? 'good' : 'warn'}"><b>${acc ? `${acc.passed} / ${acc.total}` : 'not run'}</b><span>hidden acceptance checks${n.baseline ? ` (it started at ${n.baseline})` : ''}</span></div>
</div>
${n.verdict ? `<p class="verdict">${md(n.verdict)}</p>` : ''}
${(n.points || []).length ? `<ul>${n.points.map((p) => `<li>${md(p)}</li>`).join('')}</ul>` : ''}
${pmHtml}
<h3>How the lead split the work</h3>
<table><thead><tr><th>Round</th><th>Module</th><th>Files it owned</th><th>Coder turns</th><th>Coder time</th><th>Tokens in / out</th><th>Check runs</th><th>Ended</th></tr></thead><tbody>
${mods.map((r) => `<tr><td>${r.round}</td><td><b>${esc(r.id)}</b> ${esc(r.title)}${r.after.length ? `<br><small>after ${esc(r.after.join(', '))}</small>` : ''}</td><td><small>${esc(r.owns.join(', '))}</small></td><td class="r">${r.turns}</td><td class="r">${Math.round(r.modelMs / 1000)} s</td><td class="r">${num(r.in)} / ${num(r.out)}</td><td class="r">${r.checks}</td><td>${esc(r.result)}</td></tr>`).join('\n')}
</tbody></table>
<p class="small">The check the lead chose: <code>${esc(run.dispatches[0]?.input.check || '')}</code>. A module's check runs after each coder turn; "held" means it failed six times in a row and went back to the lead.</p>
<h3>What the lead did, and when</h3>
<p class="timeline">${run.lead.map((l) => `<span><i>+${mmss(l.at)}</i> ${esc(l.label)}</span>`).join('')}</p>
<h3>Hidden acceptance checks</h3>
<p>${acc ? `${acc.passed} of ${acc.total} pass.${acc.byArea ? ` By area: ${Object.entries(acc.byArea).map(([k, v]) => `${esc(k)} ${v.passed}/${v.total}`).join(', ')}.` : ''}` : 'Not run.'}</p>
${failed.length ? `<table><thead><tr><th>Failed check</th><th>What came back</th></tr></thead><tbody>${failed.map((f) => `<tr><td>${esc(f.name)}</td><td><small>${esc(f.detail)}</small></td></tr>`).join('')}</tbody></table>` : ''}
<details><summary>Every check (${acc ? acc.total : 0})</summary><ul class="checks">${acc ? acc.results.map((r) => `<li class="${r.pass ? 'p' : 'f'}">${r.pass ? 'pass' : 'FAIL'} &nbsp; ${r.area ? `[${esc(r.area)}] ` : ''}${esc(r.name)}${r.detail && !r.pass ? ` <small>${esc(r.detail)}</small>` : ''}</li>`).join('') : ''}</ul></details>
<details><summary>The task as it was given</summary><pre>${esc(read(path.join(res, 'task.txt')) || '')}</pre></details>
<details><summary>The lead's final answer</summary><pre>${esc(read(path.join(res, 'lead-final-answer.md')) || '')}</pre></details>
<details><summary>The tasks the lead wrote for each coder</summary>${mods.map((r) => `<h4>Round ${r.round}, ${esc(r.id)} ${esc(r.title)}</h4><pre>${esc(r.task)}</pre>`).join('')}</details>
<p class="small">Files: the code is in <code>${esc(T.dir)}\\</code> (a git repository: <code>git diff --cached</code> shows everything the crew wrote against the starting state). In <code>results\\${esc(T.dir)}\\</code>: <code>changes.diff</code>, <code>run.json</code> (everything recorded), <code>coders-log.jsonl</code> (each coder turn), <code>acceptance-output.txt</code>. ${esc(stat.trim())}.</p>
</section>`);
}

const head = notes.head || {};
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Opus lead with Hydrogen low coders: four hard tasks</title>
<style>
:root { --bg:#fbfaf7; --ink:#1d1c1a; --soft:#5d5a54; --line:#dedad2; --card:#ffffff; --good:#1f6f43; --warn:#9a5b00; --accent:#2f4b7c; }
@media (prefers-color-scheme: dark) { :root { --bg:#161614; --ink:#ecebe6; --soft:#a5a199; --line:#34322e; --card:#1f1e1b; --good:#6fcf97; --warn:#f2b55a; --accent:#9db7e8; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font: 16px/1.55 "Segoe UI", system-ui, sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 40px 24px 80px; }
h1 { font-size: 30px; line-height: 1.2; margin: 0 0 6px; letter-spacing: -0.01em; }
h2 { font-size: 22px; margin: 56px 0 4px; padding-top: 20px; border-top: 1px solid var(--line); }
h3 { font-size: 15px; text-transform: uppercase; letter-spacing: .06em; color: var(--soft); margin: 28px 0 8px; }
h4 { margin: 18px 0 4px; font-size: 15px; }
p { margin: 8px 0; } .lede { color: var(--soft); margin-bottom: 20px; } .kind { color: var(--soft); }
.small, small { font-size: 13px; color: var(--soft); }
table { border-collapse: collapse; width: 100%; margin: 10px 0; font-size: 14px; background: var(--card); }
th, td { border: 1px solid var(--line); padding: 7px 10px; text-align: left; vertical-align: top; }
th { font-weight: 600; font-size: 13px; color: var(--soft); } td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.wrap { overflow-x: auto; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin: 14px 0; }
.tiles div { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
.tiles b { display: block; font-size: 24px; font-variant-numeric: tabular-nums; } .tiles span { font-size: 13px; color: var(--soft); }
.tiles .good b { color: var(--good); } .tiles .warn b { color: var(--warn); }
.verdict { font-size: 17px; border-left: 3px solid var(--accent); padding-left: 12px; margin: 14px 0; }
code, pre { font-family: "Cascadia Mono", Consolas, monospace; font-size: 13px; }
code { background: color-mix(in srgb, var(--line) 55%, transparent); padding: 1px 4px; border-radius: 3px; }
pre { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 12px; overflow-x: auto; white-space: pre-wrap; }
details { margin: 8px 0; } summary { cursor: pointer; color: var(--accent); }
.timeline { display: flex; flex-wrap: wrap; gap: 6px; } .timeline span { background: var(--card); border: 1px solid var(--line); border-radius: 5px; padding: 2px 8px; font-size: 13px; } .timeline i { color: var(--soft); font-style: normal; font-variant-numeric: tabular-nums; }
ul.checks { list-style: none; padding: 0; font-size: 13px; } ul.checks li { padding: 2px 0; } ul.checks .p { color: var(--soft); } ul.checks .f { color: var(--warn); font-weight: 600; }
li { margin: 4px 0; }
a { color: var(--accent); }
</style></head><body><main>
<h1>Opus lead with Hydrogen low coders: four hard tasks</h1>
<p class="lede">Run on 16 December 2026 in the Tentacode app. The lead is Claude Opus 5.5; the coders are Gemini 4 Hydrogen at low effort through the Antigravity program, each working as an agent on one module. One run per task. Each result was scored afterwards by acceptance checks the crew never saw.</p>
${head.verdict ? `<p class="verdict">${md(head.verdict)}</p>` : ''}
<div class="wrap"><table><thead><tr><th>Task</th><th class="r">Time</th><th class="r">Opus cost</th><th class="r">Gemini tokens</th><th class="r">Modules</th><th class="r">Coder turns</th><th class="r">Failed check runs</th><th class="r">Hidden checks passed</th></tr></thead><tbody>
${summary.map((s, i) => `<tr><td><a href="#t${s.n}">${esc(s.task)}</a><br><small>${esc(s.kind)}</small></td><td class="r">${s.time}</td><td class="r">$${s.opusUsd.toFixed(2)}</td><td class="r">${num(s.geminiTokens)}</td><td class="r">${s.modules}${s.dispatches > 1 ? ` <small>in ${s.dispatches} rounds</small>` : ''}</td><td class="r">${s.coderTurns}</td><td class="r">${s.failedChecks}</td><td class="r"><b>${esc(s.acceptance)}</b></td></tr>`).join('\n')}
</tbody></table></div>
${head.compare ? `<h3>Before and after the changes</h3>
<p>${md(head.compare.lede)}</p>
<div class="wrap"><table><thead><tr><th></th><th class="r">Task 1 before</th><th class="r">Task 1 after</th><th class="r">Task 4 before</th><th class="r">Task 4 after</th></tr></thead><tbody>
${head.compare.rows.map((r) => `<tr><td>${md(r[0])}</td>${r.slice(1).map((c, i) => `<td class="r">${i % 2 ? `<b>${esc(c)}</b>` : esc(c)}</td>`).join('')}</tr>`).join('\n')}
</tbody></table></div>
<ul>${head.compare.points.map((p) => `<li>${md(p)}</li>`).join('')}</ul>` : ''}
${(head.points || []).length ? `<h3>What the first four runs show</h3><ul>${head.points.map((p) => `<li>${md(p)}</li>`).join('')}</ul>` : ''}
${(head.limits || []).length ? `<h3>What they do not show</h3><ul>${head.limits.map((p) => `<li>${md(p)}</li>`).join('')}</ul>` : ''}
${(head.found || []).length ? `<h3>Problems in Tentacode these runs exposed</h3><ul>${head.found.map((p) => `<li>${md(p)}</li>`).join('')}</ul>` : ''}
<h3>Checking it yourself</h3>
<p>Each task folder holds the code as the crew left it. The acceptance checks are in <code>acceptance\\</code> and need only Node:</p>
<pre>cd %USERPROFILE%\\Downloads\\Tentacode-Hydrogen-Tests
node acceptance\\accept-1-formula.js 1-formula-engine
node acceptance\\accept-2-split.js   2-split-scheduler acceptance\\original
node acceptance\\accept-3-index.js   3-index-scanner   acceptance\\original
node acceptance\\accept-4-feature.js 4-feature-with-pm</pre>
<p class="small">"Gemini tokens" counts everything the coders sent and received, most of it repeated context served from cache. It is charged to the Google AI Pro subscription, not per token. "Failed check runs" are check runs by a coder that did not pass.</p>
${sections.join('\n')}
</main></body></html>`;
fs.writeFileSync(path.join(OUT, 'RESULTS.html'), html);
fs.writeFileSync(path.join(OUT, 'results', 'summary.json'), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
