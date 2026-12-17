/**
 * Agent activity: which agent is touching which file, right now.
 *
 * This is the model behind the Map view. It is fed the same message shape the
 * timeline renders (`{role, parts, agentId?, parentToolId?}`), so one model
 * serves both a live run and the replay of a transcript off disk -- the only
 * difference is how fast the messages arrive.
 *
 * Every `tool_use` becomes a *call* with a status (`pending` while its
 * arguments are still streaming, `running` once it is issued, `done`/`error`
 * once its `tool_result` comes back) and a list of *targets*: the files,
 * folders, the terminal or the web it is aimed at. The renderer draws one line
 * per running call from the agent to each target.
 *
 * Deliberately mutable: a live turn can fold hundreds of events, and the
 * renderer only needs to know *that* something changed (`version`), not to
 * diff two copies. Never call `fold*` from inside a React state updater --
 * StrictMode runs those twice and every call would be counted twice.
 */

/** Rows that are not files. Their keys cannot collide with a path. */
export const SPECIAL = {
  terminal: '::terminal',
  web: '::web',
};

const FILE_TOOLS = {
  Read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'write',
  NotebookEdit: 'edit',
  NotebookRead: 'read',
};
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'LS']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** How many file paths to guess out of one shell command, at most. */
const MAX_SHELL_GUESSES = 3;

// --------------------------------------------------------------------- paths

/** Forward slashes, no trailing slash, `c:` drive letters upper-cased. */
export function normPath(p) {
  if (!p || typeof p !== 'string') return null;
  let s = p.trim().replace(/\\/g, '/');
  // Git-Bash style /c/Users/... is the same place as C:/Users/...
  const bash = /^\/([a-zA-Z])\/(.*)$/.exec(s);
  if (bash) s = `${bash[1]}:/${bash[2]}`;
  if (/^[a-zA-Z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/') && !/^[A-Z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

const isAbsolute = (p) => /^[A-Z]:\//.test(p) || p.startsWith('/');

/** Resolve `p` against `cwd`, collapsing `.` and `..`. */
export function resolvePath(p, cwd) {
  const n = normPath(p);
  if (!n) return null;
  const base = normPath(cwd);
  const joined = isAbsolute(n) || !base ? n : `${base}/${n}`;
  const out = [];
  const segs = joined.split('/');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === '.' || (seg === '' && i > 0)) continue;
    if (seg === '..') {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join('/') || '/';
}

/** Windows paths are case-insensitive, so identity is decided lower-cased. */
const keyOf = (p) => p.toLowerCase();

/** The identity of any path, as the model keys it. */
export const pathKey = (p) => {
  const n = normPath(p);
  return n ? keyOf(n) : null;
};

/**
 * Extensions a guessed path must end in. A whitelist, because the alternative
 * -- "anything with a dot" -- matches `process.argv`, `obj.href` and every
 * version number in a command line.
 */
const FILE_EXT = new Set(
  (
    'js jsx ts tsx mjs cjs json md mdx css scss sass less html htm php py rb go rs java kt kts c h cc cpp hpp cs ' +
    'txt yml yaml toml xml sh bash ps1 psm1 bat cmd lua sql env lock vue svelte dart gradle ini cfg conf log csv ' +
    'tsv png jpg jpeg gif svg webp ico pdf zip blend fbx glb gltf wav ogg mp3 dll exe pak bin dat lnk properties'
  ).split(' '),
);

/**
 * Pull path-looking tokens out of a shell command. A guess, and labelled so.
 *
 * Only the command line itself is read, not a heredoc body: a `cat > x <<EOF`
 * carries a whole script, and every identifier in it would look like a path.
 * A leading `cd <dir> &&` is honoured, so the guesses resolve where the
 * command actually ran.
 *
 * @returns {{ base: string|null, paths: string[] }}
 */
export function guessShellPaths(command) {
  const out = { base: null, paths: [] };
  if (!command || typeof command !== 'string') return out;
  let text = command;
  const heredoc = text.indexOf('<<');
  if (heredoc >= 0) text = text.slice(0, heredoc);
  // `cd "dir" 2>/dev/null && ...` is common, so a redirection may sit between.
  const cd = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s+\d?>\s*\S+)*\s*(?:&&|;|\n)/.exec(text);
  if (cd) {
    out.base = cd[1] || cd[2] || cd[3];
    text = text.slice(cd[0].length);
  }
  const found = [];
  // Quoted strings first (paths with spaces), then bare tokens.
  const re = /"([^"\n]{2,260})"|'([^'\n]{2,260})'|([^\s"'|;&<>()`]+)/g;
  let m;
  while ((m = re.exec(text)) && found.length < MAX_SHELL_GUESSES * 3) {
    const tok = (m[1] || m[2] || m[3] || '').trim();
    if (!tok || tok.startsWith('-') || tok.includes('://')) continue;
    // Paths are made of these; code fragments and globs are not.
    if (!/^[\w.~:\\/ -]+$/.test(tok)) continue;
    const ext = /\.([a-zA-Z0-9]{1,10})$/.exec(tok);
    if (!ext || !FILE_EXT.has(ext[1].toLowerCase())) continue;
    const stem = tok.split(/[\\/]/).pop();
    if (!stem || stem.startsWith('.') && stem.length < 3) continue;
    found.push(tok);
  }
  out.paths = [...new Set(found)].slice(0, MAX_SHELL_GUESSES);
  return out;
}

/**
 * What a tool call is aimed at.
 * @returns {Array<{key:string, path:string|null, kind:'file'|'dir'|'special', op:string, guess?:boolean, label?:string}>}
 */
export function targetsOf(toolName, input, cwd) {
  const name = String(toolName || '');
  const inp = input && typeof input === 'object' ? input : {};
  const out = [];
  const addPath = (p, kind, op, extra) => {
    const abs = resolvePath(p, cwd);
    if (abs) out.push({ key: keyOf(abs), path: abs, kind, op, ...extra });
  };

  if (FILE_TOOLS[name]) {
    addPath(inp.file_path || inp.notebook_path || inp.path, 'file', FILE_TOOLS[name]);
  } else if (SEARCH_TOOLS.has(name)) {
    addPath(inp.path || cwd, 'dir', 'search', { label: inp.pattern || null });
  } else if (SHELL_TOOLS.has(name)) {
    const cmd = inp.command || '';
    out.push({ key: SPECIAL.terminal, path: null, kind: 'special', op: 'run', label: cmd || name });
    const guess = guessShellPaths(cmd);
    const base = guess.base ? resolvePath(guess.base, cwd) : cwd;
    for (const p of guess.paths) {
      const abs = resolvePath(p, base);
      if (abs) out.push({ key: keyOf(abs), path: abs, kind: 'file', op: 'shell', guess: true });
    }
  } else if (WEB_TOOLS.has(name)) {
    let label = inp.query || inp.url || name;
    try {
      if (inp.url) label = new URL(inp.url).host;
    } catch {
      /* keep the raw url */
    }
    out.push({ key: SPECIAL.web, path: null, kind: 'special', op: 'web', label });
  } else if (/^mcp__/.test(name)) {
    // An MCP tool may still name a file; if it does, point at it.
    const p = inp.file_path || inp.path || inp.filename;
    if (typeof p === 'string') addPath(p, 'file', 'read');
  }
  return out;
}

/** Best-effort file path out of a tool's *incomplete* streaming JSON. */
const PARTIAL_PATH_RE = /"(file_path|notebook_path|path|command)"\s*:\s*"((?:[^"\\]|\\.)*)"/;
function pathFromPartialJson(json) {
  const m = PARTIAL_PATH_RE.exec(json || '');
  if (!m) return null;
  try {
    return { field: m[1], value: JSON.parse(`"${m[2]}"`) };
  } catch {
    return null;
  }
}

/**
 * The fields whose content is worth showing *as it is written*: the body of a
 * file being written, the replacement text of an edit, a command.
 */
const LIVE_FIELDS = ['content', 'new_string', 'old_string', 'command', 'new_source'];
/** Re-decode the streaming arguments only after this many new characters. */
const LIVE_DECODE_STEP = 60;
/** How much of a tool result a call keeps, for the cards. */
const MAX_RESULT_CHARS = 4000;

/**
 * Decode a string field out of *incomplete* JSON: everything written so far,
 * escapes resolved, even though the closing quote has not arrived yet. This is
 * what lets a card show a file's body appearing as the agent types it.
 * @returns {{value: string, done: boolean} | null}
 */
export function partialStringField(json, field) {
  const m = new RegExp(`"${field}"\\s*:\\s*"`).exec(json || '');
  if (!m) return null;
  let i = m.index + m[0].length;
  let out = '';
  const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
  while (i < json.length) {
    const ch = json[i];
    if (ch === '"') return { value: out, done: true };
    if (ch === '\\') {
      const nx = json[i + 1];
      if (nx === undefined) break;
      if (nx === 'u') {
        const hex = json.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += ESC[nx] ?? nx;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return { value: out, done: false };
}

function decodeLive(call, json) {
  const live = call.live || {};
  for (const f of LIVE_FIELDS) {
    const got = partialStringField(json, f);
    if (got) live[f] = got.value;
  }
  call.live = live;
}

// ------------------------------------------------------------------- model

export function createActivity(cwd, mainLabel = null) {
  return {
    cwd: normPath(cwd) || null,
    /** What to call the run's own agent: a team agent's role name rather than "main agent". */
    mainLabel,
    /** agentKey -> { key, label, glyph, index, parentCall, lastCall, status, tool } */
    agents: {},
    agentOrder: [],
    /** toolId -> call */
    calls: {},
    callOrder: [],
    /** target key -> { key, path, kind, label, reads, edits, writes, searches, runs, lastAt, lastOp, guess } */
    targets: {},
    /** Streaming bookkeeping: `${agent}:${index}` -> { id, json } */
    streaming: {},
    version: 0,
    /** Totals for the legend. */
    totals: { calls: 0, edits: 0, reads: 0, files: 0 },
  };
}

const GLYPHS = ['◆', '◇', '◈', '○', '◎', '□', '△', '▽'];

function ensureAgent(state, key, label) {
  let agent = state.agents[key];
  if (!agent) {
    const index = state.agentOrder.length;
    agent = {
      key,
      label: label || (key === 'main' ? state.mainLabel || 'main agent' : `subagent ${String(key).slice(0, 6)}`),
      glyph: GLYPHS[index % GLYPHS.length],
      index,
      parentCall: key === 'main' ? null : key,
      lastCall: null,
      tool: null,
      status: 'idle',
    };
    state.agents[key] = agent;
    state.agentOrder.push(key);
  } else if (label && agent.label.startsWith('subagent ')) {
    agent.label = label;
  }
  return agent;
}

/** Which agent a message belongs to. Live: the spawning call. Replay: the subagent file. */
function agentKeyOf(state, message) {
  if (message.parentToolId) {
    const spawner = state.calls[message.parentToolId];
    const label = spawner?.input?.description || spawner?.input?.subagent_type || null;
    ensureAgent(state, message.parentToolId, label);
    return message.parentToolId;
  }
  if (message.agentId) {
    ensureAgent(state, `sub:${message.agentId}`);
    return `sub:${message.agentId}`;
  }
  ensureAgent(state, 'main');
  return 'main';
}

function touchTarget(state, t, now) {
  let row = state.targets[t.key];
  if (!row) {
    row = {
      key: t.key,
      path: t.path,
      kind: t.kind,
      label: t.label || null,
      reads: 0,
      edits: 0,
      writes: 0,
      searches: 0,
      runs: 0,
      lastAt: 0,
      lastOp: null,
      guess: Boolean(t.guess),
      firstAt: now,
    };
    state.targets[t.key] = row;
    if (t.kind === 'file' && !t.guess) state.totals.files++;
  }
  // A real touch upgrades a guessed one; a guess never downgrades a real one.
  if (!t.guess) row.guess = false;
  if (t.kind === 'file' && row.kind === 'dir') row.kind = 'file';
  if (t.label) row.label = t.label;
  if (t.op === 'read') row.reads++;
  else if (t.op === 'edit') row.edits++;
  else if (t.op === 'write') row.writes++;
  else if (t.op === 'search') row.searches++;
  else row.runs++;
  row.lastAt = now;
  row.lastOp = t.op;
}

function startCall(state, { id, agentKey, toolName, input, status, now }) {
  let call = state.calls[id];
  const fresh = !call;
  if (fresh) {
    call = {
      id,
      agent: agentKey,
      tool: toolName,
      input: input || null,
      status,
      targets: [],
      startedAt: now,
      endedAt: null,
    };
    state.calls[id] = call;
    state.callOrder.push(id);
    state.totals.calls++;
  } else {
    call.tool = toolName || call.tool;
    if (input) call.input = input;
    if (call.status === 'pending' && status === 'running') call.status = 'running';
  }

  // Targets are (re)derived whenever we learn more about the input. Only the
  // first time a target is attached does it count as a touch.
  if (input) {
    const next = targetsOf(call.tool, input, state.cwd);
    const had = new Set(call.targets.map((t) => t.key));
    for (const t of next) {
      if (!had.has(t.key)) touchTarget(state, t, now);
      if (t.op === 'edit' || t.op === 'write') state.totals.edits += had.has(t.key) ? 0 : 1;
      if (t.op === 'read') state.totals.reads += had.has(t.key) ? 0 : 1;
    }
    // Keep a streamed guess the final input no longer names? No -- the final
    // input is the truth.
    if (next.length) call.targets = next;
  }

  const agent = ensureAgent(state, agentKey);
  agent.lastCall = id;
  agent.tool = call.tool;
  agent.status = 'working';

  if (AGENT_TOOLS.has(call.tool)) {
    const type = input?.subagent_type || null;
    const seatKey = type ? `roster:${type}` : null;
    if (seatKey && state.agents[seatKey]) {
      // A member of the crew that was standing by takes this call: the same row, now at work.
      const seat = state.agents[seatKey];
      delete state.agents[seatKey];
      seat.standby = false;
      seat.task = input?.description || null;
      seat.fromRoster = type;
      if (state.agents[id]) {
        // Its first message got here before its name did.
        state.agents[id].label = seat.label;
        state.agents[id].glyph = seat.glyph;
        state.agents[id].task = seat.task;
        state.agentOrder.splice(state.agentOrder.indexOf(seatKey), 1);
      } else {
        seat.key = id;
        seat.parentCall = id;
        state.agents[id] = seat;
        state.agentOrder[state.agentOrder.indexOf(seatKey)] = id;
      }
      state.agentOrder.forEach((key, i) => {
        state.agents[key].index = i;
      });
    } else {
      // The spawned subagent will report under this id; name it now.
      const label = input?.description || input?.subagent_type || null;
      if (label) ensureAgent(state, id, label);
    }
  }
  // Once the call's input is known: which member it is (numbered), its model, its step and task.
  if (AGENT_TOOLS.has(call.tool) && input?.subagent_type && !call.dispatchTagged) {
    call.dispatchTagged = true;
    tagDispatch(state, id, input);
  }
  return call;
}

const ROLE_IN_PROMPT = /You are (?:the|a) (builder|scout|planner|coder|tester|reviewer)\b/i;

/**
 * Name a dispatched member the way a team run names its agents: role and number ("Coder 2"), with
 * the model it runs on, the plan step it took and its task. Crew mode in VS Code sends the built-in
 * general-purpose helper with a role line, so the role is read from the prompt there.
 */
function tagDispatch(state, id, input) {
  const agent = state.agents[id];
  if (!agent) return;
  let type = input.subagent_type;
  if (!state.roster?.[type]) {
    const m = ROLE_IN_PROMPT.exec(String(input.prompt || ''));
    if (m) type = m[1].toLowerCase();
  }
  const info = state.roster?.[type] || (ROLE_IN_PROMPT.test(String(input.prompt || '')) ? { label: type[0].toUpperCase() + type.slice(1) } : null);
  agent.model = input.model || info?.model || agent.model || null;
  if (info?.worker && !agent.worker) agent.plannedWorker = info.worker;
  agent.task = input.description || agent.task || null;
  const step = /STEP\s+([A-Za-z0-9_-]+)/.exec(String(input.prompt || ''));
  agent.step = step ? step[1] : null;
  if (!info) return; // a team run's helper keeps the name its task gave it
  state.dispatchCount = state.dispatchCount || {};
  const n = (state.dispatchCount[type] = (state.dispatchCount[type] || 0) + 1);
  agent.type = type;
  agent.n = n;
  agent.label = n > 1 ? `${info.label} ${n}` : info.label;
  if (info.glyph) agent.glyph = info.glyph;
  if (n > 1) {
    // Next to the others of its role, not at the end of the list.
    const order = state.agentOrder;
    const from = order.indexOf(id);
    let last = -1;
    order.forEach((k, i) => {
      if (k !== id && state.agents[k]?.type === type) last = i;
    });
    if (from >= 0 && last >= 0 && from !== last + 1) {
      order.splice(from, 1);
      order.splice(from < last ? last : last + 1, 0, id);
      order.forEach((k, i) => {
        if (state.agents[k]) state.agents[k].index = i;
      });
    }
  }
  if (n === 2) {
    // A second one of the same role: the first becomes "1".
    const first = Object.values(state.agents).find((a) => a !== agent && a.type === type && a.n === 1);
    if (first) first.label = `${info.label} 1`;
  }
}

/** A model id or alias as people say it: "Haiku", "Opus 5.5", "deepseek-v4.1-flash". */
export function modelName(m) {
  if (!m) return null;
  const s = String(m);
  const alias = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
  if (alias[s.toLowerCase()]) return alias[s.toLowerCase()];
  const c = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(s);
  if (c) return `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}.${c[3]}`;
  if (s.startsWith('ollama:')) return s.slice(7).replace(/:cloud$/, '');
  return s;
}

/**
 * Put the crew of a conversation on the map before any of it has worked: one row per member,
 * standing by. A member's row becomes the real agent the moment the lead calls it (startCall).
 *
 * @param roster [{ name, label, glyph, model, description }] from the run (`meta.roster`)
 */
export function seedRoster(state, roster, leadModel = null) {
  if (!Array.isArray(roster) || !roster.length || state.rosterSeeded) return;
  state.rosterSeeded = true;
  // "Coder · DeepSeek V4.1 flash" runs on Haiku and hands its files to DeepSeek: role, model and
  // worker are kept apart, so a box reads "Coder 2 · Haiku -> DeepSeek V4.1 flash" without repeats.
  state.roster = Object.fromEntries(
    roster.map((m) => {
      const via = /^(.*), checked by (\w+)$/.exec(String(m.model || ''));
      return [m.name, { label: String(m.label || m.name).split(' · ')[0], glyph: m.glyph, model: via ? via[2].toLowerCase() : m.model, worker: via ? via[1] : null }];
    }),
  );
  const lead = ensureAgent(state, 'main');
  if (lead.label === 'main agent') lead.label = 'Lead';
  if (leadModel) lead.model = leadModel;
  const used = new Set(
    Object.values(state.calls)
      .filter((c) => AGENT_TOOLS.has(c.tool) && c.input?.subagent_type)
      .map((c) => c.input.subagent_type),
  );
  for (const member of roster) {
    if (used.has(member.name)) continue;
    const seat = ensureAgent(state, `roster:${member.name}`, member.label || member.name);
    if (member.glyph) seat.glyph = member.glyph;
    seat.parentCall = null;
    seat.standby = true;
    seat.role = member.description || null;
    seat.model = state.roster[member.name]?.model || null;
    seat.plannedWorker = state.roster[member.name]?.worker || null;
  }
  state.version++;
}

/** A crew call that was refused before its member did anything: the member is standing by again. */
function giveSeatBack(state, id) {
  const agent = state.agents[id];
  if (!agent || !agent.fromRoster || agent.lastCall) return;
  const key = `roster:${agent.fromRoster}`;
  if (state.agents[key]) return;
  delete state.agents[id];
  agent.key = key;
  agent.parentCall = null;
  agent.standby = true;
  agent.task = null;
  agent.status = 'idle';
  state.agents[key] = agent;
  state.agentOrder[state.agentOrder.indexOf(id)] = key;
}

function endCall(state, id, isError, now, resultText) {
  const call = state.calls[id];
  if (!call || call.endedAt != null) return;
  call.status = isError ? 'error' : 'done';
  call.endedAt = now;
  // Kept for the cards: what a read returned, what a command printed.
  if (typeof resultText === 'string') {
    call.result = resultText.slice(0, MAX_RESULT_CHARS);
    // Tools that report their state last (the ZeroTouch operator's SCREEN line) keep their end too.
    if (resultText.length > MAX_RESULT_CHARS) call.resultTail = resultText.slice(-400);
  }
  const agent = state.agents[call.agent];
  // A coder that handed a file to a worker model (DeepSeek, Gemini): the model that wrote it.
  const wrote = /__write_file$/.test(call.tool || '') && !isError && /^Written by (.+?) \(/.exec(resultText || '');
  if (agent && wrote) agent.worker = wrote[1];
  // A pool coder took a step from the Scheduler: that is the step it is on now.
  const claimed = /__claim_step$/.test(call.tool || '') && !isError && /^STEP (\S+): (.*)/.exec(resultText || '');
  if (agent && claimed) {
    agent.step = claimed[1];
    agent.task = claimed[2].slice(0, 80);
    agent.steps = [...(agent.steps || []), claimed[1]];
  }
  if (agent && agent.lastCall === id) agent.status = 'idle';
  if (AGENT_TOOLS.has(call.tool) && state.agents[id]) state.agents[id].status = 'done';
  // Refused before it started (a rule, a permission): the crew member it named is standing by again.
  if (AGENT_TOOLS.has(call.tool) && isError) giveSeatBack(state, id);
}

/**
 * Fold one timeline-shaped message.
 * @param {number} now timestamp to stamp changes with (ms; renderer clock)
 * @returns {boolean} whether anything changed
 */
export function foldMessage(state, message, now = Date.now()) {
  if (!message?.parts?.length) return false;
  let changed = false;
  const agentKey = agentKeyOf(state, message);
  for (const part of message.parts) {
    if (part.kind === 'tool_use' && part.toolId) {
      startCall(state, {
        id: part.toolId,
        agentKey,
        toolName: part.toolName,
        input: part.input,
        status: part.streaming ? 'pending' : 'running',
        now,
      });
      changed = true;
    } else if (part.kind === 'tool_result' && part.toolId) {
      endCall(state, part.toolId, part.isError, now, part.text);
      changed = true;
    }
  }
  if (changed) state.version++;
  return changed;
}

/**
 * Fold one raw `stream_event` (from `--include-partial-messages`). This is
 * what makes a line reach out *while the agent is still writing the call*: the
 * tool name is known at block start, and the file path usually arrives in the
 * first few argument deltas, long before the call itself is issued.
 */
export function foldStreamEvent(state, streamEvent, now = Date.now()) {
  const inner = streamEvent?.event || streamEvent;
  if (!inner) return false;
  const agentKey = agentKeyOf(state, { parentToolId: streamEvent?.parent_tool_use_id || null });
  const slot = `${agentKey}:${inner.index}`;

  if (inner.type === 'content_block_start' && inner.content_block?.type === 'tool_use') {
    const block = inner.content_block;
    if (!block.id) return false;
    state.streaming[slot] = { id: block.id, json: '', resolved: null, decodedAt: 0 };
    startCall(state, { id: block.id, agentKey, toolName: block.name, input: null, status: 'pending', now });
    state.version++;
    return true;
  }

  if (inner.type === 'content_block_delta' && inner.delta?.type === 'input_json_delta') {
    const s = state.streaming[slot];
    if (!s) return false;
    s.json += inner.delta.partial_json || '';
    const call = state.calls[s.id];
    if (!call) return false;
    let changed = false;
    // The body being written, for the cards -- decoded in steps, not per delta.
    if (s.json.length - s.decodedAt >= LIVE_DECODE_STEP) {
      s.decodedAt = s.json.length;
      decodeLive(call, s.json);
      changed = true;
    }
    if (!s.resolved) {
      const found = pathFromPartialJson(s.json);
      if (found) {
        s.resolved = found;
        startCall(state, { id: s.id, agentKey, toolName: call.tool, input: { [found.field]: found.value }, status: 'pending', now });
        changed = true;
      }
    }
    if (changed) state.version++;
    return changed;
  }

  if (inner.type === 'content_block_stop') {
    const s = state.streaming[slot];
    const call = s && state.calls[s.id];
    if (call && s.json.length > s.decodedAt) {
      decodeLive(call, s.json);
      state.version++;
    }
    delete state.streaming[slot];
    return Boolean(call);
  }
  return false;
}

/** A turn ended or the process went away: nothing can still be running. */
export function settleAll(state, now = Date.now()) {
  let changed = false;
  for (const id of state.callOrder) {
    const call = state.calls[id];
    if (call.endedAt == null) {
      call.status = 'done';
      call.endedAt = now;
      changed = true;
    }
  }
  for (const key of state.agentOrder) state.agents[key].status = 'idle';
  state.streaming = {};
  if (changed) state.version++;
  return changed;
}

/** Calls still in flight, newest last. */
export function liveCalls(state) {
  return state.callOrder.map((id) => state.calls[id]).filter((c) => c.endedAt == null);
}

// -------------------------------------------------------------------- tree

/**
 * Lay the touched targets out as an explorer-style tree.
 *
 * Only what the agents touched is shown, plus the folders that hold it -- never
 * the whole project, which is what keeps the view cheap on a repo with a
 * `node_modules`. Single-child folder chains are compacted ("src/lib/") the way
 * editors do, so a deep file does not cost a row per folder.
 *
 * @returns {Array<{key, name, depth, kind, path, row?}>} rows in display order
 */
export function buildRows(state) {
  const cwd = state.cwd;
  const cwdKey = cwd ? keyOf(cwd) : null;
  const rows = [];

  // Special rows first, in a fixed order.
  for (const key of [SPECIAL.terminal, SPECIAL.web]) {
    const row = state.targets[key];
    if (row) rows.push({ key, name: key === SPECIAL.terminal ? 'terminal' : 'web', depth: 0, kind: 'special', row });
  }

  // Two roots: the project, and everything outside it.
  const makeNode = (name, path) => ({ name, path, children: new Map(), target: null });
  const project = makeNode(cwd ? cwd.split('/').pop() || cwd : 'project', cwd);
  const outside = makeNode('outside project', null);

  for (const row of Object.values(state.targets)) {
    if (!row.path) continue;
    const pk = keyOf(row.path);
    let root;
    let rel;
    if (cwdKey && (pk === cwdKey || pk.startsWith(`${cwdKey}/`))) {
      root = project;
      rel = row.path.slice(cwd.length).replace(/^\//, '');
    } else {
      root = outside;
      rel = row.path;
    }
    if (!rel) {
      project.target = row;
      continue;
    }
    let node = root;
    const segs = rel.split('/').filter(Boolean);
    let acc = root === project ? cwd : '';
    segs.forEach((seg, i) => {
      acc = acc ? `${acc}/${seg}` : seg;
      const k = seg.toLowerCase();
      if (!node.children.has(k)) node.children.set(k, makeNode(seg, acc));
      node = node.children.get(k);
      if (i === segs.length - 1) node.target = row;
    });
  }

  const walk = (node, depth, prefix) => {
    // Compact a chain of folders that each hold exactly one folder and are not
    // themselves targets.
    let name = prefix ? `${prefix}/${node.name}` : node.name;
    if (!node.target && node.children.size === 1) {
      const [only] = node.children.values();
      if (only.children.size > 0) return walk(only, depth, name);
    }
    const isDir = node.children.size > 0 || node.target?.kind === 'dir';
    rows.push({
      key: node.target ? node.target.key : `dir:${keyOf(node.path || name)}`,
      name,
      depth,
      kind: isDir ? 'dir' : 'file',
      path: node.path,
      row: node.target,
    });
    const kids = [...node.children.values()].sort((a, b) => {
      const ad = a.children.size > 0 ? 0 : 1;
      const bd = b.children.size > 0 ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    for (const kid of kids) walk(kid, depth + 1, '');
  };

  if (project.children.size || project.target) walk(project, 0, '');
  if (outside.children.size) {
    rows.push({ key: 'dir:outside', name: 'outside project', depth: 0, kind: 'dir', path: null, row: null });
    const kids = [...outside.children.values()];
    for (const kid of kids) walk(kid, 1, '');
  }

  // Folder rows that carry a search target are matched by the target key, so
  // a Grep on `src/` lights the `src` row rather than adding a twin. The walk
  // keyed them by target already; nothing else to do.
  return rows;
}

/** Short human label for what an agent is doing. */
export function describeCall(call) {
  if (!call) return '';
  const t = call.targets[0];
  const base = (p) => (p ? p.split('/').pop() : '');
  switch (t?.op) {
    case 'read':
      return `reading ${base(t.path)}`;
    case 'edit':
      return `editing ${base(t.path)}`;
    case 'write':
      return `writing ${base(t.path)}`;
    case 'search':
      return `searching ${t.label ? `"${String(t.label).slice(0, 24)}"` : base(t.path)}`;
    case 'run':
      return `$ ${String(t.label || '').slice(0, 48)}`;
    case 'web':
      return `web: ${String(t.label || '').slice(0, 40)}`;
    default:
      return call.tool || '';
  }
}

/** The model line of an agent's box: its model, and the worker model that wrote its files. */
export function agentModelLine(agent) {
  const worker = agent?.worker ? `→ ${agent.worker}` : agent?.plannedWorker ? `→ ${agent.plannedWorker} (when it writes a file)` : null;
  return [modelName(agent?.model), worker].filter(Boolean).join(' ');
}

/** The task line of an agent's box: the plan step it took and what it was sent to do. */
export function agentTaskLine(agent) {
  return [agent?.step ? `STEP ${agent.step}` : null, agent?.task].filter(Boolean).join(' · ');
}
