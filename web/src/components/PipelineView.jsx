import React, { useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import LanesView from './LanesView';
import { api } from '../lib/api';
import { describeCall } from '../lib/activity';
import { reachOf, screenOf } from '../lib/reach';

/**
 * A team run, live: the workflow as a graph, the agents' work below it, and
 * the owner's decisions beside it.
 *
 *   [Planner] -> [Researcher] -> [Copywriter] -> ... -> [Owner gate] -> [Publisher] -> ...
 *
 * The graph is the manifest's workflow. Each node shows what that step is
 * doing now -- waiting, working, done, needs you -- and how many times it has
 * run; each edge the run actually took is lit, the one being travelled right
 * now flows, and loops (a brand-guard fix, a change at the gate) curve back
 * above the line. Under it, one lane per agent run shows the files that agent
 * is reading and writing, as it happens.
 */

const NODE_W = 132;
const NODE_H = 66;
const GAP_X = 46;
const GAP_Y = 22;
const PAD = 30;
/** The "outside world" band under the workflow: one pill per site or service the team reached. */
const EP_W = 158;
const EP_H = 42;
const EP_GAP = 14;
const BAND_TOP = 34;
/** How long a reply keeps travelling back along its line after a call returns. */
const BACK_MS = 1800;

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

/**
 * What every step's agent is doing, folded from the same live activity the
 * lanes use: per workflow node the call in flight and how many calls it has
 * made, and per outside endpoint who reached it, how often, and whether a call
 * is out right now.
 */
function liveModel(p, activityOf) {
  const nodes = {};
  const ends = new Map();
  let screen = null;
  const now = Date.now();
  for (const s of p.steps) {
    if (s.kind === 'script') {
      // The Fabricator: a script, its latest output line is what it is doing now.
      const n = nodes[s.node] || (nodes[s.node] = { calls: 0, now: null, nowId: null });
      if (s.status === 'working') {
        n.now = s.now || 'working…';
        n.nowId = `${s.n}:${s.now}`;
      }
      continue;
    }
    const act = s.runId && activityOf(s.runId);
    if (!act) continue;
    const n = nodes[s.node] || (nodes[s.node] = { calls: 0, now: null, nowId: null });
    for (const id of act.callOrder) {
      const c = act.calls[id];
      if (!c) continue;
      n.calls++;
      const r = reachOf(c);
      const open = c.endedAt == null && s.status === 'working';
      if (open) {
        n.now = r ? `${r.label}: ${r.detail}` : describeCall(c) || c.tool;
        n.nowId = id;
      }
      if (!r) continue;
      let e = ends.get(r.key);
      if (!e) {
        e = { ...r, count: 0, errors: 0, live: 0, first: c.startedAt, lastAt: 0, links: new Map() };
        ends.set(r.key, e);
      }
      e.count++;
      if (c.status === 'error') e.errors++;
      if ((c.endedAt || c.startedAt) >= e.lastAt) {
        e.lastAt = c.endedAt || c.startedAt;
        e.detail = r.detail;
        e.commits = r.commits;
      }
      const link = e.links.get(s.node) || { count: 0, live: false, back: 0, error: false };
      link.count++;
      if (open) {
        link.live = true;
        e.live++;
        e.detail = r.detail;
        e.commits = r.commits;
      } else if (c.endedAt && now - c.endedAt < BACK_MS) {
        link.back = Math.max(link.back, c.endedAt);
        link.error = c.status === 'error';
      }
      e.links.set(s.node, link);
      if (r.kind === 'social') {
        const sc = screenOf(c);
        if (sc && (!screen || sc.at >= screen.at)) screen = { ...sc, detail: r.detail, agent: s.agentName };
      }
    }
  }
  const endpoints = [...ends.values()].sort((a, b) => a.first - b.first);
  return { nodes, endpoints, screen };
}

/** Columns by longest path from the start, ignoring loops: the flow reads left to right. */
function layout(graph) {
  const forward = graph.edges.filter((e) => !e.loop);
  const rank = new Map([[graph.start, 0]]);
  for (let pass = 0; pass < graph.nodes.length; pass++) {
    for (const e of forward) {
      if (!rank.has(e.from)) continue;
      const r = rank.get(e.from) + 1;
      if (!rank.has(e.to) || rank.get(e.to) < r) rank.set(e.to, r);
    }
  }
  for (const n of graph.nodes) if (!rank.has(n.id)) rank.set(n.id, 0);
  const cols = new Map();
  for (const n of graph.nodes) {
    const r = rank.get(n.id);
    if (!cols.has(r)) cols.set(r, []);
    cols.get(r).push(n.id);
  }
  const tallest = Math.max(...[...cols.values()].map((c) => c.length));
  const height = PAD * 2 + 34 + tallest * NODE_H + (tallest - 1) * GAP_Y;
  const pos = new Map();
  for (const [r, ids] of cols) {
    const colH = ids.length * NODE_H + (ids.length - 1) * GAP_Y;
    ids.forEach((id, i) => pos.set(id, { x: PAD + r * (NODE_W + GAP_X), y: 34 + PAD + (tallest * NODE_H + (tallest - 1) * GAP_Y - colH) / 2 + i * (NODE_H + GAP_Y) }));
  }
  const width = PAD * 2 + (Math.max(...cols.keys()) + 1) * (NODE_W + GAP_X) - GAP_X;
  return { pos, width, height };
}

function edgePath(a, b, loop) {
  if (!loop && b.x > a.x) {
    const x1 = a.x + NODE_W;
    const y1 = a.y + NODE_H / 2;
    const x2 = b.x - 4;
    const y2 = b.y + NODE_H / 2;
    const dx = (x2 - x1) / 2;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }
  // Back to an earlier step: an arc over the top.
  const x1 = a.x + NODE_W / 2;
  const x2 = b.x + NODE_W / 2;
  const top = Math.min(a.y, b.y) - 12 - Math.min(26, Math.abs(x1 - x2) / 14);
  return `M ${x1} ${a.y} C ${x1} ${top}, ${x2} ${top}, ${x2} ${b.y - 4}`;
}

const STATE_LABEL = { waiting: 'waiting', working: 'working', done: 'done', failed: 'failed', stopped: 'stopped', gate: 'needs you', passed: 'approved', skipped: 'not needed', standby: 'standing by' };

function nodeState(p, node) {
  // Tentacode is getting something ready for this step (the browser operator) before its agent starts.
  if (p.preparing && p.preparing.node === node.id) return 'working';
  const steps = p.steps.filter((s) => s.node === node.id);
  const last = steps[steps.length - 1];
  if (node.kind === 'gate') {
    if (p.status === 'awaiting_gate' && p.gate && p.gate.node === node.id) return 'gate';
    if (p.taken.some((t) => t.from === node.id)) return 'passed';
    return 'waiting';
  }
  if (!last) return p.status === 'done' || p.status === 'stopped' ? 'skipped' : 'waiting';
  return last.status;
}

/** Endpoints in rows under the workflow, centred, wrapping when there are many. */
function bandLayout(endpoints, width, top) {
  const perRow = Math.max(1, Math.floor((width - PAD * 2 + EP_GAP) / (EP_W + EP_GAP)));
  const pos = new Map();
  endpoints.forEach((e, i) => {
    const row = Math.floor(i / perRow);
    const inRow = Math.min(perRow, endpoints.length - row * perRow);
    const rowW = inRow * EP_W + (inRow - 1) * EP_GAP;
    const x0 = (width - rowW) / 2;
    pos.set(e.key, { x: x0 + (i % perRow) * (EP_W + EP_GAP), y: top + BAND_TOP + row * (EP_H + EP_GAP) });
  });
  const rows = Math.ceil(endpoints.length / perRow);
  return { pos, height: endpoints.length ? BAND_TOP + rows * (EP_H + EP_GAP) + 8 : 0 };
}

/** From an agent's node down to an endpoint it reached. */
function reachPath(a, b) {
  const x1 = a.x + NODE_W / 2;
  const y1 = a.y + NODE_H;
  const x2 = b.x + EP_W / 2;
  const y2 = b.y;
  const dy = Math.max(30, (y2 - y1) / 2);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

/** Packets on a line: out to the endpoint while the call is out, back once it answers. */
function Packets({ d, back, error }) {
  if (back) {
    return (
      <circle key={`back${back}`} r={3.2} className={`pipe-packet is-back${error ? ' is-error' : ''}`}>
        <animateMotion dur="0.9s" repeatCount="2" path={d} keyPoints="1;0" keyTimes="0;1" calcMode="linear" />
      </circle>
    );
  }
  return (
    <>
      <circle r={3.2} className="pipe-packet">
        <animateMotion dur="1.1s" repeatCount="indefinite" path={d} />
      </circle>
      <circle r={2.4} className="pipe-packet is-trail">
        <animateMotion dur="1.1s" begin="0.55s" repeatCount="indefinite" path={d} />
      </circle>
    </>
  );
}

const KIND_LABEL = { web: 'web', site: 'site', social: 'account', mcp: 'service' };

function FlowGraph({ p, live }) {
  const { pos, width, height: flowH } = useMemo(() => layout(p.graph), [p.graph]);
  const band = bandLayout(live.endpoints, width, flowH - PAD + 6);
  const height = flowH + band.height;
  const boxRef = useRef(null);
  // Keep the step that is working (or waiting for you) in view as the run moves along.
  const focus = p.graph.nodes.find((n) => ['working', 'gate'].includes(nodeState(p, n)));
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !focus) return;
    const at = pos.get(focus.id);
    const scale = box.scrollWidth / width;
    box.scrollTo({ left: Math.max(0, (at.x + NODE_W / 2) * scale - box.clientWidth / 2), behavior: 'smooth' });
  }, [focus && focus.id, pos, width]);
  const taken = new Set(p.taken.map((t) => `${t.from}>${t.to}`));
  const last = p.taken[p.taken.length - 1];
  const current = p.status === 'running' && last ? `${last.from}>${last.to}` : null;
  return (
    <div className="pipe-graph" ref={boxRef}>
      {/* Scaled to fit the panel, down to a size the labels stay readable at; wider than that, it scrolls. */}
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', minWidth: Math.round(width * 0.74), height: 'auto', maxHeight: height }} role="img" aria-label="The team's workflow, live">
        <defs>
          <marker id="pipe-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="currentColor" />
          </marker>
        </defs>

        {/* The outside world: where the agents' calls went. Drawn first, so the lines pass under the nodes. */}
        {live.endpoints.length > 0 && (
          <text className="pipe-band__label" x={PAD} y={flowH - PAD + 6 + BAND_TOP - 12}>
            Outside world · what the agents reached
          </text>
        )}
        {live.endpoints.map((e) =>
          [...e.links].map(([node, link]) => {
            const a = pos.get(node);
            const b = band.pos.get(e.key);
            if (!a || !b) return null;
            const d = reachPath(a, b);
            const cls = ['pipe-reach', link.live ? 'is-live' : '', link.back ? 'is-back' : '', e.kind === 'social' ? 'is-social' : '', link.live && e.commits ? 'is-commit' : ''].join(' ');
            return (
              <g key={`${e.key}<${node}`}>
                <path className={cls} d={d}>
                  <title>{`${node} → ${e.label}: ${link.count} call${link.count === 1 ? '' : 's'}`}</title>
                </path>
                {(link.live || link.back > 0) && <Packets d={d} back={link.live ? 0 : link.back} error={link.error} />}
              </g>
            );
          }),
        )}

        {p.graph.edges.map((e) => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b) return null;
          const key = `${e.from}>${e.to}`;
          const d = edgePath(a, b, e.loop);
          const off = p.pathway && !(p.pathway.nodes.includes(e.from) && p.pathway.nodes.includes(e.to));
          const cls = ['pipe-edge', e.loop ? 'is-loop' : '', taken.has(key) ? 'is-taken' : '', key === current ? 'is-current' : '', off ? 'is-off' : ''].join(' ');
          const carried = key === current && e.carries ? clip(e.carries.split(/[,+]/)[0].trim(), 18) : null;
          return (
            <g key={key}>
              <path className={cls} d={d} markerEnd="url(#pipe-arrow)">
                <title>{`${e.from} → ${e.to}${e.when ? ` (when ${e.when})` : ''}${e.carries ? `, carries ${e.carries}` : ''}`}</title>
              </path>
              {/* The hand-over, riding the edge into the step that is working on it. */}
              {carried && (
                <g className="pipe-carry">
                  <rect x={-carried.length * 3.1 - 7} y={-9} width={carried.length * 6.2 + 14} height={18} rx={9} />
                  <text textAnchor="middle" y={3.5}>
                    {carried}
                  </text>
                  <animateMotion dur="2.6s" repeatCount="indefinite" path={d} />
                </g>
              )}
            </g>
          );
        })}

        {p.graph.nodes.map((n) => {
          const at = pos.get(n.id);
          const state = nodeState(p, n);
          const visits = p.visits[n.id] || 0;
          const ln = live.nodes[n.id];
          const third =
            state === 'working'
              ? ln?.now || (p.preparing?.node === n.id ? p.preparing.text : 'thinking…')
              : state === 'standby'
                ? 'loaded, waiting for work'
                : ln?.calls
                  ? `${ln.calls} tool call${ln.calls === 1 ? '' : 's'}`
                  : '';
          return (
            <g key={n.id} className={`pipe-node pipe-node--${state} pipe-node--${n.kind}${p.pathway && !p.pathway.nodes.includes(n.id) ? ' pipe-node--off' : ''}`} transform={`translate(${at.x} ${at.y})`}>
              <rect width={NODE_W} height={NODE_H} rx={n.kind === 'gate' ? 29 : 6} />
              {/* One flash per tool call: the node visibly ticks as the agent acts. */}
              {state === 'working' && ln?.nowId && <rect key={ln.nowId} className="pipe-node__ping" width={NODE_W} height={NODE_H} rx={6} />}
              <text className="pipe-node__name" x={NODE_W / 2} y={21} textAnchor="middle">
                {clip(n.label, 19)}
              </text>
              <text className="pipe-node__state" x={NODE_W / 2} y={37} textAnchor="middle">
                {STATE_LABEL[state] || state}
                {visits > 1 ? ` · ×${visits}` : ''}
              </text>
              {third && (
                <text className={`pipe-node__now${state === 'working' ? ' is-live' : ''}`} x={NODE_W / 2} y={54} textAnchor="middle">
                  <title>{third}</title>
                  {clip(third, 24)}
                </text>
              )}
            </g>
          );
        })}

        {live.endpoints.map((e) => {
          const at = band.pos.get(e.key);
          const cls = ['pipe-ep', `pipe-ep--${e.kind}`, e.live ? 'is-live' : '', e.live && e.commits ? 'is-commit' : '', e.errors ? 'has-errors' : ''].join(' ');
          return (
            <g key={e.key} className={cls} transform={`translate(${at.x} ${at.y})`}>
              <title>{`${e.label} (${KIND_LABEL[e.kind]}): ${e.count} call${e.count === 1 ? '' : 's'}${e.errors ? `, ${e.errors} failed` : ''}\nlast: ${e.detail}`}</title>
              <rect width={EP_W} height={EP_H} rx={EP_H / 2} />
              <text className="pipe-ep__name" x={EP_W / 2} y={17} textAnchor="middle">
                {clip(e.label, 22)}
              </text>
              <text className="pipe-ep__detail" x={EP_W / 2} y={32} textAnchor="middle">
                {e.live ? clip(e.detail, 26) : `${e.count} call${e.count === 1 ? '' : 's'}${e.errors ? ` · ${e.errors} failed` : ''}`}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** What the ZeroTouch operator last saw on the account: the page, as the agent sees it. */
function LiveScreen({ p, screen }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [screen.at]);
  const src = screen.path ? `/api/pipelines/${p.id}/file?path=${encodeURIComponent(screen.path)}&t=${screen.at}` : null;
  return (
    <div className="pipe-screen">
      <p className="pipe-screen__head">
        <span className="crew-mark is-live">◆</span> Live view · what {screen.agent} sees
      </p>
      {src && !broken ? (
        <a href={src} target="_blank" rel="noreferrer">
          <img src={src} alt="The account's page, as the operator last saw it" onError={() => setBroken(true)} />
        </a>
      ) : (
        <p className="crew-hint">No picture of the page yet{screen.path ? ' (add the screenshot to live_views in tentacode.json to show it here)' : ''}.</p>
      )}
      <p className="pipe-screen__meta">
        {screen.url && <code>{clip(screen.url, 64)}</code>}
        <span>
          {screen.detail}
          {screen.status ? ` · ${screen.status}` : ''} · {new Date(screen.at).toLocaleTimeString()}
        </span>
      </p>
    </div>
  );
}

function Gate({ p, onChange }) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pkg = p.gate.package;
  const src = (f) => `/api/pipelines/${p.id}/file?path=${encodeURIComponent(f)}`;
  // A team's own gate (a flow's package) brings its own words; a publishing gate keeps the usual ones.
  const own = Boolean(p.gate.file);
  const has = (id) => p.graph.nodes.some((n) => n.id === id);
  const isMedia = (f) => /\.(png|jpe?g|gif|webp|svg|mp4|mov|webm|m4v)$/i.test(f);
  const media = pkg.files.filter(isMedia);
  const docs = pkg.files.filter((f) => !isMedia(f));
  const decide = async (decision) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.decidePipeline(p.id, decision, feedback);
      setFeedback('');
      onChange(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pipe-gate">
      <h3>
        <Icon name="warning" size={14} /> {own ? `Your decision: ${pkg.title || 'approve or cancel'}` : 'Your decision: nothing is published until you approve'}
      </h3>
      {docs.length > 0 && (
        <ul className="pipe-gate__files">
          {docs.map((f) => (
            <li key={f}>
              <a href={src(f)} target="_blank" rel="noreferrer" title={f}>
                <Icon name="description" size={13} /> {f.replace(/\\/g, '/').split('/').slice(-2).join('/')}
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="pipe-gate__pics">
        {media.map((f, i) =>
          /\.(mp4|mov|webm|m4v)$/i.test(f) ? (
            // A video plays right here (sound on with its controls); it is not a link.
            <div key={f} className="pipe-gate__video" title={f}>
              <video src={src(f)} controls playsInline preload="metadata" aria-label={`Video ${i + 1}`} />
              <span>{i + 1}</span>
            </div>
          ) : (
            <a key={f} href={src(f)} target="_blank" rel="noreferrer" title={f}>
              <img src={src(f)} alt={`Picture ${i + 1}`} />
              <span>{i + 1}</span>
            </a>
          ),
        )}
      </div>
      <p className="pipe-gate__label">{pkg.caption_label || 'Caption, exactly as it will be posted'}</p>
      <pre className="pipe-gate__caption">{pkg.caption}</pre>
      {pkg.sources.length > 0 && (
        <details>
          <summary>{pkg.sources.length} source{pkg.sources.length === 1 ? '' : 's'}</summary>
          <ul>
            {pkg.sources.map((s) => (
              <li key={s}>
                <a href={s} target="_blank" rel="noreferrer">
                  {s}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="pipe-gate__meta">
        {own
          ? `${pkg.files.length} file${pkg.files.length === 1 ? '' : 's'} · checks: ${p.gate.qa.verdict} · hash ${pkg.content_hash.slice(0, 12)}…`
          : `${pkg.files.length} picture${pkg.files.length === 1 ? '' : 's'} · ${pkg.audience} · brand guard: ${p.gate.qa.verdict} · hash ${pkg.content_hash.slice(0, 12)}…`}
      </p>
      {error && <div className="notice notice--error">{error}</div>}
      {(has('copywriter') || has('designer')) && (
        <textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={2} placeholder="To ask for a change, say what should change…" />
      )}
      <div className="pipe-gate__btns">
        <button className="btn btn--primary" disabled={busy} onClick={() => decide('approve')}>
          <Icon name="check" size={14} /> {pkg.approve_label || 'Approve and publish'}
        </button>
        {has('copywriter') && (
          <button className="btn" disabled={busy || !feedback.trim()} onClick={() => decide('change_text')}>
            Change the words
          </button>
        )}
        {has('designer') && (
          <button className="btn" disabled={busy || !feedback.trim()} onClick={() => decide('change_design')}>
            Change the design
          </button>
        )}
        <button className="btn" disabled={busy} onClick={() => decide('cancel')}>
          Cancel
        </button>
      </div>
      {!own && <p className="crew-hint">Approving starts the publisher. Each step that commits something on the account will still ask you, in the panel below.</p>}
    </div>
  );
}

function Ask({ run, onAnswer }) {
  const [busy, setBusy] = useState(false);
  const q = run.pendingPermission;
  const input = q.input || {};
  const what = input.command || input.file_path || input.url || JSON.stringify(input);
  const answer = async (behavior) => {
    setBusy(true);
    try {
      await onAnswer(run.id, q.requestId, behavior, q.input);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="crew-ask">
      <p>
        <Icon name="warning" size={13} /> {run.meta?.agent?.name || 'An agent'} is asking to use {q.toolName}
      </p>
      <code>{String(what).slice(0, 600)}</code>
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

const STATUS = { running: 'Working', awaiting_gate: 'Needs your decision', done: 'Done', attention: 'Needs you', failed: 'Stopped with a problem', stopped: 'Stopped' };

export default function PipelineView({ p, runs, activityOf, activityVersion, composition, onChange, onAnswer, onOpenRun, onSeedRun }) {
  const runById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  // Steps that finished before this page was opened: fetch what they did.
  const stepRuns = p.steps.map((s) => s.runId).join(',');
  useEffect(() => {
    if (!onSeedRun) return;
    for (const id of stepRuns.split(',')) if (id) onSeedRun(id);
  }, [stepRuns, onSeedRun]);
  const sources = p.steps.filter((s) => s.runId).map((s) => ({
    id: s.runId,
    activity: activityOf(s.runId),
    label: `${s.n} · ${s.agentName}`,
    glyph: s.glyph,
    status: runById.get(s.runId)?.status || s.status,
  }));
  const asking = p.steps.map((s) => runById.get(s.runId)).filter((r) => r && r.pendingPermission);
  const working = p.steps.filter((s) => s.status === 'working');
  const [, setTick] = useState(0);
  useEffect(() => {
    if (p.status !== 'running') return undefined;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [p.status]);
  const secs = (s) => Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000);
  // Recomputed on every activity event, so the graph moves with each tool call.
  const live = liveModel(p, activityOf);

  return (
    <div className="pipe">
      <div className="pipe__top">
        <FlowGraph p={p} live={live} />
        <aside className="pipe__side">
          <p className="pipe__status">
            <span className={`crew-status crew-status--${p.status === 'awaiting_gate' ? 'awaiting_approval' : p.status}`}>{STATUS[p.status] || p.status}</span>
            <span>${p.costUsd.toFixed(2)}</span>
            <span>{p.steps.length} steps</span>
          </p>
          {p.pathway && (
            <p className="pipe__pathway" title="This run follows a saved route through the team's graph; the rest of the graph is dimmed.">
              <Icon name="route" size={13} /> Pathway: <b>{p.pathway.name}</b> · {p.pathway.nodes.length} steps
            </p>
          )}
          {p.error && <div className="notice notice--error">{p.error}</div>}
          {p.steps.length > 0 && ['done', 'stopped', 'failed', 'attention', 'awaiting_gate'].includes(p.status) && (
            <button
              className="btn"
              title="Keep the route this run took through the team's graph, so the same kind of task can follow it again"
              onClick={() => {
                const name = window.prompt('Name this pathway', (p.pathway && p.pathway.name) || (p.template && p.template.name) || '');
                if (name === null) return;
                api
                  .savePathway(p.id, name)
                  .then((r) => onChange(r.run))
                  .catch((err) => window.alert(err.message));
              }}
            >
              <Icon name="route" size={14} /> {p.pathway ? 'Update the pathway' : 'Save as pathway'}
            </button>
          )}
          {p.status === 'attention' && p.steps[p.steps.length - 1]?.status === 'done' && (
            <button className="btn" onClick={() => api.retryPipeline(p.id, '').then(onChange).catch((err) => window.alert(err.message))}>
              <Icon name="playArrow" size={14} /> Continue after {p.steps[p.steps.length - 1].agentName}
            </button>
          )}
          {['failed', 'attention', 'stopped'].includes(p.status) && ['failed', 'stopped'].includes(p.steps[p.steps.length - 1]?.status) && (
            <button className="btn" onClick={() => api.retryPipeline(p.id, '').then(onChange).catch((err) => window.alert(err.message))}>
              <Icon name="replay" size={14} /> Retry {p.steps[p.steps.length - 1].agentName}
            </button>
          )}
          {working.map((s) => (
            <p key={s.n} className="pipe__now">
              <span className="crew-mark is-live">{s.glyph}</span> {s.agentName} is working · {secs(s)} s{' '}
              <button className="crew-link" onClick={() => onOpenRun(s.runId)}>
                open
              </button>
            </p>
          ))}
          {asking.map((r) => (
            <Ask key={r.id} run={r} onAnswer={onAnswer} />
          ))}
          {p.status === 'awaiting_gate' && p.gate && <Gate p={p} onChange={onChange} />}
          {live.screen && <LiveScreen p={p} screen={live.screen} />}
          {(p.status === 'running' || p.status === 'awaiting_gate') && (
            <button className="btn" onClick={() => api.stopPipeline(p.id).then(onChange)}>
              <Icon name="stop" size={14} /> Stop the run
            </button>
          )}
          <details className="crew-log" open={p.status !== 'awaiting_gate'}>
            <summary>Run log · {p.runDir}</summary>
            <ol>
              {p.log
                .slice()
                .reverse()
                .map((e, i) => (
                  <li key={i}>
                    <time>{new Date(e.ts).toLocaleTimeString()}</time> {e.text}
                  </li>
                ))}
            </ol>
          </details>
        </aside>
      </div>
      <div className="pipe__lanes">
        <LanesView sources={sources} version={activityVersion} composition={composition} />
      </div>
    </div>
  );
}
