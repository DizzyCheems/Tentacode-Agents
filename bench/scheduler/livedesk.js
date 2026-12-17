// The progress desk in the live app, without spending Opus: a small job for the worker crew with a
// HAIKU lead (it only has to be busy), Hydrogen (low) coders, and two messages from a "project
// manager" sent while it works. Reports, for each: when the board's line was on the page, when the
// desk's first words were, when the reply was complete.
//   node livedesk.js [port]
const fs = require('fs');
const path = require('path');
const BASE = `http://127.0.0.1:${process.argv[2] || '4517'}/api`;
const cwd = path.join(__dirname, 'livedesk-work');
fs.rmSync(cwd, { recursive: true, force: true });
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"demo","type":"commonjs","scripts":{"test":"node --test"}}\n');
fs.writeFileSync(path.join(cwd, 'src', 'index.js'), "// Text helpers.\nmodule.exports = {};\n");
const TASK = 'Add two text helpers to this little library, each in its own file under src/ with tests under test/ (node:test), and export both from src/index.js: slugify(text) (lower case, words joined by single dashes, everything that is not a letter or digit dropped, no dash at either end) and truncate(text, n) (at most n characters, cut at a word boundary, with "..." added when something was cut). `npm test` must pass.';
const PM = [
  { at: 25, text: 'Hi, how is it going?' },
  { at: 55, text: 'Is slugify done yet?' },
  { at: 80, text: 'Please also export a VERSION constant set to "1.0.0" from src/index.js.' },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function api(p, body) {
  const r = await fetch(`${BASE}${p}`, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}
(async () => {
  const before = { keys: await api('/keys'), crew: (await api('/crew')).settings };
  const pm = [];
  let run;
  try {
    await api('/crew/settings', { coding: 'agents' });
    await api('/keys/agy/settings', { model: 'gemini-4-hydrogen-low', effort: 'low' });
    await api('/keys/coder', { coder: 'agy' });
    run = await api('/runs', { cwd: cwd.split(path.sep).join('/'), model: 'haiku', permissionMode: 'auto', title: 'Desk check (Haiku lead)', crew: 'deepseek' });
    if (!run.id) throw new Error(run.error);
    await sleep(1500);
    const started = Date.now();
    await api(`/runs/${run.id}/messages`, { text: TASK });
    const rel = () => Math.round((Date.now() - started) / 1000);
    let since = 0;
    let status = 'busy';
    let results = 0;
    const todo = PM.slice();
    const seen = new Map(); // reply uuid -> { firstEventAt, partials, finalAt }
    for (let i = 0; i < 900; i++) {
      await sleep(250);
      if (todo[0] && rel() >= todo[0].at) {
        const m = todo.shift();
        if (status !== 'busy') log(`+${rel()}s not sent (the lead had finished): "${m.text}"`);
        else {
          const sentAt = Date.now();
          const r = await api(`/runs/${run.id}/messages`, { text: m.text });
          pm.push({ ...m, sentAt, id: r.id, queued: Boolean(r.queued) });
          log(`+${rel()}s PM: "${m.text}"`);
        }
      }
      const d = await api(`/runs/${run.id}/events?since=${since}`);
      status = d.run?.status || status;
      for (const e of d.events || []) {
        since = Math.max(since, e.seq);
        if (e.type === 'permission:request') await api(`/runs/${run.id}/permissions/${e.payload.requestId}`, { behavior: 'allow', input: e.payload.input });
        const ev = e.payload?.event;
        if (e.type === 'message' && ev?.progress && ev.type === 'assistant') {
          const id = String(ev.uuid).replace(/^progress-/, '').replace(/-a$/, '');
          const m = pm.find((x) => x.id === id);
          const s = seen.get(id) || { events: 0, partials: 0 };
          s.events++;
          if (ev.partial) s.partials++;
          if (m && s.events === 1) m.boardLineSeenMs = Date.now() - m.sentAt;
          if (m && s.events === 2) m.firstWordsSeenMs = Date.now() - m.sentAt;
          if (m && !ev.partial) {
            m.completeSeenMs = Date.now() - m.sentAt;
            m.finalText = ev.message.content[0].text;
          }
          if (m && s.events === 1) m.boardLine = ev.message.content[0].text.split('\n').slice(2).join(' ');
          seen.set(id, s);
        }
        if (e.type === 'progress' && e.payload.taken) {
          for (const [k, id] of e.payload.taken.entries()) {
            const m = pm.find((x) => x.id === id);
            if (m) m.leadGotItAfterMs = Date.now() - m.sentAt;
            log(`+${rel()}s the lead was handed the message mid-work (${Math.round((e.payload.waitedMs[k] || 0) / 1000)} s after it was sent), turn ${results + 1}`);
          }
          continue;
        }
        if (e.type === 'progress') {
          const m = pm.find((x) => x.id === e.payload.id);
          if (m) Object.assign(m, { server: { instantMs: e.payload.instantMs, firstMs: e.payload.firstMs, ms: e.payload.ms }, forLead: e.payload.forLead, handed: e.payload.handedToLead, desk: e.payload.desk, partials: seen.get(e.payload.id)?.partials });
        }
        if (e.type === 'message' && ev?.type === 'assistant' && !ev.progress && !ev.parent_tool_use_id) for (const b of ev.message?.content || []) if (b.type === 'tool_use') log(`+${rel()}s lead: ${b.name.replace('mcp__loop__', 'loop.')}`);
        if (e.type === 'result' && e.payload.numTurns !== 0) {
          results++;
          log(`+${rel()}s the lead's turn ${results} ended ($${Number(e.payload.costUsd || 0).toFixed(3)})`);
        }
      }
      if (results >= 1 + pm.filter((m) => m.forLead && !m.leadGotItAfterMs).length && status === 'idle' && !todo.length && rel() > 20) break;
      if (rel() > 420) break;
    }
  } catch (err) {
    log(`FAILED: ${err.message}`);
  } finally {
    await api('/keys/agy/settings', { model: before.keys.agy.model, effort: before.keys.agy.effort });
    await api('/keys/coder', { coder: before.keys.coder });
    await api('/crew/settings', { coding: before.crew.coding });
    if (run?.id) await api(`/runs/${run.id}/stop`, {}).catch(() => null);
    log(`restored: coder ${(await api('/keys')).coder}`);
  }
  for (const m of pm) {
    console.log(`\n"${m.text}"${m.forLead ? '  [passed to the lead]' : ''}`);
    console.log(`  on the page: the board's line after ${m.boardLineSeenMs} ms, the desk's first words after ${m.firstWordsSeenMs} ms, complete after ${m.completeSeenMs} ms (${m.partials} updates while it was written)`);
    console.log(`  measured in the engine: board line ${m.server?.instantMs} ms, first words ${m.server?.firstMs} ms, complete ${m.server?.ms} ms`);
    console.log(`  the board's line: ${m.boardLine}`);
    if (m.forLead) console.log(`  handed to the Scheduler's inbox: ${m.handed}; the lead received it ${m.leadGotItAfterMs ? `mid-work, ${(m.leadGotItAfterMs / 1000).toFixed(1)} s after it was sent` : 'only when its turn ended'}`);
    console.log(`  the reply: ${String(m.finalText || '').split('\n').slice(2).join(' ').slice(0, 420)}`);
  }
  process.exit(0);
})();
