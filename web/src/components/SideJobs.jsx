import React, { useEffect, useState } from 'react';
import Icon from './Icon';
import RunView from './RunView';
import Composer from './Composer';
import AttachChips from './AttachChips';
import { useAttachments } from '../lib/attachments';
import { describeCall, liveCalls } from '../lib/activity';

/**
 * Side jobs: mini conversations inside a conversation.
 *
 * A conversation is one agent process, and while it works on a turn it takes nothing new. A side
 * job is a second process started from inside that conversation: same folder, same crew, at the
 * same time. It is shown beside the conversation it belongs to, and what it reports when it
 * finishes is handed to that conversation's agent with the user's next message there.
 */

const CONTEXT_PREF = 'tentacode.side.context';

export const jobTitle = (r) => r.meta?.job || String(r.title || '').replace(/^Side job:\s*/, '') || 'side job';

/** How a side job stands, in a word or two, with what it is doing right now when it is working. */
export function sideState(r, activity) {
  if (r.pendingPermission) return { tone: 'attention', text: 'needs your approval' };
  if (r.status === 'error') return { tone: 'failed', text: 'ended with an error' };
  if (r.status === 'stopped') return { tone: 'stopped', text: 'stopped' };
  if (r.status === 'busy' || r.status === 'starting' || r.compacting) {
    const calls = activity ? liveCalls(activity) : [];
    const now = calls.length ? describeCall(calls[calls.length - 1]) : '';
    return { tone: 'running', text: now || (r.status === 'starting' ? 'starting' : 'working') };
  }
  return { tone: 'done', text: r.turns > 0 ? 'done' : 'ready' };
}

/** The row above the message box: every side job of this conversation, and the way to start one. */
export function SideStrip({ run, sides, open, onOpen, activityOf }) {
  const waiting = run.sideReportsWaiting || 0;
  return (
    <div className="sidestrip">
      <span className="sidestrip__label" title="Other agents working in this folder at the same time as this conversation">
        <Icon name="callSplit" size={13} />
        Side jobs{sides.length ? ` ${sides.length}` : ''}
      </span>
      {sides.map((r) => {
        const st = sideState(r, activityOf(r.id));
        return (
          <button key={r.id} className={`sidechip${open === r.id ? ' is-on' : ''}`} onClick={() => onOpen(open === r.id ? null : r.id)} title={`${jobTitle(r)}\n${st.text}`}>
            <span className={`code-dot is-${st.tone}`} aria-hidden="true" />
            <span className="sidechip__title">{jobTitle(r)}</span>
            <span className="sidechip__state">{st.text}</span>
          </button>
        );
      })}
      <button
        className={`sidechip sidechip--new${open === 'new' ? ' is-on' : ''}`}
        onClick={() => onOpen(open === 'new' ? null : 'new')}
        title="Start another job that works at the same time as this conversation, even while it is busy"
      >
        <Icon name="add" size={13} />
        Side job
      </button>
      {waiting > 0 && (
        <span className="sidestrip__note" title="What the finished side jobs reported is given to this conversation's agent together with your next message here.">
          {waiting} report{waiting === 1 ? '' : 's'} will go with your next message
        </span>
      )}
    </div>
  );
}

/** The form that starts a side job. */
export function NewSide({ run, onStart, onClose }) {
  const [text, setText] = useState('');
  const [context, setContext] = useState(() => (localStorage.getItem(CONTEXT_PREF) === 'full' ? 'full' : 'brief'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const att = useAttachments();
  // The whole conversation can only be handed over once there is one on disk.
  const canFull = Boolean(run.sessionId) && run.turns > 0;
  const chosen = canFull ? context : 'brief';
  const choose = (value) => {
    setContext(value);
    localStorage.setItem(CONTEXT_PREF, value);
  };
  const canStart = (text.trim() || att.count > 0) && !busy && !att.working;

  const start = async () => {
    if (!canStart) return;
    setBusy(true);
    setError(null);
    try {
      await onStart({ text: att.textWith(text.trim()), images: att.payloadImages(), context: chosen });
      att.clear();
      setText('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sidepanel">
      <header className="sidepanel__head">
        <div className="sidepanel__title">
          <h3>New side job</h3>
          <p>Another agent in this folder, working at the same time as this conversation.</p>
        </div>
        <button className="sidepanel__close" onClick={onClose} aria-label="Close" title="Close">
          <Icon name="close" size={15} />
        </button>
      </header>
      <div className="sidepanel__form" onDragOver={(e) => e.preventDefault()} onDrop={att.onDrop}>
        {(error || att.error) && <div className="notice notice--error">{error || att.error}</div>}
        <AttachChips att={att} />
        <textarea
          autoFocus
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={att.onPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) start();
          }}
          placeholder="What should it do? Name the files or the part of the project it works on, so it stays out of the main conversation's way."
        />
        <div className="sidepanel__choice" role="radiogroup" aria-label="What it knows when it starts">
          <label className={`sidepanel__opt${chosen === 'brief' ? ' is-on' : ''}`}>
            <input type="radio" name="side-context" checked={chosen === 'brief'} onChange={() => choose('brief')} />
            <span>
              <strong>Brief</strong>
              Starts in seconds. It is told this conversation&apos;s title, your latest request and the latest reply.
            </span>
          </label>
          <label className={`sidepanel__opt${chosen === 'full' ? ' is-on' : ''}${canFull ? '' : ' is-off'}`}>
            <input type="radio" name="side-context" checked={chosen === 'full'} disabled={!canFull} onChange={() => choose('full')} />
            <span>
              <strong>Whole conversation</strong>
              {canFull
                ? 'It knows everything said here. Slower to start, and it uses more of your allowance the longer this conversation is.'
                : 'Available once this conversation has had its first reply.'}
            </span>
          </label>
        </div>
        <div className="sidepanel__foot">
          <span className="sidepanel__hint">Two agents in one folder can collide. Give it files the main conversation is not changing.</span>
          <button className="btn btn--primary btn--compact" disabled={!canStart} onClick={start} title="Start (Ctrl+Enter)">
            <Icon name="playArrow" size={14} />
            {busy ? 'Starting…' : 'Start'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** One side job, shown beside its conversation: its messages, its approvals, its own message box. */
export function SidePanel({ child, parent, messages, partialMessage, activity, activityVersion, onAnswer, answering, sending, onSend, onStop, onOpenTranscript, onSeed, onClose }) {
  useEffect(() => {
    onSeed(child.id);
  }, [child.id, onSeed]);
  const st = sideState(child, activity);
  const finished = child.status === 'idle' && child.turns > 0;
  return (
    <div className="sidepanel">
      <header className="sidepanel__head">
        <div className="sidepanel__title">
          <h3 title={jobTitle(child)}>{jobTitle(child)}</h3>
          <p>
            <span className={`code-dot is-${st.tone}`} aria-hidden="true" /> {st.text}
            {child.meta?.context === 'full' ? ' · knows the whole conversation' : ' · started from a brief'}
            {child.meta?.roster ? ` · crew of ${child.meta.roster.length}` : ''}
            {child.costUsd ? ` · $${child.costUsd.toFixed(3)}` : ''}
          </p>
        </div>
        <button className="sidepanel__close" onClick={onClose} aria-label="Close" title="Close (the side job keeps working)">
          <Icon name="close" size={15} />
        </button>
      </header>
      <div className="main__content code-embed sidepanel__chat">
        <RunView
          key={child.id}
          compact
          run={child}
          messages={messages}
          partialMessage={partialMessage}
          onAnswer={onAnswer}
          answering={answering}
          activity={activity}
          activityVersion={activityVersion}
        />
      </div>
      {finished && (
        <p className="sidepanel__report">
          {parent.sideReportsWaiting > 0
            ? 'Finished. Its report goes to the main conversation with your next message there.'
            : 'Finished. You can give it more to do below.'}
        </p>
      )}
      <Composer run={child} projects={[]} sending={sending} onStart={() => {}} onSend={onSend} onStop={onStop} onOpenTranscript={onOpenTranscript} />
    </div>
  );
}
