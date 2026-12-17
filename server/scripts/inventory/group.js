// Groups the per-folder evidence into workstreams and adds the activity mix of
// the requests attributed to each (a request belongs to the app changed next).
const fs = require('fs');
const path = require('path');
const S = process.argv[2];
const { roots, days, sshHosts, sshCalls } = JSON.parse(fs.readFileSync(path.join(S, 'roots.json'), 'utf8'));
const sessions = JSON.parse(fs.readFileSync(path.join(S, 'prompts.json'), 'utf8'));

const GROUPS = [
  ['RJ Tech inventory system', 'client', /htdocs\/inventory-system|Inventory-Warehousing|Downloads\/RJ Tech/i],
  ['JMJR FiberNet client portal', 'client', /Web-Portal-Network-API|wifi-portal|JMJR-BILLING|LibreQOS/i],
  ['Family Tree web app (+ Android)', 'client', /Family-Tree|family-tree/i],
  ['ITAP registration form (+ Android)', 'client', /ITAP-FORM|itap-form|itapmindanao/i],
  ['Jera Sports (job orders, NAS, sublimation/upscaling)', 'client', /Jera-Sports|sublimation-studio|JO_0|popopsports/i],
  ['Kabalikat organization app (+ Android)', 'client', /Kabalikat/i],
  ['HOA system', 'client', /htdocs\/HOA-System/i],
  ['HRIS family (NW HRIS, DenLa biometric, 4C-JOMAS)', 'client', /htdocs\/HRIS|www\/HRIS|DenLaAttendance|4C-JOMAS|JOMAS|BiometricDemo|Attendance-GeoFencing/i],
  ['Small client tools (quote generators, NAJF, homework-drop, Gigxee)', 'client', /Qoute|Qoutation|homework-drop|NAJF|najf-web|gigxee/i],
  ['Trust app (admin, backend, mobile)', 'product', /htdocs\/todoapp-sample|trust-demo/i],
  ['Gold trading system (charting app, MQL5 Expert Advisor)', 'trading', /Gold|MetaTrader|MT5-STRAT|gold-decision|FX-Expert/i],
  ['Personal finance tools (budget, portfolio simulators)', 'trading', /Budget-Planner|Finance-Analysts|portfolio-simulator|Investment-Journal/i],
  ['AI / ML research (AttentionStream, CacheWeaver, papers)', 'research', /AttentionStream|CacheWeaver|Context-Engine|context-vault|manifold-playground|roleplay-engine|Phase-Governed|~\/Documents$|Knowledge Distillation|AI-Researcher/i],
  ['Agent products (ZeroTouch/WorkM8, Tentacode, agent-panel)', 'product', /ZeroTouch|WorkM8|Agent Workspace|WORKSPACE\/Agent|agent-panel|Claude-Toolkit|open-computer-use/i],
  ['AI media generation (Ad Studio, anime pipeline)', 'product', /ad-studio/i],
  ['Game modding (MHFU, MH Rise, Ace Combat, Diablo)', 'hobby', /PSP-games-mod|Games\/|PPSSPP/i],
  ['Tentacit (label site, rhythm game)', 'product', /PROJECTS\/Tentacit|tentacit\.justinemind/i],
  ['GuideGrade (Flutter OMR grading)', 'product', /GuideGrade|flutter-ocr-grading|guidegrade-omr/i],
  ['Portfolio and web pages (portfolio-blog, Jasmine, pgh-laboratory)', 'product', /portfolio-blog|Jasmine-Portfolio|frontend-skills|pgh-laboratory|justinemind\.com/i],
  ['Career and personal documents', 'personal', /Downloads\/Applications|Product-Ideas|LIFE TIPS|Downloads \(loose|PROJECTS \(loose|Desktop|~\/Downloads|Programmed_Schedule|NWDI/i],
  ['Memory and configuration upkeep', 'meta', /~\/\.claude/i],
  ['Throwaway scripts (patching, probing, testing)', 'meta', /\(scratchpad\)|c:\/tmp|\/c\/tmp|^\/tmp/i],
];
const groupOf = (root) => (GROUPS.find(([, , re]) => re.test(root)) || [null])[0];

const ACT = [
  ['Build a feature', /\badd\b|implement|\bcreate|\bbuild|make (a|an|the|me|it)|let'?s (make|create|build|add|do)|incorporat|integrat|new (feature|module|page|tab)/i],
  ['Fix a bug / troubleshoot', /\bfix|\bbug|error|issue|not working|doesn'?t work|does not work|broken|troubleshoot|problem|\bfail|crash|wrong|missing|why (is|does|are|did)/i],
  ['UI / visual design', /\bui\b|design|layout|theme|colou?r|responsive|modern|animation|presentable|appeal|font|\bcss\b|styl|button|card|icon/i],
  ['Data check / database', /validat|database|\bquery|\bsql\b|migration|records?\b|payroll|billing|attendance|export|excel|\bcsv\b|compute/i],
  ['Deploy / server / git', /deploy|\bpush|commit|\bgit\b|github|production|server|\bssh\b|\bhost|\bsync|synch|apache|upload|cloud/i],
  ['Review / audit / inspect', /audit|review|inspect|evaluat|verify|assess|analy[sz]e|explore|check (on |if |this |the )/i],
  ['Research / feasibility', /research|\bsearch|look (for|up)|compare|market|feasib|possible|recommend|do you know|\bstudy/i],
  ['Document / report / HTML', /html (file|report|panel)|document|\breport|proposal|description|write ?up|summar|\bpdf\b|docx|readme|presentation|enumerate/i],
  ['Plan / design a system', /\bplan|roadmap|brainstorm|let'?s think|strategy|organize|prioriti|architecture|framework/i],
  ['Test / run / verify in the app', /\btest|launch|run (it|the|this)|screenshot|simulat|try (it|this|out)|preview/i],
  ['Relay a client or admin request', /admin (is|said|asked|wants)|the client|\bsir\b|statement of|asking (why|if)/i],
  ['Mobile (Android / Flutter)', /android|\bapk\b|flutter|mobile app|kotlin|play store|webview/i],
  ['ML experiment / model work', /\btrain|dataset|benchmark|accuracy|\bloss\b|epoch|inference|\bgpu\b|checkpoint|weights/i],
  ['Draft a message or letter', /draft|reply (for|to)|\bemail|cover letter|resume/i],
  ['Trading decision / market read', /\btrade|scalp|entry|stop ?loss|take ?profit|\blot\b|candle|position|\bbuy\b|\bsell\b|xau|gold price/i],
];

const G = new Map(GROUPS.map(([name, kind]) => [name, { name, kind, changes: 0, reads: 0, shells: 0, sub: 0, conv: new Set(), ext: {}, start: null, end: null, roots: [], prompts: 0, acts: {} }]));
const loose = [];
for (const r of roots) {
  const g = G.get(groupOf(r.name));
  if (!g) { if (r.edits + r.writes > 0) loose.push(`${r.name} (${r.edits + r.writes})`); continue; }
  g.changes += r.edits + r.writes; g.reads += r.reads; g.shells += r.shells; g.sub += r.subagentEdits;
  r.sessions.forEach((id) => g.conv.add(id));
  for (const [e, n] of Object.entries(r.ext)) g.ext[e] = (g.ext[e] || 0) + n;
  if (r.start && (!g.start || r.start < g.start)) g.start = r.start;
  if (r.end && (!g.end || r.end > g.end)) g.end = r.end;
  if (r.edits + r.writes + r.shells >= 3) g.roots.push(r.name);
}
const actsAll = {};
let total = 0; let unattributed = 0;
const samples = {};
for (const s of sessions) {
  if (/crewtest|livetest/.test(String(s.cwd))) continue;
  for (const p of s.prompts) {
    total++;
    const g = G.get(groupOf(p.root || ''));
    if (g) g.prompts++; else unattributed++;
    for (const [a, re] of ACT) {
      if (!re.test(p.text)) continue;
      actsAll[a] = (actsAll[a] || 0) + 1;
      if (g) g.acts[a] = (g.acts[a] || 0) + 1;
      (samples[a] = samples[a] || []).push(p.text);
    }
  }
}
const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(' · ');
const out = [...G.values()].map((g) => ({ ...g, conv: g.conv.size }));
for (const g of out.sort((a, b) => b.changes - a.changes)) {
  console.log(`\n[${g.kind}] ${g.name}\n  ${g.changes} file changes (${g.sub} by subagents) · ${g.reads} reads · ${g.shells} shell · ${g.conv} conversations · ${g.prompts} requests · ${String(g.start).slice(0, 10)} → ${String(g.end).slice(0, 10)}\n  files: ${top(g.ext, 8)}\n  activity: ${top(g.acts, 7)}\n  folders: ${g.roots.slice(0, 12).join(' | ')}`);
}
console.log(`\nrequests: ${total} total, ${unattributed} not followed by a file change in a known app`);
console.log('activities overall:'); for (const [a, n] of Object.entries(actsAll).sort((x, y) => y[1] - x[1])) console.log(`  ${String(n).padStart(5)}  ${a}`);
console.log('ungrouped folders with changes:', loose.join(' | '));
console.log('ssh: ', sshHosts, 'distinct hosts,', sshCalls, 'commands');
const activeDays = Object.keys(days).length;
console.log('days with file changes:', activeDays, '· busiest:', Object.entries(days).map(([d, o]) => [d, Object.values(o).reduce((a, b) => a + b, 0), Object.keys(o).length]).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => `${x[0]} (${x[1]} changes, ${x[2]} apps)`).join(', '));
const multi = Object.values(days).filter((o) => Object.keys(o).filter((k) => groupOf(k) && !/meta/.test(GROUPS.find((x) => x[0] === groupOf(k))[1])).length >= 3).length;
console.log('days touching 3 or more different apps:', multi);
console.log('\nsample requests per activity:');
for (const [a, list] of Object.entries(samples)) { const pick = [list[Math.floor(list.length * 0.21)], list[Math.floor(list.length * 0.67)]]; console.log(` ${a}:`); pick.forEach((t) => console.log('    - ' + String(t).slice(0, 150))); }
fs.writeFileSync(path.join(S, 'workstreams2.json'), JSON.stringify({ groups: out, actsAll, total, unattributed, sshHosts, sshCalls, activeDays, multi }, null, 1));
