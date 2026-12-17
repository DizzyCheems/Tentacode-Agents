import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import { buildRows } from '../lib/activity';

/**
 * The project as a nervous system.
 *
 * Folders and files are neurons on a branching tree rooted at the project; the
 * project's imports are the weaker cross-links between them ("composition").
 * When an agent acts, a spark leaves its card in the agent panel, enters the
 * graph at the root and travels down the branches to the file it touched,
 * which pops and lights up. When an edit lands, a second, softer spark carries
 * on along the import links to every file that depends on the edited one --
 * those are the files the change may affect, and they light up too, even if no
 * agent has opened them.
 *
 * Everything is drawn on one canvas. The layout is a d3 force simulation that is
 * stepped by our own frame loop rather than its timer, and the loop stops when
 * the layout has cooled, the camera is still and no spark is in flight -- an
 * idle graph costs nothing.
 */

const FADE_MS = 1600;
const PULSE_MS = 620;
const REPEAT_MS = 1150;
const POP_MS = 720;
const CONSTRUCT_MS = 1000;
const AFFECT_MS = 2600;
/** A call older than this when first seen is history (a replay seek), not news. */
const NEWS_MS = 4000;
/** Dependents shown per edited file, at most. */
const MAX_DEPENDENTS = 8;

const base = (p) => (p ? String(p).split('/').pop() : '');

function radiusOf(n) {
  if (n.kind === 'root') return 9;
  if (n.kind === 'special') return 7;
  if (n.kind === 'dir') return 4.5 + Math.min(4, n.children * 0.35);
  if (n.kind === 'ghost') return 3;
  const r = n.row;
  const touches = r ? r.reads + r.edits + r.writes + r.searches + r.runs : 0;
  return 3.4 + Math.min(3.2, touches * 0.45);
}

/** Point at distance `d` along a polyline of {x,y}. */
function along(points, lengths, total, d) {
  if (d <= 0) return points[0];
  if (d >= total) return points[points.length - 1];
  let acc = 0;
  for (let i = 1; i < points.length; i++) {
    const seg = lengths[i - 1];
    if (acc + seg >= d) {
      const k = (d - acc) / seg;
      return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * k, y: points[i - 1].y + (points[i].y - points[i - 1].y) * k };
    }
    acc += seg;
  }
  return points[points.length - 1];
}

export default function NeuralMap({ activity, version, composition, portsRef, onSelect }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);

  /** key -> node; nodes persist across rebuilds so they keep their positions. */
  const nodes = useRef(new Map());
  const links = useRef([]);
  const importLinks = useRef([]);
  const sim = useRef(null);
  const pulses = useRef([]);
  const seen = useRef({ started: new Set(), ended: new Set(), lastPulse: new Map(), activity: null });
  const cam = useRef({ x: 0, y: 0, k: 1, manual: false });
  const pointer = useRef({ x: -1, y: -1, drag: null });
  const frame = useRef(null);

  // ------------------------------------------------------------ graph build
  const graph = useMemo(() => {
    if (!activity) return null;
    const rows = buildRows(activity);
    const list = [];
    const stack = [];
    for (const r of rows) {
      while (stack.length && stack[stack.length - 1].depth >= r.depth) stack.pop();
      const parent = stack[stack.length - 1] || null;
      const isRoot = r.depth === 0 && r.kind !== 'special' && r.key !== 'dir:outside';
      list.push({
        key: r.key,
        kind: r.kind === 'special' ? 'special' : isRoot ? 'root' : r.kind,
        label: r.kind === 'special' ? r.name : r.name,
        path: r.path,
        row: r.row,
        parentKey: parent ? parent.key : null,
      });
      stack.push(r);
    }
    const rootKey = list.find((n) => n.kind === 'root')?.key || null;
    // Free-floating top-level nodes hang off the project root.
    for (const n of list) if (!n.parentKey && n.key !== rootKey && rootKey) n.parentKey = rootKey;

    // Dependents of edited files appear as ghosts: affected, not touched.
    const present = new Set(list.map((n) => n.key));
    const ghosts = [];
    if (composition?.ready) {
      for (const n of list) {
        if (!n.row || !(n.row.edits || n.row.writes)) continue;
        const deps = composition.importers.get(n.key) || [];
        for (const d of deps.slice(0, MAX_DEPENDENTS)) {
          if (present.has(d)) continue;
          present.add(d);
          ghosts.push({ key: d, kind: 'ghost', label: base(composition.paths.get(d)), path: composition.paths.get(d), row: null, parentKey: n.key });
        }
      }
    }
    const all = list.concat(ghosts);
    const childCount = new Map();
    for (const n of all) if (n.parentKey) childCount.set(n.parentKey, (childCount.get(n.parentKey) || 0) + 1);
    for (const n of all) n.children = childCount.get(n.key) || 0;

    const imports = [];
    if (composition?.ready) {
      for (const [a, b] of composition.edges) if (present.has(a) && present.has(b)) imports.push([a, b]);
    }
    return { list: all, rootKey, imports };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, version, composition]);

  // Merge the new graph into the persistent node map and re-heat the layout.
  useEffect(() => {
    if (!graph) return;
    const map = nodes.current;
    const now = Date.now();
    const keep = new Set();
    let fresh = 0;
    for (const g of graph.list) {
      keep.add(g.key);
      let n = map.get(g.key);
      if (!n) {
        const parent = g.parentKey ? map.get(g.parentKey) : null;
        const a = Math.random() * Math.PI * 2;
        n = {
          key: g.key,
          x: parent ? parent.x + Math.cos(a) * 18 : (Math.random() - 0.5) * 40,
          y: parent ? parent.y + Math.sin(a) * 18 : (Math.random() - 0.5) * 40,
          vx: 0,
          vy: 0,
          born: now,
          popAt: -1e9,
          constructAt: -1e9,
          affectedAt: -1e9,
        };
        map.set(g.key, n);
        fresh++;
      }
      Object.assign(n, { kind: g.kind, label: g.label, path: g.path, row: g.row, parentKey: g.parentKey, children: g.children });
      n.r = radiusOf(n);
      if (n.kind === 'root') {
        n.fx = 0;
        n.fy = 0;
      } else {
        n.fx = null;
        n.fy = null;
      }
    }
    for (const k of [...map.keys()]) if (!keep.has(k)) map.delete(k);

    const list = [...map.values()];
    links.current = list
      .filter((n) => n.parentKey && map.has(n.parentKey))
      .map((n) => ({ source: n.parentKey, target: n.key, kind: n.kind === 'ghost' ? 'import' : 'tree' }));
    importLinks.current = graph.imports.map(([a, b]) => ({ a, b }));

    if (!sim.current) {
      sim.current = forceSimulation()
        .force('charge', forceManyBody().strength((d) => (d.kind === 'dir' || d.kind === 'root' ? -360 : -110)).distanceMax(520))
        .force('collide', forceCollide((d) => d.r + 11))
        .force('x', forceX(0).strength(0.025))
        .force('y', forceY(0).strength(0.025))
        .stop();
    }
    const s = sim.current;
    s.nodes(list);
    s.force(
      'link',
      forceLink([...links.current, ...importLinks.current.map((l) => ({ source: l.a, target: l.b, kind: 'weak' }))])
        .id((d) => d.key)
        .distance((l) => (l.kind === 'weak' ? 110 : l.kind === 'import' ? 52 : l.target.kind === 'dir' ? 84 : 46))
        .strength((l) => (l.kind === 'weak' ? 0.04 : l.kind === 'import' ? 0.5 : 0.85)),
    );
    // A big jump (a replay seek, a first load) settles before it is shown;
    // a few new files just bloom out of their parents.
    if (fresh > 25) {
      s.alpha(1);
      for (let i = 0; i < 160; i++) s.tick();
    }
    s.alpha(Math.max(s.alpha(), fresh ? 0.5 : 0.15));
    kick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph]);

  // ------------------------------------------------------- events -> sparks
  /** The path a spark takes: from the agent's port, in at the root, down to the node. */
  const chainTo = (key) => {
    const map = nodes.current;
    const chain = [];
    let n = map.get(key);
    let guard = 0;
    while (n && guard++ < 64) {
      chain.unshift(n.key);
      n = n.parentKey ? map.get(n.parentKey) : null;
    }
    return chain;
  };

  const spark = useCallback((agentKey, targetKey, { from = null, delay = 0, dur = PULSE_MS, soft = false } = {}) => {
    const now = Date.now();
    const chain = from ? [from, targetKey] : chainTo(targetKey);
    if (chain.length === 0) return;
    pulses.current.push({ agent: from ? null : agentKey, chain, start: now + delay, dur: dur + chain.length * 40, soft });
    const node = nodes.current.get(targetKey);
    if (node) node.popAt = now + delay + dur + chain.length * 40;
  }, []);

  useEffect(() => {
    if (!activity) return;
    const s = seen.current;
    if (s.activity !== activity) {
      // A different run, or a replay that was rebuilt: start the bookkeeping over.
      s.activity = activity;
      s.started = new Set();
      s.ended = new Set();
      s.lastPulse = new Map();
    }
    const now = Date.now();
    const recent = activity.callOrder.slice(-120);
    for (const id of recent) {
      const call = activity.calls[id];
      if (!call) continue;
      const news = now - call.startedAt < NEWS_MS;
      if (!s.started.has(id) && call.targets.length) {
        s.started.add(id);
        if (news) {
          for (const t of call.targets) spark(call.agent, t.key);
          s.lastPulse.set(id, now);
        }
      }
      if (call.endedAt != null && !s.ended.has(id)) {
        s.ended.add(id);
        if (!news && now - call.endedAt > NEWS_MS) continue;
        if (call.status !== 'done') continue;
        for (const t of call.targets) {
          if (t.op !== 'edit' && t.op !== 'write') continue;
          const node = nodes.current.get(t.key);
          if (!node) continue;
          // A file that came into being with this write is *constructed*.
          // (`>=`: a streamed call names its file a moment after it starts.)
          if (t.op === 'write' && node.row && node.row.firstAt >= call.startedAt) node.constructAt = now;
          else node.popAt = now;
          // Knock-on: the change travels on to everything that imports it.
          const deps = composition?.importers.get(t.key) || [];
          deps.slice(0, MAX_DEPENDENTS).forEach((d, i) => {
            if (!nodes.current.has(d)) return;
            spark(null, d, { from: t.key, delay: 180 + i * 70, dur: 520, soft: true });
            const dn = nodes.current.get(d);
            dn.affectedAt = now + 180 + i * 70 + 520;
          });
        }
      }
    }
    kick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, version, composition, spark]);

  // ------------------------------------------------------------------ draw
  const draw = useCallback(() => {
    frame.current = null;
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const dpr = window.devicePixelRatio || 1;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const now = Date.now();
    const map = nodes.current;
    const act = activity;
    let moving = false;

    // Layout.
    const s = sim.current;
    if (s && s.alpha() > s.alphaMin()) {
      s.tick();
      moving = true;
    }

    // Camera: fit everything unless the user has taken over.
    const c = cam.current;
    if (!c.manual && map.size) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const n of map.values()) {
        x0 = Math.min(x0, n.x);
        y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x);
        y1 = Math.max(y1, n.y);
      }
      const pad = 60;
      const k = Math.min(2.2, (W - pad * 2) / Math.max(1, x1 - x0), (H - pad * 2) / Math.max(1, y1 - y0));
      const tx = (x0 + x1) / 2;
      const ty = (y0 + y1) / 2;
      const e = 0.12;
      if (Math.abs(c.k - k) > 0.002 || Math.abs(c.x - tx) > 0.3 || Math.abs(c.y - ty) > 0.3) moving = true;
      c.k += (k - c.k) * e;
      c.x += (tx - c.x) * e;
      c.y += (ty - c.y) * e;
    }
    const sx = (n) => (n.x - c.x) * c.k + W / 2;
    const sy = (n) => (n.y - c.y) * c.k + H / 2;

    // Which nodes are under an active call right now.
    const hot = new Map(); // key -> op
    const runningCalls = [];
    if (act) {
      for (const id of act.callOrder.slice(-80)) {
        const call = act.calls[id];
        const live = call.endedAt == null;
        const fading = !live && now - call.endedAt < FADE_MS;
        if (!live && !fading) continue;
        runningCalls.push(call);
        if (live) for (const t of call.targets) hot.set(t.key, t.op);
      }
    }

    // ---- composition links (imports): faint dashed arcs
    ctx.lineWidth = 1;
    for (const l of importLinks.current) {
      const a = map.get(l.a);
      const b = map.get(l.b);
      if (!a || !b) continue;
      const lit = hot.has(l.a) || hot.has(l.b) || now - b.affectedAt < AFFECT_MS || now - a.affectedAt < AFFECT_MS;
      const ax = sx(a), ay = sy(a), bx = sx(b), by = sy(b);
      const mx = (ax + bx) / 2 + (by - ay) * 0.18;
      const my = (ay + by) / 2 - (bx - ax) * 0.18;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.quadraticCurveTo(mx, my, bx, by);
      ctx.setLineDash([2, 5]);
      ctx.strokeStyle = `rgba(255,255,255,${lit ? 0.42 : 0.09})`;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // ---- tree branches
    for (const l of links.current) {
      const a = map.get(typeof l.source === 'object' ? l.source.key : l.source);
      const b = map.get(typeof l.target === 'object' ? l.target.key : l.target);
      if (!a || !b) continue;
      const ax = sx(a), ay = sy(a), bx = sx(b), by = sy(b);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      // A slight curve reads as a dendrite rather than a wire.
      ctx.quadraticCurveTo((ax + bx) / 2 + (by - ay) * 0.12, (ay + by) / 2 - (bx - ax) * 0.12, bx, by);
      if (l.kind === 'import') {
        ctx.setLineDash([2, 4]);
        ctx.strokeStyle = `rgba(255,255,255,${now - b.affectedAt < AFFECT_MS ? 0.5 : 0.16})`;
      } else {
        ctx.strokeStyle = hot.has(b.key) ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.15)';
      }
      ctx.lineWidth = b.kind === 'dir' ? 1.3 : 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // ---- agent tethers: from the agent's card to what it is working on
    const portOf = (agentKey) => {
      const el = portsRef?.current?.get(agentKey);
      if (!el) return { x: W + 4, y: H / 2 };
      const er = el.getBoundingClientRect();
      const cr = canvas.getBoundingClientRect();
      return { x: er.left - cr.left + er.width / 2, y: er.top - cr.top + er.height / 2 };
    };
    const ports = new Map();
    for (const call of runningCalls) {
      if (!ports.has(call.agent)) ports.set(call.agent, portOf(call.agent));
      const p = ports.get(call.agent);
      const live = call.endedAt == null;
      const fade = live ? 1 : Math.max(0, 1 - (now - call.endedAt) / FADE_MS);
      moving = true;
      for (const t of call.targets) {
        const n = map.get(t.key);
        if (!n) continue;
        const nx = sx(n), ny = sy(n);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        const dx = Math.max(60, (p.x - nx) * 0.5);
        ctx.bezierCurveTo(p.x - dx, p.y, nx + dx * 0.4, ny, nx, ny);
        ctx.setLineDash(call.status === 'pending' ? [2, 5] : [6, 6]);
        ctx.lineDashOffset = -now / 30;
        ctx.strokeStyle = `rgba(255,255,255,${(call.status === 'pending' ? 0.2 : 0.32) * fade * (t.guess ? 0.5 : 1)})`;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
      // Keep firing while the call runs, like a held signal.
      if (live && call.targets.length && now - (seen.current.lastPulse.get(call.id) || 0) > REPEAT_MS) {
        seen.current.lastPulse.set(call.id, now);
        for (const t of call.targets) spark(call.agent, t.key, { dur: PULSE_MS });
      }
    }

    // ---- sparks
    const alive = [];
    for (const pulse of pulses.current) {
      const t = (now - pulse.start) / pulse.dur;
      if (t < 0) {
        alive.push(pulse);
        moving = true;
        continue;
      }
      if (t > 1.15) continue;
      alive.push(pulse);
      moving = true;
      const pts = [];
      if (pulse.agent) pts.push(ports.get(pulse.agent) || portOf(pulse.agent));
      for (const k of pulse.chain) {
        const n = map.get(k);
        if (n) pts.push({ x: sx(n), y: sy(n) });
      }
      if (pts.length < 2) continue;
      const lens = [];
      let total = 0;
      for (let i = 1; i < pts.length; i++) {
        const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) || 0.001;
        lens.push(d);
        total += d;
      }
      // Ease in-out: a spark accelerates out of the agent and settles into the file.
      const e = Math.min(1, t);
      const eased = e < 0.5 ? 2 * e * e : 1 - Math.pow(-2 * e + 2, 2) / 2;
      const head = eased * total;
      const trail = pulse.soft ? 5 : 8;
      for (let i = trail; i >= 0; i--) {
        const pt = along(pts, lens, total, head - i * (pulse.soft ? 5 : 7));
        const a = (1 - i / (trail + 1)) * (pulse.soft ? 0.55 : 0.95) * (t > 1 ? Math.max(0, 1 - (t - 1) / 0.15) : 1);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, (pulse.soft ? 1.6 : 2.4) * (1 - i / (trail + 2)), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${a})`;
        if (i === 0) {
          ctx.shadowColor = 'rgba(255,255,255,0.9)';
          ctx.shadowBlur = pulse.soft ? 8 : 14;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    }
    pulses.current = alive;

    // ---- nodes
    const scaleText = c.k;
    const labels = [];
    ctx.textBaseline = 'middle';
    for (const n of map.values()) {
      const x = sx(n);
      const y = sy(n);
      if (x < -40 || y < -40 || x > W + 40 || y > H + 40) continue;
      let r = n.r * Math.max(0.75, Math.min(1.6, c.k));

      // Birth: grow from nothing.
      const age = now - n.born;
      if (age < 500) {
        r *= Math.max(0.05, age / 500);
        moving = true;
      }
      // Pop when a spark lands.
      const sincePop = now - n.popAt;
      let glow = 0;
      if (sincePop >= 0 && sincePop < POP_MS) {
        const k = sincePop / POP_MS;
        r *= 1 + 1.1 * Math.sin(Math.PI * Math.min(1, k * 1.4)) * (1 - k);
        glow = 1 - k;
        moving = true;
      }
      const sinceAffect = now - n.affectedAt;
      const affected = sinceAffect >= 0 && sinceAffect < AFFECT_MS;
      if (affected) moving = true;
      const isHot = hot.has(n.key);
      const edited = n.row && (n.row.edits || n.row.writes);

      // Halo for anything being worked on right now: breathing.
      if (isHot) {
        const b = 0.5 + 0.5 * Math.sin(now / 220);
        ctx.beginPath();
        ctx.arc(x, y, r + 5 + b * 3, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${0.25 + b * 0.3})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      if (glow > 0) {
        ctx.beginPath();
        ctx.arc(x, y, r + 4 + (1 - glow) * 22, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${0.7 * glow})`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      if (affected) {
        // Dashed, rotating ring: "this may be affected by that change".
        const k = sinceAffect / AFFECT_MS;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(now / 600);
        ctx.beginPath();
        ctx.arc(0, 0, r + 6, 0, Math.PI * 2);
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = `rgba(255,255,255,${0.65 * (1 - k)})`;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
        ctx.setLineDash([]);
      }

      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (glow > 0 || isHot) {
        ctx.shadowColor = 'rgba(255,255,255,0.9)';
        ctx.shadowBlur = 10 + glow * 18;
      }
      const sinceBuild = now - n.constructAt;
      if (sinceBuild >= 0 && sinceBuild < CONSTRUCT_MS) {
        // Constructed: the outline draws itself, then fills.
        const k = sinceBuild / CONSTRUCT_MS;
        ctx.beginPath();
        ctx.arc(x, y, r + 3, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, k * 1.5));
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, r * Math.max(0, (k - 0.5) * 2), 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        moving = true;
      } else if (n.kind === 'root') {
        ctx.fillStyle = '#000';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#fff';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, r * 0.45, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
      } else if (n.kind === 'dir' || n.kind === 'special') {
        ctx.fillStyle = '#000';
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = n.row ? 'rgba(255,255,255,0.8)' : 'rgba(255,255,255,0.45)';
        ctx.stroke();
      } else if (n.kind === 'ghost') {
        ctx.fillStyle = affected ? 'rgba(255,255,255,0.7)' : '#000';
        ctx.fill();
        ctx.setLineDash([2, 2]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255,255,255,0.5)';
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = edited ? '#ffffff' : n.row?.guess ? 'rgba(255,255,255,0.25)' : isHot || glow ? '#ffffff' : 'rgba(255,255,255,0.55)';
        ctx.fill();
        if (edited) {
          ctx.beginPath();
          ctx.arc(x, y, r + 2.5, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255,255,255,0.55)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      ctx.shadowBlur = 0;

      // Labels are collected, not drawn: they are placed after every node, in
      // priority order, so a busy cluster shows the names that matter now.
      const recent = n.row && now - n.row.lastAt < 6000;
      const show = n.kind !== 'file' && n.kind !== 'ghost' ? true : scaleText > 1.15 || isHot || glow > 0 || affected || recent || edited;
      if (show && n.label) {
        const big = n.kind === 'root' || n.kind === 'special';
        const label = n.kind === 'dir' ? `${n.label}/` : n.label;
        labels.push({
          text: label.length > 42 ? `…${label.slice(-41)}` : label,
          x: x + r + 6,
          y,
          font: `${big ? 600 : n.kind === 'dir' ? 500 : 400} ${big ? 12 : 10.5}px ${n.kind === 'dir' || big ? "'Bahnschrift', 'Segoe UI', sans-serif" : "'Cascadia Mono', Consolas, monospace"}`,
          alpha: isHot || glow > 0 ? 1 : n.kind === 'ghost' ? (affected ? 0.85 : 0.4) : edited ? 0.9 : n.kind === 'dir' ? 0.55 : 0.6,
          priority: isHot ? 6 : glow > 0 || affected ? 5 : big ? 4 : edited ? 3 : recent ? 2 : n.kind === 'dir' ? 1 : 0,
        });
      }
    }

    // Place labels: highest priority first; anything that would overlap an
    // already placed label is skipped (zoom in to see it).
    labels.sort((a, b) => b.priority - a.priority);
    const placed = [];
    ctx.textAlign = 'left';
    for (const l of labels) {
      ctx.font = l.font;
      const w = ctx.measureText(l.text).width;
      const box = { x0: l.x - 2, y0: l.y - 7, x1: l.x + w + 2, y1: l.y + 7 };
      if (placed.some((p) => box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0)) continue;
      placed.push(box);
      // A dark backing keeps a label readable over the branches behind it.
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(box.x0, box.y0 + 1, box.x1 - box.x0, box.y1 - box.y0 - 2);
      ctx.fillStyle = `rgba(255,255,255,${l.alpha})`;
      ctx.fillText(l.text, l.x, l.y);
    }

    // Hover: the full path of the nearest node.
    const pt = pointer.current;
    if (pt.x >= 0 && !pt.drag) {
      let best = null;
      let bd = 14;
      for (const n of map.values()) {
        const d = Math.hypot(sx(n) - pt.x, sy(n) - pt.y);
        if (d < bd) {
          bd = d;
          best = n;
        }
      }
      if (best) {
        const r = best.row;
        const counts = r ? [r.reads && `${r.reads} read`, r.edits && `${r.edits} edit`, r.writes && `${r.writes} write`, r.searches && `${r.searches} search`, r.runs && `${r.runs} run`].filter(Boolean).join(' · ') : best.kind === 'ghost' ? 'imports an edited file' : '';
        const text = `${best.path || best.label}${counts ? `   ${counts}` : ''}`;
        ctx.font = "11px 'Cascadia Mono', Consolas, monospace";
        const w = ctx.measureText(text).width + 16;
        const bx = Math.min(W - w - 6, pt.x + 12);
        const by = Math.max(6, pt.y - 30);
        ctx.fillStyle = 'rgba(0,0,0,0.92)';
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        ctx.lineWidth = 1;
        ctx.fillRect(bx, by, w, 22);
        ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, 21);
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.fillText(text, bx + 8, by + 11);
      }
    }

    if (moving) frame.current = requestAnimationFrame(draw);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, portsRef, spark]);

  const drawRef = useRef(draw);
  drawRef.current = draw;
  const kick = useCallback(() => {
    if (frame.current == null) frame.current = requestAnimationFrame(() => drawRef.current());
  }, []);

  useEffect(() => () => frame.current != null && cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    // A new draw function (new activity) must take over the running loop.
    if (frame.current != null) cancelAnimationFrame(frame.current);
    frame.current = null;
    kick();
  }, [draw, kick]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => kick());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [kick]);

  // A different activity is a different graph: drop the old nodes.
  const lastActivity = useRef(null);
  if (lastActivity.current !== activity) {
    lastActivity.current = activity;
    nodes.current = new Map();
    pulses.current = [];
    cam.current = { x: 0, y: 0, k: 1, manual: false };
  }

  // -------------------------------------------------------------- pointer
  const onWheel = (e) => {
    const c = cam.current;
    const rect = canvasRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const W = rect.width;
    const H = rect.height;
    const wx = (mx - W / 2) / c.k + c.x;
    const wy = (my - H / 2) / c.k + c.y;
    const k = Math.max(0.15, Math.min(5, c.k * Math.exp(-e.deltaY * 0.0015)));
    c.k = k;
    c.x = wx - (mx - W / 2) / k;
    c.y = wy - (my - H / 2) / k;
    c.manual = true;
    kick();
  };
  const onPointerDown = (e) => {
    pointer.current.drag = { x: e.clientX, y: e.clientY, cx: cam.current.x, cy: cam.current.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    pointer.current.x = e.clientX - rect.left;
    pointer.current.y = e.clientY - rect.top;
    const d = pointer.current.drag;
    if (d) {
      const c = cam.current;
      c.x = d.cx - (e.clientX - d.x) / c.k;
      c.y = d.cy - (e.clientY - d.y) / c.k;
      if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) c.manual = true;
    }
    kick();
  };
  const onPointerUp = (e) => {
    const d = pointer.current.drag;
    pointer.current.drag = null;
    // A click (not the end of a drag) on a node opens that node's card.
    if (d && onSelect && Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) <= 3) {
      const rect = canvasRef.current.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const c = cam.current;
      let best = null;
      let bd = 14;
      for (const n of nodes.current.values()) {
        const dist = Math.hypot((n.x - c.x) * c.k + rect.width / 2 - px, (n.y - c.y) * c.k + rect.height / 2 - py);
        if (dist < bd) {
          bd = dist;
          best = n;
        }
      }
      onSelect(best && best.row ? best.key : null);
    }
    kick();
  };
  const onLeave = () => {
    pointer.current.x = -1;
    kick();
  };
  const refit = () => {
    cam.current.manual = false;
    kick();
  };

  return (
    <div className="nmap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="nmap__canvas"
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onLeave}
        onDoubleClick={refit}
      />
      <div className="nmap__key">
        <span><i className="nmap__k nmap__k--read" />touched</span>
        <span><i className="nmap__k nmap__k--edit" />edited</span>
        <span><i className="nmap__k nmap__k--dir" />folder</span>
        <span><i className="nmap__k nmap__k--ghost" />affected</span>
        <span><i className="nmap__k nmap__k--import" />imports</span>
        <button className="nmap__fit" onClick={refit} title="Fit the whole graph (or double-click it)">Fit</button>
      </div>
    </div>
  );
}
