'use strict';

const fs = require('fs');
const path = require('path');

const config = require('./config');

/**
 * Bumped whenever the index shape changes. A mismatch discards the cached index
 * so the next scan rebuilds it cleanly, rather than mixing schemas.
 */
const INDEX_VERSION = 3;

/**
 * Identity of a single image occurrence. Position within the transcript is what
 * makes it unique -- a record may lack a uuid, and the same bytes may appear
 * more than once in one session, so neither the message nor the hash alone is
 * enough.
 */
function refKey(ref) {
  return `${ref.sessionId}:${ref.agentId || ''}:${ref.line ?? ''}:${ref.blockIndex ?? ''}`;
}

/**
 * In-memory index of everything discovered under `<claude>/projects`, backed by
 * a single JSON file on disk.
 *
 * The index intentionally holds only *summaries* -- one record per session plus
 * one per unique image. Message bodies are rebuilt on demand by the scanner, so
 * this stays small (a few hundred KB) even though the source data is ~1GB.
 */

/** A working directory, compared without regard to case or slash direction. */
function folderKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** True when `cwd` is the folder `folder` or somewhere beneath it. */
function inFolder(cwd, folder) {
  if (!cwd) return false;
  const c = folderKey(cwd);
  const f = folderKey(folder);
  return c === f || c.startsWith(f + '/');
}

class Store {
  constructor() {
    this.data = {
      version: INDEX_VERSION,
      scannedAt: null,
      files: {},     // file path -> { mtimeMs, size, sessionId }
      sessions: {},  // sessionId -> summary (includes subagents[])
      images: {},    // sha1 -> { hash, mediaType, ext, bytes, width, height, refs[] }
      // childSessionId -> parentSessionId. A fork (New instance / Continue) writes
      // its own transcript, which the scanner would otherwise list as a separate
      // conversation. This records the lineage -- set when the forked run reports
      // its session id -- so forks can be folded under their origin conversation
      // and kept out of the flat history. Backward compatible: an older index
      // without this key keeps the empty default. Persisted with the index and
      // untouched by rescans.
      forks: {},
    };

    this.events = [];
    this.seq = 0;

    // Built session timelines, keyed by sessionId. Bounded LRU.
    this.timelines = new Map();

    this.scanState = {
      running: false,
      startedAt: null,
      finishedAt: null,
      filesTotal: 0,
      filesDone: 0,
      imagesWritten: 0,
      currentFile: null,
      lastError: null,
    };
  }

  // ---------------------------------------------------------------- persistence

  load() {
    try {
      if (!fs.existsSync(config.INDEX_FILE)) return false;
      const raw = fs.readFileSync(config.INDEX_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === INDEX_VERSION) {
        this.data = { ...this.data, ...parsed };
        return true;
      }
      console.warn(`[store] index version ${parsed?.version} != ${INDEX_VERSION}, rebuilding`);
    } catch (err) {
      // A corrupt index is recoverable: we simply rescan from scratch.
      console.warn('[store] could not read index, starting fresh:', err.message);
    }
    return false;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    const tmp = `${config.INDEX_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, config.INDEX_FILE);
  }

  /**
   * Save, but not now: a moment after the last change. Writing the whole index (5 MB) held the
   * engine for 0.2 to 0.3 s each time (measured on 2026-12-17), and a live conversation changes
   * every second. The index is only a keep: what is lost if the app dies first is read again
   * from the transcripts at the next start.
   */
  saveSoon(ms = 8000) {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch (err) {
        console.error('[store] could not save the index:', err.message);
      }
    }, ms);
    this.saveTimer.unref?.();
  }

  /** Write now what saveSoon was keeping for later (the app is closing). */
  flush() {
    if (!this.saveTimer) return;
    try {
      this.save();
    } catch {
      /* it is rebuilt from the transcripts */
    }
  }

  /** The counts for the status bar, worked out at most once in `maxAgeMs`. */
  statsCached(maxAgeMs = 10000) {
    if (!this.statsKept || Date.now() - this.statsKept.at > maxAgeMs) this.statsKept = { at: Date.now(), value: this.stats() };
    return { ...this.statsKept.value, scannedAt: this.data.scannedAt, scan: this.scanState };
  }

  /**
   * A transcript read again from its first line: its picture occurrences take the place of the
   * ones recorded for it before, instead of being added to them. Returns the hashes that are new
   * to the whole index.
   */
  replaceRefs(sessionId, agentId, images) {
    const mine = (r) => r.sessionId === sessionId && (r.agentId || null) === (agentId || null);
    const touched = new Set();
    for (const [hash, image] of Object.entries(this.data.images)) {
      const kept = image.refs.filter((r) => !mine(r));
      if (kept.length !== image.refs.length) {
        image.refs = kept;
        touched.add(hash);
      }
    }
    const fresh = [];
    for (const image of images) {
      if (this.upsertImage(image)) fresh.push(image.hash);
    }
    for (const hash of touched) if (this.data.images[hash] && !this.data.images[hash].refs.length) delete this.data.images[hash];
    return fresh;
  }

  // -------------------------------------------------------------------- events

  /**
   * Append to the change log. Clients polling `GET /api/events?since=N` use
   * these to stay current without a socket.
   */
  emit(type, payload = {}) {
    const event = { seq: ++this.seq, ts: new Date().toISOString(), type, payload };
    this.events.push(event);
    if (this.events.length > config.EVENT_LOG_SIZE) {
      this.events.splice(0, this.events.length - config.EVENT_LOG_SIZE);
    }
    return event;
  }

  /** Events strictly after `since`. Returns the new cursor alongside them. */
  eventsSince(since) {
    const n = Number.isFinite(since) ? since : 0;
    const events = this.events.filter((e) => e.seq > n);
    return { cursor: this.seq, events };
  }

  // ------------------------------------------------------------------ sessions

  getSession(sessionId) {
    return this.data.sessions[sessionId] || null;
  }

  // ---------------------------------------------------------------------- forks

  /**
   * Record that `childId` is a fork of `parentId`. Called when a forked run
   * reports the session id the CLI minted for it, which is the only moment the
   * lineage is known for certain -- the transcript itself does not carry it.
   */
  recordFork(childId, parentId) {
    if (!childId || !parentId || childId === parentId) return;
    if (this.data.forks[childId] === parentId) return;
    this.data.forks[childId] = parentId;
    try {
      this.save();
    } catch {
      /* the lineage is a convenience; a failed write must not break the run */
    }
    // Nudge clients so the new fork drops out of the history list at once.
    this.emit('session:changed', { id: childId, fork: true });
  }

  /** Walk the fork chain to the origin conversation. Cycle-guarded. */
  rootOf(sessionId) {
    const seen = new Set();
    let cur = sessionId;
    while (this.data.forks[cur] && !seen.has(cur)) {
      seen.add(cur);
      cur = this.data.forks[cur];
    }
    return cur;
  }

  /** Whether this session is a fork of another (and so hidden from history). */
  isForkSession(sessionId) {
    return Boolean(this.data.forks[sessionId]);
  }

  /** Every fork that belongs to the same tree as `sessionId`, excluding the root. */
  forksOf(sessionId) {
    const root = this.rootOf(sessionId);
    const out = [];
    for (const childId of Object.keys(this.data.forks)) {
      if (childId !== root && this.rootOf(childId) === root && this.data.sessions[childId]) {
        out.push(this.data.sessions[childId]);
      }
    }
    return out;
  }

  /** How many forks each origin conversation has, keyed by the root session id. */
  forkCountByRoot() {
    const counts = {};
    for (const childId of Object.keys(this.data.forks)) {
      const root = this.rootOf(childId);
      counts[root] = (counts[root] || 0) + 1;
    }
    return counts;
  }

  /** Replace a session summary, preserving subagent records if not supplied. */
  upsertSession(summary) {
    const existing = this.data.sessions[summary.id];
    this.data.sessions[summary.id] = {
      ...summary,
      // `imageCount` from the scanner covers this transcript alone. Subagent
      // images share the parent's sessionId (and so appear in the gallery under
      // it), so the displayed total is recomputed to include them.
      ownImageCount: summary.imageCount,
      subagents: summary.subagents ?? existing?.subagents ?? [],
    };
    this.recomputeImageCount(summary.id);
  }

  /** Attach (or refresh) a subagent summary under its parent session. */
  upsertSubagent(parentSessionId, subagent) {
    const parent = this.data.sessions[parentSessionId];
    if (!parent) return false;
    parent.subagents = parent.subagents || [];
    const idx = parent.subagents.findIndex((s) => s.agentId === subagent.agentId);
    if (idx === -1) parent.subagents.push(subagent);
    else parent.subagents[idx] = subagent;
    this.recomputeImageCount(parentSessionId);
    return true;
  }

  /** Total images for a session = its own, plus everything its subagents attached. */
  recomputeImageCount(sessionId) {
    const session = this.data.sessions[sessionId];
    if (!session) return;
    const own = session.ownImageCount ?? session.imageCount ?? 0;
    const sub = (session.subagents || []).reduce((n, s) => n + (s.imageCount || 0), 0);
    session.imageCount = own + sub;
  }

  /** Sessions, newest activity first, with optional filtering. */
  listSessions({ project, folder, search, withImagesOnly, includeEmpty, includeForks, provider, limit, offset } = {}) {
    let sessions = Object.values(this.data.sessions);

    // Some transcripts hold nothing but file-history snapshots -- no prompts,
    // no replies, no images. They are not conversations, so they stay out of
    // the list unless explicitly asked for.
    if (!includeEmpty) {
      sessions = sessions.filter((s) => s.userTurns > 0 || s.assistantTurns > 0);
    }

    // Forks are instances of another conversation, reachable by selecting it --
    // they do not belong in the flat history. Excluded unless explicitly asked
    // for (the gallery, for one, still wants their images under the parent).
    if (!includeForks) {
      sessions = sessions.filter((s) => !this.data.forks[s.id]);
    }

    if (project) sessions = sessions.filter((s) => s.project === project);
    if (folder) sessions = sessions.filter((s) => inFolder(s.cwd, folder));
    if (withImagesOnly) sessions = sessions.filter((s) => s.imageCount > 0);

    // A session that switched models mid-way belongs to every provider it used,
    // so match against the full set rather than just the primary one.
    if (provider) {
      const wanted = new Set(String(provider).split(',').map((p) => p.trim().toLowerCase()).filter(Boolean));
      sessions = sessions.filter((s) => {
        const own = s.providers?.length ? s.providers : [s.provider || 'unknown'];
        return own.some((p) => wanted.has(String(p).toLowerCase()));
      });
    }

    if (search) {
      const q = search.toLowerCase();
      sessions = sessions.filter((s) =>
        [s.title, s.firstPrompt, s.lastPrompt, s.cwd, s.project, s.id, ...(s.models || [])]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(q)),
      );
    }

    sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

    const total = sessions.length;
    const start = offset || 0;
    const page = limit ? sessions.slice(start, start + limit) : sessions.slice(start);

    // Tag each row with how many forks hang off it, so the sidebar can show an
    // "instances" marker without a second request. A shallow copy keeps the
    // stored summary clean.
    const counts = this.forkCountByRoot();
    const withForkCounts = page.map((s) => (counts[s.id] ? { ...s, forkCount: counts[s.id] } : s));
    return { total, sessions: withForkCounts };
  }

  /**
   * Sessions and images tallied per provider, for the sidebar's provider filter.
   * A session counts once per provider it used, so these may sum above the
   * session total -- that is intentional and mirrors the filter's behaviour.
   */
  listProviders() {
    const map = new Map();
    const bump = (name, field, by = 1) => {
      const entry = map.get(name) || { provider: name, sessions: 0, images: 0 };
      entry[field] += by;
      map.set(name, entry);
    };

    for (const session of Object.values(this.data.sessions)) {
      if (!(session.userTurns > 0 || session.assistantTurns > 0)) continue;
      const own = session.providers?.length ? session.providers : [session.provider || 'unknown'];
      for (const provider of own) bump(provider, 'sessions');
    }

    for (const image of Object.values(this.data.images)) {
      for (const ref of image.refs) {
        const session = this.data.sessions[ref.sessionId];
        if (!session) continue;
        const own = session.providers?.length ? session.providers : [session.provider || 'unknown'];
        for (const provider of own) bump(provider, 'images');
      }
    }

    return [...map.values()].sort((a, b) => b.images - a.images || b.sessions - a.sessions);
  }

  /** Distinct project directory names, with session and image counts. */
  /**
   * The folders sessions ran in, one row per working directory. Paths are
   * keyed case- and slash-insensitively (Windows reports the same folder as
   * `c:\x` and `C:/x`), and the most common spelling is shown.
   */
  listFolders() {
    const map = new Map();
    for (const session of Object.values(this.data.sessions)) {
      if (!(session.userTurns > 0 || session.assistantTurns > 0)) continue;
      if (this.data.forks[session.id] || !session.cwd) continue;
      const key = folderKey(session.cwd);
      const entry = map.get(key) || { key, spellings: new Map(), sessions: 0, images: 0, lastActivity: null };
      entry.sessions++;
      entry.images += session.imageCount || 0;
      const shown = String(session.cwd).replace(/\\/g, '/').replace(/\/+$/, '');
      entry.spellings.set(shown, (entry.spellings.get(shown) || 0) + 1);
      if (!entry.lastActivity || String(session.updatedAt) > String(entry.lastActivity)) entry.lastActivity = session.updatedAt;
      map.set(key, entry);
    }
    return [...map.values()]
      .map(({ spellings, ...rest }) => ({ ...rest, path: [...spellings].sort((a, b) => b[1] - a[1])[0][0] }))
      .sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)));
  }

  listProjects() {
    const map = new Map();
    for (const session of Object.values(this.data.sessions)) {
      // Match the session list: stubs with no conversation are not counted.
      if (!(session.userTurns > 0 || session.assistantTurns > 0)) continue;

      const entry = map.get(session.project) || {
        project: session.project,
        sessions: 0,
        images: 0,
        cwd: session.cwd || null,
        lastActivity: null,
      };
      entry.sessions++;
      if (!entry.cwd && session.cwd) entry.cwd = session.cwd;
      if (!entry.lastActivity || String(session.updatedAt) > String(entry.lastActivity)) {
        entry.lastActivity = session.updatedAt;
      }
      map.set(session.project, entry);
    }

    // Count image *occurrences* from the image index rather than summing each
    // session's block count, so these totals agree with /api/stats and with
    // what the gallery actually shows.
    for (const image of Object.values(this.data.images)) {
      for (const ref of image.refs) {
        const entry = map.get(ref.project);
        if (entry) entry.images++;
      }
    }

    return [...map.values()].sort((a, b) => b.images - a.images || b.sessions - a.sessions);
  }

  // -------------------------------------------------------------------- images

  /** Merge image metadata, accumulating one reference per occurrence. */
  upsertImage(image) {
    const existing = this.data.images[image.hash];
    if (!existing) {
      this.data.images[image.hash] = {
        hash: image.hash,
        mediaType: image.mediaType,
        ext: image.ext,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
        refs: [image.ref],
      };
      return true;
    }

    // Same bytes can legitimately appear in several sessions; keep each ref once.
    const refs = existing.refs;
    const key = refKey(image.ref);
    if (!refs.some((r) => refKey(r) === key)) {
      refs.push(image.ref);
    }
    // Backfill dimensions if the first sighting predated a successful header read.
    if (existing.width == null && image.width != null) {
      existing.width = image.width;
      existing.height = image.height;
    }
    return false;
  }

  getImage(hash) {
    return this.data.images[hash] || null;
  }

  /** Flatten images into one row per occurrence, for the gallery. */
  listImages({ project, folder, sessionId, mediaType, search, sort, provider, limit, offset } = {}) {
    const rows = [];
    const wantedProviders = provider
      ? new Set(String(provider).split(',').map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;

    for (const image of Object.values(this.data.images)) {
      if (mediaType && image.mediaType !== mediaType) continue;

      for (const ref of image.refs) {
        if (project && ref.project !== project) continue;
        if (sessionId && ref.sessionId !== sessionId) continue;

        const session = this.data.sessions[ref.sessionId];
        if (folder && !inFolder(session?.cwd, folder)) continue;

        if (wantedProviders) {
          const own = session?.providers?.length ? session.providers : [session?.provider || 'unknown'];
          if (!own.some((p) => wantedProviders.has(String(p).toLowerCase()))) continue;
        }

        const row = {
          hash: image.hash,
          mediaType: image.mediaType,
          ext: image.ext,
          bytes: image.bytes,
          width: image.width,
          height: image.height,
          refCount: image.refs.length,
          project: ref.project,
          sessionId: ref.sessionId,
          agentId: ref.agentId || null,
          messageUuid: ref.messageUuid,
          line: ref.line ?? null,
          blockIndex: ref.blockIndex ?? null,
          ts: ref.ts,
          provider: session?.provider || 'unknown',
          sessionTitle: session?.title || session?.firstPrompt || null,
        };

        if (search) {
          const q = search.toLowerCase();
          const haystack = [row.sessionTitle, row.project, row.sessionId, row.messageUuid]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) continue;
        }

        rows.push(row);
      }
    }

    rows.sort((a, b) => {
      switch (sort) {
        case 'oldest':
          return String(a.ts || '').localeCompare(String(b.ts || ''));
        case 'largest':
          return (b.bytes || 0) - (a.bytes || 0);
        case 'session':
          return String(a.sessionId).localeCompare(String(b.sessionId)) || String(a.ts).localeCompare(String(b.ts));
        case 'newest':
        default:
          return String(b.ts || '').localeCompare(String(a.ts || ''));
      }
    });

    const total = rows.length;
    const start = offset || 0;
    return { total, images: limit ? rows.slice(start, start + limit) : rows.slice(start) };
  }

  // --------------------------------------------------------------------- stats

  stats() {
    const sessions = Object.values(this.data.sessions);
    const images = Object.values(this.data.images);
    const withConversation = sessions.filter((s) => s.userTurns > 0 || s.assistantTurns > 0);

    let bytes = 0;
    let totalRefs = 0;
    let withDims = 0;
    for (const image of images) {
      bytes += image.bytes || 0;
      totalRefs += image.refs.length;
      if (image.width && image.height) withDims++;
    }

    return {
      sessions: withConversation.length,
      emptySessions: sessions.length - withConversation.length,
      projects: this.listProjects().length,
      providers: this.listProviders(),
      subagents: sessions.reduce((n, s) => n + (s.subagents?.length || 0), 0),
      uniqueImages: images.length,
      imageOccurrences: totalRefs,
      imageBytes: bytes,
      imageBytesHuman: require('./util').humanBytes(bytes),
      imagesWithDimensions: withDims,
      scannedAt: this.data.scannedAt,
      scan: this.scanState,
    };
  }

  // ------------------------------------------------------------------ timelines

  getTimeline(sessionId) {
    const hit = this.timelines.get(sessionId);
    if (!hit) return null;
    // Refresh LRU position.
    this.timelines.delete(sessionId);
    this.timelines.set(sessionId, hit);
    return hit;
  }

  setTimeline(sessionId, timeline) {
    this.timelines.set(sessionId, timeline);
    while (this.timelines.size > config.TIMELINE_CACHE_SIZE) {
      const oldest = this.timelines.keys().next().value;
      this.timelines.delete(oldest);
    }
  }

  invalidateTimeline(sessionId) {
    this.timelines.delete(sessionId);
  }

  /** Drop every in-memory timeline -- used after a full rescan. */
  clearTimelines() {
    this.timelines.clear();
  }
}

module.exports = { Store };
