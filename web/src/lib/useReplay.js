import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { createActivity, foldMessage } from './activity';

/**
 * Replay a recorded session through the live activity model.
 *
 * The transcript is folded one message at a time, so a replay shows what
 * watching it live would have looked like, at a speed you choose. Seeking
 * rebuilds the model up to that point with `now = 0`, which makes every change
 * look long finished -- nothing animates for the part you skipped.
 */

export const SPEEDS = [1, 2, 4, 8, 16];
/** How long a step lingers at 1x: long enough to see the spark land. */
const STEP_MS = { call: 900, result: 260 };

const hasTools = (m) => m.parts?.some((p) => p.kind === 'tool_use' || p.kind === 'tool_result');
const hasCall = (m) => m.parts?.some((p) => p.kind === 'tool_use');

export function useReplay(sessionId) {
  const [session, setSession] = useState(null);
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(4);
  const [version, setVersion] = useState(0);
  const activity = useRef(null);

  useEffect(() => {
    activity.current = null;
    setSession(null);
    setMessages([]);
    setCursor(0);
    setPlaying(false);
    if (!sessionId) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([api.session(sessionId), api.timeline(sessionId)])
      .then(([meta, timeline]) => {
        if (cancelled) return;
        // Only messages that move something; the rest are prose. A subagent's
        // messages carry its id only on sidechain records -- the main thread's
        // must stay attributed to the main agent.
        const list = timeline.messages
          .filter(hasTools)
          .map((m) => ({ parts: m.parts, ts: m.ts, agentId: m.isSidechain ? m.agentId : null, parentToolId: m.isSidechain ? m.parentToolId || null : null }));
        setSession(meta);
        setMessages(list);
        activity.current = createActivity(meta.cwd);
        setVersion((v) => v + 1);
      })
      .catch((err) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const cursorRef = useRef(0);
  cursorRef.current = cursor;

  const step = useCallback(() => {
    const i = cursorRef.current;
    if (!activity.current || i >= messages.length) return;
    foldMessage(activity.current, messages[i], Date.now());
    cursorRef.current = i + 1;
    setCursor(i + 1);
    setVersion((v) => v + 1);
  }, [messages]);

  const seek = useCallback(
    (to) => {
      if (!session) return;
      const next = createActivity(session.cwd);
      const end = Math.max(0, Math.min(messages.length, to));
      for (let i = 0; i < end; i++) foldMessage(next, messages[i], 0);
      activity.current = next;
      cursorRef.current = end;
      setCursor(end);
      setVersion((v) => v + 1);
    },
    [session, messages],
  );

  useEffect(() => {
    if (!playing) return undefined;
    if (cursor >= messages.length) {
      setPlaying(false);
      return undefined;
    }
    const prev = messages[cursor - 1];
    const wait = cursor === 0 ? 0 : (prev && hasCall(prev) ? STEP_MS.call : STEP_MS.result) / speed;
    const t = setTimeout(step, wait);
    return () => clearTimeout(t);
  }, [playing, cursor, messages, speed, step]);

  const toggle = useCallback(() => {
    if (cursorRef.current >= messages.length) seek(0);
    setPlaying((p) => !p);
  }, [messages.length, seek]);

  const atTs = useMemo(() => messages[Math.max(0, cursor - 1)]?.ts || null, [messages, cursor]);

  return {
    session,
    total: messages.length,
    loading,
    error,
    cursor,
    playing,
    setPlaying,
    toggle,
    speed,
    setSpeed,
    step,
    seek,
    atTs,
    activity: activity.current,
    version,
  };
}
