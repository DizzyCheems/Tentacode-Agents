import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { api } from '../lib/api';
import { basename, shortenPath } from '../lib/format';
import { PERMISSION_MODES, permissionModeDetail, permissionModeLabel } from '../lib/runFormat';
import { readPermissionMode, writePermissionMode } from '../lib/permissionMode';
import { useAttachments } from '../lib/attachments';
import AttachChips from './AttachChips';
import { CREW_CHOICES, MODEL_CHOICES, crewParam, readCrewChoice, readModelChoice, writeCrewChoice, writeModelChoice } from '../lib/crewPref';

/** Remembered so a second conversation is one click, not two. */
const LAST_CWD_KEY = 'tentacode.run.cwd';

/**
 * Compose a turn, and start a conversation when there is not one yet.
 *
 * One box serves both jobs deliberately: with a run selected it sends into that
 * run, and with nothing selected it opens a new one in the chosen project. That
 * keeps "work on this" and "start working on that" the same gesture, which is
 * what makes several conversations in flight manageable.
 *
 * Images, documents, any file and whole folders can be pasted, dropped or picked
 * (lib/attachments.js): a picture goes to the model as a picture, everything else
 * as a path on this computer that the agent opens itself.
 */
/** The folder menu's entry for typing a path instead of choosing a known folder. */
const OTHER = '__other__';

export default function Composer({ run, projects, presetCwd, sending, onStart, onSend, onStop, onOpenTranscript, onSwitchCrew }) {
  const [text, setText] = useState('');
  const att = useAttachments();
  const [cwd, setCwd] = useState(() => {
    try {
      return localStorage.getItem(LAST_CWD_KEY) || '';
    } catch {
      return '';
    }
  });
  const [error, setError] = useState(null);
  const [dragging, setDragging] = useState(false);
  // "Other folder": a conversation can start anywhere on this computer, not
  // only in a folder that already has one.
  const [otherFolder, setOtherFolder] = useState(false);
  const [dirHints, setDirHints] = useState([]);
  // The mode a *new* conversation will start in. A running one has its own, and
  // that can be changed in place (the CLI takes it as a control request).
  const [permissionMode, setPermissionMode] = useState(readPermissionMode);
  const [crew, setCrew] = useState(readCrewChoice);
  const [model, setModel] = useState(readModelChoice);

  const areaRef = useRef(null);
  const fileRef = useRef(null);

  const choosePermissionMode = useCallback((mode) => {
    setPermissionMode(mode);
    writePermissionMode(mode);
  }, []);

  // A folder chosen elsewhere -- the sidebar's folder tree, or "new conversation
  // here" -- decides where the next conversation starts.
  useEffect(() => {
    if (presetCwd) setCwd(presetCwd);
  }, [presetCwd]);

  // Suggest folders while a path is being typed.
  useEffect(() => {
    if (!otherFolder) return undefined;
    const timer = setTimeout(() => {
      api
        .dirs(cwd)
        .then((d) => setDirHints(d.dirs || []))
        .catch(() => setDirHints([]));
    }, 220);
    return () => clearTimeout(timer);
  }, [cwd, otherFolder]);

  // Default the project picker to the first project known, once loaded.
  useEffect(() => {
    // Not when a folder was chosen elsewhere: both effects run in the same pass
    // on first mount, and this one would overwrite that choice.
    if (cwd || presetCwd || projects.length === 0) return;
    const first = projects.find((p) => p.cwd)?.cwd;
    if (first) setCwd(first);
  }, [cwd, presetCwd, projects]);

  useEffect(() => {
    if (!cwd) return;
    try {
      localStorage.setItem(LAST_CWD_KEY, cwd);
    } catch {
      /* storage is a convenience, not a requirement */
    }
  }, [cwd]);

  // Grow the box with its content, up to the CSS max-height.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  // Starting a conversation in another tab should not carry the draft over.
  useEffect(() => {
    setError(null);
  }, [run?.id]);

  const busy = run?.status === 'busy' || run?.compacting;
  // While the agent works a message is queued, not refused; to a stopped conversation it restarts it.
  const canSend = (text.trim() || att.count > 0) && !sending && !att.working;
  const queued = run?.queued || [];

  const changeRunMode = useCallback(
    (mode) => {
      if (!run) return;
      setError(null);
      api.setRunMode(run.id, mode).catch((err) => setError(err.message));
    },
    [run],
  );

  const submit = useCallback(async () => {
    if (!canSend) return;
    const payload = {
      text: att.textWith(text.trim()) || undefined,
      images: att.payloadImages(),
    };
    setText('');
    att.clear();
    setError(null);
    try {
      if (run) await onSend(run.id, payload.text, payload.images);
      else await onStart({ cwd, text: payload.text, images: payload.images, permissionMode, crew: crewParam(crew), model: model || undefined });
    } catch (err) {
      setError(err.message);
      // Give the draft back rather than losing it to a failed request.
      setText((prev) => prev || payload.text || '');
    }
  }, [canSend, text, att, run, onSend, onStart, cwd, permissionMode, crew, model]);

  const onKeyDown = useCallback(
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        submit();
      }
    },
    [submit],
  );

  const projectOptions = useMemo(
    () => projects.filter((p) => p.cwd).map((p) => ({ cwd: p.cwd, name: basename(p.cwd) || p.project })),
    [projects],
  );

  // The remembered folder may be one the list does not have (or spelled with
  // other slashes); a select would then silently show its first entry while the
  // conversation started somewhere else.
  const sameFolder = (a, b) => String(a || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === String(b || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const knownCwd = projectOptions.find((p) => sameFolder(p.cwd, cwd))?.cwd || null;

  const target = run ? shortenPath(run.cwd, 34) : shortenPath(cwd, 34);

  return (
    <div
      className={`composer${dragging ? ' is-dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        setDragging(false);
        att.onDrop(e);
      }}
    >
      {(error || att.error || run?.lastError) && (
        <div className="composer__error">
          <Icon name="warning" size={14} />
          {error || att.error || run.lastError}
        </div>
      )}

      <AttachChips att={att} />

      {queued.length > 0 && (
        <div className="composer__queue">
          <span className="composer__queue-label">
            Queued {queued.length} · sent in order when the agent finishes
          </span>
          {queued.map((q, i) => (
            <span className="queued" key={q.id} title={q.text || ''}>
              <span className="queued__n">{i + 1}</span>
              <span className="queued__text">{q.text || `${q.images} picture${q.images === 1 ? '' : 's'}`}</span>
              <button
                className="attach__remove"
                onClick={() => api.cancelQueued(run.id, q.id).catch((err) => setError(err.message))}
                aria-label="Take this message back"
                title="Take back"
              >
                <Icon name="close" size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="composer__row">
        <textarea
          ref={areaRef}
          className="composer__input"
          value={text}
          rows={1}
          placeholder={
            run
              ? `Message ${basename(run.cwd) || 'this run'}…   ⏎ to send, ⇧⏎ for a new line`
              : 'Describe the task, then pick a project to run it in…'
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={att.onPaste}
        />
      </div>

      <div className="composer__bar">
        <button
          className="composer__icon-btn"
          onClick={() => fileRef.current?.click()}
          title="Attach images or files. You can also paste or drop them here, folders too"
          aria-label="Attach images or files"
        >
          <Icon name="image" size={17} />
        </button>
        <input
          ref={fileRef}
          className="composer__file"
          type="file"
          multiple
          onChange={(e) => {
            att.onPick(e.target.files);
            e.target.value = '';
          }}
        />

        {run ? (
          <span className="composer__target" title={run.cwd}>
            <Icon name="folder" size={13} />
            {target}
          </span>
        ) : (
          <label className="composer__picker" title={cwd || 'Choose the folder this conversation works in'}>
            <Icon name="folder" size={13} />
            {otherFolder || (cwd && !knownCwd) ? (
              <>
                <input
                  className="composer__path"
                  value={cwd}
                  onChange={(e) => {
                    setOtherFolder(true);
                    setCwd(e.target.value);
                  }}
                  onFocus={() => setOtherFolder(true)}
                  list="composer-dirs"
                  placeholder="C:/path/to/any/folder"
                  spellCheck={false}
                  aria-label="Folder path"
                />
                <datalist id="composer-dirs">
                  {dirHints.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
                {projectOptions.length > 0 && (
                  <button
                    type="button"
                    className="composer__pathback"
                    title="Back to the folders that already have conversations"
                    onClick={() => {
                      setOtherFolder(false);
                      setCwd(projectOptions[0].cwd);
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </>
            ) : (
              <select
                className="composer__select"
                value={knownCwd || ''}
                onChange={(e) => {
                  if (e.target.value === OTHER) {
                    setOtherFolder(true);
                    return;
                  }
                  setCwd(e.target.value);
                }}
                aria-label="Project folder"
              >
                {projectOptions.length === 0 && <option value="">no projects indexed yet</option>}
                {projectOptions.map((p) => (
                  <option key={p.cwd} value={p.cwd} title={p.cwd}>
                    {p.name}
                  </option>
                ))}
                <option value={OTHER}>Other folder…</option>
              </select>
            )}
          </label>
        )}

        {run ? (
          // A running conversation changes mode in place: Auto can be turned on (or off) at any time.
          <label
            className="composer__picker"
            title={`Permissions: ${permissionModeDetail(run.permissionMode) || run.permissionMode || ''} Change it here at any time.`}
          >
            <Icon name="verifiedUser" size={13} />
            <select
              className="composer__select composer__select--mode"
              value={run.permissionMode || 'default'}
              disabled={run.status === 'stopped' || run.status === 'error'}
              onChange={(e) => changeRunMode(e.target.value)}
              aria-label="Permission mode of this conversation"
            >
              {!PERMISSION_MODES.some((mode) => mode.value === run.permissionMode) && run.permissionMode && (
                <option value={run.permissionMode}>{permissionModeLabel(run.permissionMode)}</option>
              )}
              {PERMISSION_MODES.map((mode) => (
                <option key={mode.value} value={mode.value} title={mode.detail}>
                  {mode.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label
            className="composer__picker"
            title={permissionModeDetail(permissionMode) || undefined}
          >
            <Icon name="verifiedUser" size={13} />
            <select
              className="composer__select composer__select--mode"
              value={permissionMode}
              onChange={(e) => choosePermissionMode(e.target.value)}
              aria-label="Permission mode"
            >
              {PERMISSION_MODES.map((mode) => (
                <option key={mode.value} value={mode.value} title={mode.detail}>
                  {mode.label}
                </option>
              ))}
            </select>
          </label>
        )}

        <button
          type="button"
          className={`composer__crew${(run ? run.permissionMode : permissionMode) === 'auto' ? ' is-on' : ''}`}
          onClick={() => (run ? changeRunMode : choosePermissionMode)((run ? run.permissionMode : permissionMode) === 'auto' ? 'default' : 'auto')}
          title={
            (run ? run.permissionMode : permissionMode) === 'auto'
              ? 'Auto mode is on: the agent works without stopping to ask, and a safety check approves or refuses each risky step for you. Click to go back to asking every time.'
              : 'Turn on Auto mode: the agent works without stopping to ask, and a safety check approves or refuses each risky step for you.'
          }
          aria-pressed={(run ? run.permissionMode : permissionMode) === 'auto'}
        >
          <Icon name="playArrow" size={13} />
          Auto
        </button>

        {run ? (
          <>
            {/* The crew is part of how the agent process was started, so changing it restarts the
                conversation: same history, new crew. Only between turns, never mid-work. */}
            <label
              className="composer__picker"
              title={
                run.meta?.roster
                  ? `${run.meta.crew?.label || 'Crew'}: the lead orchestrates and ${run.meta.roster.map((m) => m.label).join(', ')} do the work. Pick another crew to continue this conversation with it.`
                  : 'One agent on its own. Pick a crew to continue this conversation with a lead and its crew.'
              }
            >
              <Icon name="smartToy" size={13} />
              <select
                className="composer__select composer__select--mode"
                value={run.meta?.crew?.id || (run.meta?.roster ? 'claude' : 'none')}
                disabled={!onSwitchCrew || busy || run.status === 'starting' || !run.sessionId}
                onChange={async (e) => {
                  const next = e.target.value;
                  setError(null);
                  try {
                    await onSwitchCrew(run, next);
                  } catch (err) {
                    setError(err.message);
                  }
                }}
                aria-label="Crew of this conversation"
              >
                {CREW_CHOICES.map((c) => (
                  <option key={c.value} value={c.value} title={c.detail}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="composer__picker" title="The model of this conversation's own agent (the lead). Change it here at any time; it applies from the next message.">
              <Icon name="memory" size={13} />
              <select
                className="composer__select composer__select--mode"
                value={run.backend === 'ollama' ? run.modelChoice || '' : MODEL_CHOICES.find((m) => m.value && !m.value.startsWith('ollama:') && String(run.model || '').includes(m.value.replace(/^claude-/, '').split('-')[0]))?.value || ''}
                disabled={run.status === 'stopped' || run.status === 'error'}
                onChange={(e) => {
                  const next = e.target.value;
                  if (!next) return;
                  setError(null);
                  // Another service (Claude <-> Ollama) means another process: continue the conversation on it.
                  if ((next.startsWith('ollama:') ? 'ollama' : 'claude') !== (run.backend || 'claude')) {
                    if (onSwitchCrew) onSwitchCrew(run, run.meta?.crew?.id || (run.meta?.roster ? 'claude' : 'none'), next).catch((err) => setError(err.message));
                    return;
                  }
                  api.setRunModel(run.id, next).catch((err) => setError(err.message));
                }}
                aria-label="Model of this conversation"
              >
                <option value="">{run.model ? String(run.model).replace(/^claude-/, '') : 'model'}</option>
                {MODEL_CHOICES.filter((m) => m.value).map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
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
            {crew !== 'none' && (
              <a className="composer__keys" href="/crews" target="_blank" rel="noreferrer" title="See the crews and choose the model each member and the coders use">
                Crews
              </a>
            )}
            {(crew === 'deepseek' || crew === 'gemini') && (
              <a className="composer__keys" href="/keys" target="_blank" rel="noreferrer" title="Paste or change the keys the coders use">
                Keys
              </a>
            )}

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
          </>
        )}

        {run && run.pendingPermission && (
          <span className="composer__waiting">
            <Icon name="warning" size={13} />
            waiting on your approval
          </span>
        )}

        {/* Guarded on the id as well as the turn count: a resumed run has no
            session id until its `init` arrives, and a turn can be sent before
            then, which would otherwise link to a transcript that does not exist. */}
        {run && run.turns > 0 && run.sessionId && (
          <button
            className="composer__link"
            onClick={() => onOpenTranscript(run.sessionId)}
            title="Read the full transcript on disk"
          >
            <Icon name="description" size={13} />
            transcript
          </button>
        )}

        <div className="composer__spacer" />

        {run && run.status !== 'stopped' && run.status !== 'error' && (
          <button className="btn btn--compact" onClick={() => onStop(run.id)} title="Stop this run">
            <Icon name="stop" size={12} />
            Stop
          </button>
        )}

        <button
          className="btn btn--primary btn--compact"
          onClick={submit}
          disabled={!canSend}
          title={busy ? 'The agent is working: this message waits and goes out when it finishes (⏎)' : run && (run.status === 'stopped' || run.status === 'error') ? 'Restart this conversation and send (⏎)' : 'Send (⏎)'}
        >
          <Icon name="send" size={14} />
          {!run ? 'Start' : busy ? 'Queue' : run.status === 'stopped' || run.status === 'error' ? 'Restart & send' : 'Send'}
        </button>
      </div>
    </div>
  );
}
