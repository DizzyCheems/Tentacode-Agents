'use strict';

/**
 * The Audit: what every conversation spent, and every failed check, kept for comparison.
 *
 * It is a recorder, not a model: counting tokens with a model would cost tokens and could miscount,
 * and the CLI already reports exact numbers. Per turn it books every model message to the agent
 * that wrote it (the lead, Coder 2, the tester...) and to the action it took (a dispatch, a
 * run_check, an edit), prices it, and prices the same tokens again at Claude Opus 5.5 rates: the
 * "all Opus" figure to compare our crews against.
 *
 * Where the numbers come from (verified on CLI 2.1.331, 2026-12-14):
 *   - the lead's messages: `message_start` / `message_delta` stream events (final counts);
 *   - a crew member's messages: the stream only carries an early snapshot of its output tokens,
 *     so at the end of the turn the member's own transcript (<session>/subagents/agent-*.jsonl,
 *     linked to its Agent call by `toolUseId` in the .meta.json) gives the final ones;
 *   - the real cost: the result's `modelUsage`, cumulative per process, so a turn is the
 *     difference. What the CLI spent outside the messages we saw (titles, summaries) is booked as
 *     "Claude Code background".
 *   - worker models (DeepSeek through Ollama...): the token counts write_file reports.
 *
 * Failed checks become "cases" (one per plan step that failed at least once), ranked by how
 * critical they are and linked to the steps they relate to, in <data>/audit/cases.json. Each
 * turn's totals go to <data>/audit/turns.jsonl, one line per turn, for side-by-side comparison.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

// $ per million tokens (Claude API list prices, 2026-11). Cache writes cost 1.25x input (5-minute
// cache) or 2x (1-hour cache). Checked against the CLI's own costUSD on a Haiku 5.5 probe.
const PRICES = {
  opus: { label: 'Opus 5.5', in: 4, out: 20, read: 0.2 },
  sonnet: { label: 'Sonnet 5.5', in: 2, out: 10, read: 0.1 },
  haiku: { label: 'Haiku 5.5', in: 0.1, out: 0.5, read: 0.01 },
  fable: { label: 'Fable 5.2', in: 8, out: 40, read: 0.2 },
};
const OPUS = PRICES.opus;

function family(model) {
  const m = String(model || '').toLowerCase();
  return ['opus', 'sonnet', 'haiku', 'fable'].find((f) => m.includes(f)) || null;
}

const zero = () => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });

function tokensOf(usage) {
  const t = zero();
  if (!usage) return t;
  t.input = usage.input_tokens || 0;
  t.output = usage.output_tokens || 0;
  t.cacheRead = usage.cache_read_input_tokens || 0;
  const created = usage.cache_creation_input_tokens || 0;
  const split = usage.cache_creation || {};
  t.cacheWrite1h = split.ephemeral_1h_input_tokens || 0;
  t.cacheWrite5m = split.ephemeral_5m_input_tokens ?? Math.max(0, created - t.cacheWrite1h);
  if (t.cacheWrite1h + t.cacheWrite5m < created) t.cacheWrite5m = created - t.cacheWrite1h;
  return t;
}

const TOKEN_KEYS = ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output'];
const add = (a, b) => {
  for (const k of TOKEN_KEYS) a[k] = (a[k] || 0) + (b[k] || 0);
  return a;
};
const total = (t) => t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead + t.output;

/** Price tokens at a rate card ($). */
function price(t, p) {
  if (!p) return 0;
  return (t.input * p.in + t.output * p.out + t.cacheRead * p.read + t.cacheWrite5m * p.in * 1.25 + t.cacheWrite1h * p.in * 2) / 1e6;
}

/** The price the owner entered for a worker model (Keys page), or null: then its tokens are shown without a cost. */
function poolPrice(model, at) {
  try {
    const table = require('./worker-mcp').workers();
    const w = Object.values(table).find((x) => x && x.model === model);
    if (!w?.price || !(w.price.in || w.price.out)) return null;
    // Some services charge more at set hours (UTC, Monday to Friday): the price then is `peak`.
    const d = new Date(at || Date.now());
    const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
    const weekday = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
    const peak = w.price.peak && weekday && (w.price.peakUtc || []).some(([a, b]) => hour >= a && hour < b);
    const p = peak ? w.price.peak : w.price;
    // Input the service had already seen (a cache hit) is charged less where the price says so.
    return { in: Number(p.in) || 0, out: Number(p.out) || 0, cache: p.cache != null ? Number(p.cache) || 0 : Number(p.in) || 0, peak: Boolean(peak) };
  } catch {
    return null;
  }
}

const base = (p) => String(p || '').split(/[\\/]/).pop();
const clip = (s, n) => {
  const x = String(s || '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};
const ROLE_RE = /You are (?:the|a) (scout|planner|coder|tester|reviewer)\b/i;
const STEP_RE = /STEP\s+([A-Za-z0-9_-]+)/;

/** The page's name for an agent: its role (from the crew) or its type, title-cased. */
function roleOf(input) {
  const type = String(input?.subagent_type || '');
  const known = ['builder', 'scout', 'planner', 'coder', 'tester', 'reviewer'].find((r) => type.toLowerCase().includes(r));
  if (known) return known;
  const m = ROLE_RE.exec(String(input?.prompt || ''));
  return m ? m[1].toLowerCase() : type || 'agent';
}
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Where Claude Code keeps a session's transcripts. */
function sessionDir(sessionId, cwd) {
  if (!sessionId) return null;
  const guess = path.join(config.PROJECTS_DIR, String(cwd || '').replace(/[^A-Za-z0-9]/g, '-'));
  if (fs.existsSync(path.join(guess, `${sessionId}.jsonl`)) || fs.existsSync(path.join(guess, sessionId))) return path.join(guess, sessionId);
  try {
    for (const d of fs.readdirSync(config.PROJECTS_DIR)) {
      const p = path.join(config.PROJECTS_DIR, d, sessionId);
      if (fs.existsSync(p) || fs.existsSync(`${p}.jsonl`)) return p;
    }
  } catch {
    /* no projects folder */
  }
  return null;
}

class Audit {
  constructor(run) {
    this.run = run;
    this.turn = 0;
    this.turnStarted = null;
    this.messages = new Map(); // message id -> { id, agent, model, usage, final, tools:[], text, turn, at }
    this.agents = new Map(); // Agent call id -> { role, label, model, step, task }
    this.roleCount = {};
    this.results = new Map(); // tool_use id -> { isError, text }
    this.workerRows = []; // { agent, model, label, input, output, file, turn, at }
    this.poolBooked = 0; // how many of the native pool's model calls are already in a report
    this.mainMsg = null;
    this.prevModelUsage = {};
    this.reports = [];
    this.seenCases = new Set();
  }

  // ------------------------------------------------------------ live stream

  observe(event) {
    if (!event || typeof event !== 'object') return;
    if (this.turnStarted === null && (event.type === 'assistant' || event.type === 'stream_event')) this.turnStarted = Date.now();
    if (event.type === 'stream_event' && !event.parent_tool_use_id) {
      const ev = event.event || {};
      if (ev.type === 'message_start' && ev.message?.id) {
        this.mainMsg = ev.message.id;
        const m = this.upsert(ev.message.id, 'lead', ev.message.model);
        m.usage = ev.message.usage || m.usage;
      } else if (ev.type === 'message_delta' && this.mainMsg && ev.usage) {
        const m = this.messages.get(this.mainMsg);
        if (m) {
          m.usage = { ...(m.usage || {}), ...ev.usage };
          m.final = true;
        }
      }
      return;
    }
    if (event.type === 'assistant' && event.message?.id) {
      const msg = event.message;
      const m = this.upsert(msg.id, event.parent_tool_use_id || 'lead', msg.model);
      if (!m.final && msg.usage) m.usage = { ...msg.usage, output_tokens: Math.max(msg.usage.output_tokens || 0, m.usage?.output_tokens || 0) };
      for (const c of Array.isArray(msg.content) ? msg.content : []) {
        if (c.type === 'tool_use' && !m.tools.some((t) => t.id === c.id)) {
          m.tools.push({ id: c.id, name: c.name, input: c.input || {} });
          if ((c.name === 'Agent' || c.name === 'Task') && !this.agents.has(c.id)) this.addAgent(c.id, c.input || {});
        } else if (c.type === 'text' && c.text) m.text = true;
      }
      return;
    }
    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const c of event.message.content) {
        if (c.type !== 'tool_result') continue;
        const text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : '';
        this.results.set(c.tool_use_id, { isError: Boolean(c.is_error), text: text.slice(0, 600) });
        this.worker(c.tool_use_id, text, event.parent_tool_use_id);
        // A pool coder's steps are the ones it claimed.
        const claimed = /^STEP (\S+):/.exec(text);
        const member = this.agents.get(event.parent_tool_use_id);
        if (claimed && member && /__claim_step$/.test(this.findTool(c.tool_use_id)?.name || '')) member.step = member.step ? `${member.step}, ${claimed[1]}` : claimed[1];
      }
    }
  }

  upsert(id, agent, model) {
    let m = this.messages.get(id);
    if (!m) {
      m = { id, agent, model: model || null, usage: null, final: false, tools: [], text: false, turn: this.turn, at: Date.now() };
      this.messages.set(id, m);
    }
    if (model && !m.model) m.model = model;
    return m;
  }

  addAgent(id, input) {
    const role = roleOf(input);
    this.roleCount[role] = (this.roleCount[role] || 0) + 1;
    const n = this.roleCount[role];
    const step = STEP_RE.exec(String(input.prompt || ''))?.[1] || null;
    this.agents.set(id, { role, n, model: input.model || null, step, task: clip(input.description || '', 60) });
  }

  agentLabel(key) {
    if (key === 'lead') return this.agents.size ? 'Lead' : 'Agent (alone)';
    const a = this.agents.get(key);
    if (!a) return 'Agent';
    // Numbered among the members of that role that actually worked: a dispatch the gate refused
    // (or one that never started) takes no number.
    const worked = new Set();
    for (const m of this.messages.values()) worked.add(m.agent);
    const peers = [...this.agents.entries()].filter(([k, x]) => x.role === a.role && worked.has(k)).map(([k]) => k);
    if (!worked.has(key)) return `${title(a.role)} (not started)`;
    return peers.length > 1 ? `${title(a.role)} ${peers.indexOf(key) + 1}` : title(a.role);
  }

  /** write_file reports the worker's tokens: "Written by DeepSeek V4.1 flash (...) ... tokens: in 812, out 1430". */
  worker(toolUseId, text, parent) {
    const call = this.findTool(toolUseId);
    if (!call || !/__write_file$/.test(call.name)) return;
    const who = /^Written by (.+?) \(([^)]+)\)/.exec(text);
    if (!who) return;
    const tk = /tokens: in (\d+), out (\d+)/.exec(text);
    this.workerRows.push({ agent: parent || call.agent || 'lead', label: who[1], model: who[2], input: tk ? Number(tk[1]) : 0, output: tk ? Number(tk[2]) : 0, counted: Boolean(tk), file: base(call.input.path), turn: this.turn, at: Date.now() });
  }

  findTool(id) {
    for (const m of this.messages.values()) {
      const t = m.tools.find((x) => x.id === id);
      if (t) return { ...t, agent: m.agent };
    }
    return null;
  }

  // ------------------------------------------------------------ turn end

  /** Final token counts for crew members, from their own transcripts. */
  readMembers() {
    const dir = sessionDir(this.run.sessionId, this.run.cwd);
    const sub = dir && path.join(dir, 'subagents');
    let files = [];
    try {
      files = fs.readdirSync(sub).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return 0;
    }
    let n = 0;
    for (const f of files) {
      let meta = {};
      try {
        meta = JSON.parse(fs.readFileSync(path.join(sub, f.replace(/\.jsonl$/, '.meta.json')), 'utf8'));
      } catch {
        /* no meta: the stream's link stays */
      }
      let text = '';
      try {
        text = fs.readFileSync(path.join(sub, f), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        const msg = rec.message;
        if (rec.type !== 'assistant' || !msg?.id || !msg.usage) continue;
        const known = this.messages.get(msg.id);
        if (!known && !meta.toolUseId) continue;
        if (!known && !this.agents.has(meta.toolUseId)) continue; // an earlier run's member
        const m = known || this.upsert(msg.id, meta.toolUseId, msg.model);
        if (!m.final || (msg.usage.output_tokens || 0) > (m.usage?.output_tokens || 0)) {
          m.usage = msg.usage;
          m.final = true;
          n++;
        }
        if (meta.toolUseId && m.agent === 'lead') m.agent = meta.toolUseId;
      }
    }
    return n;
  }

  actionLabel(m) {
    if (!m.tools.length) return m.text ? 'answer' : 'thinking';
    return m.tools
      .map((t) => {
        const i = t.input || {};
        const r = this.results.get(t.id);
        const verdict = r ? /^(PASS|FAIL|TIMEOUT|UNAVAILABLE)\b/.exec(r.text)?.[1] : null;
        if (t.name === 'Agent' || t.name === 'Task') {
          const a = this.agents.get(t.id);
          return `dispatch ${a ? this.agentLabel(t.id) : roleOf(i)}${a?.step ? ` · STEP ${a.step}` : ''}`;
        }
        const short = t.name.replace(/^mcp__[^_]+__/, '');
        if (t.name === 'mcp__loop__run_check') return `run_check ${i.step || i.id || ''}${verdict ? ` → ${verdict}` : ''}`;
        if (t.name === 'mcp__loop__submit_plan') return `submit_plan (${Array.isArray(i.steps) ? i.steps.length : 0} steps)${r?.isError ? ' → refused' : ''}`;
        if (t.name === 'mcp__loop__get_step') return `get_step ${i.step || i.id || ''}`;
        if (t.name === 'mcp__loop__claim_step') return `claim_step → ${r ? /^STEP (\S+):/.exec(r.text)?.[1] || /^[A-Z ]+/.exec(r.text)?.[0]?.trim().toLowerCase() || '?' : '…'}`;
        if (t.name === 'mcp__loop__add_step') return `add_step ${i.id || ''}${r?.isError ? ' → refused' : ''}`;
        if (t.name === 'mcp__loop__verify_all') return `verify_all${r ? ` → ${/^VERIF\w+: .*?(?=\.|$)/m.exec(r.text)?.[0] || ''}` : ''}`;
        if (/__write_file$/.test(t.name)) return `write_file ${base(i.path)}`;
        if (t.name === 'SubagentHandback') return 'report to the lead';
        if (t.name === 'mcp__loop__brief') return `brief (${i.role || '?'})`;
        if (t.name === 'mcp__loop__report') return `report (${Array.isArray(i.defects) ? i.defects.length : 0} defects)`;
        if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(t.name)) return `${t.name} ${base(i.file_path || i.notebook_path)}`;
        if (t.name === 'Bash' || t.name === 'PowerShell') return `${t.name}: ${clip(i.command, 48)}`;
        if (t.name === 'Grep' || t.name === 'Glob') return `${t.name} ${clip(i.pattern, 32)}`;
        return short;
      })
      .join(' + ');
  }

  /** Close the turn: book it, persist it, and return the report. */
  endTurn(result) {
    const turn = this.turn;
    const started = this.turnStarted;
    this.turnStarted = null;
    if (result?.num_turns === 0) {
      // A leftover notice, closed at once: no work done, but its totals are the baseline (a resumed
      // conversation starts from the session's earlier spend).
      if (result.modelUsage) this.prevModelUsage = JSON.parse(JSON.stringify(result.modelUsage));
      return null;
    }
    this.readMembers();
    this.turn += 1;

    // What the CLI says this turn cost, per model.
    const mu = result?.modelUsage || {};
    const cliTurn = {};
    for (const [model, u] of Object.entries(mu)) {
      const prev = this.prevModelUsage[model] || {};
      const d = (k) => Math.max(0, (u[k] || 0) - (prev[k] || 0));
      cliTurn[model] = {
        input: d('inputTokens'),
        output: d('outputTokens'),
        cacheRead: d('cacheReadInputTokens'),
        cacheWrite5m: d('cacheCreationEphemeral5mInputTokens'),
        cacheWrite1h: d('cacheCreationEphemeral1hInputTokens'),
        costUsd: d('costUSD'),
      };
      const cw = d('cacheCreationInputTokens');
      if (cliTurn[model].cacheWrite5m + cliTurn[model].cacheWrite1h < cw) cliTurn[model].cacheWrite5m = cw - cliTurn[model].cacheWrite1h;
    }
    if (Object.keys(mu).length) this.prevModelUsage = JSON.parse(JSON.stringify(mu));

    const rows = [];
    const byAgent = new Map();
    const byModel = new Map();
    const bucket = (map, key, init) => {
      if (!map.has(key)) map.set(key, { ...init, ...zero(), messages: 0, costUsd: 0, opusUsd: 0 });
      return map.get(key);
    };
    for (const m of this.messages.values()) {
      if (m.turn !== turn || !m.usage) continue;
      const t = tokensOf(m.usage);
      const fam = family(m.model);
      const cost = price(t, PRICES[fam]);
      const opus = price(t, OPUS);
      const agentKey = m.agent;
      const a = this.agents.get(agentKey);
      const row = { agent: this.agentLabel(agentKey), role: agentKey === 'lead' ? 'lead' : a?.role || 'agent', model: m.model, action: this.actionLabel(m), ...t, tokens: total(t), costUsd: cost, opusUsd: opus, at: m.at, final: m.final };
      rows.push(row);
      const ag = bucket(byAgent, agentKey, { agent: row.agent, role: row.role, model: m.model, step: a?.step || null });
      add(ag, t);
      ag.messages++;
      ag.costUsd += cost;
      ag.opusUsd += opus;
      const md = bucket(byModel, m.model || '?', { model: m.model || '?', label: PRICES[fam]?.label || m.model });
      add(md, t);
      md.messages++;
      md.costUsd += cost;
      md.opusUsd += opus;
    }
    // Worker models: their own tokens, free on a subscription unless workers.json gives a price.
    for (const w of this.workerRows.filter((x) => x.turn === turn)) {
      const t = { ...zero(), input: w.input, output: w.output };
      const opus = price(t, OPUS);
      const who = `${this.agentLabel(w.agent)} → ${w.label}`;
      rows.push({ agent: who, role: 'worker', model: w.model, action: `writes ${w.file}${w.counted ? '' : ' (tokens not reported)'}`, ...t, tokens: total(t), costUsd: 0, opusUsd: opus, at: w.at, final: true });
      const ag = bucket(byAgent, `worker:${w.label}:${w.agent}`, { agent: who, role: 'worker', model: w.model, step: this.agents.get(w.agent)?.step || null });
      add(ag, t);
      ag.messages++;
      ag.opusUsd += opus;
      const md = bucket(byModel, w.model, { model: w.model, label: w.label, worker: true });
      add(md, t);
      md.messages++;
      md.opusUsd += opus;
    }
    // The native pool (coders that are worker models, run by the Scheduler): one row per request
    // they made. Priced when the owner entered what the service charges (the Keys page).
    const calls = this.readPool().filter((e) => e.t === 'call');
    let workerCost = 0;
    let unpriced = false;
    for (const e of calls.slice(this.poolBooked)) {
      // An agent coder sends its whole conversation again each round: most of that input is a
      // cache hit, which DeepSeek charges at a fiftieth. Counted as new input it made a run look
      // ten times dearer than its bill (found on 2026-12-16).
      const cached = Math.min(Math.round(e.in || 0), Math.round(e.cached || 0));
      const t = { ...zero(), input: Math.round(e.in || 0) - cached, cacheRead: cached, output: Math.round(e.out || 0) };
      const p = poolPrice(e.model, e.at);
      const cost = p ? (t.input * p.in + t.cacheRead * p.cache + t.output * p.out) / 1e6 : 0;
      if (!p) unpriced = true;
      workerCost += cost;
      const opus = price(t, OPUS);
      const reading = e.kind === 'map';
      const who = reading ? `${e.worker || 'Worker'} reader` : `${e.worker || 'Worker'} coder ${e.slot || ''}`.trim();
      rows.push({ agent: who, role: 'worker', model: e.model, action: reading ? `reads ${e.files} file(s) for the map` : `${e.round ? 'fixes' : 'writes'} step ${e.step}${p?.peak ? ' (peak price)' : ''}`, ...t, tokens: total(t), costUsd: cost, opusUsd: opus, at: e.at, final: true, ms: e.ms });
      const ag = bucket(byAgent, reading ? 'pool:map' : `pool:${e.slot}`, { agent: who, role: 'worker', model: e.model, step: null, priced: Boolean(p) });
      if (!reading && !String(ag.step || '').split(', ').includes(e.step)) ag.step = ag.step ? `${ag.step}, ${e.step}` : e.step;
      add(ag, t);
      ag.messages++;
      ag.costUsd += cost;
      ag.opusUsd += opus;
      const md = bucket(byModel, e.model, { model: e.model, label: e.worker, worker: true });
      add(md, t);
      md.messages++;
      md.costUsd += cost;
      md.opusUsd += opus;
    }
    this.poolBooked = calls.length;
    rows.sort((x, y) => x.at - y.at);

    // Reconcile with the CLI: its numbers are the real cost; what we did not see is background work.
    const background = { ...zero(), costUsd: 0, opusUsd: 0 };
    for (const [model, c] of Object.entries(cliTurn)) {
      const seen = [...byModel.values()].find((x) => x.model === model) || bucket(byModel, model, { model, label: PRICES[family(model)]?.label || model });
      const over = { input: Math.max(0, c.input - seen.input), output: Math.max(0, c.output - seen.output), cacheRead: Math.max(0, c.cacheRead - seen.cacheRead), cacheWrite5m: Math.max(0, c.cacheWrite5m - seen.cacheWrite5m), cacheWrite1h: Math.max(0, c.cacheWrite1h - seen.cacheWrite1h) };
      add(background, over);
      background.costUsd += Math.max(0, c.costUsd - seen.costUsd);
      background.opusUsd += price(over, OPUS);
      seen.cliCostUsd = c.costUsd;
    }
    const sum = (list, k) => list.reduce((s, x) => s + (x[k] || 0), 0);
    const agents = [...byAgent.values()];
    const totals = { ...zero(), costUsd: 0, opusUsd: 0 };
    for (const a of agents) add(totals, a);
    add(totals, background);
    totals.tokens = total(totals);
    totals.newTokens = totals.input + totals.cacheWrite5m + totals.cacheWrite1h + totals.output;
    // The real cost is the CLI's when it reported one; our own pricing otherwise (a non-Claude lead).
    const cliCost = sum(Object.values(cliTurn), 'costUsd');
    totals.costUsd = (Object.keys(cliTurn).length ? cliCost : sum(agents.filter((a) => a.role !== 'worker'), 'costUsd')) + workerCost;
    totals.workerCostUsd = workerCost;
    totals.workerUnpriced = unpriced;
    totals.opusUsd = sum(agents, 'opusUsd') + background.opusUsd;
    totals.workerTokens = sum(agents.filter((a) => a.role === 'worker'), 'input') + sum(agents.filter((a) => a.role === 'worker'), 'output');

    const report = {
      runId: this.run.id,
      turn,
      at: new Date().toISOString(),
      title: this.run.title || null,
      cwd: this.run.cwd,
      mode: this.agents.size ? 'crew' : 'solo',
      leadModel: this.run.model || null,
      durationMs: result?.duration_ms ?? (started ? Date.now() - started : null),
      totals,
      background,
      agents: agents.sort((x, y) => y.costUsd + y.opusUsd / 1000 - (x.costUsd + x.opusUsd / 1000)),
      models: [...byModel.values()],
      actions: rows.slice(-500),
      actionsTotal: rows.length,
      loop: this.loopSummary(),
    };
    report.cases = this.recordCases();
    this.reports.push(report);
    if (this.reports.length > 20) this.reports.shift();
    this.persist(report);
    return report;
  }

  loopSummary() {
    const plan = this.readLoop();
    if (!plan?.steps?.length) return null;
    const attempts = plan.attempts || [];
    const passes = (id) => {
      const a = attempts.filter((x) => x.step === id);
      return a.length > 0 && a[a.length - 1].pass;
    };
    return {
      version: plan.version,
      steps: plan.steps.length,
      passed: plan.steps.filter((s) => passes(s.id)).length,
      attempts: attempts.length,
      failed: attempts.filter((a) => !a.pass && (!a.kind || a.kind === 'fail')).length,
      timeouts: attempts.filter((a) => a.kind === 'timeout').length,
      unavailable: attempts.filter((a) => a.kind === 'unavailable').length,
      queue: (plan.queue || []).map((q) => ({ step: q.step, reason: q.reason, retries: q.retries || 0, due: q.due || null })),
      detail: this.loopDetail(plan),
    };
  }

  readPool() {
    if (!this.run.loopFile) return [];
    try {
      return fs
        .readFileSync(`${this.run.loopFile}.pool.jsonl`, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  loopDetail(plan) {
    const pool = this.readPool();
    const open = new Map(); // step -> the claim that has not ended
    const last = new Map(); // step -> { slot, worker }
    let down = null;
    for (const e of pool) {
      if (e.t === 'claim') open.set(e.step, e);
      if (e.t === 'end') {
        open.delete(e.step);
        if (e.result === 'no-worker' && !e.attempts) down = e.note || 'no worker answers';
      }
      if (e.t === 'call' || e.t === 'claim') last.set(e.step, { slot: e.slot, worker: e.worker || last.get(e.step)?.worker || null, model: e.model || last.get(e.step)?.model || null });
    }
    return {
      open: Boolean(plan.open) && !fs.existsSync(`${this.run.loopFile}.closed`),
      pool: pool.length ? { active: open.size, down, coders: new Set(pool.filter((e) => e.slot).map((e) => e.slot)).size } : null,
      steps: plan.steps.map((s) => ({
        id: s.id,
        title: s.title,
        files: s.files,
        check: s.check,
        after: s.after || [],
        working: open.has(s.id),
        coder: last.has(s.id) ? last.get(s.id) : null,
        attempts: (plan.attempts || []).filter((a) => a.step === s.id).map((a) => ({ n: a.n, kind: a.kind || (a.pass ? 'pass' : 'fail'), pass: Boolean(a.pass), by: a.by || 'coder', sig: a.sig || null })),
      })),
    };
  }

  readLoop() {
    if (!this.run.loopFile) return null;
    try {
      return JSON.parse(fs.readFileSync(this.run.loopFile, 'utf8'));
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ failed checks

  /**
   * One case per plan step that failed at least once: its attempts in order, whether it passed in
   * the end, how critical it is, and how it relates to the other steps. Upserted into cases.json.
   */
  recordCases() {
    const plan = this.readLoop();
    if (!plan?.steps?.length) return [];
    const attempts = plan.attempts || [];
    const norm = (s) => String(s || '').replace(/\d+(\.\d+)?/g, 'N').replace(/(["'`]).*?\1/g, '"…"').replace(/[A-Za-z]:\\[^\s]+|\/[^\s]+/g, '<path>').trim().toLowerCase();
    const dependents = (id, seen = new Set()) => {
      for (const s of plan.steps) if (s.after.includes(id) && !seen.has(s.id)) (seen.add(s.id), dependents(s.id, seen));
      return seen;
    };
    const failing = plan.steps.filter((s) => attempts.some((a) => a.step === s.id && !a.pass));
    if (!failing.length) return [];
    const sigs = {};
    for (const s of failing) sigs[s.id] = new Set(attempts.filter((a) => a.step === s.id && !a.pass && a.sig).map((a) => norm(a.sig)));

    const file = path.join(config.DATA_DIR, 'audit', 'cases.json');
    let all = {};
    try {
      all = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* first case */
    }
    const keys = [];
    for (const s of failing) {
      const mine = attempts.filter((a) => a.step === s.id);
      const last = mine[mine.length - 1];
      const fails = mine.filter((a) => !a.pass && (!a.kind || a.kind === 'fail')).length;
      const firstPass = mine.findIndex((a) => a.pass);
      const regression = mine.some((a, i) => (a.by === 'tester' || a.by === 'verify') && !a.pass && mine.slice(0, i).some((b) => b.pass));
      const limit = (plan.queue || []).some((q) => q.step === s.id && q.reason === 'limit') || fails >= 3;
      const deps = [...dependents(s.id)];
      const related = [];
      for (const d of deps) related.push({ step: d, why: 'waits on it' });
      for (const a of s.after) related.push({ step: a, why: 'comes after' });
      for (const o of plan.steps) {
        if (o.id === s.id) continue;
        const shared = o.files.filter((f) => s.files.includes(f));
        if (shared.length) related.push({ step: o.id, why: `shares ${shared.map(base).join(', ')}` });
        if (sigs[o.id] && [...sigs[s.id]].some((x) => x && sigs[o.id].has(x))) related.push({ step: o.id, why: 'same error' });
      }
      const open = !last?.pass;
      let score = Math.min(fails, 5) + (open ? 4 : 0) + (regression ? 3 : 0) + (limit ? 2 : 0) + deps.length;
      if (!fails) score += 1; // only timeouts / unavailable
      const level = score >= 8 ? 'critical' : score >= 5 ? 'high' : score >= 2 ? 'medium' : 'low';
      const key = `${this.run.id}|v${plan.version}|${s.id}`;
      all[key] = {
        key,
        runId: this.run.id,
        conversation: this.run.title || null,
        cwd: this.run.cwd,
        goal: plan.goal || '',
        planVersion: plan.version,
        step: s.id,
        title: s.title,
        files: s.files,
        spec: s.spec.slice(0, 1500),
        check: s.check,
        after: s.after,
        status: open ? ((plan.queue || []).some((q) => q.step === s.id && !q.due) ? 'held' : 'open') : 'passed',
        passedOnAttempt: firstPass >= 0 ? mine[firstPass].n : null,
        failures: fails,
        timeouts: mine.filter((a) => a.kind === 'timeout').length,
        unavailable: mine.filter((a) => a.kind === 'unavailable').length,
        testerRegression: regression,
        level,
        score,
        related,
        attempts: mine.map((a) => ({ n: a.n, kind: a.kind || (a.pass ? 'pass' : 'fail'), by: a.by || '', ms: a.ms, at: a.at, sig: a.sig || null, tail: a.tail || null })),
        firstAt: all[key]?.firstAt || mine[0]?.at,
        lastAt: last?.at,
      };
      keys.push(key);
    }
    // Keep the newest 5000 cases.
    const list = Object.values(all).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
    const kept = Object.fromEntries(list.slice(0, 5000).map((c) => [c.key, c]));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept, null, 1));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      /* the report still carries them */
    }
    return keys.map((k) => kept[k]).filter(Boolean);
  }

  persist(report) {
    try {
      const dir = path.join(config.DATA_DIR, 'audit');
      fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'runs', `${report.runId}.json`), JSON.stringify(this.reports, null, 1));
      const t = report.totals;
      const line = {
        runId: report.runId,
        turn: report.turn,
        at: report.at,
        title: report.title,
        cwd: report.cwd,
        mode: report.mode,
        leadModel: report.leadModel,
        durationMs: report.durationMs,
        tokens: t.tokens,
        newTokens: t.newTokens,
        workerTokens: t.workerTokens,
        costUsd: t.costUsd,
        opusUsd: t.opusUsd,
        agents: report.agents.length,
        steps: report.loop?.steps ?? null,
        passed: report.loop?.passed ?? null,
        failedChecks: report.loop?.failed ?? null,
      };
      fs.appendFileSync(path.join(dir, 'turns.jsonl'), `${JSON.stringify(line)}\n`);
    } catch {
      /* the live report is still served */
    }
  }

  /** The audit so far, for the map: closed turns plus the turn in progress (estimated). */
  snapshot() {
    const live = [];
    for (const m of this.messages.values()) {
      if (m.turn !== this.turn || !m.usage) continue;
      const t = tokensOf(m.usage);
      live.push({ agent: this.agentLabel(m.agent), model: m.model, action: this.actionLabel(m), ...t, tokens: total(t), costUsd: price(t, PRICES[family(m.model)]), opusUsd: price(t, OPUS), at: m.at, final: m.final });
    }
    const t = live.reduce((acc, r) => add(acc, r), zero());
    return {
      runId: this.run.id,
      reports: this.reports,
      live: live.length ? { turn: this.turn, actions: live.slice(-200), tokens: total(t), costUsd: live.reduce((s, r) => s + r.costUsd, 0), opusUsd: live.reduce((s, r) => s + r.opusUsd, 0), estimated: live.some((r) => !r.final) } : null,
      loop: this.loopSummary(),
    };
  }
}

function readCases({ limit = 300 } = {}) {
  try {
    const all = Object.values(JSON.parse(fs.readFileSync(path.join(config.DATA_DIR, 'audit', 'cases.json'), 'utf8')));
    return all.sort((a, b) => b.score - a.score || String(b.lastAt).localeCompare(String(a.lastAt))).slice(0, limit);
  } catch {
    return [];
  }
}

function readTurns({ limit = 200 } = {}) {
  try {
    const lines = fs.readFileSync(path.join(config.DATA_DIR, 'audit', 'turns.jsonl'), 'utf8').trim().split('\n');
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}

module.exports = { Audit, PRICES, price, tokensOf, readCases, readTurns };
