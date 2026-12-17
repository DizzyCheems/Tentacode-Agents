import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Icon from './Icon';
import { api } from '../lib/api';
import { PERMISSION_MODES, permissionModeDetail } from '../lib/runFormat';
import { relativeTime } from '../lib/format';

/**
 * Crew: define agents, then put several of them on one goal.
 *
 * Left, the agent definitions -- the roles. Each is a set of instructions plus
 * the limits it works under; a Planner, a Builder and a Verifier are built in
 * and any of them can be rewritten, or new ones added.
 *
 * Right, a mission: one goal worked by a crew. The planner turns the goal into
 * a queue of tasks; nothing is built until the plan is approved. Builders then
 * take tasks in parallel, and every finished task goes to a verifier that has
 * not seen the builder's reasoning. A fail goes back to the builder with the
 * issues. The board shows each task moving through that loop, and brings the
 * one thing that still needs a person -- an agent asking permission -- to the
 * card it is blocking.
 */

const KIND_LABEL = { persona: 'Identity', memory: 'Team memory', interpreter: 'In My Own Words', planner: 'Planner', builder: 'Builder', verifier: 'Verifier', custom: 'Custom' };
const KIND_NOTE = {
  persona: 'The identity of the whole crew. Its text is placed in front of every other agent’s instructions.',
  memory: 'What one team knows: its rules and lessons. Placed in front of the instructions of every agent in that team.',
  interpreter: 'Says the goal back in its own words before a mission is planned.',
  planner: 'Plans a mission. Used as the planner.',
  builder: 'Builds one task. Used as a builder.',
  verifier: 'Reviews a finished task. Used as the verifier.',
  custom: 'Not used by missions; start it yourself for a one-off conversation.',
};
const GLYPHS = ['◈', '◆', '◇', '▲', '△', '■', '□', '●', '○', '✦'];
const MISSION_LABEL = {
  understanding: 'Putting it in its own words',
  awaiting_understanding: 'Is this what you mean?',
  planning: 'Planning',
  awaiting_approval: 'Plan ready — waiting for you',
  running: 'Working',
  done: 'Done',
  attention: 'Finished — needs you',
  stopped: 'Stopped',
  failed: 'Failed',
};
const ACTIVE = new Set(['understanding', 'awaiting_understanding', 'planning', 'awaiting_approval', 'running']);
const COLUMNS = [
  { key: 'todo', title: 'To do', match: (t) => t.status === 'todo' || t.status === 'blocked' },
  { key: 'building', title: 'Building', match: (t) => t.status === 'building' },
  { key: 'verifying', title: 'In review', match: (t) => t.status === 'verifying' },
  { key: 'done', title: 'Passed', match: (t) => t.status === 'done' },
  { key: 'failed', title: 'Needs you', match: (t) => t.status === 'failed' },
];

const money = (n) => (n > 0 ? `$${n.toFixed(2)}` : '$0.00');
const baseName = (p) => String(p || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || p;

/** What an agent is asking to do, in one line. */
function describePermission(p) {
  const input = p.input || {};
  const detail = input.command || input.file_path || input.path || input.url || input.pattern || JSON.stringify(input);
  return `${p.toolName}: ${String(detail).replace(/\s+/g, ' ').slice(0, 220)}`;
}

/**
 * An agent's prose, with the little formatting agents actually use: **bold**
 * headings, `code`, and dashed lists. Not a Markdown renderer -- anything else
 * is shown as written.
 */
function Words({ text }) {
  const inline = (line, key) =>
    String(line)
      .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
      .map((part, i) => {
        if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={`${key}-${i}`}>{part.slice(2, -2)}</strong>;
        if (/^`[^`]+`$/.test(part)) return <code key={`${key}-${i}`}>{part.slice(1, -1)}</code>;
        return part;
      });
  return (
    <div className="crew-words">
      {String(text || '')
        .split('\n')
        .map((line, i) => {
          const item = /^\s*[-*]\s+(.*)$/.exec(line);
          const head = /^\s*#{1,6}\s+(.*)$/.exec(line);
          if (item) return <p key={i} className="crew-words__item">{inline(item[1], i)}</p>;
          if (head) return <p key={i}><strong>{head[1]}</strong></p>;
          if (!line.trim()) return <p key={i} className="crew-words__gap" />;
          return <p key={i}>{inline(line, i)}</p>;
        })}
    </div>
  );
}

function PermissionAsk({ run, onAnswer }) {
  const [busy, setBusy] = useState(false);
  const p = run?.pendingPermission;
  if (!p) return null;
  const answer = async (behavior) => {
    setBusy(true);
    try {
      await onAnswer(run.id, p.requestId, behavior, p.input);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="crew-ask">
      <p>
        <Icon name="warning" size={13} /> Waiting for your permission
      </p>
      <code title={describePermission(p)}>{describePermission(p)}</code>
      <div className="crew-ask__btns">
        <button className="btn btn--primary" disabled={busy} onClick={() => answer('allow')}>
          Allow
        </button>
        <button className="btn" disabled={busy} onClick={() => answer('deny')}>
          Deny
        </button>
      </div>
    </div>
  );
}

function AgentEditor({ agent, onSave, onRemove, onClose, onStartSolo, cwd }) {
  const [draft, setDraft] = useState(() => ({
    ...agent,
    allowedTools: (agent.allowedTools || []).join(', '),
    disallowedTools: (agent.disallowedTools || []).join(', '),
    askTools: (agent.askTools || []).join(', '),
    mcpServers: (agent.mcpServers || ['*']).join(', '),
  }));
  const [servers, setServers] = useState([]);
  useEffect(() => {
    api.mcpServers(cwd || undefined).then((d) => setServers(d.servers)).catch(() => {});
  }, [cwd]);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const isNew = !agent.id;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft, agent.id);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="crew-editor" role="dialog" aria-label={isNew ? 'New agent' : `Edit ${agent.name}`}>
      <header className="crew-editor__head">
        <h3>{isNew ? 'New agent' : `Edit ${agent.name}`}</h3>
        <button className="crew-iconbtn" onClick={onClose} aria-label="Close">
          <Icon name="close" size={15} />
        </button>
      </header>
      <div className="crew-editor__body">
        <label className="crew-field">
          <span>Name</span>
          <input value={draft.name || ''} onChange={set('name')} placeholder="e.g. Test writer" />
        </label>
        <div className="crew-row">
          <label className="crew-field">
            <span>Role</span>
            <select value={draft.kind} onChange={set('kind')}>
              {Object.keys(KIND_LABEL).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <div className="crew-field">
            <span>Mark</span>
            <div className="crew-glyphs">
              {GLYPHS.map((g) => (
                <button key={g} type="button" className={`crew-glyph${draft.glyph === g ? ' is-on' : ''}`} onClick={() => setDraft((d) => ({ ...d, glyph: g }))}>
                  {g}
                </button>
              ))}
            </div>
          </div>
        </div>
        <p className="crew-hint">{KIND_NOTE[draft.kind]}</p>
        {String(agent.source || '').startsWith('manifest:') && (
          <div className="notice">
            Generated from the manifest <b>{agent.source.slice(9)}</b> for the team “{agent.teamName || agent.team}”. Change it in the manifest and import again
            (<code>node server/scripts/import-manifest.js &lt;manifest&gt;</code>): edits made here are replaced on the next import.
          </div>
        )}
        <label className="crew-field">
          <span>What it is for</span>
          <input value={draft.description || ''} onChange={set('description')} placeholder="One line, shown on its card" />
        </label>
        <label className="crew-field">
          <span>Instructions</span>
          <textarea value={draft.prompt || ''} onChange={set('prompt')} rows={14} spellCheck={false} placeholder="Who this agent is, how it works, what it must never do, how it reports back." />
        </label>
        <div className="crew-row">
          <label className="crew-field">
            <span>Model</span>
            <input value={draft.model || ''} onChange={set('model')} placeholder="default (your Claude setting)" />
          </label>
          <label className="crew-field">
            <span>Permissions</span>
            <select value={draft.permissionMode} onChange={set('permissionMode')}>
              {PERMISSION_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="crew-hint">{permissionModeDetail(draft.permissionMode)}</p>
        <label className="crew-field">
          <span>Tools it does not have</span>
          <input value={draft.disallowedTools} onChange={set('disallowedTools')} placeholder="e.g. Edit, Write, Bash — removed from this agent entirely" />
        </label>
        <label className="crew-field">
          <span>Tools it may use without asking</span>
          <input value={draft.allowedTools} onChange={set('allowedTools')} placeholder="e.g. Bash(npm test:*), Read" />
        </label>
        <label className="crew-field">
          <span>Tools it must ask before using, every time</span>
          <input value={draft.askTools} onChange={set('askTools')} placeholder="e.g. Bash(git push:*), Bash(ssh:*) — overrides “always allow”" spellCheck={false} />
        </label>
        <label className="crew-field">
          <span>MCP servers it is given</span>
          <input value={draft.mcpServers} onChange={set('mcpServers')} placeholder="* for every connected server, none, or names separated by commas" spellCheck={false} />
        </label>
        <p className="crew-hint">
          <b>*</b> gives it every connected server, <b>none</b> gives it no server at all, or name the ones it needs.
          {servers.length > 0 && (
            <>
              {' '}Available here:{' '}
              {servers.map((srv, i) => (
                <React.Fragment key={srv.name}>
                  {i > 0 && ', '}
                  <button
                    type="button"
                    className="crew-link"
                    title={`Add ${srv.name} (${srv.where})`}
                    onClick={() =>
                      setDraft((d) => {
                        const now = String(d.mcpServers || '').split(',').map((x) => x.trim()).filter((x) => x && x !== '*' && x.toLowerCase() !== 'none');
                        return now.includes(srv.name) ? d : { ...d, mcpServers: [...now, srv.name].join(', ') };
                      })
                    }
                  >
                    {srv.name}
                  </button>
                </React.Fragment>
              ))}
              .
            </>
          )}
        </p>
        {error && <div className="notice notice--error">{error}</div>}
      </div>
      <footer className="crew-editor__foot">
        <button className="btn btn--primary" onClick={save} disabled={saving || !String(draft.name || '').trim() || !String(draft.prompt || '').trim()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        {!isNew && (
          <button className="btn" onClick={() => onStartSolo(agent)} disabled={!cwd} title={cwd ? `Start a conversation as ${agent.name} in ${cwd}` : 'Pick a folder in the mission form first'}>
            Start a conversation as this agent
          </button>
        )}
        <span className="crew-editor__gap" />
        {!isNew && (
          <button
            className="btn"
            onClick={async () => {
              await onRemove(agent.id);
              onClose();
            }}
            title={agent.builtin ? 'Put the shipped instructions back' : 'Delete this agent'}
          >
            {agent.builtin ? 'Reset to default' : 'Delete'}
          </button>
        )}
      </footer>
    </div>
  );
}

function TaskCard({ task, mission, runById, agents, onOpenRun, onAnswer, onRetry }) {
  const assigned = task.agent ? agents.find((a) => a.id === task.agent) : null;
  const reviewing = task.status === 'verifying';
  const runId = reviewing ? task.verifierRunId : task.builderRunId;
  const run = runId ? runById.get(runId) : null;
  const who = mission.runs.find((r) => r.runId === runId)?.agent;
  const verdict = task.verdicts[task.verdicts.length - 1];
  const live = task.status === 'building' || reviewing;

  return (
    <article className={`crew-task crew-task--${task.status}${run?.pendingPermission ? ' is-asking' : ''}`}>
      <header>
        <span className="crew-task__id">{task.id}</span>
        <h4>{task.title}</h4>
      </header>

      {live && who && (
        <p className="crew-task__who">
          <span className="crew-mark">{who.glyph}</span>
          {who.name} {run?.pendingPermission ? 'is waiting for you' : reviewing ? 'is reviewing' : 'is building'}
          {mission.settings.maxAttempts > 1 && ` · attempt ${task.attempts} of ${mission.settings.maxAttempts}`}
        </p>
      )}
      {live && <PermissionAsk run={run} onAnswer={onAnswer} />}

      {!live && assigned && task.status !== 'done' && (
        <p className="crew-task__note">
          <span className="crew-mark crew-mark--small">{assigned.glyph}</span> For the {assigned.name}
        </p>
      )}
      {task.status === 'blocked' && <p className="crew-task__note">Blocked: a task it depends on did not pass.</p>}
      {task.status === 'todo' && task.dependsOn.length > 0 && <p className="crew-task__note">After {task.dependsOn.join(', ')}</p>}
      {task.error && <p className="crew-task__error">{task.error}</p>}

      {verdict && (
        <div className={`crew-verdict crew-verdict--${verdict.verdict}`}>
          <p title={verdict.summary}>
            <b>{verdict.verdict === 'pass' ? 'Passed review' : `Failed review (attempt ${verdict.attempt})`}</b>
            {verdict.summary ? ` — ${verdict.summary}` : ''}
          </p>
          {verdict.issues.length > 0 && (
            <ul>
              {verdict.issues.map((issue, i) => (
                <li key={i}>{issue}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <details className="crew-task__more">
        <summary>Specification{task.files.length ? ` · ${task.files.length} file${task.files.length === 1 ? '' : 's'}` : ''}</summary>
        <p>{task.spec}</p>
        {task.verify && (
          <p>
            <b>Check:</b> {task.verify}
          </p>
        )}
        {task.files.length > 0 && <p className="crew-task__files">{task.files.join('\n')}</p>}
      </details>

      <footer>
        {task.builderRunId && runById.has(task.builderRunId) && (
          <button className="crew-link" onClick={() => onOpenRun(task.builderRunId)}>
            Open builder
          </button>
        )}
        {task.verifierRunId && runById.has(task.verifierRunId) && (
          <button className="crew-link" onClick={() => onOpenRun(task.verifierRunId)}>
            Open reviewer
          </button>
        )}
        {task.status === 'failed' && (
          <button className="crew-link" onClick={() => onRetry(task.id)}>
            Try again
          </button>
        )}
      </footer>
    </article>
  );
}

function MissionView({ mission, runs, agents, onOpenRun, onAnswer, onWatch, onChange, onRemoved }) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const runById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  const planner = mission.plannerRunId ? runById.get(mission.plannerRunId) : null;
  const interpreter = mission.interpreterRunId ? runById.get(mission.interpreterRunId) : null;
  const [correction, setCorrection] = useState('');
  const active = ACTIVE.has(mission.status);

  const act = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (next?.id) onChange(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const working = mission.runs.filter((r) => {
    const s = runById.get(r.runId)?.status;
    return s === 'busy' || s === 'starting';
  }).length;

  return (
    <div className="crew-mission">
      <header className="crew-mission__head">
        <div className="crew-mission__title">
          <h2 title={mission.goal}>{mission.goal}</h2>
          <p>
            <span className={`crew-status crew-status--${mission.status}`}>{MISSION_LABEL[mission.status] || mission.status}</span>
            <span title={mission.cwd}>{baseName(mission.cwd)}</span>
            <span>
              {mission.runs.length} agent{mission.runs.length === 1 ? '' : 's'} used{working ? ` · ${working} working now` : ''}
            </span>
            <span title="What the agents of this mission have cost so far">{money(mission.costUsd)}</span>
            <span>{relativeTime(new Date(mission.createdAt).toISOString())}</span>
          </p>
        </div>
        <div className="crew-mission__btns">
          {mission.runs.length > 0 && (
            <button className="btn" onClick={() => onWatch(mission.id)} title="See every agent of this mission working, side by side">
              <Icon name="accountTree" size={14} /> Watch on Map
            </button>
          )}
          {active ? (
            <button className="btn" disabled={busy} onClick={() => act(() => api.stopMission(mission.id))} title="Stop the mission and every agent it started">
              <Icon name="stop" size={14} /> Stop
            </button>
          ) : (
            <button
              className="btn"
              disabled={busy}
              onClick={async () => {
                await api.removeMission(mission.id);
                onRemoved(mission.id);
              }}
              title="Remove this mission from the list. Its conversations stay in your history."
            >
              Remove
            </button>
          )}
        </div>
      </header>

      {error && <div className="notice notice--error">{error}</div>}
      {mission.error && <div className="notice notice--error">{mission.error}</div>}

      {mission.status === 'understanding' && (
        <div className="crew-panel">
          <p className="crew-panel__lead">
            <span className="crew-mark is-live">○</span> The crew is putting your goal in its own words. Nothing is planned until you have read it.
          </p>
          <PermissionAsk run={interpreter} onAnswer={onAnswer} />
          {interpreter && (
            <button className="crew-link" onClick={() => onOpenRun(interpreter.id)}>
              Open its conversation
            </button>
          )}
        </div>
      )}

      {mission.understanding && (
        <div className={`crew-panel crew-understood${mission.status === 'awaiting_understanding' ? ' is-asking' : ''}`}>
          <h3>In my own words{mission.understanding.rounds > 1 ? ` · said ${mission.understanding.rounds} times` : ''}</h3>
          {mission.status === 'awaiting_understanding' ? (
            <>
              <Words text={mission.understanding.text} />
              <div className="crew-approve">
                <button className="btn btn--primary" disabled={busy} onClick={() => act(() => api.confirmUnderstanding(mission.id))}>
                  <Icon name="check" size={14} /> Yes, that is what I mean
                </button>
                <div className="crew-approve__revise">
                  <textarea value={correction} onChange={(e) => setCorrection(e.target.value)} rows={2} placeholder="Not quite — say what was misunderstood, or answer its questions…" />
                  <button
                    className="btn"
                    disabled={busy || !correction.trim()}
                    onClick={() =>
                      act(async () => {
                        const next = await api.correctUnderstanding(mission.id, correction);
                        setCorrection('');
                        return next;
                      })
                    }
                  >
                    Correct it
                  </button>
                </div>
              </div>
            </>
          ) : (
            <details open={mission.status === 'understanding'}>
              <summary>{mission.understanding.confirmed ? 'You confirmed this reading of the goal' : 'The reading being corrected'}</summary>
              <Words text={mission.understanding.text} />
            </details>
          )}
        </div>
      )}

      {mission.status === 'planning' && (
        <div className="crew-panel">
          <p className="crew-panel__lead">
            <span className="crew-mark is-live">◈</span> The planner is reading the project and writing the plan. Nothing is built until you approve it.
          </p>
          <PermissionAsk run={planner} onAnswer={onAnswer} />
          {planner && (
            <button className="crew-link" onClick={() => onOpenRun(planner.id)}>
              Open the planner’s conversation
            </button>
          )}
        </div>
      )}

      {mission.plan && (
        <div className="crew-panel">
          <h3>Plan</h3>
          {mission.plan.summary && <p>{mission.plan.summary}</p>}
          {mission.plan.questions.length > 0 && (
            <div className="crew-questions">
              <p>
                <Icon name="warning" size={13} /> The planner has questions. Answer them under “Ask for changes”, or approve to go ahead as planned.
              </p>
              <ul>
                {mission.plan.questions.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </div>
          )}
          {mission.status === 'awaiting_approval' && (
            <div className="crew-approve">
              <button className="btn btn--primary" disabled={busy} onClick={() => act(() => api.approveMission(mission.id))}>
                <Icon name="check" size={14} /> Approve and start building
              </button>
              <div className="crew-approve__revise">
                <textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={2} placeholder="Or say what should change: split a task, drop one, answer a question…" />
                <button
                  className="btn"
                  disabled={busy || !feedback.trim()}
                  onClick={() =>
                    act(async () => {
                      const next = await api.reviseMission(mission.id, feedback);
                      setFeedback('');
                      return next;
                    })
                  }
                >
                  Ask for changes
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {mission.tasks.length > 0 && (
        <div className="crew-board">
          {COLUMNS.map((col) => {
            const tasks = mission.tasks.filter(col.match);
            return (
              <section key={col.key} className={`crew-col crew-col--${col.key}`}>
                <h3>
                  {col.title} <span>{tasks.length}</span>
                </h3>
                {tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    mission={mission}
                    runById={runById}
                    agents={agents}
                    onOpenRun={onOpenRun}
                    onAnswer={onAnswer}
                    onRetry={(taskId) => act(() => api.retryTask(mission.id, taskId))}
                  />
                ))}
              </section>
            );
          })}
        </div>
      )}

      <details className="crew-log" open={mission.tasks.length === 0}>
        <summary>Mission log</summary>
        <ol>
          {mission.log
            .slice()
            .reverse()
            .map((entry, i) => (
              <li key={i}>
                <time>{new Date(entry.ts).toLocaleTimeString()}</time> {entry.text}
              </li>
            ))}
        </ol>
      </details>
    </div>
  );
}

/** Agents in the order shown: the core crew first, then each team under its own heading. */
function groupByTeam(agents) {
  const groups = new Map([['', { team: '', name: 'Core crew', agents: [] }]]);
  for (const a of agents) {
    const key = a.team || '';
    if (!groups.has(key)) groups.set(key, { team: key, name: a.teamName || key, agents: [] });
    const g = groups.get(key);
    if (a.kind === 'memory' && a.teamName) g.name = a.teamName;
    g.agents.push(a);
  }
  return [...groups.values()].filter((g) => g.agents.length);
}

export default function CrewPage({ folders, runs, missions, onMissionChange, onMissionRemoved, onOpenRun, onAnswer, onWatch, onStartSolo, onPipelineStarted }) {
  const [agents, setAgents] = useState([]);
  const [editing, setEditing] = useState(null);
  // "Run this team": a request walked through the team's workflow.
  const [teamRun, setTeamRun] = useState(null);
  const [teamGoal, setTeamGoal] = useState('');
  const [teamBusy, setTeamBusy] = useState(false);
  // A team's templates (tentacode.json): a saved recipe the run follows, e.g. a song spotlight post.
  const [teamInfo, setTeamInfo] = useState({});
  const [teamTemplate, setTeamTemplate] = useState('');
  useEffect(() => {
    api
      .teams()
      .then((d) => setTeamInfo(Object.fromEntries((d.teams || []).map((t) => [t.team, t]))))
      .catch(() => {});
  }, [agents.length]);
  const startTeam = async (team) => {
    setTeamBusy(true);
    setError(null);
    try {
      const started = await api.startPipeline({ team, goal: teamGoal, template: teamTemplate || undefined });
      setTeamGoal('');
      setTeamTemplate('');
      setTeamRun(null);
      if (onPipelineStarted) onPipelineStarted(started);
    } catch (err) {
      setError(err.message);
    } finally {
      setTeamBusy(false);
    }
  };
  // Teams start folded so the core crew stays in view; remembered per browser.
  const [openTeams, setOpenTeams] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('tentacode.crew.openTeams') || '[]');
    } catch {
      return [];
    }
  });
  const toggleTeam = (team, open) => {
    if (!team) return;
    setOpenTeams((prev) => {
      const next = open ? [...new Set([...prev, team])] : prev.filter((t) => t !== team);
      try {
        localStorage.setItem('tentacode.crew.openTeams', JSON.stringify(next));
      } catch {
        /* a preference */
      }
      return next;
    });
  };
  const [selected, setSelected] = useState('new');
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [form, setForm] = useState(() => ({
    cwd: localStorage.getItem('tentacode.crew.cwd') || '',
    goal: '',
    maxParallel: 2,
    maxAttempts: 2,
    autoApprove: false,
    restate: true,
    roles: {},
  }));

  const loadAgents = useCallback(async () => {
    try {
      setAgents((await api.agents()).agents);
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  // Default to the folder worked in most recently.
  useEffect(() => {
    if (!form.cwd && folders?.length) setForm((f) => ({ ...f, cwd: folders[0].path }));
  }, [folders, form.cwd]);

  const mission = selected === 'new' ? null : missions.find((m) => m.id === selected) || null;
  // Open on a mission that is under way, rather than on an empty form.
  useEffect(() => {
    if (selected !== 'new' && !mission) setSelected('new');
  }, [selected, mission]);
  const [autoPicked, setAutoPicked] = useState(false);
  useEffect(() => {
    if (autoPicked || missions.length === 0) return;
    setAutoPicked(true);
    const live = missions.find((m) => ACTIVE.has(m.status));
    if (live) setSelected(live.id);
  }, [missions, autoPicked]);

  // Pushes can be missed (polling fallback, a sleeping tab): re-read while it is live.
  const liveId = mission && ACTIVE.has(mission.status) ? mission.id : null;
  useEffect(() => {
    if (!liveId) return undefined;
    const t = setInterval(() => api.mission(liveId).then(onMissionChange).catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [liveId, onMissionChange]);

  const byKind = (kind) => agents.filter((a) => a.kind === kind);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      localStorage.setItem('tentacode.crew.cwd', form.cwd);
      const created = await api.startMission(form);
      onMissionChange(created);
      setSelected(created.id);
      setForm((f) => ({ ...f, goal: '' }));
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  };

  const saveAgent = async (draft, id) => {
    await api.saveAgent(draft, id);
    await loadAgents();
  };
  const removeAgent = async (id) => {
    await api.removeAgent(id);
    await loadAgents();
  };

  return (
    <div className="crew">
      <aside className="crew__agents">
        <h2 className="crew__heading">
          Agents <span>{agents.length}</span>
          <button className="crew-iconbtn" onClick={() => setEditing({ kind: 'custom', glyph: '✦', permissionMode: 'default', prompt: '' })} title="Define a new agent">
            <Icon name="add" size={15} />
          </button>
        </h2>
        <p className="crew-hint">A definition, not a process: instructions plus limits. A mission starts as many of each as it needs.</p>
        {groupByTeam(agents).map((group) => (
          <details key={group.team || 'core'} className="crew-team" open={!group.team || openTeams.includes(group.team)} onToggle={(e) => toggleTeam(group.team, e.currentTarget.open)}>
            <summary className="crew-team__head">
              {group.team ? group.name : 'Core crew'} <span>{group.agents.length}</span>
            </summary>
            {group.team && group.agents.some((a) => a.manifest) && (
              <div className="crew-teamrun">
                {teamRun === group.team ? (
                  <>
                    {(teamInfo[group.team]?.templates || []).length > 0 && (
                      <label className="crew-teamrun__tpl">
                        Template
                        <select value={teamTemplate} onChange={(e) => setTeamTemplate(e.target.value)}>
                          <option value="">None: describe the whole job</option>
                          {teamInfo[group.team].templates.map((t) => (
                            <option key={t.id} value={t.id} title={t.use_when}>
                              {t.name}
                              {t.pathway ? ` · pathway, ${t.pathway.nodes.length} steps` : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {(() => {
                      // The chosen template's saved route, step by step: what this run will walk.
                      const t = teamTemplate && (teamInfo[group.team]?.templates || []).find((x) => x.id === teamTemplate);
                      if (!t || !t.pathway) return null;
                      const label = (id) => {
                        const a = agents.find((x) => x.team === group.team && x.role === id);
                        return a ? a.name : id.replace(/^gate_/, 'Owner: ').replace(/_/g, ' ');
                      };
                      return (
                        <p className="crew-teamrun__route">
                          {t.pathway.nodes.map(label).join(' → ')}
                          {t.pathway.runs ? ` · run ${t.pathway.runs} time${t.pathway.runs === 1 ? '' : 's'}` : ''}
                        </p>
                      );
                    })()}
                    <textarea
                      rows={3}
                      value={teamGoal}
                      onChange={(e) => setTeamGoal(e.target.value)}
                      placeholder={teamTemplate ? 'Which song? e.g. "Our Song" by Astra Cartier' : 'What should this run do? e.g. a post featuring a song, with its link'}
                    />
                    <div className="crew-teamrun__btns">
                      <button className="btn btn--primary" disabled={teamBusy || !teamGoal.trim()} onClick={() => startTeam(group.team)}>
                        <Icon name="playArrow" size={13} /> {teamBusy ? 'Starting…' : 'Start'}
                      </button>
                      <button className="btn" onClick={() => setTeamRun(null)}>
                        Cancel
                      </button>
                    </div>
                    <p className="crew-hint">The team walks its workflow. Nothing is published until you approve at the gate, on the Map.</p>
                  </>
                ) : (
                  <button className="btn" onClick={() => setTeamRun(group.team)}>
                    <Icon name="playArrow" size={13} /> Run this team…
                  </button>
                )}
              </div>
            )}
        <ul className="crew-agentlist">
          {group.agents.map((a) => {
            const runningAs = runs.filter((r) => r.meta?.agent?.id === a.id && (r.status === 'busy' || r.status === 'starting')).length;
            return (
              <li key={a.id}>
                <button className={`crew-agent${runningAs ? ' is-working' : ''}`} onClick={() => setEditing(a)} title="Edit this agent">
                  <span className="crew-mark">{a.glyph}</span>
                  <span className="crew-agent__text">
                    <strong>{a.name}</strong>
                    <em>
                      {KIND_LABEL[a.kind]}
                      {runningAs ? ` · ${runningAs} working` : ''}
                    </em>
                    <span>{a.description}</span>
                    <span className="crew-agent__limits">
                      {a.model || 'default model'} · {a.permissionMode}
                      {a.mcpServers?.[0] === '*' ? ' · all MCP servers' : a.mcpServers?.[0] === 'none' ? ' · no MCP' : ` · ${(a.mcpServers || []).join(', ')}`}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
          </details>
        ))}
      </aside>

      <section className="crew__main">
        <div className="crew__picker">
          <select value={selected} onChange={(e) => setSelected(e.target.value)} aria-label="Mission">
            <option value="new">New mission…</option>
            {missions.map((m) => (
              <option key={m.id} value={m.id}>
                {MISSION_LABEL[m.status] || m.status} · {m.goal.slice(0, 70)}
              </option>
            ))}
          </select>
        </div>

        {error && <div className="notice notice--error">{error}</div>}

        {mission ? (
          <MissionView
            mission={mission}
            runs={runs}
            agents={agents}
            onOpenRun={onOpenRun}
            onAnswer={onAnswer}
            onWatch={onWatch}
            onChange={onMissionChange}
            onRemoved={(id) => {
              onMissionRemoved(id);
              setSelected('new');
            }}
          />
        ) : (
          <div className="crew-new">
            <h2>Put a crew on one goal</h2>
            <p className="crew-new__lead">
              The crew first says your goal back in its own words, so a misunderstanding is caught before it costs anything. Then a planner splits the goal into tasks,
              gives each one to the builder that fits it, and waits for your approval. Builders then work the tasks in parallel, and
              a separate reviewer checks each one — a task that fails review goes back to its builder.
            </p>
            <label className="crew-field">
              <span>Project folder</span>
              <div className="crew-row">
                <select value={folders?.some((f) => f.path === form.cwd) ? form.cwd : ''} onChange={(e) => setForm((f) => ({ ...f, cwd: e.target.value }))}>
                  <option value="">Other (type it) →</option>
                  {(folders || []).map((f) => (
                    <option key={f.key} value={f.path}>
                      {baseName(f.path)} — {f.path}
                    </option>
                  ))}
                </select>
                <input value={form.cwd} onChange={(e) => setForm((f) => ({ ...f, cwd: e.target.value }))} placeholder="C:/path/to/project" spellCheck={false} />
              </div>
            </label>
            <label className="crew-field">
              <span>Goal</span>
              <textarea
                value={form.goal}
                onChange={(e) => setForm((f) => ({ ...f, goal: e.target.value }))}
                rows={5}
                placeholder="What should exist when this is done? Say how you will know it works — the planner turns that into each task’s check."
              />
            </label>
            <div className="crew-row">
              <label className="crew-field">
                <span>Builders at once</span>
                <select value={form.maxParallel} onChange={(e) => setForm((f) => ({ ...f, maxParallel: Number(e.target.value) }))}>
                  <option value={1}>1 — one task at a time</option>
                  <option value={2}>2</option>
                  <option value={3}>3</option>
                </select>
              </label>
              <label className="crew-field">
                <span>Attempts per task</span>
                <select value={form.maxAttempts} onChange={(e) => setForm((f) => ({ ...f, maxAttempts: Number(e.target.value) }))}>
                  <option value={1}>1 — no second try</option>
                  <option value={2}>2</option>
                  <option value={3}>3</option>
                </select>
              </label>
            </div>
            {['planner', 'builder', 'verifier'].some((k) => byKind(k).length > 1) && (
              <div className="crew-row">
                {['planner', 'builder', 'verifier'].map((kind) => (
                  <label className="crew-field" key={kind}>
                    <span>{kind === 'builder' ? 'Builder when the plan names none' : KIND_LABEL[kind]}</span>
                    <select value={form.roles[kind] || (byKind(kind).find((a) => a.id === kind) || byKind(kind)[0] || {}).id || ''} onChange={(e) => setForm((f) => ({ ...f, roles: { ...f.roles, [kind]: e.target.value } }))}>
                      {byKind(kind).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            )}
            <label className="crew-check">
              <input type="checkbox" checked={form.restate} onChange={(e) => setForm((f) => ({ ...f, restate: e.target.checked }))} />
              First say my goal back to me in the crew’s own words, and wait for my yes before planning (In My Own Words)
            </label>
            <label className="crew-check">
              <input type="checkbox" checked={form.autoApprove} onChange={(e) => setForm((f) => ({ ...f, autoApprove: e.target.checked }))} />
              Start building without asking me to approve the plan (it still stops if the planner has questions)
            </label>
            <div className="crew-new__go">
              <button className="btn btn--primary" onClick={start} disabled={starting || !form.cwd.trim() || !form.goal.trim()}>
                <Icon name="playArrow" size={14} /> {starting ? 'Starting…' : 'Start mission'}
              </button>
              <span className="crew-hint">Every agent is its own Claude session and is billed as one. A small mission uses about five.</span>
            </div>
          </div>
        )}
      </section>

      {editing && (
        <>
          <div className="crew-scrim" onClick={() => setEditing(null)} />
          <AgentEditor
            key={editing.id || 'new'}
            agent={editing}
            cwd={form.cwd}
            onSave={saveAgent}
            onRemove={removeAgent}
            onClose={() => setEditing(null)}
            onStartSolo={(agent) => {
              setEditing(null);
              onStartSolo(agent, form.cwd);
            }}
          />
        </>
      )}
    </div>
  );
}
