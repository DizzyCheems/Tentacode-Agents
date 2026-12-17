import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { applyStreamEvent, partialToMessage, runEventToMessages } from './runFormat';
import { createActivity, seedRoster, foldMessage, foldStreamEvent, normPath, settleAll } from './activity';

/** Live messages kept per run. The full record lives in the transcript. */
const MAX_LIVE_MESSAGES = 500;
/**
 * Runs pulled by the polling fallback, and how often. Only used while the socket
 * is down, so one request per run every couple of seconds is the cheap path
 * compared with a page the user has to reload to see any progress at all.
 */
const MAX_POLLED_RUNS = 8;
const POLL_RUNS_MS = 2500;

/**
 * Concurrent agent runs.
 *
 * Every run is a separate conversation with its own project, its own process and
 * its own message list, so this hook holds them in maps keyed by run id rather
 * than in a single "current conversation". Switching tabs is then just changing
 * which key is read -- a run keeps streaming while you are looking elsewhere,
 * which is the whole point of running several at once.
 *
 * Events arrive from two places and must be indistinguishable: live, off the
 * socket (see `useLive`), and replayed from a run's buffer when it is first
 * opened. Both go through `handleEvent`.
 */

/** Pull the text and images back out of a user turn the server echoed to us. */
function messageFromTurn(payload, ts) {
  const content = payload?.userMessage?.message?.content || [];
  const parts = [];
  const images = [];
  for (const block of content) {
    if (block?.type === 'text' && block.text) parts.push({ kind: 'text', text: block.text });
    if (block?.type === 'image' && block.source?.data) {
      images.push({
        dataUrl: `data:${block.source.media_type || 'image/png'};base64,${block.source.data}`,
        live: true,
      });
    }
  }
  if (parts.length === 0 && images.length === 0) return null;
  return { uuid: `turn-${ts}`, role: 'user', ts: new Date(ts).toISOString(), parts, images };
}

export function useRuns({ socketConnected = true } = {}) {
  // The run list is held in a ref and mirrored into state: events for runs we
  // have not seen yet must be detectable without a side effect inside an
  // updater, which React may run twice.
  const runsRef = useRef(new Map());
  const [runs, setRuns] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [messages, setMessages] = useState({});
  const [partials, setPartials] = useState({});
  const [compaction, setCompaction] = useState(null);
  const [sending, setSending] = useState(false);

  const seeded = useRef(new Set());
  const activeIdRef = useRef(null);
  activeIdRef.current = activeId;

  /**
   * Two bookkeeping sets, deliberately separate.
   *
   * `handled` answers "have I already folded this event in?" -- the socket and a
   * replay of the run's buffer overlap by design (a tab opened mid-turn is both
   * subscribed and catching up), and a token delta counted twice would duplicate
   * text in the reply.
   *
   * `fetched` answers "how far have I pulled?", and is what `since` is built
   * from. It is advanced *only* by a completed fetch -- never by a push. Folding
   * the two into one high-water mark looks simpler and is wrong: a socket event
   * for seq 5 arriving while the initial catch-up is still in flight would make a
   * later `since=5` fetch skip the events numbered 1 to 4 entirely.
   */
  const handled = useRef(new Set());
  const fetched = useRef(new Map());

  /** Identity for one run event, for the dedupe above. */
  const markHandled = useCallback((runId, seq) => {
    if (typeof seq !== 'number') return true;
    const key = `${runId}:${seq}`;
    if (handled.current.has(key)) return false;
    handled.current.add(key);
    if (handled.current.size > 4000) {
      // A Set iterates in insertion order, so this drops the oldest entries.
      const excess = handled.current.size - 2000;
      let dropped = 0;
      for (const old of handled.current) {
        handled.current.delete(old);
        if (++dropped >= excess) break;
      }
    }
    return true;
  }, []);

  /**
   * Token deltas arrive faster than the screen refreshes, and every one is a
   * socket event. Folding them into state as they land would re-render the whole
   * conversation hundreds of times per second, so they are queued and folded
   * once per animation frame -- the most a display can show anyway.
   */
  const queued = useRef(new Map());
  const flushHandle = useRef(null);

  /**
   * What each run's agents are touching, for the Map view. Held in a ref and
   * mutated in place (see activity.js); `activityVersion` is the only thing that
   * goes through React, bumped at most once a frame.
   */
  const activities = useRef(new Map());
  const [activityVersion, setActivityVersion] = useState(0);
  const bumpHandle = useRef(null);

  useEffect(
    () => () => {
      if (flushHandle.current != null) cancelAnimationFrame(flushHandle.current);
      if (bumpHandle.current != null) cancelAnimationFrame(bumpHandle.current);
    },
    [],
  );

  const activityFor = useCallback((runId) => {
    const cwd = runsRef.current.get(runId)?.cwd || null;
    // A team agent is shown by its role (Copywriter, Brand guard...), not as "main agent".
    const role = runsRef.current.get(runId)?.meta?.agent?.name || null;
    let activity = activities.current.get(runId);
    if (activity && role && !activity.mainLabel) {
      activity.mainLabel = role;
      if (activity.agents.main && activity.agents.main.label === 'main agent') activity.agents.main.label = role;
    }
    if (!activity) {
      activity = createActivity(cwd, role);
      activities.current.set(runId, activity);
    } else if (cwd && activity.cwd !== normPath(cwd) && activity.callOrder.length === 0) {
      // `init` reports the real folder; adopt it while nothing is laid out yet.
      activity.cwd = normPath(cwd);
    }
    // A conversation with a crew: every member is on the map from the start, standing by.
    seedRoster(activity, runsRef.current.get(runId)?.meta?.roster, runsRef.current.get(runId)?.modelChoice || runsRef.current.get(runId)?.model);
    return activity;
  }, []);

  const bumpActivity = useCallback(() => {
    if (bumpHandle.current != null) return;
    bumpHandle.current = requestAnimationFrame(() => {
      bumpHandle.current = null;
      setActivityVersion((v) => v + 1);
    });
  }, []);

  const queueDelta = useCallback((runId, streamEvent) => {
    const list = queued.current.get(runId) || [];
    list.push(streamEvent);
    queued.current.set(runId, list);

    if (flushHandle.current != null) return;
    flushHandle.current = requestAnimationFrame(() => {
      flushHandle.current = null;
      const batch = queued.current;
      queued.current = new Map();
      setPartials((prev) => {
        const next = { ...prev };
        for (const [id, events] of batch) {
          let partial = next[id];
          const run = runsRef.current.get(id);
          for (const ev of events) partial = applyStreamEvent(partial, ev, run);
          next[id] = partial;
        }
        return next;
      });
    });
  }, []);

  const sync = useCallback(() => {
    setRuns([...runsRef.current.values()].sort((a, b) => b.createdAt - a.createdAt));
  }, []);

  const patchRun = useCallback(
    (runId, patch) => {
      const run = runsRef.current.get(runId);
      if (!run) return;
      runsRef.current.set(runId, { ...run, ...patch });
      sync();
    },
    [sync],
  );

  const append = useCallback((runId, incoming) => {
    const list = incoming.filter(Boolean);
    if (list.length === 0) return;
    setMessages((prev) => {
      const current = prev[runId] || [];
      // Dedupe on uuid. A run opened mid-flight is seeded from its buffer while
      // the socket is also delivering to us, so the same message can legitimately
      // arrive twice; the identity of a message makes that harmless.
      const seen = new Set(current.map((m) => m.uuid));
      const fresh = list.filter((m) => !seen.has(m.uuid));
      if (fresh.length === 0) return prev;
      const next = current.concat(fresh);
      return {
        ...prev,
        [runId]: next.length > MAX_LIVE_MESSAGES ? next.slice(next.length - MAX_LIVE_MESSAGES) : next,
      };
    });
  }, []);

  /**
   * A message that is rewritten while it grows (a progress desk's reply, shown as it is written):
   * the newer one takes the older one's place instead of being dropped as a repeat.
   */
  const upsert = useCallback((runId, incoming) => {
    const list = incoming.filter(Boolean);
    if (list.length === 0) return;
    setMessages((prev) => {
      const current = prev[runId] || [];
      const newer = new Map(list.map((m) => [m.uuid, m]));
      const next = current.map((m) => {
        const n = newer.get(m.uuid);
        if (!n) return m;
        newer.delete(m.uuid);
        return n;
      });
      return { ...prev, [runId]: next.concat([...newer.values()]) };
    });
  }, []);

  const setPartial = useCallback((runId, next) => {
    // Anything still queued for this run belongs to the partial being replaced.
    queued.current.delete(runId);
    setPartials((prev) => ({ ...prev, [runId]: next }));
  }, []);

  // ------------------------------------------------------------- compaction

  const dismissCompaction = useCallback(() => setCompaction(null), []);

  // ------------------------------------------------------------- run events

  /**
   * Fold one `run:*` event into state. Safe to call with any event; anything
   * that is not a run event is ignored.
   *
   * @param {object} event
   * @param {boolean} [replay] true when this came out of a run's stored buffer
   *   rather than the socket. Replayed turns must not be counted again -- the
   *   summary already carries the total the server knows.
   */
  const handleEvent = useCallback(
    (event, replay = false) => {
      const type = event?.type;
      if (typeof type !== 'string' || !type.startsWith('run:')) return;

      const runId = event.runId;
      const ts = event.ts || Date.now();
      if (!runId) return;
      if (!markHandled(runId, event.seq)) return;
      const kind = type.slice(4);
      const known = runsRef.current.has(runId);

      switch (kind) {
        case 'turn': {
          const message = messageFromTurn(event, ts);
          if (message) append(runId, [message]);
          setPartial(runId, null);
          if (!replay) {
            const run = runsRef.current.get(runId);
            patchRun(runId, { turns: (run?.turns || 0) + 1 });
          }
          break;
        }

        case 'message': {
          const inner = event.event;
          if (inner?.type === 'stream_event') {
            // A tool call being written reaches out on the map before it runs.
            if (foldStreamEvent(activityFor(runId), inner)) bumpActivity();
            // A token delta: fold it into the in-progress reply, a frame at a time.
            queueDelta(runId, inner);
            return;
          }
          const converted = runEventToMessages('message', { event: inner }, runsRef.current.get(runId));
          {
            const activity = activityFor(runId);
            let moved = false;
            for (const m of converted) moved = foldMessage(activity, m) || moved;
            if (moved) bumpActivity();
          }
          if (inner?.progress) upsert(runId, converted);
          else append(runId, converted);
          // The confirmed message supersedes whatever was streaming.
          // (A progress desk reply is not the lead's: what the lead is writing stays on screen.)
          if (inner?.type === 'assistant' && !inner.progress) setPartial(runId, null);
          break;
        }

        case 'result': {
          append(runId, runEventToMessages('result', event, runsRef.current.get(runId)));
          setPartial(runId, null);
          if (activities.current.has(runId) && settleAll(activities.current.get(runId))) bumpActivity();
          const run = runsRef.current.get(runId);
          patchRun(runId, {
            status: 'idle',
            costUsd: (run?.costUsd || 0) + (typeof event.costUsd === 'number' ? event.costUsd : 0),
            lastError: event.isError ? event.subtype || 'error' : run?.lastError ?? null,
          });
          break;
        }

        case 'status': {
          patchRun(runId, { status: event.status });
          if (event.status === 'stopped' || event.status === 'error') {
            setPartial(runId, null);
            if (activities.current.has(runId) && settleAll(activities.current.get(runId))) bumpActivity();
          }
          // A status change for a run we do not know about means someone else
          // started it (another tab). Reload rather than inventing a stub.
          if (!known) refresh();
          break;
        }

        case 'init': {
          // `sessionId` matters here, not just at creation: a run that was
          // started by continuing an older conversation is forked, so the CLI
          // decides its id and this is the first anyone hears of it. Built as a
          // patch rather than spread inline, because `patchRun` merges -- an
          // absent field would overwrite the id we already had with undefined.
          const patch = { model: event.model, cwd: event.cwd, permissionMode: event.permissionMode };
          if (event.sessionId) patch.sessionId = event.sessionId;
          patchRun(runId, patch);
          break;
        }

        case 'queue':
          patchRun(runId, { queued: event.queued || [] });
          break;

        case 'side':
          // A side job finished (or its report was just handed over): how many reports still wait.
          patchRun(runId, { sideReportsWaiting: event.waiting || 0 });
          break;

        case 'mode':
          // The permission mode was changed while the conversation runs.
          patchRun(runId, event.model ? { permissionMode: event.permissionMode, model: event.model } : { permissionMode: event.permissionMode });
          break;

        case 'permission:request':
          patchRun(runId, {
            pendingPermission: {
              requestId: event.requestId,
              toolName: event.toolName,
              input: event.input,
              blockedPath: event.blockedPath,
            },
          });
          break;

        case 'permission:resolved':
          patchRun(runId, { pendingPermission: null });
          break;

        case 'compact:state':
          patchRun(runId, { compacting: event.compacting });
          if (event.compacting) {
            // Raised by the PreCompact hook, so this is the *start* of
            // compaction -- the one signal that arrives early enough to spin.
            const run = runsRef.current.get(runId);
            setCompaction({ runId, phase: 'running', title: run?.title, cwd: run?.cwd });
          }
          break;

        case 'compacted': {
          patchRun(runId, { compacting: false });
          const run = runsRef.current.get(runId);
          setCompaction({
            runId,
            phase: 'done',
            title: run?.title,
            cwd: run?.cwd,
            trigger: event.trigger,
            preTokens: event.preTokens,
            postTokens: event.postTokens,
          });
          break;
        }

        case 'error':
          patchRun(runId, { status: 'error', lastError: event.message });
          append(runId, [
            {
              uuid: `error-${ts}`,
              role: 'meta',
              ts: new Date(ts).toISOString(),
              parts: [{ kind: 'log', stream: 'error', text: event.message }],
              images: [],
            },
          ]);
          break;

        case 'audit':
          // The Audit's closing line for a turn: tokens and cost, per agent.
          append(runId, [{ uuid: `audit-${runId}-${event.turn}`, role: 'meta', ts: new Date(ts).toISOString(), parts: [{ kind: 'audit', audit: event }], images: [] }]);
          break;

        case 'log':
          // Startup notices and stderr. Inline, where they happened.
          append(runId, [
            {
              uuid: `log-${ts}-${Math.random().toString(36).slice(2, 6)}`,
              role: 'meta',
              ts: new Date(ts).toISOString(),
              parts: [{ kind: 'log', stream: event.stream, text: event.text }],
              images: [],
            },
          ]);
          break;

        default:
          break;
      }
    },
    [append, upsert, patchRun, queueDelta, setPartial, markHandled, activityFor, bumpActivity],
  );

  // ---------------------------------------------------------------- loading

  /** Reload the run list from the server (cheap; used on start/stop/unknown). */
  const refresh = useCallback(async () => {
    try {
      const data = await api.runs();
      runsRef.current = new Map(data.runs.map((run) => [run.id, run]));
      sync();
    } catch {
      /* the socket will correct us on the next event */
    }
  }, [sync]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  /**
   * Pull everything a run has produced that this client has not folded in yet,
   * and advance that run's cursor.
   *
   * This is the single mechanism behind three things that used to be separate:
   * opening a conversation that is already mid-turn, switching to a tab you were
   * not watching, and keeping a conversation moving while the socket is down.
   * Because the cursor is per-run and monotonic, all three are just "fetch what
   * is new and fold it in" -- and an overlap with the live socket is harmless.
   *
   * @returns {boolean} whether the run is still known to the server
   */
  const pull = useCallback(
    async (runId) => {
      try {
        const data = await api.runEvents(runId, fetched.current.get(runId) || 0);
        for (const record of data.events || []) {
          // Envelope last, so a payload field can never shadow the type, the run
          // it belongs to, or the time it happened -- the live path orders it the
          // same way, and the two must be indistinguishable.
          handleEvent(
            { ...record.payload, type: `run:${record.type}`, runId, seq: record.seq, ts: record.ts },
            true,
          );
        }
        // Advanced only now, from a completed fetch: see the note on `fetched`.
        fetched.current.set(runId, data.cursor ?? 0);
        // The summary comes back with the events, so a polled conversation keeps
        // its status, turn count and cost current too.
        if (data.run) {
          const existing = runsRef.current.get(runId);
          if (existing) {
            runsRef.current.set(runId, { ...existing, ...data.run });
            sync();
          }
        }
        return true;
      } catch {
        // A run whose buffer is gone is not an error -- the live stream and the
        // transcript both still work.
        return false;
      }
    },
    [handleEvent, sync],
  );

  /**
   * Replay a run's buffered events the first time it is opened, so switching to
   * a tab shows the conversation that happened while you were away.
   */
  const seed = useCallback(
    async (runId) => {
      if (!runId || seeded.current.has(runId)) return;
      seeded.current.add(runId);
      if (!(await pull(runId))) seeded.current.delete(runId);
    },
    [pull],
  );

  const select = useCallback(
    (runId) => {
      setActiveId(runId);
      if (runId) seed(runId);
    },
    [seed],
  );

  /**
   * The polling fallback for conversations.
   *
   * `useLive` already falls back to polling for index changes, but run events are
   * deliberately absent from that log -- one streamed turn would flush its 500
   * entries -- so a client without a socket has no way to watch a conversation
   * progress, and reloading the page would not help either. This is that way:
   * while the socket is down, ask each live run for whatever lies past its cursor.
   *
   * It stops the moment the socket returns, so the two transports never both
   * drive the conversation, and where they briefly overlap the `handled` set
   * keeps anything from being counted twice.
   */
  useEffect(() => {
    if (socketConnected) return undefined;
    let stopped = false;

    const tick = async () => {
      // The list first: this is also how a run started elsewhere becomes visible,
      // and how a stopped one disappears, without anyone reloading anything.
      await refresh();
      const ids = [...runsRef.current.keys()].slice(0, MAX_POLLED_RUNS);
      await Promise.all(ids.map((id) => pull(id)));
    };

    tick();
    const timer = setInterval(() => {
      if (!stopped) tick();
    }, POLL_RUNS_MS);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [socketConnected, refresh, pull]);

  // ----------------------------------------------------------------- actions

  const start = useCallback(
    async ({ cwd, text, images, model, permissionMode, agentId, title, crew }) => {
      setSending(true);
      try {
        // The single-run routes all return the run itself, not a wrapper.
        const run = await api.startRun({ cwd, model, permissionMode, agentId, crew, title: title || text?.slice(0, 120) });
        runsRef.current.set(run.id, run);
        sync();
        seeded.current.add(run.id);
        setActiveId(run.id);
        if (text || images?.length) await api.sendTurn(run.id, text, images);
        return run.id;
      } finally {
        setSending(false);
      }
    },
    [sync],
  );

  /**
   * Open a scanned conversation as a live one.
   *
   * The Conversation tab shows history read off disk, and history cannot be
   * prompted into -- there is no process behind it. This is the bridge: the
   * server resumes that session and forks it, so the new run starts with the
   * whole conversation already in context and writes its own transcript.
   *
   * The project folder is the server's to resolve, not the caller's: a resume
   * only works from the directory the session was recorded in, and the session
   * is the thing that knows it.
   */
  const continueSession = useCallback(
    async (sessionId, { permissionMode, text, images, crew, model } = {}) => {
      setSending(true);
      try {
        const run = await api.continueRun({ sessionId, permissionMode, crew, model });
        runsRef.current.set(run.id, run);
        sync();
        seeded.current.add(run.id);
        setActiveId(run.id);
        // A fork with a first turn: send it once the run exists, the same way
        // `start` does. The CLI buffers stdin until the resumed history has
        // loaded, so sending before `init` arrives is safe.
        if (text || images?.length) await api.sendTurn(run.id, text, images);
        return run.id;
      } finally {
        setSending(false);
      }
    },
    [sync],
  );

  /**
   * Resume a paused run. The server forks the run's own session into a fresh
   * process that inherits the whole conversation; here that arrives as a new run,
   * which becomes the active one. The caller decides what to do with the paused
   * tab it came from (typically forget it, so the tab appears to carry on).
   */
  const resume = useCallback(
    async (runId, { permissionMode, crew, model } = {}) => {
      setSending(true);
      try {
        const run = await api.resumeRun(runId, { permissionMode, crew, model });
        runsRef.current.set(run.id, run);
        sync();
        seeded.current.add(run.id);
        setActiveId(run.id);
        return run.id;
      } finally {
        setSending(false);
      }
    },
    [sync],
  );

  /**
   * Start a side job of a conversation: a second agent in the same folder that works while the
   * conversation carries on. It does not become the open conversation: it is shown beside it.
   */
  const startSide = useCallback(
    async (parentId, opts) => {
      const run = await api.startSide(parentId, opts);
      runsRef.current.set(run.id, run);
      sync();
      // Its first turn was sent by the server before this client knew the run: catch up from its buffer.
      seed(run.id);
      return run.id;
    },
    [sync, seed],
  );

  const send = useCallback(async (runId, text, images) => {
    setSending(true);
    try {
      await api.sendTurn(runId, text, images);
    } finally {
      setSending(false);
    }
  }, []);

  const answer = useCallback(
    async (runId, requestId, behavior, input, message) => {
      await api.answerPermission(runId, requestId, behavior, input, message);
      patchRun(runId, { pendingPermission: null });
    },
    [patchRun],
  );

  const stop = useCallback(
    async (runId) => {
      await api.stopRun(runId);
      patchRun(runId, { status: 'stopped' });
      setPartial(runId, null);
    },
    [patchRun, setPartial],
  );

  const forget = useCallback(
    (runId) => {
      // Drop it locally; the server prunes stopped runs on its own.
      runsRef.current.delete(runId);
      sync();
      setMessages((prev) => {
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      setPartials((prev) => {
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      seeded.current.delete(runId);
      fetched.current.delete(runId);
      activities.current.delete(runId);
      queued.current.delete(runId);
      if (activeIdRef.current === runId) setActiveId(null);
    },
    [sync],
  );

  const active = activeId ? runsRef.current.get(activeId) || null : null;
  const partialMessage = activeId ? partialToMessage(partials[activeId]) : null;

  return {
    runs,
    activeId,
    active,
    messages: activeId ? messages[activeId] || [] : [],
    messagesByRun: messages,
    /** The reply a run is writing right now, for a conversation shown beside the open one. */
    partialOf: (runId) => (runId ? partialToMessage(partials[runId]) : null),
    startSide,
    partialMessage,
    // A conversation with a crew has its map from the moment it opens: the members, standing by.
    activity: activeId ? (active?.meta?.roster ? activityFor(activeId) : activities.current.get(activeId) || null) : null,
    /** Any run's activity, for the Map page (which may watch a run that is not the open tab). */
    activityOf: (runId) => activities.current.get(runId) || null,
    /** Replay a run's buffered events, so work done before the page was open still shows. */
    seed,
    activityVersion,
    compaction,
    sending,
    select,
    start,
    continueSession,
    resume,
    send,
    answer,
    stop,
    forget,
    dismissCompaction,
    refresh,
    handleEvent,
  };
}
