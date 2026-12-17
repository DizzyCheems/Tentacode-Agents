'use strict';

const fs = require('fs');
const path = require('path');

const config = require('./config');
const { runScan, isScanning } = require('./indexer');

/**
 * Watches `<claude>/projects` for transcript changes and syncs the ones that changed, pushing the
 * results to connected clients over the socket.
 *
 * One watch on the whole folder, asked of the operating system (on Windows a single
 * ReadDirectoryChangesW handle; macOS has the same): it says which file changed, and nothing is
 * walked. It replaced a library watcher (chokidar) on 2026-12-17, after measuring the engine at
 * start: that watcher took 9.9 s of the engine's one thread to set itself up over the folder tree
 * (949 transcripts, and many more files beside them), and every change then set off a walk of all
 * the project folders (0.9 to 1.5 s with the engine answering nobody) and a read of the changed
 * transcript from its first line. The approach is the one fast file managers take (the README of
 * gelenmedya/rustyfiles describes it): a watcher that names what changed, the reading done off the
 * interface's path, and only the changed part read.
 *
 * Transcripts are appended to continuously while a session is live, so change events arrive in
 * bursts; the debounce collapses each burst into one sync of the files named in it.
 */
function startWatcher(store, { onScanStart, onScanProgress, onScanDone } = {}) {
  const root = config.PROJECTS_DIR;
  if (!fs.existsSync(root)) {
    console.warn(`[watch] projects directory not found: ${root}`);
    return { close: async () => {} };
  }

  const pending = new Map(); // file -> entry, as scanner.discoverFiles would give it
  let timer = null;
  let full = false; // something was removed or could not be placed: walk everything once

  /** projects/<project>/<session>.jsonl, or projects/<project>/<session>/subagents/agent-<id>.jsonl */
  const entryOf = (rel) => {
    if (!rel.endsWith('.jsonl')) return null;
    const parts = rel.split(/[\\/]/);
    const file = path.join(root, rel);
    if (parts.length === 2) return { file, project: parts[0], sessionId: parts[1].replace(/\.jsonl$/, ''), agentId: null, kind: 'session' };
    if (parts.length === 4 && parts[2] === 'subagents') return { file, project: parts[0], sessionId: parts[1], agentId: parts[3].replace(/^agent-/, '').replace(/\.jsonl$/, ''), kind: 'subagent' };
    return null;
  };

  const schedule = (ms = config.WATCH_DEBOUNCE_MS) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, ms);
  };

  async function flush() {
    timer = null;
    // A scan in flight: come back when it is over (it may have read these already; then this one
    // finds nothing new to read, which costs a look at the files' sizes).
    if (isScanning()) return schedule(500);
    const batch = [...pending.values()];
    const everything = full;
    pending.clear();
    full = false;
    if (!batch.length && !everything) return;
    // A session's own transcript before its sub-agents', so each has its parent to hang under.
    const live = batch.filter((e) => fs.existsSync(e.file)).sort((a, b) => Number(a.kind === 'subagent') - Number(b.kind === 'subagent'));
    const walk = everything || live.length !== batch.length;
    try {
      if (walk) {
        if (onScanStart) onScanStart({ trigger: 'watch', files: batch.map((e) => e.file) });
        const result = await runScan(store, { onProgress: (state) => onScanProgress && onScanProgress(state) });
        if (onScanDone) onScanDone(result);
      } else {
        const result = await runScan(store, { only: live });
        if (onScanDone && result.filesScanned) onScanDone(result);
      }
    } catch (err) {
      console.error('[watch] sync failed:', err.message);
    }
    if (pending.size || full) schedule();
  }

  let watcher;
  try {
    watcher = fs.watch(root, { recursive: true, persistent: true }, (eventType, filename) => {
      if (!filename) {
        // The system could not say which file: look at all of them once.
        full = true;
        return schedule();
      }
      const entry = entryOf(String(filename));
      if (!entry) return;
      pending.set(entry.file, entry);
      schedule();
    });
    watcher.on('error', (err) => console.error('[watch] error:', err.message));
  } catch (err) {
    // No whole-folder watch on this system: the library watcher, as before.
    console.warn(`[watch] no recursive watch here (${err.message}); using chokidar`);
    return startLibraryWatcher(store, { onScanStart, onScanProgress, onScanDone });
  }

  console.log(`[watch] watching ${root}`);
  return {
    close: async () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}

/** The earlier watcher, kept for systems without a recursive watch: every change sets off a full scan. */
function startLibraryWatcher(store, { onScanStart, onScanProgress, onScanDone } = {}) {
  const chokidar = require('chokidar');
  let timer = null;
  const pending = new Set();
  const watcher = chokidar.watch(config.PROJECTS_DIR, { ignoreInitial: true, depth: 3, awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 100 } });
  const isTranscript = (p) => p.endsWith('.jsonl');
  const schedule = (filePath) => {
    pending.add(filePath);
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      const changed = [...pending];
      pending.clear();
      timer = null;
      if (isScanning()) {
        schedule(filePath);
        return;
      }
      if (onScanStart) onScanStart({ trigger: 'watch', files: changed });
      try {
        const result = await runScan(store, { onProgress: (state) => onScanProgress && onScanProgress(state) });
        if (onScanDone) onScanDone(result);
      } catch (err) {
        console.error('[watch] rescan failed:', err.message);
      }
    }, config.WATCH_DEBOUNCE_MS);
  };
  watcher
    .on('add', (p) => isTranscript(p) && schedule(p))
    .on('change', (p) => isTranscript(p) && schedule(p))
    .on('unlink', (p) => isTranscript(p) && schedule(p))
    .on('error', (err) => console.error('[watch] error:', err.message));
  console.log(`[watch] watching ${config.PROJECTS_DIR} (library watcher)`);
  return watcher;
}

module.exports = { startWatcher };
