'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server: SocketServer } = require('socket.io');

const config = require('./config');
const { Store } = require('./store');
const { createRoutes } = require('./routes');
const { runScan, ensureDirs } = require('./indexer');
const { startWatcher } = require('./watcher');
const { RunManager } = require('./runs');
const { AgentStore } = require('./agents');
const { MissionManager } = require('./missions');
const { PipelineManager } = require('./pipelines');

async function main() {
  ensureDirs();

  const store = new Store();
  const loaded = store.load();

  const app = express();
  app.use(cors());
  // Prompts carry base64 images, so the default 100kb body limit is far too
  // small -- it would reject any screenshot before the route ever ran. Sized
  // above RUN_MAX_STDIN_BYTES to allow for base64's ~33% overhead.
  app.use(express.json({ limit: '20mb' }));

  const server = http.createServer(app);
  const io = new SocketServer(server, {
    cors: { origin: '*' },
    // Prefer websocket but fall back to long-polling transports, which is what
    // keeps things working behind proxies that block upgrades.
    transports: ['websocket', 'polling'],
  });

  // Bridge every store event onto the socket. This is the push half of the
  // live-update design; `/api/events` is the pull half.
  const broadcast = (event) => {
    io.emit(event.type, { ...event.payload, seq: event.seq, ts: event.ts });
  };
  const originalEmit = store.emit.bind(store);
  store.emit = (type, payload = {}) => {
    const event = originalEmit(type, payload);
    broadcast(event);
    return event;
  };

  const onScanProgress = (state) => {
    io.emit('scan:progress', { ...state, seq: store.seq });
  };

  // Agent runs. Their events carry no `seq`, so they never advance a client's
  // polling cursor -- run traffic and the scan event log are deliberately
  // separate channels with separate lifetimes.
  const runs = new RunManager({
    onEvent: (run, type, payload, seq) => {
      // A forked run learns the session id the CLI minted for it at `init`. That
      // is the one moment its lineage is knowable, so record it now: the fork's
      // transcript carries no pointer back to what it was forked from.
      if (type === 'init' && run.resumedFrom && run.sessionId) {
        store.recordFork(run.sessionId, run.resumedFrom);
      }
      io.emit(`run:${type}`, {
        runId: run.id,
        sessionId: run.sessionId,
        seq,
        ...payload,
        ts: Date.now(),
      });
    },
  });

  // The crew: agent definitions, and the engine that runs several of them on
  // one goal. Mission updates are pushed whole -- they are small, and a client
  // that missed one is corrected by the next.
  const agents = new AgentStore();
  agents.ensure();
  const missions = new MissionManager({
    runs,
    agents,
    onUpdate: (mission) => io.emit('mission:update', { mission, ts: Date.now() }),
  });

  // A team made from a manifest, walking that manifest's workflow.
  const pipelines = new PipelineManager({
    runs,
    agents,
    onUpdate: (pipeline) => io.emit('pipeline:update', { pipeline, ts: Date.now() }),
  });

  // The Keys page (paste the DeepSeek key) and its API: before the general routes, with its own origin check.
  app.use('/api/keys', require('./keys').createKeysRouter());
  app.get('/keys', (req, res) => res.sendFile(path.join(__dirname, 'keys.html')));
  app.use('/api/crew', require('./crew-page').createCrewRouter());
  app.get('/crews', (req, res) => res.sendFile(path.join(__dirname, 'crews.html')));

  app.use('/api', createRoutes(store, { onScanProgress, runs, agents, missions, pipelines }));

  // Without this, a rejected route falls through to Express's default handler
  // and the client, which always parses JSON, sees only "500 Internal Server
  // Error" with no idea what went wrong.
  app.use('/api', (err, req, res, next) => {
    if (res.headersSent) return next(err);
    console.error(`[api] ${req.method} ${req.originalUrl} failed:`, err);
    res.status(err.status || 500).json({ error: err.message || 'internal error' });
  });

  // The technical documentation, on the same address as the app.
  if (fs.existsSync(config.DOCS_DIR)) {
    app.use('/docs', express.static(config.DOCS_DIR, { index: 'agent-orchestration-framework.html', extensions: ['html'] }));
  }

  // Serve the built React app when it exists, so `npm start` runs standalone.
  const webDist = config.WEB_DIST;
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^\/(?!api|socket\.io).*/, (req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
  } else {
    app.get('/', (req, res) => {
      res
        .status(200)
        .type('text/plain')
        .send(
          `${config.APP_NAME} API is running.\n\n` +
            'The web UI is not built yet. Run `npm run dev` for the dev server,\n' +
            'or `npm run build` then restart to serve the production bundle.\n',
        );
    });
  }

  // ------------------------------------------------------------------- sockets

  io.on('connection', (socket) => {
    // Hand the client the current cursor so it can resume polling seamlessly
    // if the socket later drops.
    socket.emit('hello', {
      cursor: store.seq,
      scanning: store.scanState.running,
      scan: store.scanState,
      scannedAt: store.data.scannedAt,
      // Runs that are already alive, so a client joining late can offer them
      // without waiting for the next event to arrive.
      runs: runs.list(),
    });

    socket.on('disconnect', () => {});
  });

  // ------------------------------------------------------------------- startup

  // A taken port must be reported, not thrown: when the desktop shell is the
  // parent it is waiting on this answer to decide what to show.
  server.on('error', (err) => {
    console.error('[server] cannot listen:', err.message);
    if (process.send) process.send({ type: 'error', code: err.code, message: err.message });
    process.exit(1);
  });

  server.listen(config.PORT, config.HOST, async () => {
    const url = `http://${config.HOST}:${config.PORT}`;
    // Started by the desktop shell: tell it the UI can be loaded now.
    if (process.send) process.send({ type: 'ready', url });
    console.log('');
    console.log(`  ${config.APP_NAME}`);
    console.log(`  API + UI   ${url}`);
    console.log(`  Claude dir ${config.CLAUDE_DIR}`);
    console.log(`  Cache      ${config.CACHE_DIR}`);
    console.log(`  Index      ${loaded ? 'loaded from disk' : 'not found, will build'}`);
    console.log('');

    // Kick off an initial scan, then keep watching for changes.
    store.emit('scan:start', { trigger: 'startup' });
    try {
      const result = await runScan(store, { onProgress: onScanProgress });
      console.log(
        `[scan] done in ${(result.durationMs / 1000).toFixed(1)}s — ` +
          `${result.sessions} sessions, ${result.uniqueImages} unique images ` +
          `(${result.imageBytesHuman}), ${result.filesScanned} file(s) changed`,
      );
    } catch (err) {
      console.error('[scan] initial scan failed:', err);
    }

    startWatcher(store, {
      onScanStart: (info) => store.emit('scan:start', info),
      onScanProgress,
      // (A sync of the one file that grew happens every second while a conversation is live: only
      // the slow ones and the full walks are worth a line in the log.)
      onScanDone: (result) => {
        if (!result.partial || result.durationMs > 1000) console.log(`[watch] ${result.partial ? `synced ${result.filesScanned} file(s)` : 'rescan finished'} in ${result.durationMs}ms`);
      },
    });
  });

  const shutdown = () => {
    console.log('\n[server] shutting down');
    // Agent runs are real child processes; without this they outlive the server
    // and keep working, holding a context window and a bill between them.
    runs.stopAll();
    // What the index was keeping to write a moment later is written now.
    store.flush();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Under the desktop shell there are no signals on Windows -- a kill is a hard
  // kill that would orphan the agents. The shell asks over IPC instead, and a
  // vanished parent (the channel closing) counts as being asked.
  process.on('message', (msg) => {
    if (msg && msg.type === 'shutdown') shutdown();
  });
  process.on('disconnect', shutdown);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
