'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

const config = require('./config');
const scanner = require('./scanner');
const util = require('./util');
const { runScan } = require('./indexer');
const { composition } = require('./composition');
const { knownServers } = require('./mcp');
const updates = require('./updates');
const { chatCrew, crewTemplates } = require('./chat-crew');
const { readCases, readTurns } = require('./audit');

/**
 * REST surface. Everything the UI needs, plus `/api/events` which is the
 * polling half of the live-update story (the socket is the other half).
 */
function createRoutes(store, { onScanProgress, runs, agents, missions, pipelines } = {}) {
  const router = express.Router();

  const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ------------------------------------------------------------------- health

  router.get('/health', (req, res) => {
    res.json({
      ok: true,
      app: config.APP_NAME,
      claudeDir: config.CLAUDE_DIR,
      projectsDir: config.PROJECTS_DIR,
      projectsDirExists: fs.existsSync(config.PROJECTS_DIR),
      uptimeSec: Math.round(process.uptime()),
      cursor: store.seq,
      // Which engine is running, and whether a newer one is waiting (updates.js).
      ...updates.status(),
    });
  });

  /** Restart the engine on the update that is waiting. Only the desktop app can do this. */
  router.post('/app/update/apply', (req, res) => {
    try {
      res.json(updates.apply());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * The folders inside a folder, so a new conversation can be started anywhere
   * on this computer and not only where one already exists. Names only: this
   * never reads a file. With no path, the drives.
   */
  router.get('/fs/dirs', (req, res) => {
    const raw = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    try {
      if (!raw) {
        const drives = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((d) => `${d}:/`).filter((d) => fs.existsSync(d));
        return res.json({ path: '', exists: true, dirs: drives.length ? drives : ['/'] });
      }
      // What was typed may be a folder, or the start of a folder's name inside its parent.
      let dir = raw.replace(/\\/g, '/');
      let prefix = '';
      if (!(fs.existsSync(dir) && fs.statSync(dir).isDirectory())) {
        prefix = path.basename(dir).toLowerCase();
        dir = path.dirname(dir).replace(/\\/g, '/');
        if (!(fs.existsSync(dir) && fs.statSync(dir).isDirectory())) return res.json({ path: raw, exists: false, dirs: [] });
      }
      const base = dir.endsWith('/') ? dir : `${dir}/`;
      const dirs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$') && e.name !== 'node_modules')
        .map((e) => e.name)
        .filter((n) => !prefix || n.toLowerCase().startsWith(prefix))
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 200)
        .map((n) => `${base}${n}`);
      res.json({ path: raw, exists: !prefix, dirs });
    } catch (err) {
      // A folder we may not read is simply a folder with nothing to suggest.
      res.json({ path: raw, exists: false, dirs: [], error: err.code || err.message });
    }
  });

  router.get('/stats', (req, res) => {
    res.json(store.stats());
  });

  router.get('/folders', (req, res) => {
    res.json({ folders: store.listFolders() });
  });

  router.get('/projects', (req, res) => {
    res.json({ projects: store.listProjects() });
  });

  router.get('/providers', (req, res) => {
    res.json({ providers: store.listProviders() });
  });

  // ----------------------------------------------------------------- sessions

  router.get('/sessions', (req, res) => {
    const { project, folder, search, withImagesOnly, includeEmpty, provider, limit, offset } = req.query;
    const result = store.listSessions({
      project: project || undefined,
      folder: folder || undefined,
      search: search || undefined,
      withImagesOnly: withImagesOnly === 'true',
      includeEmpty: includeEmpty === 'true',
      provider: provider || undefined,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
    res.json(result);
  });

  /**
   * Crew mode for a conversation Tentacode did not start (open in VS Code or the CLI): a user-level
   * hook that applies only to the conversations switched on here (see session-crew.js).
   */
  router.get('/sessions/:id/crew-mode', (req, res) => {
    const crew = require('./session-crew');
    try {
      res.json({ on: crew.isOn(req.params.id), all: crew.allOn(), installed: crew.installed() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  router.post('/crew-mode/all', (req, res) => {
    const crew = require('./session-crew');
    try {
      res.json(crew.setAll(Boolean((req.body || {}).on)));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  router.post('/sessions/:id/crew-mode', (req, res) => {
    const crew = require('./session-crew');
    try {
      res.json(crew.set(req.params.id, Boolean((req.body || {}).on)));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/sessions/:id', (req, res) => {
    const session = store.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'session not found' });

    // A conversation and its forks are one thing viewed several ways. Surface the
    // whole tree so the timeline can offer the other instances -- the only place
    // a fork is reachable, since they are kept out of the history list.
    const root = store.rootOf(req.params.id);
    const ids = [root, ...store.forksOf(root).map((f) => f.id)];
    const instances = ids
      .map((id) => store.getSession(id))
      .filter(Boolean)
      .map((s) => ({
        id: s.id,
        title: s.title || s.firstPrompt || null,
        updatedAt: s.updatedAt,
        userTurns: s.userTurns,
        assistantTurns: s.assistantTurns,
        size: s.size || 0,
        isRoot: s.id === root,
      }))
      .sort((a, b) => (a.isRoot ? -1 : b.isRoot ? 1 : String(a.updatedAt).localeCompare(String(b.updatedAt))));

    res.json({
      ...session,
      isFork: store.isForkSession(req.params.id),
      root,
      instances,
    });
  });

  /**
   * Full conversation timeline for a session, merging in its subagents.
   * Built on demand (the source transcript can be hundreds of MB) and cached
   * in memory, so the first open of a session is slower than the rest.
   */
  router.get('/sessions/:id/timeline', asyncRoute(async (req, res) => {
    const sessionId = req.params.id;
    const session = store.getSession(sessionId);
    if (!session) return res.status(404).json({ error: 'session not found' });

    const cached = store.getTimeline(sessionId);
    if (cached) {
      return res.json({ sessionId, cached: true, messages: cached });
    }

    const files = [{ file: session.file, agentId: null }];
    for (const sub of session.subagents || []) {
      if (fs.existsSync(sub.file)) files.push({ file: sub.file, agentId: sub.agentId });
    }

    const started = Date.now();
    const messages = await scanner.buildTimeline(sessionId, files);
    store.setTimeline(sessionId, messages);

    res.json({
      sessionId,
      cached: false,
      buildMs: Date.now() - started,
      messageCount: messages.length,
      messages,
    });
  }));

  // ------------------------------------------------------------------- images

  router.get('/images', (req, res) => {
    const { project, folder, sessionId, mediaType, search, sort, provider, limit, offset } = req.query;
    const result = store.listImages({
      project: project || undefined,
      folder: folder || undefined,
      sessionId: sessionId || undefined,
      mediaType: mediaType || undefined,
      search: search || undefined,
      sort: sort || undefined,
      provider: provider || undefined,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
    res.json(result);
  });

  router.get('/images/:hash', (req, res) => {
    const image = store.getImage(req.params.hash);
    if (!image) return res.status(404).json({ error: 'image not found' });
    res.json(image);
  });

  /**
   * Serve the decoded image. The file is content-addressed, so it is safe to
   * cache aggressively in the browser.
   */
  router.get('/images/:hash/raw', (req, res) => {
    const image = store.getImage(req.params.hash);
    if (!image) return res.status(404).json({ error: 'image not found' });

    const file = path.join(config.IMAGES_DIR, `${image.hash}.${image.ext}`);
    if (!fs.existsSync(file)) {
      return res.status(410).json({ error: 'image bytes missing from cache; rescan required' });
    }

    res.setHeader('Content-Type', image.mediaType || util.mediaTypeForExt(image.ext));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('ETag', `"${image.hash}"`);
    if (req.query.download === 'true') {
      res.setHeader('Content-Disposition', `attachment; filename="${image.hash}.${image.ext}"`);
    }
    fs.createReadStream(file).pipe(res);
  });

  // -------------------------------------------------------------------- events

  /**
   * Polling endpoint. Clients that cannot hold a socket (or whose socket just
   * dropped) call this on an interval with the last cursor they saw and receive
   * everything that has happened since.
   */
  router.get('/events', (req, res) => {
    const since = Number(req.query.since || 0);
    const { cursor, events } = store.eventsSince(since);
    res.json({
      cursor,
      events,
      scanning: store.scanState.running,
      scan: store.scanState,
    });
  });

  // --------------------------------------------------------------------- scan

  router.post('/scan', asyncRoute(async (req, res) => {
    const force = req.query.force === 'true';
    const result = await runScan(store, {
      force,
      onProgress: (state) => onScanProgress && onScanProgress(state),
    });
    res.json(result);
  }));

  // --------------------------------------------------------------- agent runs

  /**
   * Runs are the interactive half of the app: live `claude` processes driven
   * over stdio. The durable record of a run is its transcript, which the normal
   * scanner picks up; these endpoints only manage the live process.
   *
   * `onRunEvent` is how the socket half is notified -- run traffic deliberately
   * does not go through `store.emit`, whose ring buffer exists for the polling
   * fallback and would be flushed by a single turn.
   */
  const runOr404 = (req, res) => {
    const run = runs && runs.get(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'run not found' });
      return null;
    }
    return run;
  };

  /**
   * The import graph of a project folder, for the Map's composition links and
   * knock-on effects. Read-only; see composition.js for what is resolved.
   */
  router.get('/composition', asyncRoute(async (req, res) => {
    const cwd = String(req.query.cwd || '');
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      return res.status(400).json({ error: 'cwd must be an existing folder' });
    }
    // Files just edited or written, re-read without walking the whole tree.
    const touched = String(req.query.touched || '')
      .split('|')
      .map((t) => t.trim())
      .filter(Boolean);
    res.json(await composition(cwd, { touched }));
  }));

  router.get('/runs', (req, res) => {
    res.json({ runs: runs ? runs.list() : [] });
  });

  /**
   * A plain conversation with a crew: the agent leads named sub-agents (chat-crew.js), and the list
   * rides in `meta.roster` so the page can show every member from the first moment.
   */
  // Replies are read in a panel that sets Markdown as a document: ask for replies built for that.
  const CHAT_STYLE = [
    'Your replies are shown in a panel that renders Markdown. Organise each reply for a reader who scans it:',
    '- Start with the outcome in one or two sentences.',
    '- When a reply has several parts, give each a short heading (## Heading).',
    '- Put steps and items in a numbered list, one item per line, with the detail of an item on its own line under it.',
    '- Use a table when comparing things on the same attributes.',
    '- Put commands, code and file contents in fenced code blocks.',
    '- A one or two sentence answer needs none of this: just answer.',
  ].join('\n');
  const withStyle = (opts) => ({ ...opts, systemPrompt: [opts.systemPrompt, CHAT_STYLE].filter(Boolean).join('\n\n') });

  const withCrew = (plain, on) => {
    const opts = withStyle(plain);
    if (!on) return opts;
    // `on` is a template id (claude, deepseek, gemini), or true for the default.
    const crew = chatCrew(on, { cwd: plain.cwd });
    return {
      ...opts,
      subagents: crew.defs,
      // With a crew the lead orchestrates only: the work is done by its members (see Run.writeSettings).
      leadOnly: true,
      // The lead plans and writes the tests everything else is judged by: high effort, whatever
      // model leads (left to the CLI, a Sonnet lead ran at medium; measured 2026-12-15). The
      // owner's crew.json can say otherwise ("leadEffort").
      effort: opts.effort || crew.leadEffort,
      extraMcp: crew.extraMcp,
      allowedTools: [...(opts.allowedTools || []), ...crew.allowedTools],
      systemPrompt: [opts.systemPrompt, crew.lead].filter(Boolean).join('\n\n'),
      meta: { ...(opts.meta || {}), roster: crew.roster, crew: crew.template },
    };
  };

  router.post('/runs', (req, res) => {
    if (!runs) return res.status(503).json({ error: 'agent runs are unavailable' });
    const { cwd, model, title, permissionMode, agentId, crew } = req.body || {};
    try {
      // Started as a defined agent: its instructions, tool limits and defaults
      // come from the definition; anything said explicitly here still wins.
      const agent = agentId && agents ? agents.get(agentId) : null;
      if (agentId && !agent) throw new Error(`no such agent: ${agentId}`);
      const run = runs.create(
        agent
          ? {
              cwd,
              model: model || agent.model || undefined,
              title,
              permissionMode: permissionMode || agent.permissionMode,
              systemPrompt: agents.promptFor(agent),
              allowedTools: agent.allowedTools,
              disallowedTools: agent.disallowedTools,
              askTools: agent.askTools,
              mcpServers: agent.mcpServers,
              meta: { kind: agent.kind, agent: { id: agent.id, name: agent.name, glyph: agent.glyph } },
            }
          : withCrew({ cwd, model, title, permissionMode }, crew || false),
      );
      res.status(201).json(run.toJSON());
    } catch (err) {
      // Every failure here is the caller's to fix: a bad cwd, a bad mode, or the cap.
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * Continue a conversation that was scanned off disk.
   *
   * A Conversation-tab transcript is history: it is a file, there is no process
   * behind it, and nothing can be prompted into it. This is the way in from one --
   * it starts a real run that inherits that conversation's context by resuming
   * the session and forking it, so the original transcript is left untouched.
   *
   * The project folder comes from the transcript rather than from the caller: the
   * CLI can only resume a session from the directory it was recorded in, and the
   * session already records which one that was. Nothing in the request can point
   * a resume at the wrong tree.
   */
  router.post('/runs/continue', (req, res) => {
    if (!runs) return res.status(503).json({ error: 'agent runs are unavailable' });
    const { sessionId, permissionMode, crew, model } = req.body || {};
    const session = sessionId ? store.getSession(sessionId) : null;
    if (!session) return res.status(404).json({ error: `no such session: ${sessionId || '(none)'}` });
    if (!session.cwd) {
      return res.status(400).json({
        error: `session ${sessionId} does not record a project folder, so it cannot be resumed`,
      });
    }
    try {
      const run = runs.create(
        withCrew(
          {
            cwd: session.cwd,
            model: model || undefined,
            resumeSessionId: sessionId,
            permissionMode,
            title: `Continue: ${session.title || session.firstPrompt || session.project}`.slice(0, 120),
          },
          crew || false,
        ),
      );
      res.status(201).json(run.toJSON());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/runs/:id', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    res.json(run.toJSON());
  });

  // The Audit: what this conversation spent per agent and per action (closed turns plus the one
  // in progress), and its loop's state.
  router.get('/runs/:id/audit', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    res.json(run.audit.snapshot());
  });

  // Every failed check kept so far (ranked, most critical first), and one line per audited turn
  // for comparing conversations (a crew against a lone Opus, say).
  router.get('/audit/cases', (req, res) => res.json({ cases: readCases({ limit: Number(req.query.limit) || 300 }) }));
  router.get('/audit/turns', (req, res) => res.json({ turns: readTurns({ limit: Number(req.query.limit) || 200 }) }));

  /**
   * Resume a run that was paused (stopped). A stopped run keeps its place in the
   * manager, so its project folder and session id are still known -- this forks
   * that session into a fresh live process that inherits the whole conversation.
   *
   * Unlike `/runs/continue`, this needs nothing from the scanned index: the run
   * itself is the source of truth, so a conversation can be resumed the instant
   * it is paused, before any rescan has folded its transcript in.
   */
  router.post('/runs/:id/continue', (req, res) => {
    if (!runs) return res.status(503).json({ error: 'agent runs are unavailable' });
    const run = runOr404(req, res);
    if (!run) return;
    if (!run.sessionId) {
      return res.status(400).json({
        error: 'this conversation has not produced a transcript yet, so it cannot be continued',
      });
    }
    const { permissionMode, crew, model } = req.body || {};
    try {
      // A conversation that had a crew keeps it when it is resumed, unless told otherwise.
      const resumed = runs.create(
        withCrew(
          {
            cwd: run.cwd,
            // The model as first chosen, so a DeepSeek (Ollama) conversation stays on Ollama.
            model: model || run.modelChoice || run.model || undefined,
            resumeSessionId: run.sessionId,
            permissionMode: permissionMode || run.permissionMode,
            title: run.title || `Continue ${run.sessionId.slice(0, 8)}`,
          },
          crew === undefined ? run.meta?.crew?.id || Boolean(run.meta?.roster) : crew || false,
        ),
      );
      res.status(201).json(resumed.toJSON());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * The run's recent past, in order.
   *
   * With no `since` this is the whole buffer: what a client wants the first time
   * it opens a conversation that is already mid-turn, because socket events only
   * arrive from the moment it subscribed. With `since=<seq>` it is only what
   * happened after that point, which is how a client that has lost its socket
   * keeps the conversation moving without reloading the page.
   */
  router.get('/runs/:id/events', (req, res) => {
    // A team run's finished agent, from before a restart: its saved events.
    if (!(runs && runs.get(req.params.id)) && pipelines) {
      const saved = pipelines.savedEvents(req.params.id);
      if (saved) return res.json(Number(req.query.since) > 0 ? { ...saved, events: saved.events.filter((e) => e.seq > Number(req.query.since)) } : saved);
    }
    const run = runOr404(req, res);
    if (!run) return;
    const since = Number(req.query.since) || 0;
    res.json({
      run: run.toJSON(),
      cursor: run.eventSeq,
      events: since > 0 ? run.buffer.filter((entry) => entry.seq > since) : run.buffer,
    });
  });

  router.post('/runs/:id/messages', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    const { text, images } = req.body || {};
    try {
      const message = run.send(text, Array.isArray(images) ? images : []);
      if (message?.queued) return res.status(202).json({ accepted: true, queued: true, id: message.id, position: message.position });
      res.status(202).json({ accepted: true, turns: run.turns, message });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * Answer a blocked permission request. Until this lands the CLI is waiting on
   * the tool call, so a 404 here means the request was already answered, or the
   * run was stopped while the prompt was open.
   */
  router.post('/runs/:id/permissions/:requestId', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    const { behavior, input, message } = req.body || {};
    if (behavior !== 'allow' && behavior !== 'deny') {
      return res.status(400).json({ error: "behavior must be 'allow' or 'deny'" });
    }
    try {
      run.answerPermission(req.params.requestId, behavior, input, message);
      res.json(run.toJSON());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * Called by the run's own PreCompact hook, which is the only signal that
   * compaction has *started* -- the stream's compact_boundary event only
   * arrives once the summary is already built.
   */
  router.post('/runs/:id/compacting', (req, res) => {
    const run = runs && runs.get(req.params.id);
    // A hook firing after the run is gone is expected, not an error.
    if (run) run.setCompacting(true);
    res.json({ ok: true });
  });

  /**
   * Switch a running conversation to another permission mode (for example Auto), in place.
   * The run reports the mode it ends up in with a `mode` event.
   */
  router.post('/runs/:id/permission-mode', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    try {
      run.setPermissionMode(String((req.body || {}).mode || ''));
      res.status(202).json({ accepted: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /** The crew templates a chat can be started with, and whether each one's first worker answers now. */
  router.get('/crews', asyncRoute(async (req, res) => {
    const { workers } = require('./worker-mcp');
    const table = workers();
    const reach = {};
    for (const [name, w] of Object.entries(table)) {
      if (!w.url || !w.model) {
        reach[name] = 'not set up';
        continue;
      }
      try {
        const r = await fetch(`${w.url.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(2500) });
        reach[name] = r.ok ? 'ready' : `answers ${r.status}`;
      } catch {
        reach[name] = 'not reachable';
      }
    }
    res.json({ templates: crewTemplates().map((t) => ({ ...t, workers: t.chain.map((n) => ({ name: n, label: table[n]?.label || n, state: reach[n] || 'not set up' })) })) });
  }));

  /** Change the model of a running conversation's own agent. */
  router.post('/runs/:id/model', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    try {
      run.setModel(String((req.body || {}).model || ''));
      res.status(202).json({ accepted: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // -------------------------------------------------------------- attachments
  //
  // A message can point at files and folders on this computer. Three ways to learn where they are:
  // the clipboard (something copied in File Explorer and pasted here keeps its real path), the
  // desktop app (a dropped file tells its path), and -- when neither knows -- a copy uploaded here.

  /** The files and folders on the clipboard right now, as copied in File Explorer. */
  router.get('/clipboard/files', (req, res) => {
    if (process.platform !== 'win32') return res.json({ files: [] });
    const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Format FileDropList | ForEach-Object { $(if ($_.PSIsContainer) {'D'} else {'F'}) + '|' + $_.Length + '|' + $_.FullName }";
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps], { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) return res.json({ files: [], error: err.message });
      const files = String(stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [kind, size, ...rest] = line.split('|');
          const full = rest.join('|');
          return { path: full, name: path.basename(full), dir: kind === 'D', bytes: Number(size) || 0 };
        })
        .filter((f) => f.path);
      res.json({ files });
    });
  });

  /** What each path is: a file, a folder, or not there. */
  router.post('/fs/kinds', (req, res) => {
    const list = Array.isArray(req.body?.paths) ? req.body.paths.slice(0, 300) : [];
    res.json({
      files: list.map((raw) => {
        const full = String(raw || '');
        try {
          const st = fs.statSync(full);
          return { path: full, name: path.basename(full), exists: true, dir: st.isDirectory(), bytes: st.size };
        } catch {
          return { path: full, name: path.basename(full), exists: false, dir: false, bytes: 0 };
        }
      }),
    });
  });

  /**
   * Keep a copy of one file the page could not locate on disk (a file dropped into the browser,
   * a pasted document). `batch` groups the files of one drop; `name` may carry sub-folders, so a
   * dropped folder keeps its shape. The reply says where the copy is, for the agent to read.
   */
  router.post('/attachments', express.raw({ type: () => true, limit: '64mb' }), (req, res) => {
    const batch = String(req.query.batch || '');
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(batch)) return res.status(400).json({ error: 'bad batch id' });
    const clean = (seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_').replace(/[. ]+$/, '').slice(0, 120);
    const parts = String(req.query.name || '').split(/[\\/]+/).map(clean).filter(Boolean).slice(-12);
    if (!parts.length) return res.status(400).json({ error: 'the file has no name' });
    const base = path.join(config.DATA_DIR, 'attachments', batch);
    const file = path.join(base, ...parts);
    if (!file.startsWith(base + path.sep)) return res.status(400).json({ error: 'bad file name' });
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      res.json({ path: file, top: path.join(base, parts[0]), bytes: Buffer.isBuffer(req.body) ? req.body.length : 0 });
    } catch (err) {
      res.status(500).json({ error: `could not keep a copy of ${parts[parts.length - 1]}: ${err.message}` });
    }
  });

  /**
   * Start a side job of a conversation: a second agent in the same folder, working at the same time
   * as the conversation it was started from (which may be in the middle of a turn). It is a run of
   * its own, so it has its own messages, approvals and cost; `meta.parentRunId` ties it to its
   * conversation, and what it reports when it finishes is handed to that conversation's agent with
   * the user's next message there (Run.takeSideReport).
   *
   * `context`: "brief" (default) starts fresh, told only the conversation's title, its latest request
   * and the latest reply: it is working within seconds. "full" resumes the conversation's own
   * transcript as a fork, so it knows everything said so far, at the price of loading all of it.
   */
  router.post('/runs/:id/side', (req, res) => {
    if (!runs) return res.status(503).json({ error: 'agent runs are unavailable' });
    const parent = runOr404(req, res);
    if (!parent) return;
    const { text, images, context, permissionMode, crew } = req.body || {};
    const job = String(text || '').trim();
    const pictures = Array.isArray(images) ? images : [];
    if (!job && !pictures.length) return res.status(400).json({ error: 'say what the side job is' });
    const full = context === 'full' && Boolean(parent.sessionId) && parent.turns > 0;

    const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n)} [...]` : String(s || ''));
    let lastAsk = '';
    let lastReply = '';
    for (const record of parent.buffer) {
      if (record.type === 'turn' && record.payload?.text) lastAsk = record.payload.text;
      if (record.type === 'result' && record.payload?.result) lastReply = record.payload.result;
      if (record.type === 'message' && record.payload?.event?.type === 'assistant' && !record.payload.event.parent_tool_use_id) {
        const said = (record.payload.event.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (said) lastReply = said;
      }
    }
    const rules = [
      'You are a side job of a conversation that is working in this same folder right now, at the same time as you. Do the one job you are given, and only that.',
      '- Other agents are changing files here while you work. Read a file again just before you change it, change only what your job needs, and never undo, move or reformat anything else.',
      '- Never run a command that resets or cleans the working tree (git reset, git checkout of files, git stash, git clean), and do not commit or push unless the job says so.',
      '- Finish with a short report: what you did, each file you changed, how you checked it, and anything the main conversation must know. That report is passed to the main conversation.',
    ];
    if (!full) {
      rules.push(
        '',
        `For orientation, the main conversation is titled "${clip(parent.title, 160)}".`,
        lastAsk ? `Its latest request was:\n<<<\n${clip(lastAsk, 1500)}\n>>>` : '',
        lastReply ? `Its latest reply was:\n<<<\n${clip(lastReply, 1500)}\n>>>` : '',
        'You do not have the rest of that conversation. If the job cannot be done without it, say exactly what you need instead of guessing.',
      );
    }
    try {
      const side = runs.create(
        withCrew(
          {
            cwd: parent.cwd,
            model: parent.modelChoice || parent.model || undefined,
            resumeSessionId: full ? parent.sessionId : undefined,
            permissionMode: permissionMode || parent.permissionMode,
            title: `Side job: ${job || 'see the attached picture'}`.slice(0, 120),
            systemPrompt: rules.filter((l) => l !== '').join('\n'),
            meta: { parentRunId: parent.id, side: true, context: full ? 'full' : 'brief', job: (job || 'side job').slice(0, 120) },
          },
          crew === undefined ? parent.meta?.crew?.id || Boolean(parent.meta?.roster) : crew || false,
        ),
      );
      side.send(job || undefined, pictures);
      res.status(201).json(side.toJSON());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /** Take a waiting message back out of a conversation's queue. */
  router.post('/runs/:id/queue/:qid/cancel', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    try {
      run.unqueue(req.params.qid);
      res.json({ ok: true, queued: run.queueView() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/runs/:id/stop', (req, res) => {
    const run = runOr404(req, res);
    if (!run) return;
    run.stop();
    res.json(run.toJSON());
  });

  // ------------------------------------------------------------------ agents
  // Agent *definitions* (roles), as opposed to runs, which are live processes.

  router.get('/agents', (req, res) => {
    res.json({ agents: agents ? agents.list() : [] });
  });

  /** The MCP servers configured on this computer, for the agent editor to offer. */
  router.get('/mcp', (req, res) => {
    res.json({ servers: knownServers(typeof req.query.cwd === 'string' ? req.query.cwd : null) });
  });

  router.post('/agents', (req, res) => {
    try {
      res.status(201).json(agents.save(req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.put('/agents/:id', (req, res) => {
    if (!agents.get(req.params.id)) return res.status(404).json({ error: 'agent not found' });
    try {
      res.json(agents.save(req.body || {}, req.params.id));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /** Removes a custom agent; a built-in one is reset to how it shipped instead. */
  router.delete('/agents/:id', (req, res) => {
    if (!agents.remove(req.params.id)) return res.status(404).json({ error: 'agent not found' });
    res.json({ agents: agents.list() });
  });

  // ---------------------------------------------------------------- missions

  const mission = (fn) => (req, res) => {
    if (!missions) return res.status(503).json({ error: 'missions are unavailable' });
    try {
      res.json(fn(req));
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  };

  // ------------------------------------------------------------- pipelines
  // A team made from a manifest, walking that manifest's workflow (pipelines.js).

  const pipe = (fn) => (req, res) => {
    if (!pipelines) return res.status(503).json({ error: 'team runs are unavailable' });
    try {
      res.json(fn(req));
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  };
  router.get('/teams', pipe(() => ({ teams: pipelines.teams() })));
  router.get('/pipelines', pipe(() => ({ pipelines: pipelines.list() })));
  router.post('/pipelines', pipe((req) => pipelines.create(req.body || {})));
  /** Which team run a recorded conversation is part of (one of its agents), if any. */
  router.get('/pipelines/of-session/:sessionId', pipe((req) => {
    const exact = pipelines.ofSession(req.params.sessionId);
    if (exact) return { found: exact };
    // An agent the run started outside its steps (the one that keeps the run's memory, for one) has
    // no step to be found by: tie it to the run it was told about, by folder, request text and time.
    const session = store.getSession(req.params.sessionId);
    const said = String(session?.firstPrompt || '');
    if (!session || !/^The owner's request for this run:/.test(said)) return { found: null };
    const norm = (p) => String(p || '').split('\\').join('/').toLowerCase();
    const same = (a, b) => norm(a) === norm(b);
    const began = Date.parse(session.startedAt || '') || 0;
    const match = pipelines
      .list()
      .filter((p) => same(p.cwd, session.cwd) && said.includes(String(p.goal || '').split('\n').pop().slice(0, 24)) && began >= p.createdAt - 60000 && began <= (p.finishedAt || Date.now()) + 600000)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return { found: match ? { pipelineId: match.id, node: null, agentName: 'an agent this run started' } : null };
  }));

  router.get('/pipelines/:id', pipe((req) => {
    const found = pipelines.get(req.params.id);
    if (!found) throw Object.assign(new Error('run not found'), { status: 404 });
    return found;
  }));
  router.post('/pipelines/:id/gate', pipe((req) => pipelines.decide(req.params.id, req.body || {})));
  router.post('/pipelines/:id/stop', pipe((req) => pipelines.stop(req.params.id)));
  router.post('/pipelines/:id/retry', pipe((req) => pipelines.retry(req.params.id, req.body || {})));
  router.post('/pipelines/:id/pathway', pipe((req) => pipelines.savePathway(req.params.id, req.body || {})));
  router.delete('/pipelines/:id', pipe((req) => ({ removed: pipelines.remove(req.params.id) })));
  /** A picture or file of a run, for the gate's preview. */
  router.get('/pipelines/:id/file', (req, res) => {
    try {
      res.sendFile(pipelines.file(req.params.id, req.query.path));
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.get('/missions', mission(() => ({ missions: missions.list() })));
  router.post('/missions', mission((req) => missions.create(req.body || {})));
  router.get('/missions/:id', mission((req) => {
    const found = missions.get(req.params.id);
    if (!found) throw Object.assign(new Error('mission not found'), { status: 404 });
    return found;
  }));
  router.post('/missions/:id/understanding/confirm', mission((req) => missions.confirmUnderstanding(req.params.id)));
  router.post('/missions/:id/understanding/correct', mission((req) => missions.correctUnderstanding(req.params.id, (req.body || {}).feedback)));
  router.post('/missions/:id/approve', mission((req) => missions.approve(req.params.id)));
  router.post('/missions/:id/revise', mission((req) => missions.revise(req.params.id, (req.body || {}).feedback)));
  router.post('/missions/:id/stop', mission((req) => missions.stop(req.params.id)));
  router.post('/missions/:id/tasks/:taskId/retry', mission((req) => missions.retryTask(req.params.id, req.params.taskId)));
  router.delete('/missions/:id', mission((req) => ({ removed: missions.remove(req.params.id), missions: missions.list() })));

  return router;
}

module.exports = { createRoutes };
