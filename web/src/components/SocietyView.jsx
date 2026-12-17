import React, { useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import NeuralMap from './NeuralMap';
import AgentPanel from './AgentPanel';
import CardView, { CardFor, callsByTarget } from './CardView';
import FlowView from './FlowView';
import LanesView from './LanesView';
import { useComposition } from '../lib/useComposition';
import { emptySociety, fillSociety } from '../lib/society';

/**
 * The whole crew on one map: every agent of the run, working or waiting, and every file any of them
 * touched -- the same Graph, Cards, Flow and Lanes views as Studio's Map, fed all the agents at once.
 */
const SOCIETY_MODE = 'tentacode.code.societyMode';

export default function SocietyView({ p, runs, activityOf, activityVersion, onSeedRun, bare = false }) {
  const [mode, setMode] = useState(() => {
    const m = localStorage.getItem(SOCIETY_MODE);
    return m === 'graph' || m === 'cards' || m === 'lanes' ? m : 'flow';
  });
  const choose = (m) => {
    setMode(m);
    localStorage.setItem(SOCIETY_MODE, m);
  };
  const [picked, setPicked] = useState(null);
  const portsRef = useRef(new Map());

  // Agents that finished before this page was opened: fetch what they did.
  const stepRuns = p.steps.map((s) => s.runId).join(',');
  useEffect(() => {
    if (!onSeedRun) return;
    for (const id of stepRuns.split(',')) if (id) onSeedRun(id);
  }, [stepRuns, onSeedRun]);

  // One entry per turn an agent took, then the agents of the crew that have not been reached yet.
  const turns = p.steps.filter((s) => s.runId);
  const reached = new Set(turns.map((s) => s.node));
  const sources = [
    ...turns.map((s) => ({
      id: s.runId,
      activity: activityOf(s.runId),
      label: turns.filter((t) => t.node === s.node).length > 1 ? `${s.agentName} (turn ${turns.filter((t) => t.node === s.node).indexOf(s) + 1})` : s.agentName,
      glyph: s.glyph,
      status: runs.find((r) => r.id === s.runId)?.status === 'busy' || s.status === 'working' ? 'working' : s.status,
    })),
    ...p.graph.nodes
      .filter((n) => n.kind !== 'script' && n.kind !== 'gate' && !reached.has(n.id))
      .map((n) => ({ id: `node-${n.id}`, activity: null, label: n.label, glyph: '○', status: 'idle' })),
  ];
  const society = useRef(null);
  if (!society.current) society.current = emptySociety();
  // Refilled in place on every activity event: the views keep their layout and redraw.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const activity = useMemo(() => fillSociety(society.current, sources, p.cwd), [activityVersion, stepRuns, p.status, p.steps.length]);
  const version = activity.version;

  const editCount = activity.totals.edits;
  const touched = () =>
    Object.values(activity.targets)
      .filter((t) => t.path && (t.edits || t.writes))
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((t) => t.path);
  const composition = useComposition(p.cwd || null, editCount, touched);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => (picked ? callsByTarget(activity) : new Map()), [version, picked]);
  const working = sources.filter((s) => s.status === 'working').length;

  const view = (
    <>
        <div className="mappage__bar">
          <div className="mappage__title">
            <h2>The whole crew</h2>
            <p className="runview__sub">
              {sources.length} agents · {working ? `${working} working now` : 'none working now'}
              {composition.ready && ` · ${composition.fileCount} source files`}
            </p>
          </div>
          <div className="seg" role="tablist" aria-label="View">
            <button className={`seg__btn${mode === 'flow' ? ' is-on' : ''}`} onClick={() => choose('flow')} title="Every agent and the files it reads and writes, as cards on a graph">
              <Icon name="flow" size={13} /> Flow
            </button>
            <button className={`seg__btn${mode === 'graph' ? ' is-on' : ''}`} onClick={() => choose('graph')} title="Where the agents are working">
              <Icon name="accountTree" size={13} /> Graph
            </button>
            <button className={`seg__btn${mode === 'cards' ? ' is-on' : ''}`} onClick={() => choose('cards')} title="What they are making">
              <Icon name="viewModule" size={13} /> Cards
            </button>
            <button className={`seg__btn${mode === 'lanes' ? ' is-on' : ''}`} onClick={() => choose('lanes')} title="One lane per agent: what it made, in order">
              <Icon name="viewModule" size={13} /> Lanes
            </button>
          </div>
          <div className="mappage__stats">
            <span>
              <b>{activity.totals.files}</b> files
            </span>
            <span>
              <b>{activity.totals.edits}</b> edits
            </span>
            <span>
              <b>{activity.totals.calls}</b> calls
            </span>
          </div>
        </div>
        <div className="mappage__body">
          <div className="mappage__graph">
            {mode === 'lanes' ? (
              <LanesView sources={sources.filter((s) => s.activity)} version={version} composition={composition} />
            ) : mode === 'cards' ? (
              <CardView activity={activity} version={version} />
            ) : mode === 'flow' ? (
              <FlowView activity={activity} version={version} composition={composition} />
            ) : (
              <>
                <NeuralMap activity={activity} version={version} composition={composition} portsRef={portsRef} onSelect={setPicked} />
                {picked && activity.targets[picked] && (
                  <div className="mappage__float">
                    <CardFor activity={activity} groups={groups} targetKey={picked} onClose={() => setPicked(null)} />
                  </div>
                )}
              </>
            )}
          </div>
          {mode !== 'lanes' && <AgentPanel activity={activity} portsRef={portsRef} />}
        </div>
    </>
  );
  // `bare`: inside Studio's Map, which already is the page around it.
  if (bare) return view;
  return (
    <div className="main__content code-embed">
      <div className="mappage">{view}</div>
    </div>
  );
}

