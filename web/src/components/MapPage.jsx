import React, { useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import NeuralMap from './NeuralMap';
import AgentPanel from './AgentPanel';
import CardView, { CardFor, callsByTarget } from './CardView';
import FlowView from './FlowView';
import LanesView from './LanesView';
import LoopView from './LoopView';
import AuditView, { useAudit } from './AuditView';
import PipelineView from './PipelineView';
import SocietyView from './SocietyView';
import { api } from '../lib/api';
import { useReplay, SPEEDS } from '../lib/useReplay';
import { useComposition } from '../lib/useComposition';
import { absoluteTime, basename } from '../lib/format';

/**
 * The Map page: the project as a graph on the left, the agents on the right.
 *
 * It shows one source at a time -- a live run (what its agents are doing right
 * now) or a replay of a recorded session from the sidebar. Both feed the same
 * activity model, so they look and behave the same.
 */
const MODE_PREF = 'tentacode.mapMode';
/** Crew runs keep their own choice, and open on the Loop view: the crew at work is what they are for. */
const CREW_MODE_PREF = 'tentacode.mapModeCrew';
const MODES = ['graph', 'cards', 'flow', 'lanes', 'loop', 'audit'];

export default function MapPage({ runs, activityOf, activityVersion, activeRunId, sessionId, missions = [], focusMission = null, pipelines = [], focusPipeline = null, onPipelineChange, onAnswer, onOpenRun, onSeedRun }) {
  // Graph: where the agents are working. Cards: what they are making there.
  const [soloMode, setSoloMode] = useState(() => {
    const m = localStorage.getItem(MODE_PREF);
    return MODES.includes(m) ? m : 'graph';
  });
  const [crewMode, setCrewMode] = useState(() => {
    const m = localStorage.getItem(CREW_MODE_PREF);
    return MODES.includes(m) ? m : 'loop';
  });
  const isCrewRef = useRef(false);
  const chooseMode = (m) => {
    if (isCrewRef.current) {
      setCrewMode(m);
      localStorage.setItem(CREW_MODE_PREF, m);
    } else {
      setSoloMode(m);
      localStorage.setItem(MODE_PREF, m);
    }
  };
  // A team run can be looked at two ways: its workflow (the path graph), or its whole crew on the
  // file map -- every agent at once, in the same Graph, Cards, Flow and Lanes views as a single run.
  const [teamView, setTeamView] = useState(() => (localStorage.getItem('tentacode.mapTeamView') === 'crew' ? 'crew' : 'workflow'));
  const chooseTeamView = (v) => {
    setTeamView(v);
    localStorage.setItem('tentacode.mapTeamView', v);
  };
  /** The node clicked in Graph mode, whose card floats over the graph. */
  const [picked, setPicked] = useState(null);
  const [source, setSource] = useState(() =>
    focusPipeline ? `pipeline:${focusPipeline}` : focusMission ? `mission:${focusMission}` : activeRunId ? `run:${activeRunId}` : sessionId ? 'replay' : runs[0] ? `run:${runs[0].id}` : 'replay',
  );
  // "Watch on Map" from the Crew tab while the Map is already mounted.
  useEffect(() => {
    if (focusMission) setSource(`mission:${focusMission}`);
  }, [focusMission]);
  useEffect(() => {
    if (focusPipeline) setSource(`pipeline:${focusPipeline}`);
  }, [focusPipeline]);
  const pipeline = source.startsWith('pipeline:') ? pipelines.find((x) => x.id === source.slice(9)) || null : null;

  // A source that went away (a run was closed) falls back to something real.
  useEffect(() => {
    if (source.startsWith('run:') && !runs.some((r) => `run:${r.id}` === source)) {
      setSource(sessionId ? 'replay' : runs[0] ? `run:${runs[0].id}` : 'replay');
    }
  }, [runs, source, sessionId]);

  // A recorded conversation that is one agent of a team run: the Map opens on the whole crew, since
  // one agent's own transcript shows a single box and hides everyone it worked with. "This agent
  // only" goes back to the one transcript, and that choice holds for that conversation.
  const [partOf, setPartOf] = useState(null); // { pipelineId, agentName } for the selected session
  const soloFor = useRef(null);
  useEffect(() => {
    setPartOf(null);
    if (!sessionId) return undefined;
    let cancelled = false;
    api
      .pipelineOfSession(sessionId)
      .then((d) => {
        if (cancelled || !d.found) return;
        setPartOf({ ...d.found, sessionId });
        if (soloFor.current !== sessionId) {
          setSource((cur) => (cur === 'replay' ? `pipeline:${d.found.pipelineId}` : cur));
          chooseTeamView('crew');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const replay = useReplay(source === 'replay' ? sessionId : null);
  const runId = source.startsWith('run:') ? source.slice(4) : null;
  const run = runId ? runs.find((r) => r.id === runId) : null;

  /**
   * A mission is several runs at once: every agent the crew has used, each with
   * its own activity. They are drawn together as lanes, one per agent.
   */
  const mission = source.startsWith('mission:') ? missions.find((m) => m.id === source.slice(8)) || null : null;
  const crew = mission
    ? mission.runs.map((r) => {
        const task = r.taskId ? mission.tasks.find((t) => t.id === r.taskId) : null;
        return {
          id: r.runId,
          activity: activityOf(r.runId),
          label: task ? `${r.agent.name} · ${task.id} ${task.title}` : r.agent.name,
          glyph: r.agent.glyph,
          status: runs.find((x) => x.id === r.runId)?.status || 'finished',
        };
      })
    : null;
  const crewActivities = crew ? crew.map((c) => c.activity).filter(Boolean) : [];

  const activity = mission ? crewActivities[0] || null : runId ? activityOf(runId) : replay.activity;
  // A crew run: its roster was seeded, or its lead has sent members.
  const isCrew = Boolean(activity && (activity.rosterSeeded || Object.values(activity.calls).some((c) => (c.tool === 'Agent' || c.tool === 'Task') && c.agent === 'main')));
  isCrewRef.current = isCrew;
  const wanted = isCrew ? crewMode : soloMode === 'loop' ? 'graph' : soloMode;
  // The Audit is the server's count of a live conversation: a replay has none.
  const mode = wanted === 'audit' && !runId ? 'graph' : wanted;
  const audit = useAudit(runId, Boolean(runId) && mode === 'loop');
  const version = mission || runId ? activityVersion : replay.version;
  const all = mission ? crewActivities : activity ? [activity] : [];
  const editCount = all.reduce((n, a) => n + (a.totals.edits || 0), 0);
  // The files edited most recently: a refresh re-reads just these.
  const touched = () =>
    all
      .flatMap((a) => Object.values(a.targets))
      .filter((t) => t.path && (t.edits || t.writes))
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((t) => t.path);
  const composition = useComposition(mission?.cwd || activity?.cwd || null, editCount, touched);
  const portsRef = useRef(new Map());

  // A different source is a different set of nodes.
  useEffect(() => setPicked(null), [activity]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => (picked ? callsByTarget(activity) : new Map()), [activity, version, picked]);

  const stats = mission
    ? all.reduce((s, a) => ({ files: s.files + (a.totals.files || 0), edits: s.edits + (a.totals.edits || 0), calls: s.calls + (a.totals.calls || 0) }), { files: 0, edits: 0, calls: 0 })
    : activity?.totals;
  const title = pipeline ? pipeline.goal : mission ? mission.goal : runId ? run?.title || basename(run?.cwd) : replay.session?.title || replay.session?.firstPrompt;

  return (
    <div className="mappage">
      <div className="mappage__bar">
        <select className="mappage__source" value={source} onChange={(e) => setSource(e.target.value)}>
          {runs.map((r) => (
            <option key={r.id} value={`run:${r.id}`}>
              Live · {r.title || basename(r.cwd)} ({r.status})
            </option>
          ))}
          {pipelines.slice(0, 8).map((x) => (
            <option key={x.id} value={`pipeline:${x.id}`}>
              Team run · {x.goal.slice(0, 46)} ({x.status.replace('_', ' ')})
            </option>
          ))}
          {missions.slice(0, 8).map((m) => (
            <option key={m.id} value={`mission:${m.id}`}>
              Crew · {m.goal.slice(0, 48)} ({m.runs.length} agents)
            </option>
          ))}
          <option value="replay">{sessionId ? 'Replay · selected session' : 'Replay · pick a session in the sidebar'}</option>
        </select>

        <div className="mappage__title" title={mission?.cwd || activity?.cwd || ''}>
          <h2>{title || (source === 'replay' ? 'No session selected' : 'Live run')}</h2>
          <p className="runview__sub">
            {mission?.cwd || activity?.cwd || ''}
            {composition.ready && ` · ${composition.fileCount} source files · ${composition.edges.length} import links`}
          </p>
        </div>

        {pipeline ? (
          <div className="seg" role="tablist" aria-label="Team run view">
            <button className={`seg__btn${teamView === 'workflow' ? ' is-on' : ''}`} onClick={() => chooseTeamView('workflow')} title="The team's workflow, live">
              <Icon name="route" size={13} /> Workflow
            </button>
            <button className={`seg__btn${teamView === 'crew' ? ' is-on' : ''}`} onClick={() => chooseTeamView('crew')} title="Every agent of the run on the file map, all at once">
              <Icon name="smartToy" size={13} /> Whole crew
            </button>
          </div>
        ) : mission ? (
          <span className="mappage__crewnote">Crew view: one lane per agent</span>
        ) : (
          <div className="seg" role="tablist" aria-label="View">
            <button className={`seg__btn${mode === 'graph' ? ' is-on' : ''}`} onClick={() => chooseMode('graph')} title="Where the agents are working">
              <Icon name="accountTree" size={13} /> Graph
            </button>
            <button className={`seg__btn${mode === 'cards' ? ' is-on' : ''}`} onClick={() => chooseMode('cards')} title="What they are making">
              <Icon name="viewModule" size={13} /> Cards
            </button>
            <button className={`seg__btn${mode === 'flow' ? ' is-on' : ''}`} onClick={() => chooseMode('flow')} title="Cards on a graph: where each change flows">
              <Icon name="flow" size={13} /> Flow
            </button>
            <button className={`seg__btn${mode === 'lanes' ? ' is-on' : ''}`} onClick={() => chooseMode('lanes')} title="One lane per process: the cards it is making, full size, in order">
              <Icon name="viewModule" size={13} /> Lanes
            </button>
            {isCrew && (
              <button className={`seg__btn${mode === 'loop' ? ' is-on' : ''}`} onClick={() => chooseMode('loop')} title="The crew as a loop: consultant, planner, one loop per step, tester, reviewer">
                <Icon name="replay" size={13} /> Loop
              </button>
            )}
            {runId && (
              <button className={`seg__btn${mode === 'audit' ? ' is-on' : ''}`} onClick={() => chooseMode('audit')} title="What this conversation spent, per agent and per action, against all Opus 5.5; and the failed checks">
                <Icon name="receipt" size={13} /> Audit
              </button>
            )}
          </div>
        )}

        {stats && (
          <div className="mappage__stats">
            <span>
              <b>{stats.files}</b> files
            </span>
            <span>
              <b>{stats.edits}</b> edits
            </span>
            <span>
              <b>{stats.calls}</b> calls
            </span>
          </div>
        )}

        {source === 'replay' && sessionId && (
          <div className="mappage__controls">
            <button className="btn" onClick={() => { replay.setPlaying(false); replay.seek(0); }} disabled={replay.loading || replay.cursor === 0} title="Back to the start">
              <Icon name="replay" size={14} />
            </button>
            <button className="btn" onClick={replay.toggle} disabled={replay.loading || replay.total === 0}>
              <Icon name={replay.playing ? 'pause' : 'playArrow'} size={14} />
              {replay.playing ? 'Pause' : 'Play'}
            </button>
            <button className="btn" onClick={() => { replay.setPlaying(false); replay.step(); }} disabled={replay.loading || replay.cursor >= replay.total} title="One event forward">
              <Icon name="skipNext" size={14} />
            </button>
            <select className="mapreplay__speed" value={replay.speed} onChange={(e) => replay.setSpeed(Number(e.target.value))} title="Playback speed">
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {source === 'replay' && sessionId && (
        <div className="mapreplay__scrub">
          <input
            type="range"
            min={0}
            max={replay.total}
            value={replay.cursor}
            onChange={(e) => replay.seek(Number(e.target.value))}
            disabled={replay.loading || replay.total === 0}
          />
          <span className="mapreplay__pos">
            {replay.cursor}/{replay.total}
            {replay.atTs && ` · ${absoluteTime(replay.atTs)}`}
          </span>
        </div>
      )}
      {replay.error && source === 'replay' && <div className="notice notice--error">{replay.error}</div>}
      {partOf && partOf.sessionId === sessionId && (
        <div className="mappage__partof">
          {pipeline && pipeline.id === partOf.pipelineId ? (
            <>
              <span>
                The conversation you picked is <strong>{partOf.agentName}</strong>, one agent of this team run. This is the whole crew.
              </span>
              <button
                className="btn btn--compact"
                onClick={() => {
                  soloFor.current = sessionId;
                  setSource('replay');
                }}
              >
                This agent only
              </button>
            </>
          ) : (
            <>
              <span>
                This is <strong>{partOf.agentName}</strong> alone, one agent of a team run.
              </span>
              <button
                className="btn btn--compact"
                onClick={() => {
                  soloFor.current = null;
                  setSource(`pipeline:${partOf.pipelineId}`);
                  chooseTeamView('crew');
                }}
              >
                Show the whole crew
              </button>
            </>
          )}
        </div>
      )}

      {pipeline && teamView === 'crew' ? (
        <SocietyView bare p={pipeline} runs={runs} activityOf={activityOf} activityVersion={activityVersion} onSeedRun={onSeedRun} />
      ) : (
      <div className="mappage__body">
        <div className="mappage__graph">
          {pipeline ? (
            <PipelineView
              p={pipeline}
              runs={runs}
              activityOf={activityOf}
              activityVersion={activityVersion}
              composition={composition}
              onChange={onPipelineChange}
              onAnswer={onAnswer}
              onOpenRun={onOpenRun}
              onSeedRun={onSeedRun}
            />
          ) : mission ? (
            <LanesView sources={crew} version={version} composition={composition} />
          ) : activity && mode === 'loop' ? (
            <LoopView activity={activity} version={version} audit={audit} />
          ) : runId && mode === 'audit' ? (
            <AuditView runId={runId} />
          ) : activity && mode === 'cards' ? (
            <CardView activity={activity} version={version} />
          ) : activity && mode === 'lanes' ? (
            <LanesView activity={activity} version={version} composition={composition} />
          ) : activity && mode === 'flow' ? (
            <FlowView activity={activity} version={version} composition={composition} />
          ) : activity ? (
            <>
              <NeuralMap
                activity={activity}
                version={version}
                composition={composition}
                portsRef={portsRef}
                onSelect={setPicked}
              />
              {picked && activity.targets[picked] && (
                <div className="mappage__float">
                  <CardFor activity={activity} groups={groups} targetKey={picked} onClose={() => setPicked(null)} />
                </div>
              )}
            </>
          ) : (
            <div className="empty empty--inline">
              <span className="empty__icon">
                <Icon name="accountTree" />
              </span>
              <h3>{source === 'replay' ? (replay.loading ? 'Reading the transcript…' : 'Pick a session to replay') : 'Waiting for the agent'}</h3>
              <p>
                {source === 'replay'
                  ? 'Choose a conversation in the sidebar and press Play, or pick a live run above.'
                  : 'The graph grows as soon as the agent touches its first file.'}
              </p>
            </div>
          )}
        </div>
        {!mission && !pipeline && <AgentPanel activity={activity} portsRef={portsRef} />}
      </div>
      )}
    </div>
  );
}
