import React, { useEffect, useState } from 'react';
import Icon from './Icon';
import { formatTokens } from '../lib/runFormat';
import { basename } from '../lib/format';

/** Must match the `.toast.is-leaving` animation duration in styles.css. */
const LEAVE_MS = 320;
/** Total time a finished notice stays on screen, leave animation included. */
const DONE_LINGER_MS = 5200;

/**
 * The compaction notice.
 *
 * Compaction is the one long operation the agent performs with no visible
 * output: the context is rewritten and the stream simply goes quiet for a while.
 * Without something on screen it reads as a hang, so this shows a live notice
 * for the whole of it and a short confirmation afterwards.
 *
 * The two phases come from two different signals, and the order matters: the
 * `PreCompact` hook fires *before* compaction starts (so it raises the notice)
 * and `system/compact_boundary` arrives once the summary is already built, with
 * the token counts (so it replaces it). No toast library -- this is the only
 * toast in the app, and it follows the splash's two-phase leave so a dismissal
 * animates instead of blinking out.
 */
export default function Toast({ toast, onDismiss }) {
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    // A new notice restarts the animation rather than inheriting the old state.
    setLeaving(false);
    if (toast?.phase !== 'done') return undefined;

    const t1 = setTimeout(() => setLeaving(true), DONE_LINGER_MS - LEAVE_MS);
    const t2 = setTimeout(() => onDismiss(), DONE_LINGER_MS);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [toast, onDismiss]);

  if (!toast) return null;

  const done = toast.phase === 'done';
  const saved =
    toast.preTokens != null && toast.postTokens != null
      ? `${formatTokens(toast.preTokens)} → ${formatTokens(toast.postTokens)} tokens`
      : null;

  return (
    <div
      className={`toast${done ? ' toast--done' : ''}${leaving ? ' is-leaving' : ''}`}
      role="status"
      aria-live="polite"
    >
      <span className={`toast__icon${done ? '' : ' is-spinning'}`}>
        <Icon name="memory" size={17} />
      </span>

      <div className="toast__body">
        <span className="toast__label">
          {done ? 'Context compacted' : 'Compacting context'}
          <span className="toast__dot" aria-hidden="true" />
        </span>
        <span className="toast__detail">
          {done
            ? [toast.trigger && `${toast.trigger} compaction`, saved].filter(Boolean).join(' · ')
            : `${basename(toast.cwd) || 'this conversation'} is summarising its history — it will keep going from where it left off.`}
        </span>
      </div>

      <button className="toast__close" onClick={onDismiss} aria-label="Dismiss">
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
