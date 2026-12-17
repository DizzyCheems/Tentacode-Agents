// One run, taken apart: where its time went and what it cost. Used to set a run before the changes
// beside the same task run after them.
//   node compare.js <task folder name> [<task folder name> ...]      (folders under Downloads/Tentacode-Hydrogen-Tests)
const fs = require('fs');
const os = require('os');
const path = require('path');
const OUT = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests');

function transcriptOf(cwd) {
  const dir = path.join(os.homedir(), '.claude', 'projects', path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  return fs.readFileSync(path.join(dir, files[0].f), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function analyse(name) {
  const cwd = path.join(OUT, name);
  const res = path.join(OUT, 'results', name);
  const run = JSON.parse(fs.readFileSync(path.join(res, 'run.json'), 'utf8'));
  const pool = (fs.existsSync(path.join(res, 'coders-log.jsonl')) ? fs.readFileSync(path.join(res, 'coders-log.jsonl'), 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // The lead's transcript: thinking and writing against waiting for tools.
  const rows = transcriptOf(cwd);
  let prev = null;
  let t0 = null;
  let think = 0;
  let tools = 0;
  let calls = 0;
  let firstCode = null; // when the lead first had coders' code in front of it
  const seen = new Set();
  for (const r of rows) {
    if (!r.timestamp || !r.message || r.isSidechain) continue;
    const t = Date.parse(r.timestamp);
    if (t0 == null) t0 = t;
    const gap = prev == null || seen.has(r.uuid) ? 0 : (t - prev) / 1000;
    seen.add(r.uuid);
    const c = Array.isArray(r.message.content) ? r.message.content : [];
    if (r.type === 'assistant') {
      think += gap;
      calls += c.filter((b) => b.type === 'tool_use').length;
    } else if (r.type === 'user' && c.some((b) => b.type === 'tool_result')) {
      tools += gap;
      const text = c.map((b) => (Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('') : String(b.content || ''))).join('\n');
      if (firstCode == null && /WHAT THE CODERS CHANGED/.test(text)) firstCode = (t - t0) / 1000;
    }
    prev = t;
  }
  const total = prev != null ? (prev - t0) / 1000 : 0;
  const claims = pool.filter((e) => e.t === 'claim');
  const ends = pool.filter((e) => e.t === 'end');
  const firstClaim = claims.length ? (claims[0].at - run.started) / 1000 : null;
  const firstPass = ends.find((e) => e.result === 'pass');
  const lastEnd = ends.length ? (ends[ends.length - 1].at - run.started) / 1000 : null;
  const reports = run.audit?.reports || [];
  const models = reports.flatMap((r) => r.models || []);
  const sum = (list, k) => list.reduce((n, m) => n + (m[k] || 0), 0);
  const opus = models.filter((m) => /opus/.test(m.model));
  const gem = models.filter((m) => m.worker);
  const turnCost = run.turns ? run.turns.reduce((n, t) => n + (t.costUsd || 0), 0) : run.result?.costUsd || 0;
  const accFile = path.join(OUT, 'acceptance', `accept-${name[0]}-result.json`);
  const acc = fs.existsSync(accFile) ? JSON.parse(fs.readFileSync(accFile, 'utf8')) : null;
  return {
    name,
    totalSecs: Math.round((run.wallMs || 0) / 1000),
    leadTurns: run.turns ? run.turns.length : 1,
    planningSecs: firstClaim == null ? null : Math.round(firstClaim), // request -> first coder starts
    firstPartPassedSecs: firstPass ? Math.round((firstPass.at - run.started) / 1000) : null,
    leadFirstSawCodeSecs: firstCode == null ? null : Math.round(firstCode),
    lastCoderEndedSecs: lastEnd == null ? null : Math.round(lastEnd),
    afterCodersSecs: lastEnd == null ? null : Math.round((run.wallMs || 0) / 1000 - lastEnd), // last coder -> the lead's final answer
    leadThinkingSecs: Math.round(think),
    leadWaitingSecs: Math.round(tools),
    transcriptSecs: Math.round(total),
    leadToolCalls: calls,
    dispatches: run.dispatches.length,
    coderTurns: pool.filter((e) => e.t === 'call' && e.step !== 'map').length,
    endedNotPassing: ends.filter((e) => e.result !== 'pass').map((e) => `${e.step} ${e.result}`),
    sharedRounds: pool.filter((e) => e.t === 'shared').map((e) => `${e.pass ? 'pass' : 'fail'}:${e.steps.join('+')}`),
    opusUsd: +turnCost.toFixed(2),
    opusOutputTokens: sum(opus, 'output'),
    opusCacheRead: sum(opus, 'cacheRead'),
    opusCacheWrite: sum(opus, 'cacheWrite1h') + sum(opus, 'cacheWrite5m'),
    opusMessages: sum(opus, 'messages'),
    geminiTokens: sum(gem, 'input') + sum(gem, 'cacheRead') + sum(gem, 'output'),
    acceptance: acc ? `${acc.passed} of ${acc.total}` : null,
    pm: (run.pm || []).map((m) => ({ at: m.at, skipped: m.skipped || null, replyMs: m.replyMs ?? null, firstMs: m.firstMs ?? null, instantMs: m.instantMs ?? null, forLead: Boolean(m.forLead), leadGotItAt: m.leadGotItAt ?? null, leadGotItAfterMs: m.leadGotItAfterMs ?? null, turn: m.turn })),
    turns: run.turns || null,
    changed: (run.changed || []).slice(-1)[0],
  };
}

const out = process.argv.slice(2).map(analyse);
fs.writeFileSync(path.join(__dirname, 'compare-result.json'), JSON.stringify(out, null, 1));
for (const r of out) console.log(JSON.stringify(r));
