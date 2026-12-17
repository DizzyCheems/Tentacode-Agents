'use strict';

const fs = require('fs');

const config = require('./config');
const scanner = require('./scanner');

/**
 * Drives a scan of the Claude Code data directory into the Store.
 *
 * Scans are incremental by default: a transcript whose size and mtime are
 * unchanged since the last run is skipped entirely, which is what makes the
 * watcher-driven rescans cheap even though the full corpus is ~1GB.
 */

let activeScan = null;

/** Ensure the cache directories exist before anything tries to write. */
function ensureDirs() {
  fs.mkdirSync(config.CACHE_DIR, { recursive: true });
  fs.mkdirSync(config.IMAGES_DIR, { recursive: true });
}

/**
 * Run a scan.
 *
 * @param {import('./store').Store} store
 * @param {object} [opts]
 * @param {boolean} [opts.force]      re-read every file, ignoring fingerprints
 * @param {(evt:object)=>void} [opts.onProgress] called with throttled progress
 * @param {object[]} [opts.only]     just these files (entries as discoverFiles gives them): what the
 *   watcher saw change. Without it every folder is walked and files that are gone are dropped.
 * @returns {Promise<object>} scan result summary
 */
async function runScan(store, opts = {}) {
  const { force = false, onProgress, only = null } = opts;

  // Only one scan at a time; concurrent callers share the in-flight run.
  if (activeScan) return activeScan;

  activeScan = (async () => {
    ensureDirs();

    const started = Date.now();
    // Walking every project folder held the engine for 0.9 to 1.5 s each time (measured on
    // 2026-12-17), and it was done for every line a live conversation wrote. The watcher knows
    // which file changed: only a full scan walks.
    const files = only || scanner.discoverFiles();

    // A sync of a few named files does not take over the progress the page shows for a full scan.
    const state = {
      running: true,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      filesTotal: files.length,
      filesDone: 0,
      imagesWritten: 0,
      currentFile: null,
      lastError: null,
    };
    if (!only) store.scanState = state;

    const knownHashes = new Set(Object.keys(store.data.images));
    const liveFiles = new Set();
    const changedSessions = new Set();

    // Subagent summaries are held here and attached after the loop. A subagent
    // transcript can be discovered before its parent session's file, so
    // attaching inline would silently drop it.
    const pendingSubagents = new Map();

    let filesScannedCount = 0;
    let resumedCount = 0;
    let lastEmit = 0;
    const report = (force_) => {
      const now = Date.now();
      if (!force_ && now - lastEmit < 250) return;
      lastEmit = now;
      if (onProgress) onProgress({ ...state });
    };

    report(true);

    for (const entry of files) {
      liveFiles.add(entry.file);
      state.currentFile = entry.file;
      state.filesDone++;

      const fingerprint = store.data.files[entry.file];
      let stat;
      try {
        stat = fs.statSync(entry.file);
      } catch {
        continue; // vanished mid-scan
      }

      const unchanged =
        !force &&
        fingerprint &&
        fingerprint.mtimeMs === stat.mtimeMs &&
        fingerprint.size === stat.size;

      if (unchanged) {
        report();
        continue;
      }

      try {
        // A file that has only grown is read from where the last read of it stopped.
        const resume = !force && fingerprint && fingerprint.offset > 0 ? resumeFrom(store, entry, fingerprint) : null;
        const { summary, images, resumed, state: read } = await scanner.scanFile(entry, {
          resume,
          imagesDir: config.IMAGES_DIR,
          knownHashes,
          onImageWritten: () => {
            state.imagesWritten++;
          },
        });

        if (summary.kind === 'subagent') {
          if (!pendingSubagents.has(entry.sessionId)) pendingSubagents.set(entry.sessionId, []);
          pendingSubagents.get(entry.sessionId).push(summary);
        } else {
          store.upsertSession(summary);
        }

        if (resumed) {
          for (const image of images) {
            const isNew = store.upsertImage(image);
            if (isNew) store.emit('image:added', { hash: image.hash, sessionId: entry.sessionId });
          }
        } else {
          // Read from its first line: its pictures take the place of those recorded for it before.
          for (const hash of store.replaceRefs(entry.sessionId, entry.agentId, images)) store.emit('image:added', { hash, sessionId: entry.sessionId });
        }
        if (resumed) resumedCount++;

        store.data.files[entry.file] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sessionId: entry.sessionId,
          // Where the next read of this file carries on (see scanner.scanFile).
          offset: read.offset,
          lines: read.lines,
          tail: read.tail,
        };

        filesScannedCount++;
        changedSessions.add(entry.sessionId);
        store.invalidateTimeline(entry.sessionId);
      } catch (err) {
        state.lastError = `${entry.file}: ${err.message}`;
        console.error('[scan] failed on', entry.file, err.message);
      }

      report();
    }

    // Attach subagent summaries now that every parent session is guaranteed to
    // be in the store, regardless of the order the files were discovered in.
    let orphanSubagents = 0;
    for (const [parentSessionId, summaries] of pendingSubagents) {
      for (const summary of summaries) {
        if (store.upsertSubagent(parentSessionId, summary)) {
          changedSessions.add(parentSessionId);
        } else {
          // Parent transcript is gone; the subagent has nowhere to hang.
          orphanSubagents++;
        }
      }
    }

    // Drop sessions whose transcript no longer exists on disk (a full scan knows; a sync of a few
    // named files has not looked at the others).
    for (const file of only ? [] : Object.keys(store.data.files)) {
      if (!liveFiles.has(file)) {
        const gone = store.data.files[file];
        delete store.data.files[file];
        if (gone?.sessionId) {
          store.invalidateTimeline(gone.sessionId);
          changedSessions.add(gone.sessionId);
        }
      }
    }

    // Reconcile: a session with no remaining files is removed; otherwise its
    // subagent list is filtered down to those still present.
    for (const [sessionId, session] of only ? [] : Object.entries(store.data.sessions)) {
      const ownFileGone = session.file && !liveFiles.has(session.file);
      if (ownFileGone) {
        delete store.data.sessions[sessionId];
        store.emit('session:removed', { sessionId });
        continue;
      }
      const kept = (session.subagents || []).filter((s) => liveFiles.has(s.file));
      if (kept.length !== (session.subagents || []).length) {
        session.subagents = kept;
        store.invalidateTimeline(sessionId);
        changedSessions.add(sessionId);
      }
    }

    store.data.scannedAt = new Date().toISOString();
    state.running = false;
    state.finishedAt = new Date().toISOString();
    state.currentFile = null;

    if (only) store.saveSoon();
    else store.save();

    const result = {
      ok: true,
      durationMs: Date.now() - started,
      filesTotal: files.length,
      filesScanned: filesScannedCount,
      filesResumed: resumedCount,
      partial: Boolean(only),
      orphanSubagents,
      changedSessions: [...changedSessions],
      imagesWritten: state.imagesWritten,
      ...(only ? store.statsCached() : store.stats()),
    };

    for (const sessionId of changedSessions) {
      store.emit('session:changed', { sessionId });
    }
    store.emit('scan:done', { durationMs: result.durationMs, filesTotal: result.filesTotal });

    if (onProgress) onProgress({ ...state });

    return result;
  })();

  try {
    return await activeScan;
  } finally {
    activeScan = null;
  }
}

/**
 * What a read of a grown file starts from: where the last read stopped, and the summary it made
 * (kept in the store: a session's own, or the one under its parent for a sub-agent's transcript).
 */
function resumeFrom(store, entry, fingerprint) {
  const session = store.data.sessions[entry.sessionId];
  if (!session) return null;
  let summary = null;
  if (entry.kind === 'subagent') summary = (session.subagents || []).find((s) => s.agentId === entry.agentId) || null;
  else {
    const { subagents, ownImageCount, ...rest } = session;
    // The stored count includes the sub-agents' pictures; the scanner's is this transcript's own.
    summary = { ...rest, imageCount: ownImageCount ?? rest.imageCount ?? 0 };
  }
  if (!summary || summary.file !== entry.file) return null;
  return { offset: fingerprint.offset, lines: fingerprint.lines, tail: fingerprint.tail, summary };
}

/** True while a scan is in flight. */
function isScanning() {
  return Boolean(activeScan);
}

module.exports = { runScan, isScanning, ensureDirs };
