import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import Icon from './Icon';
import { basename } from '../lib/format';
import { PERMISSION_MODES, permissionModeDetail } from '../lib/runFormat';
import { readPermissionMode, writePermissionMode } from '../lib/permissionMode';
import { useAttachments } from '../lib/attachments';
import AttachChips from './AttachChips';
import { CREW_CHOICES, MODEL_CHOICES, crewParam, readCrewChoice, readModelChoice, writeCrewChoice, writeModelChoice } from '../lib/crewPref';

/**
 * The chat box under a *scanned* conversation.
 *
 * A transcript on disk has no process behind it, so "keep chatting" cannot write
 * back into it. This forks the session into a live run that inherits the whole
 * conversation, then sends this first turn into that run -- one gesture that
 * turns reading into working, on a branch of its own. It is deliberately the
 * same markup as the live Composer, so the two read as one control in two places.
 *
 * @param {object} props
 * @param {string} props.sessionId          the transcript being continued
 * @param {object|null} props.session       its summary, when known (for the label)
 * @param {boolean} props.sending           a fork is in flight
 * @param {(id:string, opts:object)=>Promise} props.onContinue
 */
export default function ContinueComposer({ sessionId, session, sending, onContinue }) {
  const [text, setText] = useState('');
  const [permissionMode, setPermissionMode] = useState(readPermissionMode);
  const [error, setError] = useState(null);
  const areaRef = useRef(null);
  const att = useAttachments();
  const [crew, setCrew] = useState(readCrewChoice);
  // A conversation that was continued before has several copies, and the list on the left always
  // shows the original. Continuing should pick up where the work last was: the newest copy, unless
  // the copy being read was picked on purpose (a fork, chosen in the Instances row).
  const [tree, setTree] = useState(null);
  useEffect(() => {
    setTree(null);
    if (!sessionId) return undefined;
    let stop = false;
    api.session(sessionId).then((d) => !stop && setTree(d)).catch(() => {});
    return () => {
      stop = true;
    };
  }, [sessionId]);
  const copies = tree?.instances || [];
  const newest = copies.length > 1 ? copies.reduce((a, b) => (String(b.updatedAt) > String(a.updatedAt) ? b : a)) : null;
  const target = tree?.isFork || !newest ? sessionId : newest.id;
  const targetCopy = copies.find((c) => c.id === target) || null;
  const big = (targetCopy?.size || tree?.size || 0) > 50e6;

  // Crew mode where the conversation actually runs (VS Code, the CLI): a hook that makes its main
  // agent hand searching, edits and commands to helpers. Takes effect from its next message.
  const [vsCrew, setVsCrew] = useState(null);
  const [vsAll, setVsAll] = useState(false);
  useEffect(() => {
    setVsCrew(null);
    if (!sessionId) return undefined;
    let stop = false;
    api.crewMode(sessionId).then((d) => {
      if (stop) return;
      setVsCrew(Boolean(d.on));
      setVsAll(Boolean(d.all));
    }).catch(() => {});
    return () => {
      stop = true;
    };
  }, [sessionId]);
  const toggleVsCrew = async () => {
    setError(null);
    try {
      const d = await api.setCrewMode(sessionId, !vsCrew);
      setVsCrew(Boolean(d.on));
      setVsAll(Boolean(d.all));
    } catch (err) {
      setError(err.message);
    }
  };
  const toggleVsAll = async () => {
    setError(null);
    try {
      const d = await api.setCrewModeAll(!vsAll);
      setVsAll(Boolean(d.all));
      const own = await api.crewMode(sessionId);
      setVsCrew(Boolean(own.on));
    } catch (err) {
      setError(err.message);
    }
  };
  const [model, setModel] = useState(readModelChoice);
  // A conversation that ran on DeepSeek carries on on DeepSeek, unless another model is picked here.
  const ranOnDeepSeek = session?.provider === 'deepseek' || Object.keys(session?.modelCounts || {}).some((m) => /deepseek/i.test(m));
  useEffect(() => {
    if (ranOnDeepSeek) setModel('ollama:deepseek-v4.1-flash:cloud');
    else setModel(readModelChoice());
  }, [sessionId, ranOnDeepSeek]);

  const choose = useCallback((mode) => {
    setPermissionMode(mode);
    writePermissionMode(mode);
  }, []);

  // Grow the box with its content, up to the CSS max-height.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // Switching to another transcript should not carry the draft or a stale error.
  useEffect(() => {
    setError(null);
    setText('');
  }, [sessionId]);

  // Whether the transcript records a project folder is known only when the
  // summary is to hand; when it is not, let the send through and rely on the
  // server, which returns a clear error for a session it cannot resume.
  const resumable = session ? Boolean(session.cwd) : true;
  const canSend = Boolean(text.trim() || att.count) && !sending && resumable && !att.working;

  const submit = useCallback(async () => {
    if (!canSend) return;
    const value = att.textWith(text.trim());
    const images = att.payloadImages();
    setText('');
    att.clear();
    setError(null);
    try {
      await onContinue(target, { text: value, images, permissionMode, crew: crewParam(crew), model: model || undefined });
    } catch (err) {
      setError(err.message);
      // Give the draft back rather than losing it to a failed fork.
      setText((prev) => prev || value);
    }
  }, [canSend, text, att, target, permissionMode, crew, model, onContinue]);

  const onKeyDown = useCallback(
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        submit();
      }
    },
    [submit],
  );

  const label = basename(session?.cwd) || session?.project || 'this conversation';

  return (
    <div className="composer" onDragOver={(e) => e.preventDefault()} onDrop={att.onDrop}>
      {(error || att.error) && (
        <div className="composer__error">
          <Icon name="warning" size={14} />
          {error || att.error}
        </div>
      )}

      <AttachChips att={att} />

      {target !== sessionId && targetCopy && (
        <div className="composer__note">
          Continues the newest copy of this conversation, last worked on {new Date(targetCopy.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. To continue another copy, pick it in the Instances row above.
        </div>
      )}
      {big && (
        <div className="composer__note composer__note--warn">
          This conversation is very long ({Math.round((targetCopy?.size || tree?.size || 0) / 1e6)} MB on disk). Every step re-reads its history, which uses a lot of your plan&apos;s limit. For a new job, a fresh chat (New task) is much cheaper.
        </div>
      )}

      <div className="composer__row">
        <textarea
          ref={areaRef}
          className="composer__input"
          value={text}
          rows={1}
          placeholder={
            resumable
              ? 'Continue this conversation on a new branch…   ⏎ to fork & send, ⇧⏎ for a new line'
              : 'This transcript records no project folder, so it cannot be continued'
          }
          disabled={!resumable}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={att.onPaste}
        />
      </div>

      <div className="composer__bar">
        <span className="composer__target" title={session?.cwd || undefined}>
          <Icon name="callSplit" size={13} />
          fork of {label}
        </span>

        <button
          type="button"
          className={`composer__crew${vsCrew ? ' is-on' : ''}`}
          onClick={toggleVsCrew}
          disabled={vsCrew === null}
          title={
            vsCrew
              ? 'Crew mode is on where this conversation runs (VS Code, the CLI): its main agent sends searching, edits and commands to helpers. Click to turn it off.'
              : 'Turn on crew mode where this conversation runs, for example in VS Code: from its next message the main agent sends searching, edits and commands to helpers (Haiku coders and scout, an Opus planner and reviewer). No restart needed.'
          }
          aria-pressed={Boolean(vsCrew)}
        >
          <Icon name="smartToy" size={13} />
          {vsCrew ? 'Crew in VS Code: on' : 'Crew in VS Code'}
        </button>

        <button
          type="button"
          className={`composer__crew${vsAll ? ' is-on' : ''}`}
          onClick={toggleVsAll}
          title={
            vsAll
              ? 'Crew mode is on for every Claude Code conversation on this computer (VS Code, the CLI, DeepSeek through Ollama), except those switched off one by one. Click to turn it off.'
              : 'Turn on crew mode for every Claude Code conversation on this computer: VS Code, the terminal, DeepSeek through Ollama. Each one can still be switched off with the button beside this. It applies to sessions already open, from their next message.'
          }
          aria-pressed={vsAll}
        >
          {vsAll ? 'Every conversation: on' : 'Every conversation'}
        </button>

        <button
          type="button"
          className={`composer__crew${permissionMode === 'auto' ? ' is-on' : ''}`}
          onClick={() => choose(permissionMode === 'auto' ? 'default' : 'auto')}
          title={
            permissionMode === 'auto'
              ? 'Auto mode is on: the agent works without stopping to ask, and a safety check approves or refuses each risky step for you. Click to go back to asking every time.'
              : 'Turn on Auto mode: the agent works without stopping to ask, and a safety check approves or refuses each risky step for you.'
          }
          aria-pressed={permissionMode === 'auto'}
        >
          <Icon name="playArrow" size={13} />
          Auto
        </button>

        <label className="composer__picker" title={CREW_CHOICES.find((c) => c.value === crew)?.detail}>
          <Icon name="smartToy" size={13} />
          <select
            className="composer__select composer__select--mode"
            value={crew}
            onChange={(e) => {
              writeCrewChoice(e.target.value);
              setCrew(e.target.value);
            }}
            aria-label="Crew"
          >
            {CREW_CHOICES.map((c) => (
              <option key={c.value} value={c.value} title={c.detail}>
                {c.label}
              </option>
            ))}
          </select>
        </label>

        <label className="composer__picker" title="The model of this conversation's own agent: the lead of the crew, the head of the plan. The crew's members keep the models their roles name.">
          <Icon name="memory" size={13} />
          <select
            className="composer__select composer__select--mode"
            value={model}
            onChange={(e) => {
              writeModelChoice(e.target.value);
              setModel(e.target.value);
            }}
            aria-label="Model"
          >
            {MODEL_CHOICES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>


        <label className="composer__picker" title={permissionModeDetail(permissionMode) || undefined}>
          <Icon name="verifiedUser" size={13} />
          <select
            className="composer__select composer__select--mode"
            value={permissionMode}
            onChange={(e) => choose(e.target.value)}
            aria-label="Permission mode for the branch"
          >
            {PERMISSION_MODES.map((mode) => (
              <option key={mode.value} value={mode.value} title={mode.detail}>
                {mode.label}
              </option>
            ))}
          </select>
        </label>

        <div className="composer__spacer" />

        <button
          className="btn btn--primary btn--compact"
          onClick={submit}
          disabled={!canSend}
          title={resumable ? 'Fork this conversation and send' : 'This transcript cannot be continued'}
        >
          <Icon name="callSplit" size={14} />
          {sending ? 'Forking…' : 'Fork & send'}
        </button>
      </div>
    </div>
  );
}
