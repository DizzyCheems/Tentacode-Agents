import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { SPECIAL, buildRows, describeCall } from '../lib/activity';

/**
 * The Map: every file the agents have touched, laid out as a tree, with a
 * tentacle reaching from each agent to whatever it is working on *right now*.
 *
 * Two layers, on purpose:
 *
 *   - The rows are plain DOM, rendered by React only when the activity model
 *     changes (`version`). Text, hover titles and scrolling come for free.
 *   - The moving parts -- tentacles, agent heads, pulses -- are drawn on one
 *     canvas laid over the rows, by a requestAnimationFrame loop that runs only
 *     while something is moving and stops itself otherwise. An idle map costs
 *     nothing; a busy one redraws a few dozen curves per frame.
 *
 * The canvas is the size of the visible pane (not of the whole tree), so a
 * session that touched a thousand files does not allocate a giant bitmap.
 */

const ROW_H = 24;
const PAD_TOP = 10;
const GUTTER = 150; // left band where the agent heads swim
const INDENT = 14;
const HEAD_R = 11;
/** How long a finished call's tentacle takes to fade out. */
const FADE_MS = 1800;
/** How long the touch pulse on a file lasts. */
const PULSE_MS = 900;

const OP_LABEL = { read: 'R', edit: 'E', write: 'W', search: 'S', run: 'X', shell: '?' };

function rowCounts(row) {
  if (!row) return [];
  const out = [];
  if (row.reads) out.push(['read', row.reads]);
  if (row.edits) out.push(['edit', row.edits]);
  if (row.writes) out.push(['write', row.writes]);
  if (row.searches) out.push(['search', row.searches]);
  if (row.runs) out.push([row.kind === 'special' ? 'run' : 'shell', row.runs]);
  return out;
}

function iconFor(r) {
  if (r.key === SPECIAL.terminal) return 'terminal';
  if (r.key === SPECIAL.web) return 'public';
  return r.kind === 'dir' ? 'folder' : 'description';
}

export default function AgentMap({ activity, version, emptyHint }) {
  const stageRef = useRef(null);
  const scrollRef = useRef(null);
  const canvasRef = useRef(null);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(follow);
  followRef.current = follow;

  // Rebuilt only when the model moved. `version` is the change signal; the
  // activity object itself is mutated in place and never changes identity.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => (activity ? buildRows(activity) : []), [activity, version]);
  const rowIndex = useMemo(() => {
    const map = new Map();
    rows.forEach((r, i) => map.set(r.key, i));
    return map;
  }, [rows]);

  // Everything the draw loop reads goes through a ref, so the loop itself is
  // created once and never restarted by a render.
  const live = useRef({ rows, rowIndex, activity });
  live.current = { rows, rowIndex, activity };

  /** Smoothed head positions, keyed by agent. */
  const heads = useRef(new Map());
  const frame = useRef(null);
  const lastFrameAt = useRef(0);

  const draw = useCallback(() => {
    frame.current = null;
    const canvas = canvasRef.current;
    const scroller = scrollRef.current;
    const { rows: rs, rowIndex: ri, activity: act } = live.current;
    if (!canvas || !scroller) return;

    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!act) return;

    const now = Date.now();
    const dt = Math.min(64, now - (lastFrameAt.current || now));
    lastFrameAt.current = now;
    const top = scroller.scrollTop;
    let moving = false;

    const anchorOf = (key) => {
      const i = ri.get(key);
      if (i == null) return null;
      const r = rs[i];
      const y = PAD_TOP + i * ROW_H + ROW_H / 2 - top;
      return { x: GUTTER + r.depth * INDENT - 2, y, clampedY: Math.max(6, Math.min(h - 6, y)), offscreen: y < 0 || y > h };
    };

    // ---- head targets
    const agentKeys = act.agentOrder;
    const targetY = new Map();
    for (const key of agentKeys) {
      const agent = act.agents[key];
      const call = agent.lastCall ? act.calls[agent.lastCall] : null;
      let y = null;
      if (call) {
        const ys = call.targets.map((t) => anchorOf(t.key)).filter(Boolean).map((a) => a.clampedY);
        if (ys.length) y = ys.reduce((s, v) => s + v, 0) / ys.length;
      }
      if (y == null) y = 30 + agent.index * 36;
      targetY.set(key, Math.max(HEAD_R + 4, Math.min(h - HEAD_R - 4, y)));
    }
    // Two agents on the same row would sit on top of each other; nudge apart.
    const byY = [...targetY.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 1; i < byY.length; i++) {
      if (byY[i][1] - byY[i - 1][1] < HEAD_R * 2 + 4) byY[i][1] = byY[i - 1][1] + HEAD_R * 2 + 4;
      targetY.set(byY[i][0], byY[i][1]);
    }

    const ease = 1 - Math.exp(-dt / 110);
    for (const key of agentKeys) {
      const agent = act.agents[key];
      let head = heads.current.get(key);
      const ty = targetY.get(key);
      const x = 26 + (agent.index % 4) * 30;
      if (!head) {
        head = { x, y: ty };
        heads.current.set(key, head);
      }
      head.x += (x - head.x) * ease;
      head.y += (ty - head.y) * ease;
      if (Math.abs(ty - head.y) > 0.4) moving = true;
    }

    // ---- tentacles
    // Only the newest calls can still be running or fading, so a long session
    // costs no more per frame than a short one.
    const visible = [];
    for (let i = act.callOrder.length - 1, seen = 0; i >= 0 && seen < 80; i--, seen++) {
      const call = act.calls[act.callOrder[i]];
      if (call.endedAt == null || now - call.endedAt < FADE_MS) visible.push(call);
    }

    ctx.lineCap = 'round';
    for (const call of visible) {
      const head = heads.current.get(call.agent);
      if (!head) continue;
      const active = call.endedAt == null;
      const age = active ? 0 : now - call.endedAt;
      const fade = active ? 1 : Math.max(0, 1 - age / FADE_MS);
      if (fade <= 0) continue;
      moving = true;
      const phase = (call.id.charCodeAt(call.id.length - 1) || 0) * 0.37;

      call.targets.forEach((t, ti) => {
        const a = anchorOf(t.key);
        if (!a) return;
        const sx = head.x + HEAD_R;
        const sy = head.y;
        const ex = a.x;
        const ey = a.clampedY;
        const wob = (active ? 7 : 3 * fade) * Math.sin(now / 340 + phase + ti);
        const mid = (ex - sx) * 0.5;

        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.bezierCurveTo(sx + mid, sy + wob, ex - mid, ey - wob, ex, ey);

        const pending = call.status === 'pending';
        const alpha = (pending ? 0.45 : active ? 0.9 : 0.5) * fade * (t.guess ? 0.55 : 1);
        ctx.strokeStyle = `rgba(255,255,255,${alpha})`;
        ctx.lineWidth = active ? 1.6 : 1.1;
        if (t.guess) ctx.setLineDash([2, 6]);
        else if (pending) ctx.setLineDash([2, 4]);
        else if (active) ctx.setLineDash([7, 5]);
        else if (call.status === 'error') ctx.setLineDash([2, 2]);
        else ctx.setLineDash([]);
        // Dashes flow *toward* the file while the call runs.
        ctx.lineDashOffset = active ? -now / 28 : 0;
        if (active && !pending) {
          ctx.shadowColor = 'rgba(255,255,255,0.55)';
          ctx.shadowBlur = 8;
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.setLineDash([]);

        // The tip: what kind of touch this is.
        ctx.fillStyle = `rgba(255,255,255,${0.95 * fade})`;
        ctx.strokeStyle = `rgba(255,255,255,${0.95 * fade})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        if (t.op === 'edit' || t.op === 'write') {
          ctx.rect(ex - 3.5, ey - 3.5, 7, 7);
          ctx.fill();
        } else if (t.op === 'search') {
          ctx.moveTo(ex, ey - 4.5);
          ctx.lineTo(ex + 4.5, ey);
          ctx.lineTo(ex, ey + 4.5);
          ctx.lineTo(ex - 4.5, ey);
          ctx.closePath();
          ctx.stroke();
        } else if (t.op === 'run' || t.op === 'web') {
          ctx.moveTo(ex - 3, ey - 4);
          ctx.lineTo(ex + 4, ey);
          ctx.lineTo(ex - 3, ey + 4);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.arc(ex, ey, 3.2, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Pulse when the touch lands.
        const since = now - call.startedAt;
        if (since >= 0 && since < PULSE_MS && !a.offscreen) {
          const k = since / PULSE_MS;
          ctx.beginPath();
          ctx.arc(ex, ey, 4 + k * 14, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(255,255,255,${0.6 * (1 - k)})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      });
    }

    // ---- spawn links: a parent reaching to the subagent it started
    for (const key of agentKeys) {
      const agent = act.agents[key];
      if (!agent.parentCall) continue;
      const spawn = act.calls[agent.parentCall];
      if (!spawn || spawn.endedAt != null) continue;
      const parent = heads.current.get(spawn.agent);
      const child = heads.current.get(key);
      if (!parent || !child) continue;
      ctx.beginPath();
      ctx.moveTo(parent.x, parent.y + HEAD_R);
      ctx.quadraticCurveTo(parent.x - 18, (parent.y + child.y) / 2, child.x, child.y - HEAD_R);
      ctx.setLineDash([1, 4]);
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
      moving = true;
    }

    // ---- heads, drawn last so they sit over their tentacles
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '11px "Segoe UI Symbol", "Segoe UI", sans-serif';
    for (const key of agentKeys) {
      const agent = act.agents[key];
      const head = heads.current.get(key);
      const working = agent.status === 'working';
      if (working) moving = true;
      ctx.beginPath();
      ctx.arc(head.x, head.y, HEAD_R, 0, Math.PI * 2);
      ctx.fillStyle = working ? '#ffffff' : '#000000';
      if (working) {
        ctx.shadowColor = 'rgba(255,255,255,0.7)';
        ctx.shadowBlur = 14;
      }
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = agent.status === 'done' ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.fillStyle = working ? '#000000' : '#ffffff';
      ctx.fillText(agent.glyph, head.x, head.y + 0.5);
      if (working) {
        // An orbiting dot: "this one is thinking/doing".
        const ang = now / 260 + agent.index;
        ctx.beginPath();
        ctx.arc(head.x + Math.cos(ang) * (HEAD_R + 4), head.y + Math.sin(ang) * (HEAD_R + 4), 1.6, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
    }

    if (moving) frame.current = requestAnimationFrame(draw);
    else lastFrameAt.current = 0;
  }, []);

  const kick = useCallback(() => {
    if (frame.current == null) frame.current = requestAnimationFrame(draw);
  }, [draw]);

  useEffect(() => () => frame.current != null && cancelAnimationFrame(frame.current), []);
  useEffect(() => kick(), [version, rows, kick]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => kick());
    ro.observe(stage);
    return () => ro.disconnect();
  }, [kick]);

  // Follow the newest call: keep the file being touched in view.
  const lastFollowed = useRef(null);
  useEffect(() => {
    if (!activity || !followRef.current) return;
    const id = activity.callOrder[activity.callOrder.length - 1];
    if (!id || id === lastFollowed.current) return;
    const call = activity.calls[id];
    const target = call?.targets?.find((t) => rowIndex.has(t.key));
    if (!target) return;
    lastFollowed.current = id;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const y = PAD_TOP + rowIndex.get(target.key) * ROW_H;
    const view = scroller.clientHeight;
    if (y < scroller.scrollTop + 30 || y > scroller.scrollTop + view - 40) {
      scroller.scrollTo({ top: Math.max(0, y - view / 2), behavior: 'smooth' });
    }
  }, [activity, version, rowIndex]);

  const agents = activity ? activity.agentOrder.map((k) => activity.agents[k]) : [];
  const totals = activity?.totals;

  return (
    <div className="amap">
      <div className="amap__legend">
        <div className="amap__agents">
          {agents.length === 0 && <span className="amap__idle">no agent activity yet</span>}
          {agents.map((agent) => {
            const call = agent.lastCall ? activity.calls[agent.lastCall] : null;
            return (
              <span
                key={agent.key}
                className={`amap__agent amap__agent--${agent.status}`}
                title={agent.label}
              >
                <span className="amap__glyph">{agent.glyph}</span>
                <span className="amap__agent-name">{agent.label}</span>
                <span className="amap__agent-doing">
                  {agent.standby ? 'standing by' : agent.status === 'working' ? describeCall(call) : agent.status}
                </span>
              </span>
            );
          })}
        </div>
        <div className="amap__meta">
          {totals && (
            <span className="amap__totals">
              {totals.files} files · {totals.edits} edits · {totals.calls} calls
            </span>
          )}
          <button
            className={`amap__follow${follow ? ' is-on' : ''}`}
            onClick={() => setFollow((f) => !f)}
            title="Keep the file being worked on in view"
          >
            Follow
          </button>
        </div>
      </div>

      <div className="amap__stage" ref={stageRef}>
        <div
          className="amap__scroll"
          ref={scrollRef}
          onScroll={kick}
          // A reader scrolling on purpose wants to stay where they are.
          onWheel={() => follow && setFollow(false)}
        >
          <div className="amap__rows" style={{ height: PAD_TOP * 2 + rows.length * ROW_H }}>
            {rows.map((r, i) => {
              const row = r.row;
              const touched = Boolean(row);
              const edited = row && (row.edits || row.writes);
              return (
                <div
                  key={r.key}
                  className={[
                    'amap__row',
                    `amap__row--${r.kind}`,
                    touched ? 'is-touched' : '',
                    edited ? 'is-edited' : '',
                    row?.guess ? 'is-guess' : '',
                  ].join(' ')}
                  style={{ top: PAD_TOP + i * ROW_H, paddingLeft: GUTTER + r.depth * INDENT + 8 }}
                  title={r.path || row?.label || r.name}
                >
                  {row && <span key={row.lastAt} className="amap__flash" />}
                  <Icon name={iconFor(r)} size={12} />
                  <span className="amap__name">{r.kind === 'dir' ? `${r.name}/` : r.name}</span>
                  {r.kind === 'special' && row?.label && (
                    <span className="amap__label">{String(row.label).split('\n')[0].slice(0, 90)}</span>
                  )}
                  <span className="amap__counts">
                    {rowCounts(row).map(([op, n]) => (
                      <span key={op} className={`amap__count amap__count--${op}`} title={`${n} × ${op}`}>
                        {OP_LABEL[op]}
                        {n > 1 ? n : ''}
                      </span>
                    ))}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        <canvas className="amap__canvas" ref={canvasRef} />
        {rows.length === 0 && (
          <div className="amap__empty">
            <Icon name="accountTree" size={22} />
            <p>{emptyHint || 'Files appear here as the agent touches them.'}</p>
          </div>
        )}
      </div>
    </div>
  );
}
