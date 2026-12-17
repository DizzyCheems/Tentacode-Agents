import React from 'react';
import Icon from './Icon';
import { runStatusLabel } from '../lib/runFormat';
import { basename } from '../lib/format';

/**
 * The strip of live conversations.
 *
 * Each tab is one run: its own project, its own process, its own context. A run
 * keeps working while you look at another one, which is the point of running
 * several at once -- so the tab carries a live marker whenever its run is busy
 * or compacting, and a run that wants an approval says so rather than waiting
 * silently behind a tab you are not looking at.
 *
 * Each tab carries its own controls:
 *   - Pause    stop the process; the tab stays and the transcript is kept.
 *   - Continue resume a paused run in a fresh process that inherits its history.
 *   - Remove   drop the tab (stopping it first if it is still live).
 * Pause and Continue are the same button in two states, since a run is only ever
 * one or the other.
 */
export default function RunTabs({ runs, activeId, onSelect, onPause, onContinue, onRemove, onNew }) {
  return (
    <div className="runtabs">
      <div className="runtabs__strip">
        {runs.length === 0 ? (
          <span className="runtabs__empty">No live conversations — start one below.</span>
        ) : (
          runs.map((run) => {
            const alert = Boolean(run.pendingPermission);
            const live = run.status === 'busy' || run.compacting;
            const paused = run.status === 'stopped' || run.status === 'error';
            return (
              <div
                key={run.id}
                className={`runtab${run.id === activeId ? ' is-active' : ''}${alert ? ' runtab--alert' : ''}`}
              >
                <button
                  className="runtab__main"
                  onClick={() => onSelect(run.id)}
                  title={`${run.cwd}\n${run.turns} turn${run.turns === 1 ? '' : 's'} · ${run.status}`}
                >
                  <span className={`runtab__dot${live ? ' is-live' : ''}${alert ? ' is-alert' : ''}`} />
                  <span className="runtab__name">{run.title || basename(run.cwd) || 'untitled'}</span>
                  <span className="runtab__status">{runStatusLabel(run)}</span>
                </button>

                <div className="runtab__actions">
                  {paused ? (
                    <button
                      className="runtab__act"
                      onClick={() => onContinue(run)}
                      disabled={!run.sessionId}
                      title={
                        run.sessionId
                          ? 'Continue — resume this conversation in a fresh process'
                          : 'This conversation has no transcript yet to continue'
                      }
                      aria-label="Continue this conversation"
                    >
                      <Icon name="playArrow" size={13} />
                    </button>
                  ) : (
                    <button
                      className="runtab__act"
                      onClick={() => onPause(run.id)}
                      title="Pause — stop this run; the tab and its transcript are kept"
                      aria-label="Pause this run"
                    >
                      <Icon name="pause" size={12} />
                    </button>
                  )}

                  <button
                    className="runtab__act runtab__act--remove"
                    onClick={() => onRemove(run)}
                    title="Remove this tab"
                    aria-label="Remove this tab"
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <button className="btn btn--compact" onClick={onNew} title="Start another conversation">
        <Icon name="add" size={14} />
        New
      </button>
    </div>
  );
}
