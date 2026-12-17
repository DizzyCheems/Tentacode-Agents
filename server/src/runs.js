'use strict';

const { spawn } = require('child_process');
const readline = require('readline');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('./config');
const { planMcp } = require('./mcp');
const { Audit } = require('./audit');
const progress = require('./progress');

/** What a turn's audit says in the conversation: the totals and each agent; the page fetches the rest. */
function auditSummary(r) {
  const pick = (a) => ({ agent: a.agent, role: a.role, model: a.model, step: a.step || null, messages: a.messages, tokens: a.input + a.cacheWrite5m + a.cacheWrite1h + a.cacheRead + a.output, output: a.output, costUsd: a.costUsd, opusUsd: a.opusUsd });
  return {
    turn: r.turn,
    mode: r.mode,
    leadModel: r.leadModel,
    durationMs: r.durationMs,
    totals: r.totals,
    background: { tokens: r.background.input + r.background.cacheWrite5m + r.background.cacheWrite1h + r.background.cacheRead + r.background.output, costUsd: r.background.costUsd },
    agents: r.agents.map(pick),
    actions: r.actionsTotal,
    loop: r.loop,
    cases: r.cases.map((c) => ({ step: c.step, title: c.title, level: c.level, status: c.status, failures: c.failures, timeouts: c.timeouts, unavailable: c.unavailable })),
  };
}

/**
 * Concurrent Claude Code runs.
 *
 * Each run owns one long-lived `claude` process driven over stdio:
 *
 *   claude -p --input-format stream-json --output-format stream-json --verbose
 *
 * One process serves many turns -- each JSON line written to stdin starts a
 * turn, and each turn ends with a `result` event on stdout. That is what makes
 * concurrency cheap here: N simultaneous conversations are just N processes,
 * not N processes per message.
 *
 * Two things about this design are load-bearing:
 *
 *   1. Streaming output must NOT go through `store.emit`. That path is a
 *      500-entry ring buffer (config.EVENT_LOG_SIZE) whose whole purpose is the
 *      polling fallback, and a single turn would flush it. Run events therefore
 *      carry their own per-run `seq` instead of a position in that log, and are
 *      broadcast straight from the manager.
 *
 *   2. We pin the session id with `--session-id` rather than learning it from
 *      the CLI. That means the viewer knows which transcript to expect before
 *      the process has produced a single token, so a new run can be opened in
 *      the UI immediately. The one exception is a *resumed* run, which cannot
 *      know its id up front and takes it from `init`.
 */

/**
 * The permission modes the CLI accepts on `--permission-mode`.
 *
 * Read out of the installed binary rather than from the `--help` listing, which
 * is misleading: help advertises `manual`, but `manual` is only an *alias* --
 * the canonical list is `["acceptEdits","auto","bypassPermissions","default",
 * "dontAsk","plan"]` and the CLI normalises `manual` to `default` before it ever
 * reaches the wire. Both spellings are accepted here so neither caller is
 * surprised, and `init` reports whichever the CLI settled on.
 *
 * `bypassPermissions` is deliberately *not* offered to the UI: the CLI itself
 * describes it as "recommended only for sandboxes with no internet access", and
 * these runs work in real project directories. It stays accepted here so that an
 * explicit API call is not the thing standing in the way.
 */
const PERMISSION_MODES = ['default', 'manual', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
/** Reasoning effort a run may be started with (`--effort`); unset = the CLI's own default. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** What a run gets when the caller does not say: the CLI's standard mode. */
const DEFAULT_PERMISSION_MODE = 'default';

/**
 * A model named `ollama:<name>` runs the same `claude` harness against Ollama's Anthropic-compatible
 * address, on the owner's Ollama subscription. Every model alias the CLI uses (the crew's haiku,
 * sonnet and opus, the small model for titles) is pointed at that model too, so a crew keeps its
 * definitions and all of it runs there (verified with DeepSeek V4.1 flash, 2026-12-13).
 */
const OLLAMA_URL = process.env.TENTACODE_OLLAMA_URL || 'http://127.0.0.1:11434';
function backendFor(choice) {
  const m = /^ollama:(.+)$/.exec(String(choice || ''));
  if (!m) return { model: choice || null, env: null, backend: 'claude' };
  const name = m[1];
  return {
    model: name,
    backend: 'ollama',
    env: {
      ANTHROPIC_BASE_URL: OLLAMA_URL,
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: name,
      ANTHROPIC_DEFAULT_SONNET_MODEL: name,
      ANTHROPIC_DEFAULT_OPUS_MODEL: name,
      ANTHROPIC_SMALL_FAST_MODEL: name,
      CLAUDE_CODE_SUBAGENT_MODEL: name,
    },
  };
}

/**
 * Session ids are UUIDs (the CLI requires it: "--session-id <uuid> (must be a
 * valid UUID)"). Checked before the id is handed to a spawn, because it is
 * caller-supplied and ends up as an argument.
 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lifecycle of a run, as far as the UI is concerned. */
const STATUS = {
  STARTING: 'starting', // process spawned, no init event yet
  IDLE: 'idle', // ready and waiting for a prompt
  BUSY: 'busy', // working a turn
  STOPPED: 'stopped', // finished cleanly
  ERROR: 'error', // failed to start, or died
};

/** Trim a path for use in a directory name. */
const slug = (s) => String(s || '').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40);

class Run {
  /**
   * @param {object} opts
   * @param {string} opts.cwd        project folder to work in
   * @param {function} opts.onEvent  (run, type, payload, seq) => void
   *   `seq` is the run's own monotonic event position, not an index into the
   *   global event log.
   * @param {string} [opts.model]
   * @param {string} [opts.title]    display title, usually the first prompt
   * @param {string} [opts.permissionMode] one of PERMISSION_MODES
   * @param {string} [opts.resumeSessionId] an existing session on disk to
   *   continue. The conversation's history comes with it; the new run writes to
   *   a session of its own, so the transcript being continued is left alone.
   * @param {string} [opts.systemPrompt] appended to the CLI's own system prompt:
   *   the instructions that make this run a particular agent (a Builder, say)
   * @param {string[]} [opts.allowedTools] tools this run may use without asking
   * @param {string[]} [opts.disallowedTools] tools this run does not have at all
   * @param {string[]} [opts.askTools] tools or command patterns a person must
   *   approve every time, overriding any "always allow" in the user's settings
   * @param {string[]} [opts.mcpServers] which MCP servers this run is given:
   *   `['*']` or nothing for every connected one, `['none']`, or names
   * @param {object} [opts.meta] who this run is, for the UI: the agent
   *   definition it was started from and the mission and task it belongs to
   */
  constructor({ cwd, onEvent, model, effort, title, permissionMode, resumeSessionId, systemPrompt, allowedTools, disallowedTools, askTools, mcpServers, subagents, leadOnly, extraMcp, meta }) {
    this.id = crypto.randomUUID();
    /**
     * The session this run writes to.
     *
     * A resumed run cannot know its own id up front: `--fork-session` has the CLI
     * mint a fresh one, deliberately, so continuing a conversation does not
     * append to the transcript it was read from. It is filled in from the `init`
     * event, which is the CLI's own report of where it ended up.
     */
    this.sessionId = resumeSessionId ? null : crypto.randomUUID();
    this.resumedFrom = resumeSessionId || null;
    this.cwd = cwd;
    this.model = model || null;
    this.effort = EFFORTS.includes(effort) ? effort : null;
    this.permissionMode = permissionMode || DEFAULT_PERMISSION_MODE;
    this.title = title || null;
    this.systemPrompt = systemPrompt || null;
    // Which service runs this conversation: Claude (the owner's sign-in) or Ollama (`ollama:<model>`).
    const chosen = backendFor(model);
    this.modelChoice = model || null;
    this.backend = chosen.backend;
    this.backendEnv = chosen.env;
    // Messages the user sent while the agent was working: sent, in order, as each turn ends.
    this.queue = [];
    // Reports of side jobs that finished and that this conversation's agent has not been told yet.
    this.sideNotes = [];
    // Named sub-agents this conversation's agent may hand work to (the CLI's `--agents`).
    this.subagents = subagents && Object.keys(subagents).length ? subagents : null;
    this.agentsFile = null;
    // The lead only orchestrates: its own file changes and commands are refused, its crew's are not.
    this.leadOnly = Boolean(leadOnly) && Boolean(this.subagents);
    this.gateFile = null;
    // MCP servers added to this conversation on top of the user's own (not instead of them).
    this.extraMcp = extraMcp && Object.keys(extraMcp).length ? extraMcp : null;
    this.extraMcpFile = null;
    // The crew's loop (loop-mcp.js): the recorded plan and every check attempt, one file per run.
    this.loopFile = null;
    // Coder dispatches the gate let through, by Agent call id -> step, so the step's in-flight
    // marker can be removed when that coder reports.
    this.inflightCalls = new Map();
    // Planner dispatches that have not reported yet (see trackInflight).
    this.plannersOut = new Set();
    // What every turn spent, per agent and per action, and every failed check (audit.js).
    this.audit = new Audit(this);
    this.allowedTools = Array.isArray(allowedTools) ? allowedTools.filter(Boolean) : [];
    this.disallowedTools = Array.isArray(disallowedTools) ? disallowedTools.filter(Boolean) : [];
    this.askTools = Array.isArray(askTools) ? askTools.filter(Boolean) : [];
    this.mcpServers = Array.isArray(mcpServers) && mcpServers.length ? mcpServers : ['*'];
    this.mcpFile = null;
    this.meta = meta || null;

    this.status = STATUS.STARTING;
    /**
     * Compaction is a flag, not a status: it happens *during* a turn, so making
     * it a status would clobber BUSY and let a client send a second turn into a
     * busy process.
     */
    this.compacting = false;
    this.createdAt = Date.now();
    this.startedAt = null;
    this.lastActivityAt = Date.now();
    this.turns = 0;
    /** What this process has cost so far: the CLI's own running total. */
    this.costUsd = 0;
    this.lastError = null;

    /** Non-null while the agent is blocked waiting on an approval decision. */
    this.pendingPermission = null;

    /**
     * Recent events, for a client that connects or switches to this run
     * mid-flight. Bounded -- the full history lives in the transcript, which the
     * normal scanner path already serves.
     */
    this.buffer = [];

    /**
     * Monotonic per-run sequence, so a client can ask for "everything after N".
     *
     * This is what makes the polling fallback work for runs at all. Run events
     * deliberately stay out of the global event log (one streamed turn would
     * flush its 500 entries), so a client without a socket has nothing to pull
     * from -- it needs this run's own cursor instead. Array indices will not do:
     * the buffer trims from the front, which would silently shift every index
     * and make a client skip or repeat events.
     */
    this.eventSeq = 0;

    this.onEvent = onEvent;
    this.child = null;
    this.settingsFile = null;
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * The command line for this run.
   *
   * Kept separate from `start` and free of side effects so it can be asserted
   * without spawning anything: a wrong resume flag is a *silent* failure -- the
   * process starts happily and simply does not have the conversation's history,
   * which looks like the agent ignoring what it was told. `npm run verify`
   * checks this.
   */
  spawnArgs() {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // stream-json output requires verbose; without it the CLI prints plain text.
      '--verbose',
      // Without this, a reply arrives only as complete blocks -- nothing shows
      // until the whole thing is written. With it we get token deltas and can
      // render the reply as it is being produced.
      '--include-partial-messages',
      // Ask *us* before anything that would prompt, rather than guessing.
      '--permission-prompts',
      'host',
      // ...and say how the host is reached. Without this the CLI has nobody to
      // ask: `host` alone made every action that needed approval fail with
      // "requires approval" and no request ever arrived (verified on 2.1.331).
      // `stdio` is what the Agent SDK passes: the question comes out as a
      // `control_request` line on stdout and the answer goes back on stdin.
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      this.permissionMode,
    ];

    if (this.resumedFrom) {
      /**
       * Continue a conversation that already exists on disk.
       *
       * `--resume` loads that session's history into the new process; without
       * `--fork-session` it would also *write back into it*, appending to a
       * transcript the user is looking at read-only -- and, if that session is
       * still open in a CLI somewhere, taking it over. Forking keeps the two
       * separate: the context is inherited, the new turns land in a session of
       * their own. It also means no `--session-id` here, because the fork is
       * what decides the id.
       */
      args.push('--resume', this.resumedFrom, '--fork-session');
    } else {
      args.push('--session-id', this.sessionId);
    }

    if (this.model) args.push('--model', backendFor(this.model).model);
    if (this.effort) args.push('--effort', this.effort);
    // Both tool flags are variadic, so each list goes in as ONE comma-joined
    // value: space-separated, the flag would swallow whatever argument follows.
    if (this.allowedTools.length) args.push('--allowedTools', this.allowedTools.join(','));
    const denied = this.disallowedTools.concat(this.mcpPlan().deny);
    if (denied.length) args.push('--disallowedTools', denied.join(','));
    if (this.systemPrompt) args.push('--append-system-prompt', this.systemPrompt);
    return args;
  }

  /** How this run's MCP servers are arranged (see mcp.js). Worked out once. */
  mcpPlan() {
    if (!this.mcpPlanned) this.mcpPlanned = planMcp(this.mcpServers, this.cwd);
    return this.mcpPlanned;
  }

  start() {
    if (this.child) throw new Error('run already started');

    const args = this.spawnArgs();
    if (this.extraMcp?.loop) {
      // Named before the gate is written: the gate reads the plan to check each coder's STEP line.
      this.loopFile = path.join(config.CACHE_DIR, 'runs', `${slug(this.id)}.loop.json`);
      this.extraMcp.loop.env = { ...(this.extraMcp.loop.env || {}), TENTACODE_LOOP_FILE: this.loopFile };
    }
    const settings = this.writeSettings();
    if (settings) args.push('--settings', settings);
    if (this.extraMcp) {
      try {
        const dir = path.join(config.CACHE_DIR, 'runs');
        fs.mkdirSync(dir, { recursive: true });
        this.extraMcpFile = path.join(dir, `${slug(this.id)}.extra-mcp.json`);
        fs.writeFileSync(this.extraMcpFile, JSON.stringify({ mcpServers: this.extraMcp }, null, 2));
        args.push('--mcp-config', this.extraMcpFile);
      } catch (err) {
        console.error(`[runs] could not write the extra MCP servers of run ${this.id}: ${err.message}`);
        this.extraMcpFile = null;
      }
    }
    if (this.subagents) {
      // As a file, not inline: a long JSON argument does not survive every way a command line is built.
      try {
        const dir = path.join(config.CACHE_DIR, 'runs');
        fs.mkdirSync(dir, { recursive: true });
        this.agentsFile = path.join(dir, `${slug(this.id)}.agents.json`);
        fs.writeFileSync(this.agentsFile, JSON.stringify(this.subagents, null, 2));
        args.push('--agents', this.agentsFile);
      } catch (err) {
        // Without its crew the conversation still works as one agent: say so, do not fail.
        console.error(`[runs] could not write the crew of run ${this.id}: ${err.message}`);
        this.agentsFile = null;
      }
    }
    // An agent given a fixed set of servers is started with exactly that set:
    // the others are not denied, they are simply not there.
    const plan = this.mcpPlan();
    if (plan.strict) {
      try {
        const dir = path.join(config.CACHE_DIR, 'runs');
        fs.mkdirSync(dir, { recursive: true });
        this.mcpFile = path.join(dir, `${slug(this.id)}.mcp.json`);
        fs.writeFileSync(this.mcpFile, JSON.stringify({ mcpServers: plan.servers }, null, 2));
        args.push('--strict-mcp-config', '--mcp-config', this.mcpFile);
      } catch (err) {
        // Starting an agent with MORE servers than it was meant to have is the
        // one failure not to shrug off.
        throw new Error(`could not write the MCP configuration for this run: ${err.message}`);
      }
    } else if (plan.extra && Object.keys(plan.extra).length) {
      // Tentacode's own servers (~/.tentacode/mcp.json) are in no Claude Code configuration,
      // so an agent that keeps the normal set (it needs a connector) gets them added on top.
      try {
        const dir = path.join(config.CACHE_DIR, 'runs');
        fs.mkdirSync(dir, { recursive: true });
        this.mcpFile = path.join(dir, `${slug(this.id)}.mcp.json`);
        fs.writeFileSync(this.mcpFile, JSON.stringify({ mcpServers: plan.extra }, null, 2));
        args.push('--mcp-config', this.mcpFile);
      } catch (err) {
        throw new Error(`could not write the MCP configuration for this run: ${err.message}`);
      }
    }

    this.child = spawn(config.CLAUDE_BIN, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Not a shell: args are passed through as an array, matching how the
      // verify scripts launch their browser.
      shell: false,
      ...(this.backendEnv ? { env: { ...process.env, ...this.backendEnv } } : {}),
    });

    this.child.on('error', (err) => {
      this.fail(`could not start ${config.CLAUDE_BIN}: ${err.message}`);
    });

    this.child.on('exit', (code, signal) => {
      if (this.status !== STATUS.STOPPED && this.status !== STATUS.ERROR) {
        // A non-zero exit mid-run is a failure; a clean exit after stop() is not.
        if (code === 0) this.setStatus(STATUS.STOPPED);
        else this.fail(`claude exited with code ${code}${signal ? ` (${signal})` : ''}`);
      }
      this.cleanup();
    });

    // stdout is newline-delimited JSON, one event per line. Read it with the
    // same tolerant streaming approach the transcript scanner uses, because a
    // trailing partial line is normal while a process is writing.
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        // Not fatal: a stray non-JSON line must not tear down the run.
        this.emit('log', { stream: 'stdout', text: trimmed.slice(0, 2000) });
        return;
      }
      this.handleEvent(event);
    });

    // stderr carries startup warnings and the like; surface it but do not treat
    // it as an error, since the CLI writes benign notices there too.
    this.child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      // The connectors notice fires whenever an API key is set; it is noise here.
      if (/connectors are disabled/.test(text)) return;
      this.emit('log', { stream: 'stderr', text: text.slice(0, 2000) });
    });

    this.startedAt = Date.now();
    this.setStatus(STATUS.IDLE);
    // A crew conversation's progress desk (two small processes, one on standby) is started with it,
    // so it is ready before the first message is sent.
    // (Not here any more: a desk program holds about 430 MB, so it is opened when the lead starts a
    // turn and closed when the lead has been idle for two minutes.)
    return this;
  }

  /**
   * A per-run settings file, used to register a PreCompact hook.
   *
   * Compaction is the one thing the stream tells us about only *after* it has
   * happened: `system/compact_boundary` arrives when the summary is already
   * built, and carries the before/after token counts. That is enough to report
   * what happened, but not enough to show a "compacting..." spinner while it is
   * running. `PreCompact` fires before it starts, so the hook posts to our own
   * API to mark the run as compacting.
   *
   * The hook shells back into node itself rather than curl, because node is
   * already a hard requirement of the server.
   */
  writeSettings() {
    try {
      const hookPath = `/api/runs/${this.id}/compacting`;
      const script =
        `require('http').request({host:${JSON.stringify(config.HOST)},port:${config.PORT},` +
        `path:${JSON.stringify(hookPath)},method:'POST'},r=>r.resume())` +
        `.on('error',()=>{}).end()`;
      const settings = {
        hooks: {
          PreCompact: [
            { hooks: [{ type: 'command', command: `node -e ${JSON.stringify(script)}`, timeout: 5 }] },
          ],
        },
      };
      // "Ask" outranks "allow". The user's own settings carry hundreds of
      // always-allow rules (one of them is `git push *`), and they apply to
      // every process on the machine; this is what makes an agent's approval
      // gate hold in spite of them.
      if (this.askTools.length) settings.permissions = { ask: this.askTools };
      const dir = path.join(config.CACHE_DIR, 'runs');
      fs.mkdirSync(dir, { recursive: true });
      if (this.leadOnly) {
        // A lead that may do the work itself does: asked to delegate, it wrote the files and ran the
        // commands on its own and its crew stood by. Denying it the tools outright does not work (a
        // tool removed from the session is removed from its sub-agents too), but a PreToolUse hook is
        // told who is calling: a crew member's call carries `agent_id`/`agent_type`, the lead's does
        // not (verified on the installed CLI, 2026-12-12). So the lead's own changes are refused, with
        // the reason, and it hands the step to a member.
        const gate = [
          "let s = '';",
          "process.stdin.on('data', (d) => (s += d)).on('end', () => {",
          '  let e = {};',
          '  try { e = JSON.parse(s); } catch { /* not ours to judge */ }',
          '  if (e.agent_id || e.agent_type) return;',
          // The lead may send members, but waits for them: a member left working in the background
          // ends the lead's turn early ("I'll continue when it reports") and the work goes on unseen.
          "  if (e.tool_name === 'Agent' || e.tool_name === 'Task') {",
          // Only the crew's own members. Measured on 2026-12-15: both leads of a UI task sent the
          // CLI's built-in "Explore" agent (on Opus) to search the code the map already described:
          // 100 s and $0.27 in one run, 260 s and $0.89 (half that run's cost) in the other.
          ...(this.subagents && Object.keys(this.subagents).length
            ? [
                `    const crew = ${JSON.stringify(Object.keys(this.subagents))};`,
                "    if (e.tool_input && !crew.includes(String(e.tool_input.subagent_type || ''))) {",
                "      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Your crew is: ' + crew.join(', ') + '. No other agent type (Explore, general-purpose, ...) is part of it: such an agent spends a strong model on searching. To learn the code, call mcp__loop__map with `focus` (a word, a folder, a name) where your crew has the map, send the scout where it has one, or Read the file yourself.' } }));",
                '      return;',
                '    }',
              ]
            : []),
          // The loop: a coder goes only onto a step of the recorded plan, named on its STEP line.
          ...(this.loopFile
            ? [
                `  const loopFile = ${JSON.stringify(this.loopFile)};`,
                // A pool coder ("POOL") takes its steps from the Scheduler itself (claim_step), so it
                // needs no step here and may be sent together with the planner.
                "  if (e.tool_input && e.tool_input.subagent_type === 'coder' && !/^\\s*POOL\\b/.test(String(e.tool_input.prompt || ''))) {",
                "    let plan = null; try { plan = JSON.parse(require('fs').readFileSync(loopFile, 'utf8')); } catch { /* no plan yet */ }",
                '    const ids = plan && Array.isArray(plan.steps) ? plan.steps.map((x) => x.id) : [];',
                "    const m = /STEP\\s+([A-Za-z0-9_-]+)/.exec(String(e.tool_input.prompt || ''));",
                '    let why = null;',
                "    if (!ids.length) why = 'No plan is recorded yet. Send the planner first: it records the steps, each with an exact spec and a check, with submit_plan. Then send one coder per step with \"STEP <id>\" at the start of its prompt.';",
                "    else if (!m || !ids.includes(m[1])) why = 'A coder works on one step of the recorded plan: start its prompt with \"STEP <id>\" (steps: ' + ids.join(', ') + '). For work the plan does not cover, ask the planner to add a step.';",
                // The Scheduler: a step waits until the steps it comes after pass, and one coder works a step at a time.
                '    else {',
                '      const step = plan.steps.find((x) => x.id === m[1]);',
                "      const passes = (id) => { const a = (plan.attempts || []).filter((x) => x.step === id); return a.length > 0 && a[a.length - 1].pass; };",
                '      const blockers = (step.after || []).filter((a) => !passes(a));',
                "      if (blockers.length) why = 'Scheduler: STEP ' + step.id + ' waits for ' + blockers.join(', ') + ' (not passing yet), so it stays in the queue. Send the steps that are ready now (mcp__loop__next_batch lists them), then ' + step.id + ' once ' + blockers.join(', ') + ' pass.';",
                '      else {',
                "        const dir = loopFile + '.inflight';",
                "        try { require('fs').mkdirSync(dir, { recursive: true }); require('fs').writeFileSync(require('path').join(dir, step.id + '.json'), JSON.stringify({ step: step.id, at: Date.now() }), { flag: 'wx' }); }",
                "        catch { why = 'Scheduler: a coder is already working on STEP ' + step.id + '. One coder per step at a time: wait for it to report, then call mcp__loop__next_batch.'; }",
                '      }',
                '    }',
                "    if (why) { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } })); return; }",
                '  }',
              ]
            : []),
          '    if (e.tool_input && e.tool_input.run_in_background === false) return;',
          // Corrected rather than refused: the call goes ahead in the foreground, no round is wasted.
          "    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: Object.assign({}, e.tool_input, { run_in_background: false }) } }));",
          '    return;',
          '  }',
          "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'You are the lead of a crew: you plan, dispatch and check, and you do not search, change files or run commands yourself. Give this step to a member with the Agent tool (the scout to search or find where something is, a coder for a change or a command, the tester for tests), with everything it needs to do it. You may Read a file a member named, to check its work.' } }));",
          '});',
        ].join('\n');
        this.gateFile = path.join(dir, `${slug(this.id)}.lead-gate.js`);
        fs.writeFileSync(this.gateFile, gate);
        settings.hooks.PreToolUse = [
          {
            // Searching too: a strong lead combing folders itself is the slowest, costliest way to look.
            // With worker coders the lead is the planner: add_step and submit_plan are its own.
            matcher: `Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Grep|Glob|Agent|Task|mcp__workers__.*|mcp__loop__run_check|mcp__loop__claim_step${this.extraMcp?.loop?.env?.TENTACODE_POOL_CHAIN ? '' : '|mcp__loop__submit_plan|mcp__loop__add_step'}`,
            hooks: [{ type: 'command', command: `node "${this.gateFile.split(path.sep).join('/')}"`, timeout: 10 }],
          },
        ];
      }
      const file = path.join(dir, `${slug(this.id)}.settings.json`);
      fs.writeFileSync(file, JSON.stringify(settings, null, 2));
      this.settingsFile = file;
      return file;
    } catch (err) {
      // A missing hook costs us the compaction spinner, not the run -- but a
      // missing ask-list would start an agent without its approval gate.
      if (this.askTools.length) throw new Error(`could not write this run's permission settings: ${err.message}`);
      this.emit('log', { stream: 'server', text: `could not write hook settings: ${err.message}` });
      return null;
    }
  }

  // --------------------------------------------------------------------- turns

  /**
   * Send one user turn. Images are base64 content blocks and ride alongside the
   * text in the same message.
   *
   * @param {string} text
   * @param {Array<{mediaType:string,data:string}>} [images]
   */
  send(text, images = []) {
    if (!this.child || this.status === STATUS.STOPPED || this.status === STATUS.ERROR) {
      throw new Error('run is not running');
    }
    if (this.status === STATUS.BUSY || this.queue.length) {
      // Working: the message waits its turn and goes out as soon as the agent is free.
      if (!text && !images.length) throw new Error('nothing to send');
      const item = { id: `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: text || null, images, at: Date.now() };
      this.queue.push(item);
      this.emitQueue();
      // While a crew works, the progress desk answers a question about progress in seconds and the
      // lead is not interrupted; a message that changes the work stays in the queue (progress.js).
      if (this.status === STATUS.BUSY) {
        progress.answer(this, item).catch((err) => this.emit('log', { stream: 'server', text: `progress desk: ${err.message}` }));
      }
      return { queued: true, id: item.id, position: this.queue.length };
    }

    // A new message from the user: the next plan step starts a new plan, not a leftover one.
    if (this.loopFile) {
      try {
        fs.writeFileSync(`${this.loopFile}.fresh`, String(Date.now()));
        // The crew's board hands the request to each member in the user's own words.
        if (text) fs.writeFileSync(`${this.loopFile}.request.txt`, text);
      } catch {
        /* the plan then carries on */
      }
    }
    const content = [];
    // Side jobs that finished since the last turn tell this agent what they did, once, with the
    // next thing the user says: it costs no turn of its own and changes nothing behind their back.
    if (this.sideNotes.length) {
      const lines = this.sideNotes.map((n, i) => `${i + 1}. "${n.title}"${n.isError ? ' (ended with an error)' : ''}:\n${n.report || '(it gave no report)'}`);
      content.push({
        type: 'text',
        text: `[For your information: side jobs that worked in this folder at the same time as you, and have finished. Their files may have changed since you last read them.]\n\n${lines.join('\n\n')}\n\n[End of the side job reports. The user's message follows.]`,
      });
      this.sideNotes = [];
      this.emit('side', { waiting: 0 });
    }
    // What the progress desk was asked and answered while this agent worked, once, the same way.
    const deskNotes = progress.notesForLead(this);
    if (deskNotes) content.push({ type: 'text', text: deskNotes });
    if (text) content.push({ type: 'text', text });
    for (const image of images) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: image.mediaType || 'image/png', data: image.data },
      });
    }
    if (content.length === 0) throw new Error('nothing to send');

    if (!this.title && text) this.title = text.slice(0, 120);

    const message = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };

    // The CLI caps piped stdin at 10MB, so a large image is rejected here with a
    // clear message rather than by the process dying mid-write.
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > config.RUN_MAX_STDIN_BYTES) {
      throw new Error('prompt with images is too large to send (stdin is capped at 10MB)');
    }

    this.turns++;
    this.lastActivityAt = Date.now();
    this.write(line);
    this.emit('turn', { text: text || null, images: images.length, userMessage: message });
    this.setStatus(STATUS.BUSY);
    // The lead starts working: the progress desk is made ready beside it, for whoever asks meanwhile.
    this.busySince = Date.now();
    this.leadLog = [];
    progress.warm(this);
    return message;
  }

  /** Write a raw line to the CLI's stdin. */
  write(line) {
    if (!this.child || !this.child.stdin.writable) throw new Error('run stdin is closed');
    this.child.stdin.write(line);
  }

  /**
   * Answer a permission request. The CLI blocks the tool call until this
   * arrives, so a client that disconnects mid-prompt leaves the run waiting --
   * `stop()` is what clears that.
   *
   * @param {string} requestId
   * @param {'allow'|'deny'} behavior
   * @param {object} [input] the original tool input; the CLI denies an allow
   *   that does not echo it back, so it is required for an allow.
   * @param {string} [message] shown to the model when denied
   */
  answerPermission(requestId, behavior, input, message) {
    const pending = this.pendingPermission;
    if (!pending || pending.requestId !== requestId) {
      throw new Error('no such pending permission request');
    }

    const response =
      behavior === 'allow'
        ? { behavior: 'allow', updatedInput: input ?? pending.input }
        : { behavior: 'deny', message: message || 'Denied by the user in Tentacode' };

    this.write(
      JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }) + '\n',
    );

    this.pendingPermission = null;
    this.emit('permission:resolved', { requestId, behavior });
    this.setStatus(STATUS.BUSY);
  }

  /**
   * Change the model of the running conversation's own agent (the lead), in place: the CLI takes it
   * as a control request, like a mode change. Its sub-agents keep the models their roles name.
   */
  setModel(model) {
    const name = String(model || '').trim();
    if (!name) throw new Error('name a model');
    // Claude and Ollama are different services: moving between them takes a restart, not a switch.
    if (backendFor(name).backend !== this.backend) throw new Error('restart needed: that model runs on another service');
    if (!this.child || this.status === STATUS.STOPPED || this.status === STATUS.ERROR) throw new Error('run is not running');
    const requestId = `model-${Date.now()}`;
    this.modelRequest = { requestId, model: name };
    this.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'set_model', model: name } }) + '\n');
  }

  /**
   * A side job of this conversation finished a turn: keep what it reported, for this conversation's
   * agent to be told with the user's next message (see send). A later report of the same side job
   * replaces its earlier one.
   */
  takeSideReport({ runId, title, report, isError }) {
    this.sideNotes = this.sideNotes.filter((n) => n.runId !== runId);
    this.sideNotes.push({ runId, title, report: String(report || '').slice(0, 4000), isError: Boolean(isError) });
    // Not `runId`: on the wire that name says which run an event belongs to (this one, the parent).
    this.emit('side', { waiting: this.sideNotes.length, sideRunId: runId, title });
  }

  /**
   * Change the permission mode of the running process (for example to `auto`), without restarting
   * it. The CLI takes this as a control request and answers with the mode it is now in
   * (verified on the installed CLI, 2026-12-11: `set_permission_mode`, then a `control_response`
   * and a `system/status` line carrying `permissionMode`).
   *
   * @param {string} mode one of PERMISSION_MODES
   */
  setPermissionMode(mode) {
    if (!PERMISSION_MODES.includes(mode)) {
      throw new Error(`unknown permission mode "${mode}" (expected one of: ${PERMISSION_MODES.join(', ')})`);
    }
    if (!this.child || this.status === STATUS.STOPPED || this.status === STATUS.ERROR) {
      throw new Error('run is not running');
    }
    const requestId = `mode-${Date.now()}`;
    this.modeRequest = { requestId, mode };
    this.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'set_permission_mode', mode } }) + '\n');
  }

  /**
   * Mark the run as compacting, or clear it. Driven by the PreCompact hook,
   * which is the only signal that fires *before* compaction rather than after.
   */
  setCompacting(compacting) {
    if (this.compacting === compacting) return;
    this.compacting = compacting;
    this.emit('compact:state', { compacting });
  }

  // --------------------------------------------------------------------- events

  handleEvent(event) {
    this.lastActivityAt = Date.now();
    try {
      this.audit.observe(event);
      if (this.loopFile) this.trackInflight(event);
    } catch {
      /* the audit never stops a run */
    }

    // The control channel is not a normal message: it is the CLI asking us a
    // question and blocking on the answer.
    if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
      this.pendingPermission = {
        requestId: event.request_id,
        toolName: event.request.tool_name,
        input: event.request.input,
        suggestions: event.request.permission_suggestions || [],
        blockedPath: event.request.blocked_path || null,
        receivedAt: Date.now(),
      };
      this.emit('permission:request', this.pendingPermission);
      return;
    }

    // The answer to a model change we asked for. The CLI names the model it now uses with its next reply.
    if (event.type === 'control_response' && this.modelRequest && event.response?.request_id === this.modelRequest.requestId) {
      const asked = this.modelRequest;
      this.modelRequest = null;
      if (event.response.subtype === 'success') {
        this.model = asked.model;
        this.emit('mode', { permissionMode: this.permissionMode, model: this.model });
      } else {
        this.emit('mode', { permissionMode: this.permissionMode, model: this.model, error: String(event.response.error || 'the CLI refused the model') });
      }
      return;
    }
    // The answer to a mode change we asked for.
    if (event.type === 'control_response' && this.modeRequest && event.response?.request_id === this.modeRequest.requestId) {
      const asked = this.modeRequest;
      this.modeRequest = null;
      if (event.response.subtype === 'success') {
        this.permissionMode = event.response.response?.mode || asked.mode;
        this.emit('mode', { permissionMode: this.permissionMode });
      } else {
        this.emit('mode', { permissionMode: this.permissionMode, error: String(event.response.error || 'the CLI refused the change') });
      }
      return;
    }
    // The CLI also reports the mode it is in whenever that changes.
    if (event.type === 'system' && event.subtype === 'status' && event.permissionMode && event.permissionMode !== this.permissionMode) {
      this.permissionMode = event.permissionMode;
      this.emit('mode', { permissionMode: this.permissionMode });
    }

    if (event.type === 'system' && event.subtype === 'init') {
      // Trust the CLI's own report of where it ended up over what we asked for.
      if (event.cwd) this.cwd = event.cwd;
      if (event.permissionMode) this.permissionMode = event.permissionMode;
      // A resumed run has no id until now: `--fork-session` mints one. Without
      // this the client could not find the transcript the run is writing.
      if (event.session_id) this.sessionId = event.session_id;
      this.model = event.model || this.model;
      this.tools = event.tools || [];
      this.setStatus(this.status === STATUS.BUSY ? STATUS.BUSY : STATUS.IDLE);
      this.emit('init', {
        sessionId: event.session_id,
        model: this.model,
        cwd: this.cwd,
        permissionMode: this.permissionMode,
        tools: this.tools.length,
        // Which MCP servers this process was actually started with: the proof
        // that an agent's server list took effect.
        mcpServers: (event.mcp_servers || []).map((srv) => srv.name),
        capabilities: event.capabilities || [],
      });
      return;
    }

    if (event.type === 'system' && event.subtype === 'compact_boundary') {
      // Arrives once the summary is already built, so it *clears* the spinner
      // rather than raising it. The metadata gives us something worth saying.
      this.compacting = false;
      this.emit('compact:state', { compacting: false });
      const meta = event.compact_metadata || {};
      this.emit('compacted', {
        trigger: meta.trigger || null,
        preTokens: meta.pre_tokens ?? null,
        postTokens: meta.post_tokens ?? null,
      });
      return;
    }

    if (event.type === 'result') {
      // `total_cost_usd` is the running total for the process, not the price of
      // this turn (two turns of a probe reported 0.0111 then 0.0116). Adding it
      // up counted every earlier turn again; a turn's cost is the difference.
      let turnCost = null;
      if (typeof event.total_cost_usd === 'number') {
        // A resumed conversation starts from the session's earlier total, so a turn that did no work
        // (0 turns: a leftover notice from the old process closed straight away) only sets that baseline.
        turnCost = event.num_turns === 0 ? 0 : Math.max(0, event.total_cost_usd - this.costUsd);
        this.costUsd = Math.max(this.costUsd, event.total_cost_usd);
      }
      this.emit('result', {
        subtype: event.subtype,
        isError: Boolean(event.is_error),
        result: event.result ?? null,
        durationMs: event.duration_ms ?? null,
        costUsd: turnCost,
        usage: event.usage ?? null,
        numTurns: event.num_turns ?? null,
        permissionDenials: event.permission_denials || [],
      });
      this.setStatus(STATUS.IDLE);
      // The turn is over: the progress desk is closed after a while (it is opened with the next turn).
      progress.rest(this);
      // The Audit closes the turn a moment later, once the crew's transcripts are on disk.
      setTimeout(() => {
        try {
          const report = this.audit.endTurn(event);
          if (report) this.emit('audit', auditSummary(report));
        } catch (err) {
          this.emit('log', { stream: 'server', text: `audit: ${err.message}` });
        }
      }, 400).unref();
      // The next queued message, if any, as soon as this turn has been reported.
      if (this.queue.length) setImmediate(() => this.drainQueue());
      // A failed *turn* (max turns, a refusal) leaves the process perfectly
      // usable, so record it without marking the whole run dead -- ERROR is
      // reserved for a process that is actually gone.
      if (event.is_error) this.lastError = event.subtype || 'error';
      return;
    }

    // The CLI writes assistant output only while a turn runs. Output after a result means a turn
    // is still going (two messages answered one after the other, the first closed at once), so the
    // run is busy again rather than idle.
    if (this.status === STATUS.IDLE && (event.type === 'assistant' || event.type === 'stream_event')) this.setStatus(STATUS.BUSY);

    // Everything else (assistant text, tool calls, tool results, stream deltas)
    // is passed through as-is. The client already knows how to render these
    // shapes: they are the same blocks the transcript scanner produces.
    this.emit('message', { event });
  }

  /**
   * The Scheduler's in-flight markers: the gate writes one when it lets a coder go onto a step;
   * it is removed here when that coder's Agent call returns. A call the gate refused returns too,
   * with the refusal, and must not clear the marker of the coder that is actually working.
   */
  trackInflight(event) {
    if (event.type === 'assistant' && !event.parent_tool_use_id) {
      for (const c of event.message?.content || []) {
        if (c.type !== 'tool_use' || (c.name !== 'Agent' && c.name !== 'Task')) continue;
        const m = /STEP\s+([A-Za-z0-9_-]+)/.exec(String(c.input?.prompt || ''));
        if (m && /coder/i.test(String(c.input?.subagent_type || ''))) this.inflightCalls.set(c.id, m[1]);
        // A planner at work keeps the plan open: pool coders sent with it wait for its steps.
        if (/planner/i.test(String(c.input?.subagent_type || '')) && !this.plannersOut.has(c.id)) {
          this.plannersOut.add(c.id);
          try {
            fs.writeFileSync(`${this.loopFile}.planning`, String(Date.now()));
          } catch {
            /* the coders then leave early and the lead sends them again */
          }
        }
      }
    } else if (event.type === 'user' && !event.parent_tool_use_id && Array.isArray(event.message?.content)) {
      for (const c of event.message.content) {
        // The last planner has reported: the plan is closed, and coders leave when no step is left.
        if (c.type === 'tool_result' && this.plannersOut.delete(c.tool_use_id) && !this.plannersOut.size) {
          try {
            fs.writeFileSync(`${this.loopFile}.closed`, String(Date.now()));
            fs.rmSync(`${this.loopFile}.planning`, { force: true });
          } catch {
            /* nothing to close */
          }
        }
        if (c.type !== 'tool_result' || !this.inflightCalls.has(c.tool_use_id)) continue;
        const step = this.inflightCalls.get(c.tool_use_id);
        this.inflightCalls.delete(c.tool_use_id);
        const text = typeof c.content === 'string' ? c.content : JSON.stringify(c.content || '');
        if (c.is_error && /Scheduler:|A coder works on one step|No plan is recorded/.test(text)) continue;
        try {
          fs.unlinkSync(path.join(`${this.loopFile}.inflight`, `${step}.json`));
        } catch {
          /* already gone */
        }
      }
    }
  }

  emit(type, payload) {
    // What the lead does and says goes on the progress desk's board.
    if (type === 'message' && this.loopFile) {
      try {
        progress.noteEvent(this, payload);
        // A message the Scheduler has handed the lead mid-work leaves the queue here.
        if (this.queue.length && !payload?.event?.progress) progress.syncInbox(this);
      } catch {
        /* the board then says less */
      }
    }
    const seq = ++this.eventSeq;
    const record = { seq, type, payload, ts: Date.now() };
    this.buffer.push(record);
    if (this.buffer.length > config.RUN_BUFFER_SIZE) this.buffer.shift();
    this.lastActivityAt = Date.now();
    // `seq` travels with the push as well as the stored record, so the socket and
    // the replay are indistinguishable to a client that is watching both.
    if (this.onEvent) this.onEvent(this, type, payload, seq);
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', { status });
  }

  fail(message) {
    this.lastError = message;
    this.status = STATUS.ERROR;
    this.emit('status', { status: STATUS.ERROR });
    this.emit('error', { message });
  }

  /** Ask the CLI to finish, then insist. */
  /** What waits to be sent, for the page (text clipped, pictures counted). */
  queueView() {
    return this.queue.map((q) => ({ id: q.id, text: q.text ? q.text.slice(0, 300) : null, images: q.images.length, at: q.at }));
  }

  emitQueue() {
    this.emit('queue', { queued: this.queueView() });
  }

  /** Send the first queued message, when the agent is free. */
  drainQueue() {
    try {
      progress.syncInbox(this);
    } catch {
      /* it is then sent as an ordinary message */
    }
    if (!this.queue.length || this.status !== STATUS.IDLE || !this.child) return;
    const item = this.queue.shift();
    this.emitQueue();
    try {
      this.send(item.text, item.images);
    } catch (err) {
      this.emit('log', { stream: 'server', text: `could not send a queued message: ${err.message}` });
    }
  }

  /** Take a message back out of the queue before it is sent. */
  unqueue(id) {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.id !== id);
    if (this.queue.length === before) throw new Error('that message was already sent');
    this.emitQueue();
  }

  stop() {
    progress.stop(this);
    if (!this.child || this.status === STATUS.STOPPED) return;
    this.status = STATUS.STOPPED;
    this.queue = [];
    this.emitQueue();
    try {
      this.child.stdin.end();
    } catch {
      /* already closed */
    }
    const child = this.child;
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, config.RUN_STOP_GRACE_MS);
    timer.unref();
    this.emit('status', { status: STATUS.STOPPED });
  }

  cleanup() {
    progress.stop(this);
    try {
      this.rl?.close();
    } catch {
      /* already closed */
    }
    // The settings and MCP files are ours and single-use.
    for (const file of [this.settingsFile, this.mcpFile, this.agentsFile, this.gateFile, this.extraMcpFile, this.loopFile]) {
      if (!file) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        /* already gone */
      }
    }
    if (this.loopFile) {
      try {
        fs.rmSync(`${this.loopFile}.inflight`, { recursive: true, force: true });
        for (const ext of ['planning', 'closed', 'fresh', 'request.txt', 'inbox.jsonl', 'inbox.taken']) fs.rmSync(`${this.loopFile}.${ext}`, { force: true });
      } catch {
        /* already gone */
      }
    }
  }

  /** Serialisable summary for the API and for socket payloads. */
  toJSON() {
    return {
      id: this.id,
      sessionId: this.sessionId,
      /** The session this run was forked from, if any. */
      resumedFrom: this.resumedFrom,
      cwd: this.cwd,
      title: this.title,
      model: this.model,
      status: this.status,
      compacting: this.compacting,
      permissionMode: this.permissionMode,
      /** Finished side jobs whose reports wait to go to this agent with the next message. */
      sideReportsWaiting: this.sideNotes.length,
      /** The model as chosen (`ollama:<name>` for Ollama), and the service it runs on. */
      modelChoice: this.modelChoice,
      backend: this.backend,
      /** Messages waiting for the agent to finish its turn. */
      queued: this.queueView(),
      pid: this.child?.pid ?? null,
      turns: this.turns,
      costUsd: this.costUsd,
      lastError: this.lastError,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      meta: this.meta,
      pendingPermission: this.pendingPermission
        ? {
            requestId: this.pendingPermission.requestId,
            toolName: this.pendingPermission.toolName,
            input: this.pendingPermission.input,
            blockedPath: this.pendingPermission.blockedPath,
          }
        : null,
    };
  }
}

class RunManager {
  /**
   * @param {object} opts
   * @param {function} opts.onEvent (run, type, payload, seq) => void
   */
  constructor({ onEvent } = {}) {
    /** @type {Map<string, Run>} */
    this.runs = new Map();
    this.onEvent = onEvent || (() => {});
    /** Other parts of the server that follow run events (the mission engine). */
    this.listeners = new Set();
  }

  /** Follow every run's events. Returns the function that stops following. */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get size() {
    return this.runs.size;
  }

  /** Runs that are still alive, newest first. */
  list() {
    return [...this.runs.values()]
      .filter((run) => run.status !== STATUS.STOPPED)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((run) => run.toJSON());
  }

  get(id) {
    return this.runs.get(id) || null;
  }

  /** How many runs are actively working, for the concurrency cap. */
  activeCount() {
    return [...this.runs.values()].filter(
      (run) => run.status !== STATUS.STOPPED && run.status !== STATUS.ERROR,
    ).length;
  }

  /**
   * Start a run. The cap exists because each one is a real process with a real
   * context window and a real bill.
   */
  create({ cwd, model, effort, title, permissionMode, resumeSessionId, systemPrompt, allowedTools, disallowedTools, askTools, mcpServers, subagents, leadOnly, extraMcp, meta } = {}) {
    if (!cwd) throw new Error('cwd is required');
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`not a directory: ${cwd}`);
    }
    // Reject an unknown mode here rather than passing it to the CLI. A mode is
    // the difference between an agent that asks before it writes and one that
    // does not, so a typo must fail loudly instead of silently falling back.
    if (permissionMode && !PERMISSION_MODES.includes(permissionMode)) {
      throw new Error(
        `unknown permission mode "${permissionMode}" (expected one of: ${PERMISSION_MODES.join(', ')})`,
      );
    }
    if (resumeSessionId && !SESSION_ID_RE.test(resumeSessionId)) {
      throw new Error(`not a session id: ${resumeSessionId}`);
    }
    if (this.activeCount() >= config.RUN_MAX_CONCURRENT) {
      throw new Error(
        `too many concurrent runs (limit ${config.RUN_MAX_CONCURRENT}); stop one first`,
      );
    }

    if (effort && !EFFORTS.includes(effort)) {
      throw new Error(`unknown effort "${effort}" (expected one of: ${EFFORTS.join(', ')})`);
    }

    const run = new Run({
      cwd,
      model,
      effort,
      title,
      permissionMode,
      resumeSessionId,
      systemPrompt,
      allowedTools,
      disallowedTools,
      askTools,
      mcpServers,
      subagents,
      leadOnly,
      extraMcp,
      meta,
      // `seq` must be forwarded, not dropped: it is the run's position, and the
      // client needs it on the push as well as in the buffer to tell a live event
      // apart from one it has already replayed.
      onEvent: (r, type, payload, seq) => {
        this.onEvent(r, type, payload, seq);
        // A side job that finished a turn hands its report to the conversation it belongs to.
        if (type === 'result' && r.meta?.parentRunId) {
          const parent = this.runs.get(r.meta.parentRunId);
          if (parent && parent.status !== STATUS.STOPPED && parent.status !== STATUS.ERROR) {
            try {
              parent.takeSideReport({ runId: r.id, title: r.meta.job || r.title, report: payload?.result, isError: payload?.isError });
            } catch (err) {
              console.error('[runs] could not pass a side job report on:', err);
            }
          }
        }
        for (const fn of this.listeners) {
          // A follower's bug must not take the run's own event delivery with it.
          try {
            fn(r, type, payload, seq);
          } catch (err) {
            console.error('[runs] listener failed:', err);
          }
        }
      },
    });

    this.runs.set(run.id, run);
    try {
      run.start();
    } catch (err) {
      this.runs.delete(run.id);
      throw err;
    }
    return run;
  }

  stop(id) {
    const run = this.runs.get(id);
    if (!run) return false;
    run.stop();
    return true;
  }

  /** For tests and for the shutdown path. */
  stopAll() {
    for (const run of this.runs.values()) {
      try {
        run.stop();
      } catch {
        /* keep going */
      }
    }
  }

  /** Drop finished runs once nobody is looking at them. */
  prune() {
    for (const [id, run] of this.runs) {
      if (run.status === STATUS.STOPPED) this.runs.delete(id);
    }
  }
}

module.exports = { Run, RunManager, STATUS, PERMISSION_MODES, DEFAULT_PERMISSION_MODE, EFFORTS };
