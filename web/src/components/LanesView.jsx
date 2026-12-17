import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { TargetCard, cardSig } from './CardView';
import { describeCall } from '../lib/activity';

/**
 * Lanes: one row per process (the main agent and each subagent), holding the
 * cards of what *that* process is making, at full, readable size.
 *
 *   [agent] ──1──▶ [card] ──2──▶ [card] ──3──▶ [card being written…]
 *                     │
 *                     ▼ affects
 *                  importer.php  L12 use App\…
 *
 * Read left to right: the order the process reached each file is the path it
 * took, and the arrow into the card it is working on now flows. Under a card
 * the process changed, an arrow runs down to the files that import it -- where
 * the change lands next -- each with the import line that ties them.
 *
 * Unlike the Flow graph nothing here is scaled: lanes scroll vertically, a
 * lane's cards scroll sideways, and Follow keeps each lane's live card in view.
 */

/** Cards per lane before the earliest collapse into "N earlier". */
const MAX_CARDS = 30;
const MAX_AFFECTED = 3;
/** How long after an edit its "affects" arrow keeps flowing. */
const FLOW_MS = 7000;

const base = (p) => (p ? String(p).split('/').pop() : '');
const isLive = (c) => c.endedAt == null;
const COUNT = { read: 'reads', edit: 'edits', write: 'writes', search: 'searches', run: 'runs' };

/**
 * Each agent's path through the run: a new step every time it moves on to a
 * different target, so the newest step is always on the right and a file it
 * comes back to appears again where it came back. Consecutive calls on one
 * target (three edits in a row, a run of shell commands) are one step.
 */
function buildLanes(activity) {
  const byAgent = new Map();
  for (const id of activity.callOrder) {
    const call = activity.calls[id];
    const t = call.targets.find((x) => !x.guess && activity.targets[x.key] && !activity.targets[x.key].guess);
    if (!t) continue;
    if (!byAgent.has(call.agent)) byAgent.set(call.agent, []);
    const steps = byAgent.get(call.agent);
    let step = steps[steps.length - 1];
    if (!step || step.key !== t.key) {
      const row = activity.targets[t.key];
      // A per-step copy of the row: its counts and times are this visit's alone.
      step = {
        id: `${t.key}#${steps.length}`,
        key: t.key,
        calls: [],
        row: { ...row, reads: 0, edits: 0, writes: 0, searches: 0, runs: 0, firstAt: call.startedAt, lastAt: call.startedAt },
      };
      steps.push(step);
    }
    step.calls.push(call);
    if (COUNT[t.op]) step.row[COUNT[t.op]]++;
    step.row.lastAt = Math.max(step.row.lastAt, call.endedAt || call.startedAt);
    step.row.lastOp = t.op;
  }
  const lanes = activity.agentOrder.map((key) => {
    const agent = activity.agents[key];
    const steps = byAgent.get(key) || [];
    const files = new Set(steps.map((st) => st.key)).size;
    const live = steps.some((s) => s.calls.some(isLive));
    const lastAt = steps.reduce((m, s) => Math.max(m, s.row.lastAt), 0);
    const edits = steps.reduce((n, s) => n + s.row.edits + s.row.writes, 0);
    const calls = steps.reduce((n, s) => n + s.calls.length, 0);
    return { key, agent, steps, files, live, lastAt, edits, calls };
  });
  // Working processes on top, then the most recently active.
  return lanes.sort((a, b) => b.live - a.live || (b.agent.status === 'working') - (a.agent.status === 'working') || b.lastAt - a.lastAt);
}

function Arrow({ n, live, title }) {
  return (
    <div className={`lane__link${live ? ' is-live' : ''}`} title={title}>
      <svg viewBox="0 0 56 20" preserveAspectRatio="none" aria-hidden="true">
        <path className="lane__linkpath" d="M 0 10 L 48 10" />
        <path className="lane__linkhead" d="M 46 4 L 55 10 L 46 16 z" />
      </svg>
      {n != null && <span className="lane__n">{n}</span>}
    </div>
  );
}

function Affects({ step, composition, activity, now }) {
  const importers = composition?.importers.get(step.key) || [];
  if (!importers.length) return null;
  const fresh = now - step.row.lastAt < FLOW_MS;
  const shown = importers.slice(0, MAX_AFFECTED);
  return (
    <div className={`lane__affects${fresh ? ' is-fresh' : ''}`}>
      <div className="lane__down" aria-hidden="true">
        <svg viewBox="0 0 20 34" preserveAspectRatio="none">
          <path className="lane__downpath" d="M 10 0 L 10 26" />
          <path className="lane__linkhead" d="M 4 24 L 10 33 L 16 24 z" />
        </svg>
        <span>affects</span>
      </div>
      <ul className="lane__chips">
        {shown.map((imp) => {
          const path = composition.paths.get(imp);
          const where = composition.where.get(`${imp}>${step.key}`);
          const touched = Boolean(activity.targets[imp]);
          return (
            <li key={imp} className={`lane__chip${touched ? ' is-touched' : ''}`} title={`${path}\nimports ${base(step.row.path)}${where ? ` on line ${where.line}` : ''}`}>
              <Icon name="description" size={12} />
              <b>{base(path)}</b>
              {where && (
                <code>
                  <span>L{where.line}</span> {where.snippet}
                </code>
              )}
            </li>
          );
        })}
        {importers.length > shown.length && <li className="lane__chip lane__chip--more">+ {importers.length - shown.length} more import it</li>}
      </ul>
    </div>
  );
}

function Lane({ lane, composition, now, follow, onUserScroll }) {
  // Each lane carries its own activity: in a crew, lanes come from different runs.
  const activity = lane.activity;
  const trackRef = useRef(null);
  const [showAll, setShowAll] = useState(false);
  const { agent, steps } = lane;
  const hidden = showAll ? 0 : Math.max(0, steps.length - MAX_CARDS);
  const visible = steps.slice(hidden);
  const liveIdx = visible.findIndex((s) => s.calls.some(isLive));
  const call = agent.lastCall ? activity.calls[agent.lastCall] : null;
  const working = agent.status === 'working' || lane.live || Boolean(lane.busy);

  // Follow: keep the live card -- or, between steps, the newest -- in view.
  const target = liveIdx >= 0 ? liveIdx : visible.length - 1;
  const targetKey = visible[target]?.id;
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!follow || !track || !targetKey) return;
    const el = track.querySelector(`[data-step="${CSS.escape(targetKey)}"]`);
    if (!el) return;
    const left = el.offsetLeft - (track.clientWidth - el.offsetWidth) / 2;
    track.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
  }, [follow, targetKey, steps.length]);

  return (
    <section className={`lane${working ? ' is-working' : ''}`}>
      <header className="lane__agent">
        <div className="lane__who">
          <span className="lane__glyph">{lane.glyph || agent.glyph}</span>
          <div>
            <strong title={lane.label || agent.label}>{lane.label || agent.label}</strong>
            <span className="lane__status">{working ? 'working' : lane.status || agent.status}</span>
          </div>
        </div>
        <p className="lane__now" title={call ? describeCall(call) : ''}>
          {call ? describeCall(call) : 'waiting for its first step'}
        </p>
        <p className="lane__stats">
          <b>{lane.files}</b> file{lane.files === 1 ? '' : 's'} · <b>{lane.edits}</b> change{lane.edits === 1 ? '' : 's'} · <b>{lane.calls}</b> call{lane.calls === 1 ? '' : 's'}
        </p>
      </header>

      <div className="lane__track" ref={trackRef} onWheel={onUserScroll} onPointerDown={(e) => e.target === e.currentTarget && onUserScroll()}>
        {hidden > 0 && (
          <button className="lane__earlier" onClick={() => setShowAll(true)} title="Show every card in this lane">
            + {hidden} earlier step{hidden === 1 ? '' : 's'}
          </button>
        )}
        {visible.length === 0 && <div className="lane__empty">No files yet — its cards appear here as it works.</div>}
        {visible.map((step, i) => {
          const live = step.calls.some(isLive);
          const changed = step.row.edits || step.row.writes;
          return (
            <div className="lane__step" key={step.id} data-step={step.id}>
              <Arrow n={hidden + i + 1} live={live} title={`Step ${hidden + i + 1} of this process's path`} />
              <div className="lane__col">
                <div className="lane__card">
                  <TargetCard row={step.row} calls={step.calls} activity={activity} sig={`${cardSig(step.row, step.calls)}|lane`} />
                </div>
                {changed && step.row.path ? <Affects step={step} composition={composition} activity={activity} now={now} /> : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * @param {object} props
 * @param {object} [props.activity] one run: a lane per agent inside it
 * @param {Array<{id:string, activity:object|null, label:string, glyph:string, status?:string}>} [props.sources]
 *   a crew: several runs side by side. Each run's main agent takes the crew
 *   member's name and mark; a run that has not touched anything yet still gets
 *   its lane, so every agent of the crew is on screen from the moment it starts.
 */
export default function LanesView({ activity, sources, version, composition }) {
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(Date.now());
  const lanes = useMemo(() => {
    if (!sources) return activity ? buildLanes(activity).map((l) => ({ ...l, activity })) : [];
    const all = [];
    for (const src of sources) {
      const built = src.activity ? buildLanes(src.activity) : [];
      if (!built.some((l) => l.key === 'main')) {
        built.unshift({ key: 'main', agent: { key: 'main', label: src.label, glyph: src.glyph, status: 'idle', lastCall: null }, steps: [], files: 0, live: false, lastAt: 0, edits: 0, calls: 0 });
      }
      for (const lane of built) {
        const own = lane.key === 'main';
        all.push({
          ...lane,
          key: `${src.id}:${lane.key}`,
          activity: src.activity || { calls: {}, targets: {}, cwd: null },
          label: own ? src.label : `${lane.agent.label} (of ${src.label})`,
          glyph: own ? src.glyph : lane.agent.glyph,
          status: own ? src.status : null,
          crew: true,
          busy: own && (src.status === 'busy' || src.status === 'starting'),
        });
      }
    }
    // A crew keeps the order its agents started in: planner, then the builders
    // and reviewers as they were brought in. Re-sorting by activity would shuffle
    // the lanes every time one of them took a step.
    return all;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, sources, version]);

  // "affects" arrows cool down with time, not events: tick while one is fresh.
  const anyFresh = lanes.some((l) => l.steps.some((s) => (s.row.edits || s.row.writes) && Date.now() - s.row.lastAt < FLOW_MS));
  useEffect(() => {
    if (!anyFresh) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyFresh]);
  useEffect(() => setNow(Date.now()), [version]);

  if (!activity && !sources) return null;
  const active = lanes.filter((l) => l.crew || l.steps.length || l.agent.status === 'working');
  const idle = lanes.length - active.length;

  return (
    <div className="lanes">
      <div className="lanes__bar">
        <span className="lanes__legend">
          <i className="lanes__lg" /> the path each process takes, in order
          <i className="lanes__lg lanes__lg--affects" /> a change reaches the files importing it
        </span>
        <button className={`flow__btn${follow ? ' is-on' : ''}`} onClick={() => setFollow((f) => !f)} title="Keep each lane's current card in view">
          Follow
        </button>
      </div>
      <div className="lanes__list">
        {active.map((lane) => (
          <Lane
            key={lane.key}
            lane={lane}
            composition={composition}
            now={now}
            follow={follow}
            onUserScroll={() => setFollow(false)}
          />
        ))}
        {active.length === 0 && <p className="lanes__empty">{sources ? 'No agent has started yet.' : 'No process has touched a file yet.'}</p>}
        {idle > 0 && (
          <p className="lanes__idle">
            {idle} other process{idle === 1 ? '' : 'es'} touched no files.
          </p>
        )}
      </div>
    </div>
  );
}
