import React, { useState } from 'react';
import Icon from './Icon';
import { hintFor, stringify } from '../lib/parts';

/**
 * An approval request from a run.
 *
 * While the agent is blocked here the process is genuinely stopped mid-turn --
 * nothing else about that run will move until this is answered. It is shown in
 * the conversation rather than as a modal so that several runs can each be
 * waiting without fighting over one dialog, and so the transcript stays readable
 * after the fact.
 *
 * `allow` sends the tool input back verbatim as `updatedInput`. That is not
 * decoration: older builds refuse an allow that does not echo the input, and the
 * host has no other way to express "unchanged".
 */
export default function PermissionPrompt({ permission, onAnswer, busy }) {
  const [reason, setReason] = useState('');
  const [showReason, setShowReason] = useState(false);

  if (!permission) return null;

  const answer = (behavior) => {
    onAnswer(behavior, permission.input, behavior === 'deny' ? reason : undefined);
    setReason('');
    setShowReason(false);
  };

  return (
    <div className="perm">
      <header className="perm__head">
        <span className="perm__icon" aria-hidden="true">
          <Icon name="warning" size={16} />
        </span>
        <span className="perm__title">
          Wants to run <strong className="perm__tool">{permission.toolName}</strong>
        </span>
      </header>

      <div className="perm__target">{permission.blockedPath || hintFor(permission.input) || '—'}</div>

      <details className="part part--tool perm__detail">
        <summary>Arguments</summary>
        <pre className="part__body part__body--code">{stringify(permission.input)}</pre>
      </details>

      {showReason && (
        <input
          className="perm__reason"
          value={reason}
          autoFocus
          placeholder="Why not? (sent to the agent)"
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') answer('deny');
          }}
        />
      )}

      <div className="perm__actions">
        <button className="btn" disabled={busy} onClick={() => answer('allow')}>
          <Icon name="check" size={14} />
          Allow
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={() => (showReason ? answer('deny') : setShowReason(true))}
        >
          <Icon name="block" size={14} />
          {showReason ? 'Send denial' : 'Deny'}
        </button>
      </div>
    </div>
  );
}
