// Second pass: attribute work to the app it was actually done in, using the file
// paths in tool calls (typo-proof, unlike prompt keywords), and count each event
// once even when a forked conversation copied it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const OUT = process.argv[2];
const BS = String.fromCharCode(92);
const norm = (p) => String(p || '').split(BS).join('/');
const bump = (obj, key, n = 1) => { if (key) obj[key] = (obj[key] || 0) + n; };

function stripData(line) {
  const KEY = '"data":"';
  let out = '';
  let pos = 0;
  for (;;) {
    const at = line.indexOf(KEY, pos);
    if (at < 0) break;
    const from = at + KEY.length;
    const end = line.indexOf('"', from);
    if (end < 0) break;
    out += end - from > 2000 ? line.slice(pos, from) : line.slice(pos, end);
    pos = end;
  }
  return out + line.slice(pos);
}

/** Which app a path belongs to. */
function rootOf(p, cwd) {
  let s = norm(p);
  if (!s) return null;
  if (!/^([a-zA-Z]:)?\//.test(s) && cwd) s = `${norm(cwd)}/${s}`;
  let m;
  if ((m = /^\/(?:c\/)?xampp\/htdocs\/([^/]+)/i.exec(s)) || (m = /^[a-z]:\/xampp\/htdocs\/([^/]+)/i.exec(s))) return `htdocs/${m[1]}`;
  if ((m = /documents\/projects\/psp-games-mod\/([^/]+)/i.exec(s))) return /\./.test(m[1]) ? 'PROJECTS/PSP-games-mod' : `PROJECTS/PSP-games-mod/${m[1]}`;
  if ((m = /documents\/projects\/([^/]+)/i.exec(s))) return /\.[a-z0-9]{1,5}$/i.test(m[1]) ? 'PROJECTS (loose files)' : `PROJECTS/${m[1]}`;
  if ((m = /documents\/workspace\/([^/]+)/i.exec(s))) return `WORKSPACE/${m[1]}`;
  if (/appdata\/local\/temp\/claude|\/scratchpad\//i.test(s)) return '(scratchpad)';
  if (/\/\.claude\//i.test(s)) return /\/memory\//i.test(s) ? '~/.claude memory' : /\/plans\//i.test(s) ? '~/.claude plans' : '~/.claude config';
  if ((m = /\/downloads\/([^/]+)\//i.exec(s))) return `Downloads/${m[1]}`;
  if (/\/downloads\/[^/]+$/i.test(s)) return 'Downloads (loose files)';
  if ((m = /^\/var\/www\/([^/]+)/.exec(s))) return `server:/var/www/${m[1]}`;
  if ((m = /^[a-z]:\/games\/([^/]+)/i.exec(s))) return `Games/${m[1]}`;
  if (/documents\/ppsspp/i.test(s)) return 'PPSSPP (textures, cheats)';
  if ((m = /androidstudioprojects\/([^/]+)/i.exec(s))) return `AndroidStudio/${m[1]}`;
  if ((m = /\/desktop\/([^/]+)/i.exec(s))) return 'Desktop';
  if ((m = /\/metaquotes\/|\/mql5\//i.exec(s))) return 'MetaTrader (MQL5)';
  if ((m = /^[a-z]:\/tmp\//i.exec(s))) return 'c:/tmp';
  if ((m = /^[a-z]:\/users\/[^/]+\/([^/]+)/i.exec(s))) return `~/${m[1]}`;
  return s.split('/').slice(0, 3).join('/');
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
}
function cleanPrompt(text) {
  let t = String(text || '');
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ');
  if (/<task-id>|<task-notification>|<tool-use-id>/.test(t)) return null;
  t = t.replace(/<(local-command-caveat|local-command-stdout|command-message|command-args|ide_selection|ide_opened_file|pasted_content[^>]*)>[\s\S]*?<\/[^>]+>/g, ' ');
  t = t.replace(/<command-name>([\s\S]*?)<\/command-name>/g, ' [command $1] ');
  t = t.replace(/\[Image[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length < 2) return null;
  if (/^This session is being continued from a previous conversation|^\[SYSTEM NOTIFICATION|^Caveat:|^\[Request interrupted|^\[command \/(model|login|clear|compact|fast|config|mcp|resume|status|usage|effort|context)\]/.test(t)) return null;
  return t;
}

const seenPrompt = new Set();
const seenTool = new Set();
const roots = {}; // root -> stats
const days = {}; // yyyy-mm-dd -> { root: count }
const sshHosts = {};
const T = { tools: {}, mcp: {}, mcpServers: {}, shell: {}, agents: {}, skills: {}, web: {}, models: {}, subTools: 0, mainTools: 0 };
function shellHead(cmd) {
  let c = String(cmd || '').trim();
  for (let i = 0; i < 4; i++) {
    const m = /^(cd|pushd|Set-Location)\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*/i.exec(c);
    if (m) { c = c.slice(m[0].length); continue; }
    const e = /^[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+/.exec(c);
    if (e) { c = c.slice(e[0].length); continue; }
    break;
  }
  const w = c.split(/\s+/);
  let h = (w[0] || '').replace(/^["'&(]+/, '').replace(/["')]+$/, '');
  h = h.split(/[\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  if (['git', 'npm', 'npx', 'php', 'composer', 'docker', 'flutter', 'adb', 'gh', 'gradlew', 'gradle'].includes(h) && w[1]) {
    let sub = w[1].replace(/^["']/, '').toLowerCase();
    if (h === 'php' && sub === 'artisan' && w[2]) sub = 'artisan ' + w[2].toLowerCase().split(':')[0];
    return (h + ' ' + sub).slice(0, 40);
  }
  return h.slice(0, 30);
}
const R = (name) => (roots[name] = roots[name] || { name, edits: 0, writes: 0, reads: 0, shells: 0, sessions: new Set(), folders: new Set(), ext: {}, start: null, end: null, subagentEdits: 0 });

async function readTranscript(file, ctx, isSub) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (let line of rl) {
    if (!line) continue;
    if (line.length > 20000) line = stripData(line);
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!isSub && ev.cwd && !ctx.cwd) ctx.cwd = ev.cwd;
    const msg = ev.message;
    if (!msg) continue;
    const ts = ev.timestamp || null;
    if (ev.type === 'user' && !isSub && !ev.isMeta && !ev.isSidechain) {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      if (blocks.some((b) => b && b.type === 'tool_result')) continue;
      const prompt = cleanPrompt(textOf(msg.content));
      if (!prompt) continue;
      const key = `${ts}|${prompt.slice(0, 80)}`;
      if (seenPrompt.has(key)) continue;
      seenPrompt.add(key);
      ctx.prompts.push({ ts, text: prompt.slice(0, 600), root: ctx.lastRoot });
      ctx.pendingPrompt = ctx.prompts[ctx.prompts.length - 1];
    }
    if (ev.type === 'assistant') {
      if (msg.model && msg.model !== '<synthetic>' && ev.uuid && !seenTool.has('m' + ev.uuid)) { seenTool.add('m' + ev.uuid); bump(T.models, msg.model); }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (!b || b.type !== 'tool_use') continue;
        if (b.id) { if (seenTool.has(b.id)) continue; seenTool.add(b.id); }
        const input = b.input || {};
        const name = b.name;
        if (isSub) T.subTools++; else T.mainTools++;
        const mm = /^mcp__(.+?)__(.+)$/.exec(name || '');
        if (mm) { bump(T.mcp, mm[1] + ' :: ' + mm[2]); bump(T.mcpServers, mm[1]); } else bump(T.tools, name);
        if (name === 'Bash' || name === 'PowerShell') bump(T.shell, shellHead(input.command));
        if (name === 'Agent' || name === 'Task') bump(T.agents, input.subagent_type || 'general-purpose');
        if (name === 'Skill') bump(T.skills, input.skill || input.command || '?');
        if (name === 'WebSearch') bump(T.web, '(search)');
        if (name === 'WebFetch') { try { bump(T.web, new URL(input.url).hostname); } catch (e) { /* not a url */ } }
        let root = null;
        let kind = null;
        if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') { root = rootOf(input.file_path || input.notebook_path, ctx.cwd); kind = 'edits'; }
        else if (name === 'Write') { root = rootOf(input.file_path, ctx.cwd); kind = 'writes'; }
        else if (name === 'Read') { root = rootOf(input.file_path, ctx.cwd); kind = 'reads'; }
        else if (name === 'Bash' || name === 'PowerShell') {
          const cmd = String(input.command || '');
          const ssh = /\bssh\s+(?:-\S+(?:\s+\S+)?\s+)*?([\w.-]+@[\w.-]+)/.exec(cmd);
          if (ssh) bump(sshHosts, ssh[1]);
          const cd = /(?:^|[;&|]\s*)cd\s+("([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
          const remote = /\/var\/www\/([\w.-]+)/.exec(cmd);
          if (ssh && remote) { root = `server:/var/www/${remote[1]}`; kind = 'shells'; }
          else if (cd) { root = rootOf(cd[2] || cd[3] || cd[4], ctx.cwd); kind = 'shells'; }
          else { const abs = /([a-zA-Z]:[\\/][^\s"']+|\/c\/[^\s"']+)/.exec(cmd); if (abs) { root = rootOf(abs[1].replace(/^\/c\//, 'C:/'), ctx.cwd); kind = 'shells'; } }
        }
        if (!root || !kind) continue;
        const r = R(root);
        r[kind]++;
        if (isSub && kind !== 'reads') r.subagentEdits++;
        r.sessions.add(ctx.id); r.folders.add(ctx.folder);
        if (ts) { if (!r.start || ts < r.start) r.start = ts; if (!r.end || ts > r.end) r.end = ts; }
        if (kind === 'edits' || kind === 'writes') {
          const fp = norm(input.file_path || input.notebook_path || '');
          bump(r.ext, /\.blade\.php$/i.test(fp) ? '.blade.php' : (path.extname(fp) || '(none)').toLowerCase());
          if (ts) { const d = ts.slice(0, 10); days[d] = days[d] || {}; bump(days[d], root); }
          // The request that led to a change belongs to the app that was changed.
          if (!isSub) { ctx.lastRoot = root; if (ctx.pendingPrompt) { ctx.pendingPrompt.root = root; ctx.pendingPrompt = null; } }
        }
      }
    }
  }
}

(async () => {
  const sessions = [];
  // Oldest transcripts first, so the original of a forked event is the one kept.
  const files = [];
  for (const dir of fs.readdirSync(ROOT)) {
    const full = path.join(ROOT, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const f of fs.readdirSync(full).filter((x) => x.endsWith('.jsonl'))) files.push({ dir, full, f, birth: fs.statSync(path.join(full, f)).birthtimeMs });
  }
  files.sort((a, b) => a.birth - b.birth);
  for (const { dir, full, f } of files) {
    const id = f.slice(0, -6);
    const ctx = { id, dir, cwd: null, folder: dir, prompts: [], lastRoot: null, pendingPrompt: null };
    await readTranscript(path.join(full, f), ctx, false);
    ctx.folder = norm(ctx.cwd || dir).split('/').filter(Boolean).pop();
    const sub = path.join(full, id, 'subagents');
    if (fs.existsSync(sub)) for (const sf of fs.readdirSync(sub).filter((x) => x.endsWith('.jsonl'))) await readTranscript(path.join(sub, sf), ctx, true);
    sessions.push({ id, folder: ctx.folder, cwd: ctx.cwd, prompts: ctx.prompts });
    process.stderr.write('.');
  }
  const out = Object.values(roots).map((r) => ({ ...r, sessions: [...r.sessions], folders: [...r.folders] }));
  fs.writeFileSync(path.join(OUT, 'roots.json'), JSON.stringify({ roots: out, days, sshHosts: Object.keys(sshHosts).length, sshCalls: Object.values(sshHosts).reduce((a, b) => a + b, 0) }));
  fs.writeFileSync(path.join(OUT, 'prompts.json'), JSON.stringify(sessions));
  fs.writeFileSync(path.join(OUT, 'totals.json'), JSON.stringify(T));
  const total = sessions.reduce((n, s) => n + s.prompts.length, 0);
  console.log(`\nunique prompts ${total} · unique tool calls ${seenTool.size} · roots ${out.length} · ssh hosts ${Object.keys(sshHosts).length}`);
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => k + ' ' + v).join(' · ');
  for (const k of ['tools', 'mcpServers', 'mcp', 'shell', 'agents', 'skills', 'models']) console.log(k + ': ' + top(T[k], k === 'shell' ? 45 : 30));
  console.log('main tool calls', T.mainTools, 'subagent tool calls', T.subTools);
})();
