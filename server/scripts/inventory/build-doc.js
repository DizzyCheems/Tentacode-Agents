// Builds docs/work-inventory-and-agent-roster.html from the mined data.
// Figures come from the JSON files; only the wording is written here.
const fs = require('fs');
const path = require('path');
const [, , S, DOCS, OUT_FILE] = process.argv;
const W = JSON.parse(fs.readFileSync(path.join(S, 'workstreams2.json'), 'utf8'));
const T = JSON.parse(fs.readFileSync(path.join(S, 'totals.json'), 'utf8'));
const R = JSON.parse(fs.readFileSync(path.join(S, 'roots.json'), 'utf8'));
const framework = fs.readFileSync(path.join(DOCS, 'agent-orchestration-framework.html'), 'utf8');
const css = /<style>([\s\S]*?)<\/style>/.exec(framework)[1];

const n = (x) => Number(x || 0).toLocaleString('en-US');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const day = (s) => String(s || '').slice(0, 10);
const month = (s) => { const d = new Date(s); return d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }); };
const g = (name) => W.groups.find((x) => x.name.startsWith(name));
const act = (name) => W.actsAll[Object.keys(W.actsAll).find((k) => k.startsWith(name))] || 0;
const extAll = {};
for (const r of R.roots) for (const [e, c] of Object.entries(r.ext)) extAll[e] = (extAll[e] || 0) + c;
const ext = (e) => extAll[e] || 0;
const sh = (k) => T.shell[k] || 0;
const mcp = (k) => T.mcpServers[k] || 0;
const totalChanges = Object.values(extAll).reduce((a, b) => a + b, 0);
const toolCalls = T.mainTools + T.subTools;
const sendPackages = R.roots.filter((r) => /RJ Tech.*(SEND|GUIDE)/i.test(r.name)).length;
const applications = R.roots.find((r) => r.name === 'Downloads/Applications');

// ---------------------------------------------------------------- wording
const KIND = { client: 'Client system', product: 'Own product', trading: 'Trading', research: 'Research', hobby: 'Hobby', personal: 'Personal', meta: 'Housekeeping' };
const DESC = {
  'RJ Tech inventory system': ['Laravel', 'Job orders, FTTH and NAP records, technicians’ field work, pull-out lists, payroll, attendance and loans, billing, digital forms and service reports. Admin requests arrive as chat messages and are answered with “RJ Tech Update … SEND” packages. Deployed to its own server.'],
  'JMJR FiberNet client portal': ['Laravel', 'Client portal with PPPoE and Wi-Fi portal pages, admin expense reports and partner portal, a billing sandbox, production hotfix syncs and deployments.'],
  'Family Tree web app (+ Android)': ['Laravel, Android', 'Family tree the admin builds branch by branch, with search, an exhibit page and registration, plus an Android app. Deployed to a server.'],
  'ITAP registration form (+ Android)': ['Laravel, Kotlin', 'Registration form on Laravel 12, an Android app for it, deployment to a public domain, and backups.'],
  'Jera Sports (job orders, NAS, sublimation/upscaling)': ['Laravel, React, Python', 'Job orders whose images live on a NAS drive, image troubleshooting, a GPU upscaling proposal and the sublimation-studio app (Docker with GPU).'],
  'Kabalikat organization app (+ Android)': ['Laravel, Android', 'Member monitoring and encoding for an organization’s admin, with an Android app.'],
  'HOA system': ['Laravel', 'Billing and fee fixes and inventory management. Its folder was also used to start many unrelated conversations.'],
  'HRIS family (NW HRIS, DenLa biometric, 4C-JOMAS)': ['PHP, Laravel', 'Biometric device integration and attendance sync, checking live Apache sites on a server, a security (CVE) check, and the JOMAS migration and deployment bundles.'],
  'Small client tools (quote generators, NAJF, homework-drop, Gigxee)': ['PHP, HTML', 'Quotation generators, a brand-audit site, a homework drop page and the Gigxee marketplace review.'],
  'Trust app (admin, backend, mobile)': ['TypeScript, Python, HTML', 'Admin, backend and mobile (Android, iOS, web view) apps, flowcharts and solution documents, end-to-end tests and a developer-review prototype. The heaviest user of subagents.'],
  'Gold trading system (charting app, MQL5 Expert Advisor)': ['MQL5, Python, JS', 'A charting and signal web app, an MQL5 Expert Advisor with backtests, a study of another EA’s drawdown, a decision model, and live trade assistance.'],
  'Personal finance tools (budget, portfolio simulators)': ['React', 'A budget planner, a dividend portfolio simulator and a finance-analyst simulation.'],
  'AI / ML research (AttentionStream, CacheWeaver, papers)': ['Python, LaTeX', 'The AttentionStream model and its MCP server, CacheWeaver, Context-Engine and context-vault, a local roleplay LLM stack, architecture studies of other products, and papers in LaTeX.'],
  'Agent products (ZeroTouch/WorkM8, Tentacode, agent-panel)': ['Python, React, Node', 'ZeroTouch and the WorkM8 platform, this app (Tentacode), agent-panel, a Claude toolkit and a trial of open-computer-use.'],
  'AI media generation (Ad Studio, anime pipeline)': ['Laravel, Python', 'The Ad Studio generator and a ComfyUI anime render pipeline.'],
  'Game modding (MHFU, MH Rise, Ace Combat, Diablo)': ['Python, Lua', 'Model extraction, sound and model mods, REFramework scripts, texture packs and helper scripts.'],
  'Tentacit (label site, rhythm game)': ['TypeScript', 'A rhythm game prototype for the label, market research for it, and song uploads to the site.'],
  'GuideGrade (Flutter OMR grading)': ['Flutter (Dart)', 'The answer-sheet grading app, vision-model scan experiments and an accuracy bench.'],
  'Portfolio and web pages (portfolio-blog, Jasmine, pgh-laboratory)': ['HTML, CSS, React', 'Your portfolio site, a digital artist’s portfolio, a skills portal and a maths and physics lab app.'],
  'Career and personal documents': ['Markdown, HTML', 'Résumés, cover letters, an applications tracker, a signed registration form, replies to recruiters and product-idea notes. Also counts loose files saved to Downloads and the Desktop for any project, such as one-off HTML reports.'],
  'Memory and configuration upkeep': ['Markdown', 'Notes Claude keeps between conversations: project facts, decisions and lessons.'],
  'Throwaway scripts (patching, probing, testing)': ['Python, shell', 'One-off scripts written to patch files, probe servers, check data and take screenshots. They serve whichever app was being worked on.'],
};

const rowsWork = W.groups
  .slice()
  .sort((a, b) => b.changes - a.changes)
  .map((x, i) => {
    const [stack, what] = DESC[x.name] || ['', ''];
    const top = Object.entries(x.acts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k.split(' / ')[0].replace(' in the app', '').toLowerCase()).join(', ');
    return `<tr><td class="num">${i + 1}</td><td><b>${esc(x.name)}</b><br /><span class="mini">${KIND[x.kind]} · ${esc(stack)}</span></td><td>${what}${top ? `<br /><span class="mini">Most asked: ${esc(top)}</span>` : ''}</td><td class="num">${n(x.changes)}</td><td class="num">${n(x.conv)}</td><td class="num">${esc(month(x.start))}<br />${esc(month(x.end))}</td></tr>`;
  })
  .join('\n');

const ACT_NOTE = {
  'Build a feature': 'Add a module, page, field or integration to an app that exists.',
  'Deploy / server / git': 'Commit, push, sync production with local, run on a server over SSH, hosting questions.',
  'UI / visual design': 'Make a screen clearer or better looking, usually with a screenshot attached.',
  'Fix a bug / troubleshoot': 'Something is wrong or missing; find why and repair it.',
  'Data check / database': 'Check payroll, attendance, billing or records against what the admin reports, often “just check, change nothing”.',
  'Document / report / HTML': 'Produce an HTML or Markdown document, a description, a proposal, a flowchart.',
  'Research / feasibility': 'Find out whether something is possible, compare options, study a product or paper.',
  'Test / run / verify in the app': 'Launch it, try it, simulate, take a screenshot as proof.',
  'Review / audit / inspect': 'Explore or audit existing code, a module, a git history or a setup.',
  'Relay a client or admin request': 'A message from an admin or client pasted in, often in Hiligaynon or Tagalog, to be turned into work.',
  'Trading decision / market read': 'Read the market, plan an entry, size a position, manage an open trade.',
  'Plan / design a system': 'Plan before coding: architecture, approach, organising what must be done.',
  'Draft a message or letter': 'A reply, an email, a résumé or cover letter.',
  'ML experiment / model work': 'Train or evaluate a model, measure, record findings.',
  'Mobile (Android / Flutter)': 'Build or fix the Android or Flutter side, produce an APK.',
};
const rowsAct = Object.entries(W.actsAll).sort((a, b) => b[1] - a[1]).map(([k, v], i) => `<tr><td class="num">${i + 1}</td><td>${esc(k)}</td><td>${esc(ACT_NOTE[k] || '')}</td><td class="num">${n(v)}</td><td class="num">${Math.round((v / W.total) * 100)}%</td></tr>`).join('\n');

const LANG = [
  ['.blade.php', 'Laravel Blade views'], ['.php', 'PHP'], ['.py', 'Python'], ['.md', 'Markdown notes and docs'], ['.html', 'HTML pages and reports'],
  ['.js', 'JavaScript'], ['.ts', 'TypeScript'], ['.tsx', 'React (TSX)'], ['.jsx', 'React (JSX)'], ['.mq5', 'MQL5 (Expert Advisor)'], ['.xml', 'Android XML'], ['.css', 'CSS'],
  ['.txt', 'Text'], ['.sh', 'Shell scripts'], ['.json', 'JSON'], ['.dart', 'Flutter (Dart)'], ['.mmd', 'Mermaid flowcharts'], ['.kt', 'Kotlin'], ['.gradle', 'Gradle'], ['.tex', 'LaTeX'], ['.lua', 'Lua (game scripts)'], ['.sql', 'SQL'],
];
const rowsLang = LANG.map(([e, label]) => [label, e, ext(e)]).sort((a, b) => b[2] - a[2]).map(([label, e, c]) => `<tr><td>${esc(label)}</td><td><code>${esc(e)}</code></td><td class="num">${n(c)}</td><td class="num">${((c / totalChanges) * 100).toFixed(1)}%</td></tr>`).join('\n');

const servers = [...new Map(R.roots.filter((r) => /^server:/.test(r.name)).map((r) => r.name.replace('server:/var/www/', '').replace(/;$/, '')).filter((x) => x !== 'html').map((x) => [x.toLowerCase(), x])).values()];

// ------------------------------------------------------------ the roster
const B = '<span class="st built">BUILT</span>';
const P = '<span class="st planned">PLANNED</span>';
const D = '<span class="st defined">DEFINED</span>';
const ROSTER = [
  ['Core crew — exists today', [
    ['✦', 'Persona', B, 'The identity of the whole crew: who it works for, what it values, how it speaks. Placed in front of every agent’s instructions; also answers as the crew when spoken to.', 'every agent', 'No edit or shell tools', 'none', 'Sonnet'],
    ['○', 'In My Own Words', B, 'Says the goal back in its own words before anything is planned, and waits for your yes or your correction.', `${n(W.total)} requests typed fast, often with mistakes and mixed languages`, 'No edit or shell tools', 'context-vault only', 'Sonnet'],
    ['◈', 'Planner', B, 'Turns a goal into tasks, each with a check and a file list. Raises questions instead of guessing.', `${n(act('Plan'))} planning requests`, 'No edit or shell tools', 'context-vault only', 'your default'],
    ['◆', 'Builder (general)', B, 'Builds one task in any stack. The fallback when no specialist fits.', `${n(act('Build a feature'))} build requests`, 'auto mode; push and SSH refused', 'none', 'Sonnet'],
    ['◇', 'Verifier', B, 'Reviews one finished task from a fresh context, assuming a bug.', 'every task', 'No editing tools; push and SSH refused', 'none', 'Sonnet'],
  ]],
  ['Tier 1 — client delivery, where most of the work is — written, limits verified', [
    ['▲', 'Request Analyst', D, 'Reads a pasted admin or client message (often Hiligaynon or Tagalog, with screenshots) and writes what is being asked, where in the app it lives, which data it touches, and what must be asked back.', `${n(act('Relay'))} relayed requests`, 'Read-only: no edit, no shell', 'context-vault only', 'your default'],
    ['◆', 'Laravel Builder', D, 'Features and fixes in PHP and Blade, following each app’s own conventions; runs the syntax check and the tests before reporting.', `${n(ext('.blade.php') + ext('.php'))} PHP and Blade changes, most of them in the 9 client systems`, 'auto mode; push and SSH refused', 'none', 'Sonnet'],
    ['■', 'Interface Builder', D, 'Layout and visual work: clearer screens, consistent style, responsive behaviour. Proves each change with a screenshot.', `${n(act('UI'))} design requests, usually with a screenshot attached`, 'auto mode; push and SSH refused', 'none yet; a browser server is a gap', 'Sonnet'],
    ['○', 'Data Auditor', D, 'Checks payroll, attendance, billing and records against what was reported. Answers with the evidence. Never writes.', `${n(act('Data check'))} data requests; ${n(sh('php artisan tinker'))} tinker and ${n(sh('mysqld'))} local database runs`, 'No editing tools; you approve every shell command', 'none yet; a read-only database server is a gap', 'Sonnet'],
    ['△', 'QA Tester', D, 'Uses the running app the way a user would: clicks through the change, reads the console, saves screenshots as proof.', `${n(act('Test'))} test requests; ${n(mcp('Claude_Browser') + mcp('Claude_Preview'))} browser-tool calls`, 'No editing tools; push and SSH refused', 'none yet; a browser server is a gap', 'Sonnet'],
    ['●', 'Release Operator', D, 'Commits, pushes, deploys over SSH, runs migrations, takes a backup first and checks the live site after. Every deploy waits for your approval.', `${n(act('Deploy'))} deploy requests; ${n(sh('git push'))} pushes; ${R.sshHosts} servers; ${servers.length} deployed apps`, 'No editing tools; force-push and hard reset refused; you approve every push, commit, SSH command and migration', 'none', 'your default'],
    ['□', 'Update Writer', D, 'Writes the client-facing update for what changed (the “Update … SEND” packages), descriptions, billing notes and reply drafts in the client’s language.', `${n(act('Draft'))} drafting requests; ${sendPackages} update packages found in Downloads`, 'No shell; writes documents only; sends nothing', 'Claude Docs only', 'Sonnet'],
  ]],
  ['Tier 2 — supporting roles — not written yet', [
    ['✦', 'Bug Investigator', P, 'Reproduces a reported problem and finds the cause before any builder edits code. Hands over the cause, the evidence and the smallest fix.', `${n(act('Fix a bug'))} bug requests`, 'No editing tools', 'context-vault', 'your default'],
    ['◇', 'Code Reviewer', P, 'Audits a module, a git range or a whole setup; security checks. Reports findings, changes nothing.', `${n(act('Review'))} review requests`, 'No editing tools', '—', 'Sonnet'],
    ['◈', 'Researcher', P, 'Web, papers and repositories; compares options; cites every source.', `${n(act('Research'))} research requests; ${n(T.tools.WebSearch)} searches, ${n(T.tools.WebFetch)} page reads`, 'No edit tools outside its notes', 'ai-researcher', 'Sonnet'],
    ['■', 'Technical Writer', P, 'HTML and Markdown documentation, flowcharts, LaTeX, Word and PDF output.', `${n(act('Document'))} document requests; ${n(ext('.md') + ext('.html') + ext('.mmd') + ext('.tex'))} document files changed`, 'Writes documents only', 'Claude Docs', 'Sonnet'],
    ['●', 'Memory Keeper', P, 'At the start, loads what is already known about the project. At the end, records decisions and lessons.', `${n(g('Memory').changes)} memory updates in ${g('Memory').conv} conversations`, 'Writes only to memory', 'context-vault', 'Haiku'],
    ['▲', 'Mobile Packager', P, 'Android wrappers (Kotlin, Gradle) for the Laravel apps, APK builds, and the Flutter app.', `${n(ext('.xml') + ext('.kt') + ext('.gradle') + ext('.java') + ext('.dart'))} Android and Flutter changes; 3 Laravel apps with an Android side`, 'auto mode', '—', 'Sonnet'],
  ]],
  ['Tier 3 — specialist lines and personal work — not written yet', [
    ['◆', 'ML Engineer', P, 'Runs experiments: train, evaluate, measure, write up the finding.', `${n(g('AI / ML').changes)} changes; ${n(act('ML'))} model requests`, 'auto mode', 'attentionstream · ai-researcher', 'your default'],
    ['○', 'Market Analyst', P, 'Reads the market and your account, marks levels, sizes a trade. Cannot place an order.', `${n(act('Trading'))} trading requests; ${n(mcp('mt5-readonly'))} MT5 calls`, 'Read-only; no edit, no shell', 'mt5-readonly', 'your default'],
    ['◆', 'Strategy Developer', P, 'Writes and backtests the Expert Advisor and the charting app.', `${n(ext('.mq5'))} MQL5 changes`, 'auto mode', 'mt5-readonly', 'Sonnet'],
    ['△', 'Reverse Engineer', P, 'Game files, formats and scripts; builds mods.', `${n(g('Game modding').changes)} changes, ${n(g('Game modding').shells)} shell commands`, 'auto mode', 'rea', 'Sonnet'],
    ['□', 'Media Operator', P, 'Drives the image and video generation pipelines.', `${n(g('AI media').changes)} changes`, 'auto mode', '—', 'Sonnet'],
    ['✦', 'Career Assistant', P, 'Résumés, cover letters, forms, recruiter replies, meeting preparation.', `at least 6 conversations; ${n(applications.edits + applications.writes)} changes in the applications folder`, 'Writes documents only', 'Gmail · Google Calendar · Google Drive', 'Sonnet'],
    ['●', 'Workstation Admin', P, 'Disk clean-up, archiving to Drive, installs, sign-in problems. Deleting waits for your approval.', 'at least 5 conversations', 'Deletes and moves gated', 'Google Drive', 'Sonnet'],
  ]],
];
const rosterCount = ROSTER.reduce((c, [, list]) => c + list.length, 0);
const rowsRoster = ROSTER.map(([title, list]) => `<tr class="sep"><td colspan="6">${esc(title)}</td></tr>\n` + list.map(([glyph, name, st, job, evidence, limits, mcps, model]) => `<tr><td><b>${glyph} ${esc(name)}</b><br />${st}</td><td>${job}</td><td>${evidence}</td><td>${esc(limits)}</td><td>${esc(mcps)}</td><td>${esc(model)}</td></tr>`).join('\n')).join('\n');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="dark" />
<title>Tentacode — Work Inventory and Agent Roster</title>
<style>${css}
  .mini { font-size: 12px; color: var(--faint); }
  td.num { text-align: right; font-family: var(--mono); white-space: nowrap; }
  th.r { text-align: right; }
  tr.sep td { padding-top: 22px; font: 700 10.5px var(--sans); letter-spacing: .16em; text-transform: uppercase; color: var(--faint); border-bottom: 1px solid var(--mid); }
  table.wide { max-width: none; }
  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; max-width: 940px; margin: 14px 0 6px; }
  .stat { padding: 12px 14px; border: 1px solid var(--line); border-radius: 4px; background: var(--raised); }
  .stat b { display: block; font: 600 22px var(--mono); }
  .stat span { font-size: 12px; color: var(--faint); }
  @media (max-width: 980px) { .stats { grid-template-columns: repeat(2, 1fr); } }
</style>
</head>
<body>
<div class="layout">
<nav>
  <div class="brand">TENTACODE</div>
  <div class="sub">Work Inventory and Agent Roster<br />Companion to the framework documentation</div>
  <h4>The evidence</h4>
  <a href="#method"><span>01</span>What was analysed</a>
  <a href="#apps"><span>02</span>Every app and line of work</a>
  <a href="#activities"><span>03</span>Every kind of request</a>
  <a href="#stack"><span>04</span>Languages and tools</a>
  <a href="#workflows"><span>05</span>Recurring workflows</a>
  <h4>What it implies</h4>
  <a href="#mcp"><span>06</span>MCP servers</a>
  <a href="#roster"><span>07</span>The agents required</a>
  <a href="#crews"><span>08</span>Which agents work together</a>
  <a href="#decisions"><span>09</span>Decisions for you</a>
</nav>
<main>
<header class="top">
  <div class="kicker">Inventory</div>
  <h1>Work Inventory and Agent Roster</h1>
  <p class="lead">Everything you have done with Claude Code on this computer, counted from the conversation logs, and the agents that work implies. This enumerates; nothing here has been built yet except the three agents marked Built.</p>
  <div class="meta"><span>Logs from ${day(W.groups.reduce((m, x) => (x.start && (!m || x.start < m) ? x.start : m), null))} to ${day(W.groups.reduce((m, x) => (x.end && (!m || x.end > m) ? x.end : m), null))}</span><span>Generated 2 December 2026</span></div>
</header>

<section id="method">
  <h2><span class="n">01</span>What was analysed</h2>
  <p class="intro">Which agents to build should follow from the work that actually gets done, not from a guess at what would be useful. This part counts that work from every Claude Code conversation log on this computer; the roster in <a class="ref" href="#roster">section 0</a> is derived from it.</p>
  <div class="stats">
    <div class="stat"><b>89</b><span>real conversations (17 test runs left out)</span></div>
    <div class="stat"><b>${n(W.total)}</b><span>requests you typed</span></div>
    <div class="stat"><b>${n(toolCalls)}</b><span>tool calls by Claude, ${n(T.subTools)} of them by subagents</span></div>
    <div class="stat"><b>${n(totalChanges)}</b><span>file changes</span></div>
    <div class="stat"><b>${W.activeDays}</b><span>days with file changes</span></div>
    <div class="stat"><b>${W.multi}</b><span>of those days touched 3 or more different apps</span></div>
    <div class="stat"><b>${R.sshHosts}</b><span>servers reached over SSH</span></div>
    <div class="stat"><b>313</b><span>subagent transcripts</span></div>
  </div>
  <h3>How the counting works, and how far to trust it</h3>
  <ul>
    <li><b>Apps (<a class="ref" href="#apps">section 0</a>) are counted from file paths</b> in Claude’s tool calls: every edit, write and read names the file it touched, so each change is assigned to the app that file belongs to. This is reliable. It does not depend on which folder a conversation was started in, which matters: the HOA folder holds 37 conversation logs, but only ${g('HOA').conv} conversations changed HOA files.</li>
    <li><b>Kinds of request (<a class="ref" href="#activities">section 0</a>) are counted by keywords</b> in what you typed. This is approximate. One request can count under several kinds, and typing mistakes hide some. Read the figures as proportions, not exact totals.</li>
    <li><b>Duplicates are removed.</b> A conversation that was forked or continued copies its history; each request and each tool call is counted once.</li>
    <li><b>What is missing:</b> anything done in claude.ai in the browser or on another computer, and Claude Code logs from before May 2026. Work done through a script (a patch script that edits a file) is counted as a script change, not as a change to the app it patched, so the app figures are a floor.</li>
  </ul>
</section>

<section id="apps">
  <h2><span class="n">02</span>Every app and line of work</h2>
  <p class="intro">${W.groups.length} lines of work, ordered by how many file changes Claude made in them. “Conversations” is how many separate conversations changed that app’s files.</p>
  <table class="wide">
    <tr><th style="width:3%"></th><th style="width:25%">Line of work</th><th>What was done</th><th class="r" style="width:8%">File changes</th><th class="r" style="width:8%">Conver&shy;sations</th><th class="r" style="width:9%">First · last</th></tr>
${rowsWork}
  </table>
  <p>Nine of these are client systems, all in PHP and most on Laravel. Together the client systems account for ${n(W.groups.filter((x) => x.kind === 'client').reduce((a, x) => a + x.changes, 0))} of ${n(totalChanges)} file changes.</p>
  <p class="mini">Deployed app folders seen on servers: ${servers.map(esc).join(', ')}.</p>
</section>

<section id="activities">
  <h2><span class="n">03</span>Every kind of request</h2>
  <p class="intro">What you asked for, across all ${n(W.total)} requests. Approximate, and a request can appear in more than one row.</p>
  <table>
    <tr><th style="width:4%"></th><th style="width:26%">Kind of request</th><th>What it looks like in your history</th><th class="r" style="width:9%">Requests</th><th class="r" style="width:8%">Share</th></tr>
${rowsAct}
  </table>
</section>

<section id="stack">
  <h2><span class="n">04</span>Languages and tools</h2>
  <h3>What Claude changed, by file type</h3>
  <table>
    <tr><th>Language or format</th><th style="width:14%">Files</th><th class="r" style="width:12%">Changes</th><th class="r" style="width:10%">Share</th></tr>
${rowsLang}
  </table>
  <h3>What Claude ran</h3>
  <table>
    <tr><th style="width:30%">Tool</th><th>Used for</th><th class="r" style="width:12%">Calls</th></tr>
    <tr><td>Shell (Bash and PowerShell)</td><td>Everything below, plus searching and reading files</td><td class="num">${n(T.tools.Bash + T.tools.PowerShell)}</td></tr>
    <tr><td>&nbsp;&nbsp;Python scripts</td><td>Patching files, checking data, probing servers</td><td class="num">${n(sh('python'))}</td></tr>
    <tr><td>&nbsp;&nbsp;Git</td><td>${n(sh('git add'))} add, ${n(sh('git commit'))} commit, ${n(sh('git push'))} push, ${n(sh('git fetch'))} fetch</td><td class="num">${n(Object.entries(T.shell).filter(([k]) => k.startsWith('git ')).reduce((a, [, v]) => a + v, 0))}</td></tr>
    <tr><td>&nbsp;&nbsp;PHP and Artisan</td><td>Syntax checks (${n(sh('php -l'))}), local server (${n(sh('php artisan serve'))}), tinker (${n(sh('php artisan tinker'))}), tests (${n(sh('php artisan test'))})</td><td class="num">${n(Object.entries(T.shell).filter(([k]) => k.startsWith('php ')).reduce((a, [, v]) => a + v, 0))}</td></tr>
    <tr><td>&nbsp;&nbsp;SSH</td><td>Commands run on ${R.sshHosts} servers</td><td class="num">${n(R.sshCalls)}</td></tr>
    <tr><td>Read · Edit · Write</td><td>Direct file work</td><td class="num">${n(T.tools.Read)} · ${n(T.tools.Edit)} · ${n(T.tools.Write)}</td></tr>
    <tr><td>Web search · page read</td><td>Research</td><td class="num">${n(T.tools.WebSearch)} · ${n(T.tools.WebFetch)}</td></tr>
    <tr><td>Subagents</td><td>${n(T.agents.Explore)} code searches, ${n(T.agents['general-purpose'])} general tasks, ${n(T.agents['web-fetch'])} page reads</td><td class="num">${n(T.tools.Agent)}</td></tr>
    <tr><td>Questions back to you</td><td>Claude stopping to ask</td><td class="num">${n(T.tools.AskUserQuestion)}</td></tr>
  </table>
  <p>Subagents were mostly a search helper: ${n(T.agents.Explore + T.agents['web-fetch'])} of ${n(T.tools.Agent)} uses were code searches or page reads. A builder checked by a separate reviewer is what the Crew adds.</p>
</section>

<section id="workflows">
  <h2><span class="n">05</span>Recurring workflows</h2>
  <p class="intro">The same sequences keep appearing. Each one is a candidate workflow for the framework, and each names the agents it would need (<a class="ref" href="#crews">section 0</a>).</p>
  <table class="wide">
    <tr><th style="width:3%"></th><th style="width:22%">Workflow</th><th>The sequence, as it happens today in one long conversation</th><th style="width:26%">Evidence</th></tr>
    <tr><td class="num">A</td><td><b>Client request to delivered update</b></td><td>An admin’s message is pasted in → understand it → check the data → change the app → test → deploy → write the update for the client.</td><td>${n(act('Relay'))} relayed requests, ${n(act('Deploy'))} deploy requests, the “Update … SEND” packages</td></tr>
    <tr><td class="num">B</td><td><b>Check only, change nothing</b></td><td>A reported discrepancy in payroll, attendance or billing → query the records → explain what is true, with evidence.</td><td>${n(act('Data check'))} data requests</td></tr>
    <tr><td class="num">C</td><td><b>Screen polish loop</b></td><td>Screenshot of a screen → adjust → screenshot again → repeat until it looks right.</td><td>${n(act('UI'))} design requests</td></tr>
    <tr><td class="num">D</td><td><b>Bug report to fix</b></td><td>Symptom → reproduce → find the cause → fix → confirm.</td><td>${n(act('Fix a bug'))} bug requests</td></tr>
    <tr><td class="num">E</td><td><b>Production sync and hotfix</b></td><td>Compare local with the server → pull the admin’s hotfixes → reconcile → redeploy.</td><td>${R.sshHosts} servers, ${n(R.sshCalls)} SSH commands</td></tr>
    <tr><td class="num">F</td><td><b>Android app for a web app</b></td><td>Wrap the Laravel app → configure → build the APK → put the download link in the app.</td><td>3 apps with an Android side</td></tr>
    <tr><td class="num">G</td><td><b>Research to written report</b></td><td>Question → search and read → compare → an HTML or Markdown report.</td><td>${n(act('Research'))} research and ${n(act('Document'))} document requests</td></tr>
    <tr><td class="num">H</td><td><b>Model experiment</b></td><td>Hypothesis → code → train or run → measure → record the finding.</td><td>${n(act('ML'))} model requests</td></tr>
    <tr><td class="num">I</td><td><b>Trading session</b></td><td>Read the market → mark levels → size the trade → manage it → journal.</td><td>${n(act('Trading'))} trading requests, ${n(mcp('mt5-readonly'))} MT5 calls</td></tr>
    <tr><td class="num">J</td><td><b>Audit</b></td><td>Explore a codebase, module or git range → report what is there and what is wrong.</td><td>${n(act('Review'))} review requests</td></tr>
    <tr><td class="num">K</td><td><b>Personal document</b></td><td>Posting or form → tailored résumé, letter or reply.</td><td>at least 6 conversations</td></tr>
    <tr><td class="num">L</td><td><b>Remember</b></td><td>At the end of work, write down what was decided and learned.</td><td>${n(g('Memory').changes)} memory updates in ${g('Memory').conv} conversations</td></tr>
  </table>
  <div class="callout">
    <span class="tag">The pattern behind all of them</span>
    <p>On ${W.multi} of ${W.activeDays} working days you moved between three or more apps, inside conversations that ran for weeks. One agent carried every role at once: analyst, builder, tester, deployer and writer. That is the division of labour the roster below splits up.</p>
  </div>
</section>

<section id="mcp">
  <h2><span class="n">06</span>MCP servers</h2>
  <p class="intro">An MCP server gives an agent a set of tools beyond files and the shell. Which agent gets which server is the division of labour at the tool level.</p>
  <h3>Connected now, and available to crew agents</h3>
  <table class="wide">
    <tr><th style="width:17%">Server</th><th>What it gives</th><th class="r" style="width:10%">Past calls</th><th style="width:30%">Goes to</th></tr>
    <tr><td>context-vault</td><td>Search of your past Claude Code conversations, per project. Local.</td><td class="num">${n(mcp('context-vault'))}</td><td>Memory Keeper, Request Analyst, Planner, Bug Investigator</td></tr>
    <tr><td>mt5-readonly</td><td>MetaTrader 5 account, quotes, candles, levels and trade sizing. Cannot place orders.</td><td class="num">${n(mcp('mt5-readonly'))}</td><td>Market Analyst, Strategy Developer</td></tr>
    <tr><td>ai-researcher</td><td>arXiv search and paper sources, GitHub search, document conversion.</td><td class="num">${n(mcp('ai-researcher'))}</td><td>Researcher, ML Engineer</td></tr>
    <tr><td>attentionstream</td><td>Your own model: classify, stream, generate, train a classifier.</td><td class="num">${n(mcp('attentionstream'))}</td><td>ML Engineer</td></tr>
    <tr><td>Claude Docs</td><td>Living documents that can be shared and commented on.</td><td class="num">${n(mcp('claude_ai_Claude_Docs'))}</td><td>Technical Writer, Update Writer</td></tr>
    <tr><td>Gmail</td><td>Read threads and prepare drafts.</td><td class="num">0</td><td>Update Writer, Career Assistant, Request Analyst (read)</td></tr>
    <tr><td>Google Drive</td><td>Find, read and store files.</td><td class="num">0</td><td>Update Writer, Workstation Admin, Career Assistant</td></tr>
    <tr><td>Google Calendar</td><td>Read and create events.</td><td class="num">0</td><td>Career Assistant</td></tr>
    <tr><td>rea</td><td>Reverse engineering with Ghidra. Configured for one folder only.</td><td class="num">0</td><td>Reverse Engineer</td></tr>
  </table>
  <p>The three Google servers have never been called in these logs, and when an agent starts they report “needs sign-in”. Until you sign in to them in your claude.ai connector settings, no agent can use them; that is why the Update Writer is given Claude Docs only.</p>
  <h3>Used heavily in the past, but not available to crew agents</h3>
  <table>
    <tr><th style="width:26%">Tool set</th><th>Why it is not available</th><th class="r" style="width:12%">Past calls</th></tr>
    <tr><td>Claude_Browser, Claude_Preview</td><td>Built into the Claude desktop app. Crew agents run through the <code>claude</code> command, which does not have them.</td><td class="num">${n(mcp('Claude_Browser') + mcp('Claude_Preview'))}</td></tr>
    <tr><td>visualize, ccd_*</td><td>Also internal to the desktop app.</td><td class="num">${n(mcp('visualize') + mcp('ccd_turn') + mcp('ccd_session') + mcp('ccd_directory'))}</td></tr>
  </table>
  <h3>Gaps: servers the roster needs that do not exist yet</h3>
  <table>
    <tr><th style="width:26%">Missing</th><th>Who needs it, and why</th><th style="width:30%">Until then</th></tr>
    <tr><td>A browser server (for example Playwright)</td><td>QA Tester and Interface Builder. Browser tools are the most used MCP tool set in your history, and crew agents have none.</td><td>Screenshots through a headless-browser script, as Tentacode’s own testing does</td></tr>
    <tr><td>A read-only database server</td><td>Data Auditor. “Check, change nothing” should be impossible to break, not a promise.</td><td>Queries through the shell, with the agent’s editing tools removed</td></tr>
    <tr><td>A deploy tool with fixed targets</td><td>Release Operator. Today a deploy is free-form SSH.</td><td>The Release Operator’s ask list: you approve every push, commit, SSH command and migration</td></tr>
  </table>
  <h3>How an agent gets only its own servers <span class="st built">BUILT</span></h3>
  <p>An agent file names the servers the agent is given: <code>*</code> for every connected server, <code>none</code>, or a list. Two mechanisms carry that out, and both were verified against the Claude CLI.</p>
  <table>
    <tr><th style="width:22%">Mechanism</th><th>How it works</th><th style="width:30%">Used when</th></tr>
    <tr><td>Strict list</td><td>The agent’s process is started with exactly the servers named. The others are not denied; they do not exist for it. Verified: an agent given only <code>context-vault</code> used it, and could not find the trading server at all.</td><td>The agent names none, or only servers defined on this computer. Nine of the ten agents.</td></tr>
    <tr><td>Deny by name</td><td>The agent starts with everything, and each server it was not given is refused by name. Verified with the trading server.</td><td>The agent needs a claude.ai connector, which a strict list cannot carry. Only the Update Writer.</td></tr>
  </table>
  <p>A side benefit of the strict list: an agent with no servers starts faster, because it does not wait for every server to connect.</p>
</section>

<section id="roster">
  <h2><span class="n">07</span>The agents required</h2>
  <p class="intro">${rosterCount} agents, each tied to something in sections <a class="ref" href="#apps">0</a> to <a class="ref" href="#workflows">0</a>: 5 core agents that have run for real (the crew’s identity, the agent that says your goal back, and the Planner, Builder and Verifier), 7 Tier 1 agents that are written and have had their limits verified, and ${rosterCount - 12} still planned.</p>
  <p>“Defined” means exactly this: the agent file ships with the app, and the agent was started for real and shown to be unable to do what its limits forbid (<code>npm run verify:agents</code>). It does not yet mean the agent does its job well on your client systems. That is the next thing to find out, one agent at a time.</p>
  <table class="wide">
    <tr><th style="width:15%">Agent</th><th>Division of labour</th><th style="width:19%">Evidence</th><th style="width:15%">Limits</th><th style="width:13%">MCP servers</th><th style="width:8%">Model</th></tr>
${rowsRoster}
  </table>
  <h3>Why these lines, and not more or fewer</h3>
  <ul>
    <li><b>Agents are split by role, not by client.</b> There is no “RJ Tech agent”. What is particular to one client system belongs in that project’s <code>CLAUDE.md</code> and in memory, which every agent working there reads. A Laravel Builder then serves all nine client systems.</li>
    <li><b>A role becomes its own agent when its limits differ.</b> The Data Auditor and the Laravel Builder both read PHP; one must never be able to write. The Release Operator may push and use SSH; no builder may. Different limits, different agent.</li>
    <li><b>Reading and judging are separated from doing.</b> Six of the agents are given no editing tools: Request Analyst, Bug Investigator, Data Auditor, Code Reviewer, QA Tester and Market Analyst. That is where your history shows the most risk: production data, live servers and money. Be exact about what this guarantees. The Request Analyst and the Market Analyst have no shell either, so they cannot change anything. The other four keep a shell to run checks, and a shell can write, so for them “changes nothing” is held partly by instructions.</li>
    <li><b>Tier 3 could wait.</b> The specialist lines are real in the history but each is one line of work with its own rhythm. They gain less from a crew than client delivery does.</li>
  </ul>
</section>

<section id="crews">
  <h2><span class="n">08</span>Which agents work together</h2>
  <p class="intro">Each recurring workflow from <a class="ref" href="#workflows">section 0</a>, as the crew that would run it. Only the first needs most of Tier 1; the rest are two or three agents. Every mission also begins with In My Own Words, unless you switch it off, and every agent carries the Persona.</p>
  <table class="wide">
    <tr><th style="width:3%"></th><th style="width:22%">Workflow</th><th>Crew, in order</th><th style="width:22%">Where you decide</th></tr>
    <tr><td class="num">A</td><td>Client request to delivered update</td><td>Request Analyst → Data Auditor (if data is involved) → Planner → Laravel Builder and Interface Builder → Verifier → QA Tester → Release Operator → Update Writer</td><td>The plan; the deploy; the update before it is sent</td></tr>
    <tr><td class="num">B</td><td>Check only</td><td>Request Analyst → Data Auditor → Update Writer</td><td>The reply</td></tr>
    <tr><td class="num">C</td><td>Screen polish</td><td>Interface Builder ⇄ QA Tester (screenshots)</td><td>When it looks right</td></tr>
    <tr><td class="num">D</td><td>Bug fix</td><td>Bug Investigator → Laravel Builder → Verifier → QA Tester</td><td>The cause, before the fix</td></tr>
    <tr><td class="num">E</td><td>Production sync</td><td>Code Reviewer (compare) → Release Operator</td><td>Every change to the server</td></tr>
    <tr><td class="num">F</td><td>Android app</td><td>Mobile Packager → QA Tester</td><td>The APK</td></tr>
    <tr><td class="num">G</td><td>Research report</td><td>Researcher (several in parallel) → Technical Writer → Verifier</td><td>The question</td></tr>
    <tr><td class="num">H</td><td>Model experiment</td><td>Planner → ML Engineer → Verifier → Technical Writer</td><td>The hypothesis</td></tr>
    <tr><td class="num">I</td><td>Trading session</td><td>Market Analyst alone</td><td>Every trade; the agent only advises</td></tr>
    <tr><td class="num">J</td><td>Audit</td><td>Code Reviewer (several, one per area) → Technical Writer</td><td>The scope</td></tr>
    <tr><td class="num">K</td><td>Personal document</td><td>Career Assistant alone</td><td>Before anything is sent</td></tr>
    <tr><td class="num">L</td><td>Remember</td><td>Memory Keeper, at the start and end of any workflow above</td><td>—</td></tr>
  </table>
  <p>Workflows C, I and K are one agent or a pair. They need good agent definitions more than orchestration, and can be used the day their agent file exists.</p>
</section>

<section id="decisions">
  <h2><span class="n">09</span>Decisions for you</h2>
  <ol>
    <li><b>Revoke the GitHub token found in your Claude settings.</b> One “always allow” rule holds it in full. This is not a framework decision, but it is the most urgent item in this document.</li>
    <li><b>Which real task to try first, and with which agent.</b> Recommended: the Request Analyst on the next message an RJ Tech admin sends, then the Data Auditor or Interface Builder on what it finds. Each works alone, today, from the Crew tab.</li>
    <li><b>Whether to prune the “always allow” list.</b> 988 rules apply to every agent. The ask list protects the Release Operator and the Data Auditor; pruning the list protects all of them.</li>
    <li><b>The browser gap.</b> Whether to add a browser MCP server for the QA Tester and Interface Builder, or keep the headless-browser command they use now.</li>
    <li><b>Is the roster right?</b> Agents to merge (Request Analyst with Update Writer; Bug Investigator with Code Reviewer), to drop, or missing, before Tier 2 is written.</li>
    <li><b>Workflow A needs more than Plan → Build → Verify.</b> It is a pipeline with stages before and after the build. That is the workflow-definitions work in <a class="ref" href="#workflow-defs">section 0</a>, and it has to come before the full crew can run end to end. Until then the Tier 1 agents are used one at a time, or as the builder inside a mission.</li>
  </ol>
</section>

<footer>
  Generated from the Claude Code conversation logs on this computer. File-change and tool figures are counted from tool calls; request kinds are keyword estimates. Agents marked PLANNED do not exist yet.
</footer>
</main>
</div>
</body>
</html>
`;
const out = OUT_FILE || path.join(DOCS, 'work-inventory-and-agent-roster.html');
fs.writeFileSync(out, html);
console.log('wrote', out, html.length, 'bytes ·', W.groups.length, 'lines of work ·', rosterCount, 'agents · total changes', totalChanges, '· tool calls', toolCalls, '· servers', servers.join(','));
console.log('client changes', W.groups.filter((x) => x.kind === 'client').reduce((a, x) => a + x.changes, 0), '· client groups', W.groups.filter((x) => x.kind === 'client').length, '· HOA conv', g('HOA').conv);
