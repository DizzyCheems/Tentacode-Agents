import Prose from './Prose';
import { AuditNote } from './AuditView';
import { useViewPref } from '../lib/viewPrefs';
import { ResultStep, ThinkingStep, ToolStep } from './Steps';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, imageUrl } from '../lib/api';
import { formatDuration } from '../lib/runFormat';
import { firstLine, hintFor, stringify } from '../lib/parts';
import Icon from './Icon';
import {
  absoluteTime,
  clockTime,
  humanBytes,
  modelLabel,
  providerLabel,
  providerMeta,
  relativeTime,
  sessionProviders,
  sessionTitle,
  shortenPath,
} from '../lib/format';

// A single session can hold tens of thousands of turns. Rendering them all at
// once freezes the browser, so messages are revealed in chunks: the newest ones
// first, since a conversation is opened to be continued, and earlier ones on request.
const INITIAL_VISIBLE = 250;
const VISIBLE_STEP = 250;

/**
 * The conversation view for one session.
 *
 * The timeline is built server-side on first open (a transcript can be hundreds
 * of MB, so it is streamed and cached rather than indexed up front), then merged
 * with the session's subagent transcripts.
 *
 * What is shown here is *history*: a file read off disk, with no process behind
 * it. Prompting into it is not possible and never was, which is not obvious from
 * looking at a conversation that reads exactly like a live one -- so `onContinue`
 * is the way out of here and into a run that can actually be talked to.
 */
export default function Timeline({ sessionId, refreshToken, onOpenImage, onContinue, onOpenInstance, continuing }) {
  const [session, setSession] = useState(null);
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [buildMs, setBuildMs] = useState(null);
  const [showSidechain, setShowSidechain] = useState(false);
  const [showThinking, setShowThinking] = useViewPref('thinking', false);
  const [showTools, setShowTools] = useViewPref('tools', true);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  // The metadata header is heavy; keep it folded by default so it never sits on
  // top of the conversation, and let it be opened when the facts are wanted.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const rootRef = useRef(null);
  const pin = useRef(true);        // hold the newest line in view while a just-opened conversation settles
  const atBottom = useRef(true);   // the reader is at the end, so new messages may follow
  const grow = useRef(null);       // the pane's height before earlier messages were added above

  const load = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    setError(null);
    try {
      const [meta, timeline] = await Promise.all([api.session(sessionId), api.timeline(sessionId)]);
      setSession(meta);
      setMessages(timeline.messages);
      setBuildMs(timeline.cached ? null : timeline.buildMs);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    load();
  }, [load, refreshToken]);

  // Start each session at the end of its own history (its newest message), and
  // drop the previous conversation so opening a new one shows the loader rather
  // than the old messages. A refresh of the *same* session leaves the messages in
  // place, so the loader never flashes over a conversation already on screen.
  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
    setMessages([]);
    pin.current = true;
    atBottom.current = true;
  }, [sessionId]);

  const visible = useMemo(
    () => messages.filter((m) => showSidechain || !m.isSidechain),
    [messages, showSidechain],
  );

  // The newest `visibleCount` messages: the window grows upwards, into the past.
  const shown = useMemo(() => visible.slice(Math.max(0, visible.length - visibleCount)), [visible, visibleCount]);

  // The pane that scrolls is the one around this view, not the view itself.
  const scroller = () => rootRef.current?.closest('.main__content') || null;

  useLayoutEffect(() => {
    const el = scroller();
    if (!el) return;
    if (grow.current != null) {
      // Earlier messages were added above: stay on the line that was being read.
      el.scrollTop += el.scrollHeight - grow.current;
      grow.current = null;
      return;
    }
    // Just opened, or already reading the end when new messages arrived: show the newest line.
    if (pin.current || atBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  // A conversation keeps growing for a moment after it opens (images load, code is laid out).
  // Until the reader touches it, the newest line stays in view.
  const ready = messages.length > 0;
  useEffect(() => {
    const el = scroller();
    const list = rootRef.current;
    if (!el || !list) return undefined;
    const onScroll = () => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    const release = () => {
      pin.current = false;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', release, { passive: true });
    el.addEventListener('touchmove', release, { passive: true });
    el.addEventListener('pointerdown', release);
    el.addEventListener('keydown', release);
    const watch = new ResizeObserver(() => {
      if (pin.current) el.scrollTop = el.scrollHeight;
    });
    // The list itself can be held at the pane's height (a flex child): its messages are what grows.
    watch.observe(list);
    const inner = list.querySelector('.timeline__messages');
    if (inner) watch.observe(inner);
    const timer = setTimeout(release, 5000);
    return () => {
      clearTimeout(timer);
      watch.disconnect();
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', release);
      el.removeEventListener('touchmove', release);
      el.removeEventListener('pointerdown', release);
      el.removeEventListener('keydown', release);
    };
  }, [sessionId, ready]);

  const showEarlier = () => {
    grow.current = scroller()?.scrollHeight ?? null;
    setVisibleCount((n) => n + VISIBLE_STEP);
  };

  // Collect every image in the session so the lightbox can page through them.
  const sessionImages = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const m of visible) {
      for (const hash of m.images) {
        if (seen.has(hash)) continue;
        seen.add(hash);
        out.push({
          hash,
          sessionId,
          sessionTitle: session?.title,
          project: session?.project,
          ts: m.ts,
          agentId: m.agentId,
          messageUuid: m.uuid,
        });
      }
    }
    return out;
  }, [visible, session, sessionId]);

  if (!sessionId) {
    return (
      <div className="empty">
        <span className="empty__icon">
          <Icon name="forum" />
        </span>
        <h3>Pick a session</h3>
        <p>Select a conversation on the left to read its timeline and see the images that were attached to it.</p>
      </div>
    );
  }

  // Only take over the pane with a loader when there is nothing shown yet -- a
  // background refresh of the open conversation swaps its messages in silently.
  if (loading && messages.length === 0) {
    return (
      <div className="gallery__loading">
        <div className="spinner" />
        <div>
          <div>Building timeline…</div>
          <div className="gallery__loading-hint">
            Large sessions are streamed from disk the first time you open them, then cached.
          </div>
        </div>
      </div>
    );
  }

  if (error && messages.length === 0) {
    return <div className="notice notice--error">Could not load this session: {error}</div>;
  }

  const subagentCount = session?.subagents?.length || 0;

  return (
    <div className="timeline" ref={rootRef}>
      <div className="timeline__head">
        <div className="timeline__bar">
          <div className="timeline__title">
            <h2>{sessionTitle(session)}</h2>
            <p className="timeline__sub">
              {absoluteTime(session?.startedAt)} → {relativeTime(session?.updatedAt)}
              {' · '}
              {session?.userTurns ?? 0} you · {session?.assistantTurns ?? 0} replies
              {buildMs != null && <span className="timeline__built"> · built in {buildMs}ms</span>}
            </p>
          </div>

          <div className="timeline__actions">
            {/* Open another live instance of this same conversation as its own
                tab. Each one inherits the whole history and runs independently,
                so the same topic can be worked from several angles at once --
                click it again for a third, a fourth. The chat box below is the
                same fork but carrying a first message. */}
            <button
              className="btn btn--compact"
              onClick={() => onContinue?.(sessionId)}
              disabled={continuing || (session && !session.cwd)}
              title={
                session && !session.cwd
                  ? 'This transcript records no project folder, so it cannot be opened live'
                  : 'Open another instance of this conversation as a new tab'
              }
            >
              <Icon name="add" size={14} />
              {continuing ? 'Opening…' : 'New instance'}
            </button>

            <button
              className="timeline__toggle"
              onClick={() => setDetailsOpen((o) => !o)}
              aria-expanded={detailsOpen}
              title={detailsOpen ? 'Hide details' : 'Show details'}
            >
              <Icon name={detailsOpen ? 'expandLess' : 'expandMore'} size={16} />
              {detailsOpen ? 'Less' : 'Details'}
            </button>
          </div>
        </div>

        {session?.instances?.length > 1 && (
          <div className="timeline__instances">
            <span className="timeline__instances-label" title="This conversation and the branches forked from it">
              <Icon name="callSplit" size={12} />
              Instances
            </span>
            {session.instances.map((inst) => (
              <button
                key={inst.id}
                className={`instchip${inst.id === sessionId ? ' is-active' : ''}`}
                onClick={() => inst.id !== sessionId && onOpenInstance?.(inst.id)}
                disabled={inst.id === sessionId}
                title={`${inst.isRoot ? 'Origin conversation' : 'Forked branch'} · ${inst.userTurns ?? 0} you · ${
                  inst.assistantTurns ?? 0
                } replies`}
              >
                <span className="instchip__glyph" aria-hidden="true">
                  {inst.isRoot ? '●' : '⑂'}
                </span>
                <span className="instchip__name">{inst.title ? inst.title.slice(0, 28) : inst.id.slice(0, 6)}</span>
              </button>
            ))}
          </div>
        )}

        {detailsOpen && (
          <div className="timeline__details">
            <div className="timeline__facts">
              <Fact
                label="Provider"
                value={sessionProviders(session)
                  .map((p) => `${providerMeta(p).glyph} ${providerLabel(p)}`)
                  .join('  ')}
              />
              <Fact label="Project" value={shortenPath(session?.cwd, 40) || session?.project} />
              <Fact label="Branch" value={session?.gitBranch} />
              <Fact label="In view" value={`${visible.length} of ${messages.length}`} />
              <Fact label="Tools" value={session?.toolUses} />
              <Fact label="Images" value={session?.imageCount} />
              <Fact label="Subagents" value={subagentCount || undefined} />
              <Fact label="Size" value={humanBytes(session?.size)} />
              <Fact label="Model" value={(session?.models || []).map(modelLabel).join(', ')} />
            </div>

            <div className="timeline__controls">
              <label className="gallery__check">
                <input type="checkbox" checked={showSidechain} onChange={(e) => setShowSidechain(e.target.checked)} />
                Show subagents
              </label>
              <label className="gallery__check">
                <input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} />
                Show tool calls
              </label>
              <label className="gallery__check">
                <input type="checkbox" checked={showThinking} onChange={(e) => setShowThinking(e.target.checked)} />
                Show thinking
              </label>
            </div>
          </div>
        )}
      </div>

      <div className="timeline__messages">
        {visible.length === 0 && (
          <div className="empty">
            <span className="empty__icon">
              <Icon name="filterList" />
            </span>
            <h3>Nothing to show</h3>
            <p>The current toggles hid every message in this session.</p>
          </div>
        )}

        {visible.length > shown.length && (
          <div className="timeline__more">
            <button className="btn" onClick={showEarlier}>
              Show {Math.min(VISIBLE_STEP, visible.length - shown.length)} earlier
            </button>
            <span className="timeline__more-count">
              showing the newest {shown.length} of {visible.length}
            </span>
          </div>
        )}

        {shown.map((m, i) => (
          <Message
            key={m.uuid || i}
            message={m}
            sessionImages={sessionImages}
            onOpenImage={onOpenImage}
            showThinking={showThinking}
            showTools={showTools}
          />
        ))}

      </div>
    </div>
  );
}

function Fact({ label, value }) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  return (
    <div className="fact">
      <span className="fact__label">{label}</span>
      <span className="fact__value">{value}</span>
    </div>
  );
}

/**
 * One message. Exported because the live run view renders through exactly this
 * component: a streamed reply and a reply read back off disk must be the same
 * thing on screen, down to the markup.
 *
 * `sessionImages`/`onOpenImage` are optional so the live view -- which has its
 * own images and nothing to page through -- can use it unchanged.
 */
/** The heading over a crew member's work: which member, and the job the lead gave it. */
function ViaHead({ via }) {
  return (
    <div className="via">
      <span className="via__glyph" aria-hidden="true">{via.glyph}</span>
      <strong>{via.label}</strong>
      {via.role && <span className="via__role">{via.role}</span>}
      {via.task && <span className="via__task" title={via.task}>{via.task}</span>}
      <span className="via__by">sent by the lead</span>
    </div>
  );
}

export function Message({ message, sessionImages, onOpenImage, showThinking, showTools, via = null, viaStart = false }) {
  const isUser = message.role === 'user';

  // A scanned session stores images content-addressed on disk and gives us a
  // hash; a live run only ever had the bytes on the wire, so it hands us a data
  // URL. Both render the same way, and a tool that returned an image keeps it
  // whichever kind of record it arrived in.
  const images = message.images.length > 0 && (
    <div className="msg__images">
      {message.images.map((entry, i) => {
        const hash = typeof entry === 'string' ? entry : entry?.hash;
        const src = typeof entry === 'string' ? imageUrl(entry) : entry?.dataUrl || imageUrl(hash);
        const idx = hash ? (sessionImages || []).findIndex((s) => s.hash === hash) : -1;
        return (
          <button
            key={hash || `live-${i}`}
            className="msg__image"
            onClick={() => idx >= 0 && onOpenImage?.(sessionImages, idx)}
            title={idx >= 0 ? 'Open image' : 'Attached to this turn'}
          >
            <img src={src} alt="attached" loading="lazy" decoding="async" />
          </button>
        );
      })}
    </div>
  );

  // Not a message: a turn boundary, a tool handing back a result, or a stray log
  // line. Rendered as a slim note rather than a bubble, so it reads as an
  // annotation on the conversation instead of something a person said.
  if (message.role === 'meta') {
    return (
      <div className={`turnnote${via ? ' turnnote--via' : ''}`}>
        {message.parts.map((part, i) => (
          <Part key={i} part={part} showThinking={showThinking} showTools={showTools} plain />
        ))}
        {images}
      </div>
    );
  }

  if (!isUser && !images && message.parts.length > 0 && message.parts.every((p) => p.kind === 'tool_use' || p.kind === 'thinking')) {
    const shown = message.parts.filter((p) => (p.kind === 'tool_use' ? showTools : showThinking));
    if (shown.length === 0) return null;
    return (
      <div className={`steps${message.isSidechain || via ? ' steps--side' : ''}${via ? ' steps--via' : ''}`}>
        {via && viaStart && <ViaHead via={via} />}
        {message.parts.map((part, i) => (
          <Part key={i} part={part} showThinking={showThinking} showTools={showTools} streaming={Boolean(message.streaming)} />
        ))}
      </div>
    );
  }

  return (
    <article
      className={`msg msg--${isUser ? 'user' : 'assistant'}${message.isSidechain ? ' msg--side' : ''}${
        message.streaming ? ' msg--streaming' : ''
      }`}
    >
      <div className="msg__gutter">
        <span className="msg__avatar" aria-hidden="true">
          <Icon name={isUser ? 'person' : 'smartToy'} size={15} />
        </span>
        <span className="msg__line" />
      </div>

      <div className="msg__body">
        <header className="msg__head">
          <span className="msg__role">{isUser ? 'You' : providerLabel(message.provider) || 'Assistant'}</span>
          {via ? (
            <span className="badge badge--agent" title={via.task || undefined}>
              {via.label}, sent by the lead
            </span>
          ) : (
            message.isSidechain && <span className="badge badge--agent">subagent {message.agentId?.slice(0, 6)}</span>
          )}
          {message.provider && (
            <span className="ptag" title={`Served by ${providerMeta(message.provider).label}`}>
              <span className="ptag__glyph" aria-hidden="true">
                {providerMeta(message.provider).glyph}
              </span>
            </span>
          )}
          {message.model && <span className="badge">{modelLabel(message.model)}</span>}
          {message.streaming && <span className="msg__live">live</span>}
          <span className="msg__time" title={absoluteTime(message.ts)}>
            {clockTime(message.ts)}
          </span>
        </header>

        {message.parts.map((part, i) => (
          <Part
            key={i}
            part={part}
            showThinking={showThinking}
            showTools={showTools}
            streaming={Boolean(message.streaming)}
            plain={isUser}
          />
        ))}

        {images}
      </div>
    </article>
  );
}

export function Part({ part, showThinking, showTools, streaming = false, plain = false }) {
  if (part.kind === 'text') {
    // What a person typed is shown as typed. What an agent wrote is Markdown and is set as a
    // document (headings, lists, tables, code); while it is being written, new words fade in.
    if (plain) {
      return (
        <div className="part part--text">
          <div className="part__body">{part.text}</div>
        </div>
      );
    }
    return (
      <div className="part part--text">
        <Prose text={part.text} streaming={streaming} />
      </div>
    );
  }

  // The work between replies is drawn as steps (components/Steps.jsx).
  if (part.kind === 'thinking') {
    if (!showThinking) return null;
    return <ThinkingStep part={part} />;
  }

  if (part.kind === 'tool_use') {
    if (!showTools) return null;
    return <ToolStep part={part} />;
  }

  if (part.kind === 'tool_result') {
    if (!showTools) return null;
    if (!part.text) return null;
    return <ResultStep part={part} />;
  }

  // The end of a turn, live only: the scanner path has no equivalent because a
  // re-read transcript has no durations to report.
  if (part.kind === 'turn_end') {
    const facts = [
      formatDuration(part.durationMs),
      part.costUsd != null ? `$${part.costUsd.toFixed(4)}` : null,
      part.numTurns != null ? `${part.numTurns} turn${part.numTurns === 1 ? '' : 's'}` : null,
    ].filter(Boolean);
    if (facts.length === 0) return null;
    return (
      <div className="turnnote__rule">
        <span className="turnnote__line" />
        <span className="turnnote__text">{facts.join(' · ')}</span>
        <span className="turnnote__line" />
      </div>
    );
  }

  // The Audit's line at the end of a turn.
  if (part.kind === 'audit') return <AuditNote part={part} />;

  // Startup notices and stderr from the agent process.
  if (part.kind === 'log') {
    return (
      <div className={`turnnote__log${part.stream === 'error' ? ' is-error' : ''}`}>
        <span className="turnnote__stream">{part.stream}</span>
        <pre className="turnnote__pre">{part.text}</pre>
      </div>
    );
  }

  return null;
}
