import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { TargetCard, callsByTarget, cardSig } from './CardView';
import { describeCall, agentModelLine, agentTaskLine } from '../lib/activity';

/**
 * Flow: the cards, laid out as a directed graph of where change travels.
 *
 *     agents  ──touch──▶  files they work on  ──affects──▶  files that import them  ──▶ …
 *
 * Read left to right. An agent links to every card it touched; the link flows
 * while the agent is working on it. When a file is edited, an arrow runs on to
 * every file that imports it -- and one level further -- because those are the
 * files the change can break. Each affected card names the exact import line
 * that ties it to the change, so the path is visible, not just implied.
 *
 * Cards are DOM and edges are one SVG, both inside a single pan/zoom "world".
 * Positions come from a deterministic layered layout, and both cards and edge
 * paths transition to new positions (CSS `d` transitions in Chromium), so the
 * graph rearranges smoothly as it grows instead of jumping.
 */

const COL_W = 330;
const COL_GAP = 150;
const H = { agent: 150, file: 232, affected: 112, more: 56 };
const ROW_GAP = 22;
/** Between the wrapped sub-columns of one rank (room for arrowheads and loops). */
const SUB_GAP = 56;
/** Space kept clear around a fitted graph, and above it for the column headings. */
const FIT_PAD = 60;
const HEAD_H = 40;
/** Below this zoom the dense cards can't be read, so the default camera won't go lower. */
const READABLE = 0.7;
/** Files shown as full cards; the rest collapse into a "+N more" node. */
const MAX_TOUCHED = 12;
const MAX_DEPENDENTS = 6;
const MAX_PER_LEVEL = 16;
/** Levels of knock-on shown after the touched files. */
const DEPTH = 2;
/** How long after an edit its arrows keep flowing. */
const FLOW_MS = 7000;

const base = (p) => (p ? String(p).split('/').pop() : '');
const isLive = (c) => c.endedAt == null;

function relDir(path, cwd) {
  if (!path) return '';
  const dir = path.slice(0, path.length - base(path).length - 1);
  if (cwd && dir.toLowerCase().startsWith(cwd.toLowerCase())) return dir.slice(cwd.length).replace(/^\//, '') || '.';
  return dir;
}

/** Strongest thing an agent did to a file: edits outrank writes outrank reads. */
const OP_RANK = { edit: 4, write: 4, search: 2, run: 2, web: 2, read: 1, shell: 0 };

function layout(activity, composition, view) {
  const groups = callsByTarget(activity);
  const nodes = new Map();
  const edges = [];
  const add = (n) => {
    nodes.set(n.id, n);
    return n;
  };

  // ---- rank 0: the agents that lead; rank 1 (when there are any): the agents they dispatched.
  // A dispatched agent has a column of its own and a line from whoever dispatched it, so the work it
  // does is seen to come from it, and it from its lead.
  const agents = activity.agentOrder.map((k) => activity.agents[k]);
  const leadOf = (a) => {
    if (a.key === 'main') return null;
    const call = a.parentCall ? activity.calls[a.parentCall] : null;
    if (call && activity.agents[call.agent] && call.agent !== a.key) return call.agent;
    // A crew member standing by, or a sub-agent whose starting call is not on record: the lead's.
    return (a.standby || a.parentCall) && activity.agents.main ? 'main' : null;
  };
  const dispatched = new Map(agents.map((a) => [a.key, leadOf(a)]).filter(([, lead]) => lead));
  const subRank = dispatched.size ? 1 : null;
  const fileRank = dispatched.size ? 2 : 1;
  for (const a of agents) add({ id: `agent:${a.key}`, kind: 'agent', rank: dispatched.has(a.key) ? subRank : 0, agent: a });
  for (const [key, lead] of dispatched) {
    const a = activity.agents[key];
    const call = a.parentCall ? activity.calls[a.parentCall] : null;
    edges.push({ id: `d:${lead}>${key}`, from: `agent:${lead}`, to: `agent:${key}`, kind: 'dispatch', live: a.status === 'working', idle: Boolean(a.standby), at: call?.startedAt || 0 });
  }

  // ---- rank 1: what the agents touched (real touches only; guesses are noise here)
  const live = (row) => (groups.get(row.key) || []).some(isLive);
  const changed = (row) => row.edits || row.writes;
  const all = Object.values(activity.targets).filter((r) => !r.guess);
  const chosen = all
    .slice()
    .sort((a, b) => live(b) - live(a) || Boolean(changed(b)) - Boolean(changed(a)) || b.lastAt - a.lastAt)
    .slice(0, MAX_TOUCHED);
  const chosenKeys = new Set(chosen.map((r) => r.key));
  // Every agent that worked is shown with at least the last thing it worked on, however long ago:
  // an agent with no line would read as one that did nothing.
  for (const a of agents) {
    const mine = all.filter((r) => (groups.get(r.key) || []).some((c) => c.agent === a.key));
    if (!mine.length || mine.some((r) => chosenKeys.has(r.key))) continue;
    const last = mine.sort((x, y) => y.lastAt - x.lastAt)[0];
    chosen.push(last);
    chosenKeys.add(last.key);
  }
  // Shown in order of first touch, so a card keeps its place as work goes on.
  chosen.sort((a, b) => a.firstAt - b.firstAt || a.key.localeCompare(b.key));
  for (const row of chosen) add({ id: row.key, kind: 'file', rank: fileRank, row, calls: groups.get(row.key) || [] });
  if (all.length > chosen.length) add({ id: 'more', kind: 'more', rank: fileRank, count: all.length - chosen.length });

  // Touch edges: agent -> each file it touched.
  for (const row of chosen) {
    const byAgent = new Map();
    for (const c of groups.get(row.key) || []) {
      const t = c.targets.find((x) => x.key === row.key);
      const cur = byAgent.get(c.agent) || { op: null, live: false, at: 0 };
      if (!cur.op || (OP_RANK[t?.op] || 0) > (OP_RANK[cur.op] || 0)) cur.op = t?.op;
      cur.live = cur.live || isLive(c);
      cur.at = Math.max(cur.at, c.startedAt);
      byAgent.set(c.agent, cur);
    }
    for (const [agentKey, info] of byAgent) {
      if (!nodes.has(`agent:${agentKey}`)) continue;
      edges.push({ id: `t:${agentKey}>${row.key}`, from: `agent:${agentKey}`, to: row.key, kind: 'touch', op: info.op, live: info.live, at: info.at });
    }
  }

  // ---- rank 2..: knock-on through imports, starting from what was changed
  if (composition?.ready) {
    let frontier = chosen.filter(changed).map((r) => ({ key: r.key, at: r.lastAt }));
    for (let depth = 1; depth <= DEPTH && frontier.length; depth++) {
      const next = [];
      let placed = 0;
      for (const src of frontier) {
        const importers = composition.importers.get(src.key) || [];
        for (const imp of importers.slice(0, depth === 1 ? MAX_DEPENDENTS : 3)) {
          const where = composition.where.get(`${imp}>${src.key}`) || null;
          const edge = { id: `a:${src.key}>${imp}`, from: src.key, to: imp, kind: 'affects', at: src.at, where, depth };
          if (nodes.has(imp)) {
            // Already on the map (touched itself, or reached another way): just link it.
            if (!edges.some((e) => e.id === edge.id)) edges.push(edge);
            continue;
          }
          if (placed >= MAX_PER_LEVEL) continue;
          placed++;
          add({
            id: imp,
            kind: 'affected',
            rank: fileRank + depth,
            path: composition.paths.get(imp),
            via: src.key,
            where,
            at: src.at,
            touched: chosenKeys.has(imp),
          });
          edges.push(edge);
          next.push({ key: imp, at: src.at });
        }
      }
      frontier = next;
    }
  }

  // ---- positions: columns, ordered by the average height of what feeds them
  const cols = new Map();
  for (const n of nodes.values()) {
    n.h = H[n.kind];
    if (!cols.has(n.rank)) cols.set(n.rank, []);
    cols.get(n.rank).push(n);
  }
  const incoming = new Map();
  for (const e of edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e.from);
  }
  const ranks = [...cols.keys()].sort((a, b) => a - b);

  // A rank taller than `maxH` wraps into side-by-side sub-columns (down, then
  // across, so first-touch order still reads naturally). One tall column of a
  // dozen cards would otherwise force Fit down to an unreadable sliver.
  const place = (maxH) => {
    for (const n of nodes.values()) n.y = null;
    const colInfo = new Map();
    let x = 0;
    let height = 0;
    for (const r of ranks) {
      const col = cols.get(r);
      if (r > fileRank) {
        const bary = (n) => {
          const ys = (incoming.get(n.id) || []).map((id) => nodes.get(id)).filter((p) => p && p.y != null).map((p) => p.y + p.h / 2);
          return ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : 0;
        };
        col.sort((a, b) => bary(a) - bary(b));
      }
      const subs = [[]];
      let h = 0;
      for (const n of col) {
        const cur = subs[subs.length - 1];
        if (cur.length && h + ROW_GAP + n.h > maxH) {
          subs.push([n]);
          h = n.h;
        } else {
          h += (cur.length ? ROW_GAP : 0) + n.h;
          cur.push(n);
        }
      }
      subs.forEach((sub, i) => {
        const total = sub.reduce((s, n) => s + n.h, 0) + ROW_GAP * (sub.length - 1);
        height = Math.max(height, total);
        let y = -total / 2;
        for (const n of sub) {
          n.x = x + i * (COL_W + SUB_GAP);
          n.y = y;
          y += n.h + ROW_GAP;
        }
      });
      const w = subs.length * COL_W + (subs.length - 1) * SUB_GAP;
      colInfo.set(r, { x, w });
      x += w + COL_GAP;
    }
    return { colInfo, width: x - COL_GAP, height };
  };

  // Pick the wrap height that lets the whole graph show at the largest zoom in
  // this viewport. Candidates are the heights of each column's first i cards;
  // tallest first, so a tie keeps fewer, longer columns.
  let maxH = Infinity;
  if (view?.w > 0 && view?.h > 0) {
    const cands = new Set();
    for (const col of cols.values()) {
      let h = 0;
      col.forEach((n, i) => {
        h += (i ? ROW_GAP : 0) + n.h;
        cands.add(h);
      });
    }
    let best = -1;
    for (const c of [...cands].sort((a, b) => b - a)) {
      const { width, height } = place(c);
      const k = Math.min(1, (view.w - FIT_PAD) / width, (view.h - FIT_PAD - HEAD_H) / (height + HEAD_H));
      if (k > best + 0.001) {
        best = k;
        maxH = c;
      }
    }
  }
  const { colInfo } = place(maxH);

  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const n of nodes.values()) {
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + COL_W);
    y1 = Math.max(y1, n.y + n.h);
  }
  // Room above for the column headings.
  const bounds = nodes.size ? { x0, y0: y0 - HEAD_H, x1, y1 } : null;
  // What each column is, for its heading.
  const heads = [{ rank: 0, label: dispatched.size ? 'Lead' : 'Agents', hint: '' }];
  if (subRank != null) heads.push({ rank: subRank, label: 'Dispatched agents', hint: ' ← sent by the lead' });
  heads.push({ rank: fileRank, label: 'Working on', hint: ' ← from agents' }, { rank: fileRank + 1, label: 'Affected (imports it)', hint: ' ← change flows in' }, { rank: fileRank + 2, label: 'Affected (2nd level)', hint: ' ← change flows in' });
  return { nodes, edges, groups, colInfo, bounds, heads };
}

/** A smooth S-curve between two cards: forwards, backwards, or a loop within one sub-column. */
function edgePath(a, b) {
  const y1 = a.y + a.h / 2;
  const y2 = b.y + b.h / 2;
  if (b.x >= a.x + COL_W) {
    const x1 = a.x + COL_W;
    const x2 = b.x - 6;
    const dx = (x2 - x1) * 0.5;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }
  if (b.x + COL_W <= a.x) {
    // Target sits to the left (a wrapped column): leave by the left edge, arrive on its right.
    const x1 = a.x;
    const x2 = b.x + COL_W + 6;
    const dx = (x1 - x2) * 0.5;
    return `M ${x1} ${y1} C ${x1 - dx} ${y1}, ${x2 + dx} ${y2}, ${x2} ${y2}`;
  }
  // Same sub-column (a touched file importing another touched file): loop out to the right.
  const x = a.x + COL_W;
  const bulge = 40 + Math.min(100, Math.abs(y2 - y1) * 0.15);
  return `M ${x} ${y1} C ${x + bulge} ${y1}, ${x + bulge} ${y2}, ${x + 6} ${y2}`;
}

function AgentNode({ agent, activity }) {
  const call = agent.lastCall ? activity.calls[agent.lastCall] : null;
  return (
    <div className={`fagent fagent--${agent.status}`}>
      <span className="fagent__glyph">{agent.glyph}</span>
      <div className="fagent__id">
        <strong title={agent.label}>{agent.label}</strong>
        <span>
          {agent.standby ? 'standing by' : agent.status === 'working' ? 'working' : agent.status}
          {agentModelLine(agent) && <b className="fagent__model">{agentModelLine(agent)}</b>}
        </span>
      </div>
      {!agent.standby && agentTaskLine(agent) && (
        <p className="fagent__task" title={agentTaskLine(agent)}>
          {agentTaskLine(agent)}
        </p>
      )}
      <p className="fagent__now">{call ? (agent.status === 'working' ? describeCall(call) : `last: ${describeCall(call)}`) : agent.standby ? agent.role || 'standing by' : agent.task || 'waiting'}</p>
    </div>
  );
}

function AffectedNode({ node, activity, now }) {
  const src = activity.targets[node.via];
  const fresh = now - node.at < FLOW_MS;
  return (
    <div className={`faff${fresh ? ' is-fresh' : ''}`}>
      <span key={node.at} className="tcard__flash" />
      <header className="faff__head">
        <Icon name="description" size={13} />
        <div className="faff__title">
          <h4 title={node.path}>{base(node.path)}</h4>
          <p title={node.path}>{relDir(node.path, activity.cwd)}</p>
        </div>
        <span className="faff__chip">affected</span>
      </header>
      <div className="faff__why">
        imports <b>{src ? base(src.path) : base(node.via)}</b>
        {node.where ? (
          <code title={node.where.snippet}>
            <span>L{node.where.line}</span> {node.where.snippet}
          </code>
        ) : (
          <code>via {base(node.via)}</code>
        )}
      </div>
    </div>
  );
}

export default function FlowView({ activity, version, composition }) {
  const viewRef = useRef(null);
  const [cam, setCam] = useState({ x: 0, y: 0, k: 0.8 });
  const [manual, setManual] = useState(false);
  const [follow, setFollow] = useState(true);
  /** Fit everything: the overview, until the user moves the camera. */
  const [overview, setOverview] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [full, setFull] = useState(false);
  const drag = useRef(null);

  const graph = useMemo(
    () => (activity ? layout(activity, composition, size) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activity, version, composition, size.w, size.h],
  );

  // The layout wraps to the viewport's shape, so it follows the pane's size
  // (window resizes, the agent panel, full screen).
  const hasGraph = Boolean(graph);
  useLayoutEffect(() => {
    const el = viewRef.current;
    if (!el) return undefined;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasGraph]);

  // Full screen: the view covers the whole app window (CSS, works everywhere),
  // and the browser goes full screen too where it allows it. Esc leaves both.
  const osFull = useRef(false);
  useEffect(() => {
    if (!full) return undefined;
    const onKey = (e) => e.key === 'Escape' && setFull(false);
    const onChange = () => {
      if (document.fullscreenElement) osFull.current = true;
      else if (osFull.current) {
        osFull.current = false;
        setFull(false);
      }
    };
    document.documentElement.classList.add('has-flow-full');
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.documentElement.classList.remove('has-flow-full');
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onChange);
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
      osFull.current = false;
    };
  }, [full]);
  const toggleFull = () => {
    if (!full) document.documentElement.requestFullscreen?.().catch(() => {});
    setFull(!full);
  };

  // Flowing arrows expire with time, not with events: tick while any is fresh.
  const anyFresh = graph ? graph.edges.some((e) => (e.kind === 'affects' && Date.now() - e.at < FLOW_MS) || e.live) : false;
  useEffect(() => {
    if (!anyFresh) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyFresh]);
  useEffect(() => setNow(Date.now()), [version]);

  // ---- camera
  /** The zoom at which the whole graph fits the view (capped at 1). */
  const fitK = useCallback(() => {
    const b = graph?.bounds;
    if (!b || !size.w || !size.h) return 1;
    return Math.min(1, (size.w - FIT_PAD) / (b.x1 - b.x0), (size.h - FIT_PAD) / (b.y1 - b.y0));
  }, [graph, size.w, size.h]);

  const fit = useCallback(() => {
    const b = graph?.bounds;
    if (!b || !size.w) return;
    const k = Math.max(0.1, fitK());
    setCam({ k, x: size.w / 2 - ((b.x0 + b.x1) / 2) * k, y: size.h / 2 - ((b.y0 + b.y1) / 2) * k });
  }, [graph, size.w, size.h, fitK]);

  /** Keep the graph on screen: centred on an axis where it fits, never panned past its edges where it doesn't. */
  const clamp = useCallback(
    (c) => {
      const b = graph?.bounds;
      if (!b) return c;
      const pad = 30;
      const axis = (pos, lo, hi, span) => {
        const len = (hi - lo) * c.k;
        if (len + 2 * pad <= span) return span / 2 - ((lo + hi) / 2) * c.k;
        return Math.min(pad - lo * c.k, Math.max(span - pad - hi * c.k, pos));
      };
      return { k: c.k, x: axis(c.x, b.x0, b.x1, size.w), y: axis(c.y, b.y0, b.y1, size.h) };
    },
    [graph, size.w, size.h],
  );

  // The default camera: the whole graph when it fits at a readable size.
  // Otherwise a readable zoom centred on the card being worked on -- or,
  // between steps, the one touched last. Fit always shows everything.
  useLayoutEffect(() => {
    if (!graph || !size.w) return;
    const files = [...graph.nodes.values()].filter((n) => n.kind === 'file');
    const focus =
      files.filter((n) => n.calls.some(isLive)).pop() || files.slice().sort((a, b) => b.row.lastAt - a.row.lastAt)[0];
    if (overview) {
      fit();
      return;
    }
    if (!focus || (manual && !follow)) {
      if (!manual) fit();
      return;
    }
    if (!manual && fitK() >= READABLE) {
      fit();
      return;
    }
    setCam((c) => {
      const k = manual ? c.k : READABLE;
      return clamp({ k, x: size.w / 2 - (focus.x + COL_W / 2) * k, y: size.h / 2 - (focus.y + focus.h / 2) * k });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, follow, manual, overview]);

  const onWheel = (e) => {
    const rect = viewRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    setCam((c) => {
      const k = Math.max(0.2, Math.min(2, c.k * Math.exp(-e.deltaY * 0.0015)));
      return { k, x: mx - ((mx - c.x) / c.k) * k, y: my - ((my - c.y) / c.k) * k };
    });
    setManual(true);
    setFollow(false);
    setOverview(false);
  };
  const onPointerDown = (e) => {
    // Let clicks inside a card (its step buttons, its scroll) work normally.
    if (e.target.closest('.flow__node')) return;
    drag.current = { x: e.clientX, y: e.clientY, cam };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    const d = drag.current;
    if (!d) return;
    setCam({ ...d.cam, x: d.cam.x + e.clientX - d.x, y: d.cam.y + e.clientY - d.y });
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) {
      setManual(true);
      setFollow(false);
      setOverview(false);
    }
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  if (!graph) return null;
  const { nodes, edges, groups } = graph;

  return (
    <div
      className={`flow${drag.current ? ' is-dragging' : ''}${full ? ' is-full' : ''}`}
      ref={viewRef}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={(e) => {
        if (!e.target.closest('.flow__node')) {
          setManual(false);
          setOverview(true);
        }
      }}
    >
      <div className="flow__world" style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})` }}>
        <svg className="flow__edges" width="1" height="1">
          <defs>
            <marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="rgba(255,255,255,0.75)" />
            </marker>
            <marker id="flow-arrow-dim" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="rgba(255,255,255,0.3)" />
            </marker>
          </defs>
          {edges.map((e) => {
            const a = nodes.get(e.from);
            const b = nodes.get(e.to);
            if (!a || !b) return null;
            const d = edgePath(a, b);
            const fresh = e.kind === 'affects' && now - e.at < FLOW_MS;
            const active = e.live || fresh;
            const strong = e.kind === 'touch' && (e.op === 'edit' || e.op === 'write');
            const cls = [
              'flow__edge',
              `flow__edge--${e.kind}`,
              strong ? 'is-strong' : '',
              active ? 'is-active' : '',
              e.kind === 'affects' && e.depth > 1 ? 'is-far' : '',
              e.kind === 'dispatch' && e.idle ? 'is-idle' : '',
            ].join(' ');
            return (
              <g key={e.id}>
                <path className={cls} style={{ d: `path("${d}")` }} d={d} markerEnd={`url(#${active || strong ? 'flow-arrow' : 'flow-arrow-dim'})`} />
                {/* Particles riding the edge: the change travelling. Re-keyed per
                    event so a new edit restarts them from the source. */}
                {active &&
                  [0, 0.33, 0.66].map((off) => (
                    <circle key={`${e.at}-${off}`} r={e.kind === 'affects' ? 3 : 2.4} className="flow__spark">
                      <animateMotion dur={e.kind === 'affects' ? '1.4s' : '1.1s'} repeatCount="indefinite" begin={`${-off * 1.2}s`} path={d} />
                    </circle>
                  ))}
              </g>
            );
          })}
        </svg>

        {[...nodes.values()].map((n) => (
          <div
            key={n.id}
            className={`flow__node flow__node--${n.kind}`}
            style={{ transform: `translate(${n.x}px, ${n.y}px)`, width: COL_W, height: n.h }}
          >
            {n.kind === 'agent' && <AgentNode agent={n.agent} activity={activity} />}
            {n.kind === 'file' && (
              <TargetCard row={n.row} calls={n.calls} activity={activity} dense sig={`${cardSig(n.row, groups.get(n.id) || [])}|d`} />
            )}
            {n.kind === 'affected' && <AffectedNode node={n} activity={activity} now={now} />}
            {n.kind === 'more' && (
              <div className="fmore">
                + {n.count} more file{n.count === 1 ? '' : 's'} touched — see Cards for all of them
              </div>
            )}
          </div>
        ))}

        {/* Column headings, so the direction of travel reads at a glance. */}
        {(graph.heads || []).map(({ rank: r, label, hint }) => {
          const col = [...nodes.values()].filter((n) => n.rank === r);
          const info = graph.colInfo.get(r);
          if (!col.length || !info) return null;
          const top = Math.min(...col.map((n) => n.y));
          return (
            <div key={label} className="flow__colhead" style={{ transform: `translate(${info.x}px, ${top - 34}px)`, width: info.w }}>
              {label}
              {hint && <span>{hint}</span>}
            </div>
          );
        })}
      </div>

      <div className="flow__hud">
        <span className="flow__legend">
          <i className="flow__lg flow__lg--dispatch" /> lead sends an agent
          <i className="flow__lg flow__lg--touch" /> agent works on
          <i className="flow__lg flow__lg--affects" /> change flows to importer
        </span>
        <button className={`flow__btn${follow ? ' is-on' : ''}`} onClick={() => {
            setFollow((f) => !f);
            setOverview(false);
          }} title="Keep the card being worked on centred">
          Follow
        </button>
        <button
          className={`flow__btn${overview ? ' is-on' : ''}`}
          onClick={() => {
            setManual(false);
            setFollow(false);
            setOverview(true);
          }}
          title="Fit everything (or double-click the background)"
        >
          Fit
        </button>
        <button className={`flow__btn flow__btn--icon${full ? ' is-on' : ''}`} onClick={toggleFull} title={full ? 'Leave full screen (Esc)' : 'Full screen'}>
          <Icon name={full ? 'fullscreenExit' : 'fullscreen'} size={15} />
        </button>
      </div>
      {!composition?.ready && <div className="flow__note">Reading the project’s imports… affected files appear once it is done.</div>}
    </div>
  );
}
