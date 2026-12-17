import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { modelName } from '../lib/activity';
import { fmtTokens, fmtUsd } from './AuditView';

/**
 * Loop: the crew as the engineering loop it runs, drawn from the run's own tool calls.
 *
 *   Consultant (lead) ─▶ Planner ─▶ step s1 ─┐            ┌─▶ Reviewer ─┐
 *        ▲      └─▶ Scout          step s2 ──┼─▶ Tester ──┘             │
 *        │                         step s3 ─┘    │ fail: back to a coder │
 *        └──────────────────── report ◀──────────┴───────────────────────┘
 *
 * The plan is the planner's `submit_plan` call; each step's lane is the coders sent with
 * "STEP <id>" and every `run_check` attempt on it (a mark per attempt: filled PASS, open FAIL).
 * A step that a coder ran more than once shows its loop, and a step the tester failed shows the
 * edge back. Lines flow while the agent at their end is working; a working box has a light
 * running round its border.
 *
 * Two boxes are Tentacode itself, not models: the Scheduler (the lead's next_batch calls: which
 * steps go now, which wait, which are queued for a retry, which are held) and the Audit (what the
 * turn spent, and the failed checks it collected), fed by the server's audit.
 */

const W = { node: 205, step: 340 };
const X = { lead: 0, planner: 250, steps: 500, tester: 900, reviewer: 1150 };
const STEP_H = 140;
const STEP_GAP = 20;
const NODE_H = 108;
const TOP = 40;
const TOTAL_W = X.reviewer + W.node + 40;

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const ends = (tool, name) => String(tool || '').endsWith(`__${name}`);
const live = (c) => c && c.endedAt == null;
const firstLine = (s) => String(s || '').split('\n').find((l) => l.trim()) || '';
const base = (p) => String(p || '').split(/[\\/]/).pop();

/** Everything the view needs, from the activity state. */
export function loopModel(activity, audit = null) {
  const calls = activity.callOrder.map((id) => activity.calls[id]).filter(Boolean);
  const index = new Map(calls.map((c, i) => [c.id, i]));
  const typeOf = (agentKey) => activity.calls[agentKey]?.input?.subagent_type || null;

  // The plan, as the planner recorded it: step by step (add_step, each one a lane the moment it is
  // being written) or whole (submit_plan). A refused call says "... not recorded". add_step answers
  // "Step s1 recorded in plan v2": a new version number is a new plan, and a step recorded again
  // under the same id replaces the earlier one (its checks start again from there).
  const planCalls = calls.filter((c) => (ends(c.tool, 'submit_plan') && Array.isArray(c.input?.steps)) || (ends(c.tool, 'add_step') && c.input?.id));
  const refused = (c) => c.endedAt != null && /not recorded/.test(firstLine(c.result));
  let steps = [];
  let planAt = -1;
  let version = null;
  let goal = '';
  for (const c of planCalls) {
    if (refused(c)) continue;
    const at = index.get(c.id);
    if (ends(c.tool, 'submit_plan')) {
      steps = c.input.steps.filter((s) => s && s.id).map((s) => ({ ...s, at }));
      planAt = at;
      version = null;
      goal = c.input.goal || '';
      continue;
    }
    const v = /in plan v(\d+)/.exec(c.result || '')?.[1] || null;
    // Still being written (no answer yet): it belongs to the plan in progress.
    if (v && version && v !== version) steps = [];
    if (!steps.length) planAt = at;
    if (v) version = v;
    if (c.input.goal && !goal) goal = c.input.goal;
    const step = { ...c.input, title: c.input.title || String(c.input.spec || '').slice(0, 60), at, recording: live(c) };
    const i = steps.findIndex((s) => s.id === step.id);
    if (i >= 0) steps[i] = step;
    else steps.push(step);
  }
  const planCall = planCalls.filter((c) => !refused(c)).pop() || null;

  const dispatches = calls.filter((c) => AGENT_TOOLS.has(c.tool) && c.agent === 'main');
  const ofType = (t) => dispatches.filter((c) => c.input?.subagent_type === t);
  const after = (c) => index.get(c.id) > planAt;
  const modelOf = (type, list) => {
    const a = list.length ? activity.agents[list[list.length - 1].id] : null;
    return modelName(a?.model || activity.roster?.[type]?.model) || null;
  };
  const agentState = (list, type) => ({
    model: modelOf(type, list),
    count: list.length,
    working: list.some(live),
    refused: list.filter((c) => c.status === 'error').length,
    last: list[list.length - 1] || null,
    calls: list.reduce((n, d) => n + calls.filter((c) => c.agent === d.id).length, 0),
  });

  // Pool coders: the steps each one claimed, in order (claim_step answers "STEP <id>: ...").
  const claims = new Map();
  for (const c of calls) {
    const m = ends(c.tool, 'claim_step') && /^STEP (\S+):/.exec(c.result || '');
    if (m) claims.set(c.agent, [...(claims.get(c.agent) || []), m[1]]);
  }
  // verify_all: every check again by the Scheduler itself, one result line per step.
  const verifies = calls.filter((c) => ends(c.tool, 'verify_all'));
  const checks = calls.filter((c) => ends(c.tool, 'run_check') && after(c));
  const stepRows = steps.map((s) => {
    const coders = ofType('coder').filter((c) => (after(c) && new RegExp(`STEP\\s+${s.id}\\b`).test(String(c.input?.prompt || ''))) || (claims.get(c.id) || []).includes(s.id));
    const attempts = checks
      .filter((c) => (c.input?.step || c.input?.id || c.input?.step_id) === s.id && index.get(c.id) > s.at)
      .map((c) => ({
        id: c.id,
        by: typeOf(c.agent) || c.input?.by || 'coder',
        live: live(c),
        pass: !live(c) && /^PASS/.test(c.result || ''),
        kind: live(c) ? 'live' : (/^(PASS|FAIL|TIMEOUT|UNAVAILABLE)\b/.exec(c.result || '')?.[1] || 'FAIL').toLowerCase(),
        limit: /\bLIMIT:/.test(c.result || ''),
        line: firstLine(c.result),
      }));
    for (const v of verifies) {
      if (index.get(v.id) < s.at) continue;
      if (live(v)) attempts.push({ id: `${v.id}:${s.id}`, by: 'tester', verify: true, live: true, pass: false, kind: 'live', line: 'verifying' });
      else {
        const line = String(v.result || '').split('\n').find((l) => new RegExp(`^(PASS|FAIL|TIMEOUT|UNAVAILABLE)\\s+step ${s.id},`).test(l));
        if (line) attempts.push({ id: `${v.id}:${s.id}`, by: 'tester', verify: true, live: false, pass: /^PASS/.test(line), kind: line.split(/\s/)[0].toLowerCase(), line });
      }
    }
    const coderTries = attempts.filter((a) => a.by !== 'tester');
    const testerTries = attempts.filter((a) => a.by === 'tester');
    const lastCoder = coderTries[coderTries.length - 1];
    const lastTester = testerTries[testerTries.length - 1];
    // A pool coder stays alive across steps: it is working this one only while it is its latest claim.
    const onIt = (c) => live(c) && (!claims.has(c.id) || claims.get(c.id)[claims.get(c.id).length - 1] === s.id);
    const working = coders.some(onIt) && !(attempts.length && attempts[attempts.length - 1].pass && coders.every((c) => claims.has(c.id)));
    const last = attempts[attempts.length - 1];
    // The server's queue is the truth when the audit has it; the check lines say the same otherwise.
    const queued = (audit?.loop?.queue || []).find((q) => q.step === s.id) || null;
    let state = 'waiting';
    if (working) state = 'working';
    else if (queued && (queued.reason === 'limit' || queued.reason === 'exhausted')) state = 'held';
    else if (queued) state = 'queued';
    else if (last && !last.live && (last.kind === 'timeout' || last.kind === 'unavailable')) state = 'queued';
    else if (last && !last.live && last.limit) state = 'held';
    else if (lastTester && !lastTester.live) state = lastTester.pass ? 'verified' : 'failed';
    else if (lastCoder && !lastCoder.live) state = lastCoder.pass ? 'passed' : 'failed';
    else if (coders.length) state = 'done';
    return {
      ...s,
      files: Array.isArray(s.files) ? s.files : [s.files].filter(Boolean),
      rounds: coders.length,
      // Who took the step: the latest coder sent on it, its model, and the worker model behind it.
      coder: (() => {
        const a = coders.length ? activity.agents[coders[coders.length - 1].id] : null;
        return a ? { label: a.label, model: modelName(a.model), worker: a.worker || a.plannedWorker || null } : null;
      })(),
      coderModel: modelName(activity.roster?.coder?.model) || null,
      coderTries,
      testerTries,
      testerFailed: Boolean(lastTester && !lastTester.live && lastTester.kind === 'fail'),
      queued,
      state,
      working,
    };
  });

  // Coders sent without a plan step (a run from before the loop, or a refused call).
  const unplanned = ofType('coder').filter((c) => !claims.has(c.id) && !/^\s*POOL\b/.test(String(c.input?.prompt || '')) && !stepRows.some((s) => new RegExp(`STEP\\s+${s.id}\\b`).test(String(c.input?.prompt || ''))) && c.status !== 'error');
  // The pool: coders sent to take steps themselves, and how many are still at work.
  const poolCalls = ofType('coder').filter((c) => /^\s*POOL\b/.test(String(c.input?.prompt || '')) && c.status !== 'error');
  const pool = { size: poolCalls.length, working: poolCalls.filter(live).length, waiting: poolCalls.filter((c) => live(c) && calls.some((x) => x.agent === c.id && ends(x.tool, 'claim_step') && live(x))).length };

  // The Scheduler: the lead's next_batch calls, and what the latest one said.
  const batches = calls.filter((c) => ends(c.tool, 'next_batch'));
  const lastBatch = batches[batches.length - 1] || null;
  const said = String(lastBatch?.result || '');
  const batchIds = [];
  {
    const lines = said.split('\n');
    const at = lines.findIndex((l) => l.startsWith('BATCH'));
    for (let i = at + 1; at >= 0 && i < lines.length && /^\s{2}\S/.test(lines[i]); i++) batchIds.push(lines[i].trim().split(/\s+/)[0]);
  }
  const count = (word) => said.split('\n').filter((l) => l.startsWith(word)).length;
  const scheduler = { calls: batches.length, working: live(lastBatch), batch: batchIds, waiting: count('WAITING'), queued: count('QUEUED'), held: count('HELD'), allPass: /Every step passes/.test(said) };

  // The Scheduler's record of the loop (server/src/audit.js loopDetail), merged over what the
  // stream showed.
  const detail = audit?.loop?.detail?.steps?.length ? audit.loop.detail : null;
  const queue = audit?.loop?.queue || [];
  const rows = !detail
    ? stepRows
    : detail.steps.map((d) => {
        const seen = stepRows.find((x) => x.id === d.id) || null;
        const tries = d.attempts.map((a) => ({
          id: `${d.id}:${a.n}`,
          by: a.by === 'tester' || a.by === 'verify' ? 'tester' : 'coder',
          verify: a.by === 'verify',
          live: false,
          pass: a.pass,
          kind: a.kind,
          line: `${String(a.kind).toUpperCase()}  attempt ${a.n}${a.sig ? `: ${a.sig}` : ''}`,
        }));
        const coderTries = tries.filter((t) => t.by !== 'tester');
        const testerTries = tries.filter((t) => t.by === 'tester');
        const lastC = coderTries[coderTries.length - 1];
        const lastT = testerTries[testerTries.length - 1];
        const q = queue.find((x) => x.step === d.id) || null;
        const working = Boolean(d.working || seen?.working);
        let state = 'waiting';
        if (working) state = 'working';
        else if (q && (q.reason === 'limit' || q.reason === 'exhausted')) state = 'held';
        else if (q) state = 'queued';
        else if (lastT) state = lastT.pass ? 'verified' : 'failed';
        else if (lastC) state = lastC.pass ? 'passed' : 'failed';
        // Checks still running show from the stream (the record has only finished ones).
        const liveTries = (seen ? [...seen.coderTries, ...seen.testerTries] : []).filter((t) => t.live);
        return {
          ...d,
          spec: seen?.spec,
          rounds: seen?.rounds || (d.coder ? 1 : 0),
          coder: d.coder?.worker ? { label: `Coder ${d.coder.slot}`, model: d.coder.worker, worker: null } : seen?.coder || null,
          coderModel: seen?.coderModel || null,
          coderTries: [...coderTries, ...liveTries.filter((t) => t.by !== 'tester')],
          testerTries: [...testerTries, ...liveTries.filter((t) => t.by === 'tester')],
          testerFailed: Boolean(lastT && lastT.kind === 'fail'),
          queued: q,
          state,
          working,
        };
      });
  const serverPool = detail?.pool || null;

  const lead = activity.agents.main;
  return {
    scheduler,
    pool,
    verified: verifies.length,
    lead: { working: lead?.status === 'working', dispatched: dispatches.length, model: modelName(lead?.model) },
    scout: agentState(ofType('scout'), 'scout'),
    planner: agentState(ofType('planner'), 'planner'),
    builder: agentState(ofType('builder'), 'builder'),
    tester: agentState(ofType('tester'), 'tester'),
    reviewer: agentState(ofType('reviewer'), 'reviewer'),
    plan: planCall ? { goal, writing: live(planCall), refusedBefore: planCalls.filter(refused).length } : null,
    steps: rows,
    native: serverPool,
    unplanned: unplanned.map((c) => ({ id: c.id, task: c.input?.description || 'coder', working: live(c) })),
  };
}

const path = (a, b) => {
  const dx = Math.max(40, (b.x - a.x) / 2);
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
};

function Edge({ d, active, kind = 'flow', label, lx, ly }) {
  return (
    <g className={`loopv__edge loopv__edge--${kind}${active ? ' is-active' : ''}`}>
      <path d={d} className="loopv__edge-base" markerEnd="url(#loopv-arrow)" />
      {active && <path d={d} className="loopv__edge-flow" />}
      {label && (
        <text x={lx} y={ly} className="loopv__edge-label">
          {label}
        </text>
      )}
    </g>
  );
}

function Node({ x, y, w = W.node, h = NODE_H, glyph, title, model, sub, status, working, dim, children }) {
  return (
    <div className={`loopv__node${working ? ' is-live' : ''}${dim ? ' is-dim' : ''}`} style={{ left: x, top: y, width: w, height: h }}>
      <div className="loopv__node-head">
        <span className="loopv__glyph">{glyph}</span>
        <span className="loopv__title">{title}</span>
        {status && <span className={`loopv__status loopv__status--${status.replace(/\s.*/, '')}`}>{status}</span>}
      </div>
      {model && <div className="loopv__model">{model}</div>}
      {sub && <div className="loopv__sub">{sub}</div>}
      {children}
    </div>
  );
}

const STATE_LABEL = { waiting: 'waiting', working: 'working', passed: 'check passed', verified: 'verified', failed: 'failed', done: 'reported', queued: 'queued for retry', held: 'held for the lead' };

function Marks({ tries, label }) {
  if (!tries.length) return null;
  return (
    <div className="loopv__marks">
      <span className="loopv__marks-label">{label}</span>
      {tries.map((t) => (
        <span key={t.id} className={`loopv__mark${t.live ? ' is-live' : t.pass ? ' is-pass' : t.kind === 'timeout' || t.kind === 'unavailable' ? ' is-wait' : ' is-fail'}`} title={t.line} />
      ))}
    </div>
  );
}

const agentStatus = (a) => (a.working ? 'working' : a.count ? 'done' : 'standing by');

export default function LoopView({ activity, version, audit = null }) {
  const m = useMemo(() => loopModel(activity, audit), [activity, version, audit]);
  const wrap = useRef(null);
  const [scale, setScale] = useState(1);

  const rows = m.steps.length ? m.steps : m.unplanned.length ? m.unplanned : [];
  const bodyH = Math.max(rows.length, 1) * (STEP_H + STEP_GAP) - STEP_GAP;
  const MIN_BODY = NODE_H * 3 + 80; // room for the Scheduler above the lead and the Audit above the reviewer
  const height = TOP + Math.max(bodyH, MIN_BODY) + 110;
  const mid = TOP + Math.max(bodyH, MIN_BODY) / 2;
  const nodeY = mid - NODE_H / 2;
  const rowY = (i) => TOP + i * (STEP_H + STEP_GAP) + (Math.max(bodyH, MIN_BODY) - bodyH) / 2;
  const sideY = nodeY - NODE_H - 34;

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return undefined;
    // Fitted to the width, but never so small the boxes cannot be read (it scrolls instead).
    const fit = () => setScale(Math.max(0.8, Math.min(1.15, (el.clientWidth - 24) / TOTAL_W)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const right = (x, w, y) => ({ x: x + w, y });
  const left = (x, y) => ({ x, y });
  const plannerY = m.scout.count ? nodeY + 40 : nodeY;
  const scoutY = plannerY - NODE_H - 34;
  const anyStepLive = m.steps.some((s) => s.working);

  return (
    <div className="loopv" ref={wrap}>
      <div className="loopv__legend">
        <span>
          <i className="loopv__mark is-pass" /> check passed
        </span>
        <span>
          <i className="loopv__mark is-fail" /> check failed
        </span>
        <span>
          <i className="loopv__mark is-wait" /> timed out / unreachable: retried by the Scheduler
        </span>
        <span>
          <i className="loopv__mark is-live" /> running
        </span>
        <span className="loopv__legend-loop">loop: a step goes round until its check passes</span>
      </div>
      <div className="loopv__fit" style={{ height: height * scale }}>
      <div className="loopv__world" style={{ width: TOTAL_W, height, transform: `scale(${scale})` }}>
        <svg className="loopv__svg" width={TOTAL_W} height={height}>
          <defs>
            <marker id="loopv-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" className="loopv__arrow" />
            </marker>
          </defs>
          <Edge d={path(right(X.lead, W.node, nodeY + NODE_H / 2), left(X.planner, plannerY + NODE_H / 2))} active={m.planner.working} label="plan this" lx={X.lead + W.node + 14} ly={nodeY + NODE_H / 2 - 8} />
          {m.scout.count > 0 && (
            <Edge d={path(right(X.lead, W.node, nodeY + 24), left(X.planner, scoutY + NODE_H / 2))} active={m.scout.working} kind="side" label="find" lx={X.lead + W.node + 14} ly={scoutY + NODE_H / 2} />
          )}
          {!rows.length && m.builder.count > 0 && (
            <>
              <Edge d={path(right(X.lead, W.node, nodeY + NODE_H / 2), left(X.steps, rowY(0) + STEP_H / 2))} active={m.builder.working} label="BUILD" lx={X.lead + W.node + 14} ly={nodeY + NODE_H / 2 + 18} />
              <Edge d={path(right(X.steps, W.step, rowY(0) + STEP_H / 2), left(X.reviewer, nodeY + NODE_H / 2))} active={m.reviewer.working} kind="side" />
            </>
          )}
          {rows.map((s, i) => {
            const y = rowY(i) + STEP_H / 2;
            const from = m.steps.length ? right(X.planner, W.node, plannerY + NODE_H / 2) : right(X.lead, W.node, nodeY + NODE_H / 2);
            return (
              <g key={s.id}>
                <Edge d={path(from, left(X.steps, y))} active={s.working} kind={m.steps.length ? 'flow' : 'side'} />
                <Edge d={path(right(X.steps, W.step, y), left(X.tester, nodeY + NODE_H / 2))} active={m.tester.working} />
                {s.coderTries && s.coderTries.length > 1 && (
                  <Edge
                    d={`M${X.steps + W.step - 70},${rowY(i)} C${X.steps + W.step - 70},${rowY(i) - 26} ${X.steps + W.step + 26},${rowY(i) - 26} ${X.steps + W.step},${rowY(i) + 22}`}
                    active={s.working}
                    kind="loop"
                    label={`loop x${s.coderTries.length}`}
                    lx={X.steps + W.step - 62}
                    ly={rowY(i) - 14}
                  />
                )}
                {s.testerFailed && (
                  <Edge d={path({ x: X.tester, y: nodeY + NODE_H - 12 }, { x: X.steps + W.step, y: y + 30 })} kind="back" label="fail: back to a coder" lx={X.steps + W.step + 20} ly={y + 48} />
                )}
              </g>
            );
          })}
          <Edge d={path(right(X.tester, W.node, nodeY + NODE_H / 2), left(X.reviewer, nodeY + NODE_H / 2))} active={m.reviewer.working} />
          {/* The lead asks the Scheduler what goes next; every check and every token is booked by the Audit. */}
          <Edge d={`M${X.lead + W.node / 2},${nodeY} L${X.lead + W.node / 2},${sideY + NODE_H}`} active={m.scheduler.working} kind="side" label="next batch?" lx={X.lead + W.node / 2 + 10} ly={nodeY - 12} />
          <Edge d={path({ x: X.tester + W.node / 2, y: nodeY }, left(X.reviewer, sideY + NODE_H / 2))} kind="side" label="checks, tokens" lx={X.tester + W.node / 2 + 12} ly={nodeY - 12} />
          <Edge
            d={`M${X.reviewer + W.node / 2},${nodeY + NODE_H} C${X.reviewer + W.node / 2},${height - 30} ${X.reviewer + W.node / 2},${height - 30} ${X.reviewer},${height - 30} L${X.lead + W.node},${height - 30} C${X.lead + W.node / 2},${height - 30} ${X.lead + W.node / 2},${height - 30} ${X.lead + W.node / 2},${nodeY + NODE_H}`}
            active={m.lead.working && !m.planner.working && !anyStepLive && !m.tester.working && !m.reviewer.working && m.lead.dispatched > 0}
            kind="report"
            label="report to the consultant"
            lx={X.steps + 40}
            ly={height - 38}
          />
        </svg>

        <div className="loopv__colhead" style={{ left: X.lead }}>Consultant</div>
        <div className="loopv__colhead" style={{ left: X.planner }}>Plan</div>
        <div className="loopv__colhead" style={{ left: X.steps }}>Workers · one loop per step</div>
        <div className="loopv__colhead" style={{ left: X.tester }}>Validation</div>
        <div className="loopv__colhead" style={{ left: X.reviewer }}>Review</div>

        <Node x={X.lead} y={nodeY} glyph="◆" title="Lead" model={m.lead.model} status={m.lead.working ? 'working' : 'idle'} working={m.lead.working} sub={`${m.lead.dispatched} dispatch${m.lead.dispatched === 1 ? '' : 'es'}`} />
        {m.scout.count > 0 && <Node x={X.planner} y={scoutY} glyph="○" title="Scout" model={m.scout.model} status={agentStatus(m.scout)} working={m.scout.working} sub={`${m.scout.count} errand${m.scout.count === 1 ? '' : 's'} · ${m.scout.calls} calls`} />}
        <Node
          x={X.planner}
          y={plannerY}
          glyph="◈"
          title="Planner"
          model={m.planner.model}
          status={m.plan?.writing ? 'writing plan' : agentStatus(m.planner)}
          working={m.planner.working}
          dim={!m.planner.count}
          sub={m.plan ? `${m.steps.length} step${m.steps.length === 1 ? '' : 's'}${m.plan.goal ? ` · ${m.plan.goal}` : ''}` : m.planner.count ? 'no plan recorded yet' : 'every change starts here'}
        />

        {m.steps.map((s, i) => (
          <div key={s.id} className={`loopv__node loopv__step loopv__step--${s.state}${s.working ? ' is-live' : ''}`} style={{ left: X.steps, top: rowY(i), width: W.step, height: STEP_H }}>
            <div className="loopv__node-head">
              <span className="loopv__stepid">{s.id}</span>
              <span className="loopv__title">{s.title || s.spec?.slice(0, 60)}</span>
              <span className={`loopv__status loopv__status--${s.state}`}>{s.recording && s.state === 'waiting' ? 'being planned' : STATE_LABEL[s.state]}</span>
            </div>
            <div className="loopv__sub">{s.files.map(base).join(', ')}</div>
            <div className="loopv__sub loopv__check" title={s.check}>
              check: {s.check}
            </div>
            <div className="loopv__steprow">
              <span className="loopv__who" title={s.coder ? [s.coder.label, s.coder.model, s.coder.worker && `files by ${s.coder.worker}`].filter(Boolean).join(' · ') : ''}>
                ◆ {s.coder ? s.coder.label : 'Coder'}
                <b className="loopv__who-model">{s.coder?.model || s.coderModel || ''}</b>
                {s.coder?.worker && <b className="loopv__who-model">{`→ ${s.coder.worker}`}</b>}
                {s.rounds > 1 ? ` · round ${s.rounds}` : s.rounds ? '' : ' · not sent'}
              </span>
              <Marks tries={s.coderTries} label="" />
            </div>
            {s.testerTries.length > 0 && (
              <div className="loopv__steprow">
                <span className="loopv__who">{s.testerTries.every((t) => t.verify) ? '◷ Verify' : '△ Tester'}</span>
                <Marks tries={s.testerTries} label="" />
              </div>
            )}
          </div>
        ))}
        {!m.steps.length &&
          m.unplanned.map((c, i) => (
            <Node key={c.id} x={X.steps} y={rowY(i)} w={W.step} h={STEP_H} glyph="◆" title="Coder" status={c.working ? 'working' : 'reported'} working={c.working} sub={`${c.task} · sent without a plan step`} />
          ))}
        {!rows.length && m.builder.count > 0 && (
          <Node x={X.steps} y={rowY(0)} w={W.step} h={STEP_H} glyph="■" title="Builder" model={m.builder.model} status={m.builder.working ? 'working' : 'done'} working={m.builder.working} sub={`the whole request, in one go · ${m.builder.calls} calls${m.builder.count > 1 ? ` · round ${m.builder.count}` : ''}`}>
            <div className="loopv__sub loopv__check">small and medium requests skip the plan: one strong agent is faster</div>
          </Node>
        )}
        {!rows.length && !m.builder.count && (
          <div className="loopv__empty" style={{ left: X.steps, top: rowY(0), width: W.step, height: STEP_H }}>
            The planner&apos;s steps appear here, one lane each: the coder sent on it, and a mark for every check it runs.
          </div>
        )}

        <Node
          x={X.tester}
          y={nodeY}
          glyph="△"
          title="Tester"
          model={m.tester.model}
          status={agentStatus(m.tester)}
          working={m.tester.working}
          dim={!m.tester.count}
          sub={(() => {
            const tested = m.steps.filter((s) => s.testerTries.length);
            if (!tested.length) return m.tester.count ? `${m.tester.calls} calls` : 'checks every step again';
            const ok = tested.filter((s) => s.state === 'verified').length;
            return `${ok} of ${m.steps.length} steps verified`;
          })()}
        />
        <Node x={X.reviewer} y={nodeY} glyph="◇" title="Reviewer" model={m.reviewer.model} status={agentStatus(m.reviewer)} working={m.reviewer.working} dim={!m.reviewer.count} sub={m.reviewer.count ? `${m.reviewer.calls} calls` : 'reads the finished change'} />

        <Node
          x={X.lead}
          y={sideY}
          glyph="◷"
          title="Scheduler"
          model="no model · 0 tokens"
          status={m.scheduler.working || m.pool.working || m.native?.active ? 'working' : m.scheduler.calls ? `${m.scheduler.calls} batch${m.scheduler.calls === 1 ? '' : 'es'}` : m.pool.size ? 'done' : 'standing by'}
          working={m.scheduler.working || m.pool.working > 0 || Boolean(m.native?.active)}
          dim={!m.scheduler.calls && !m.pool.size && !m.native}
          sub={
            m.native
              ? m.native.down
                ? `worker coders cannot work: ${m.native.down}`
                : m.native.active
                  ? `${m.native.active} of ${m.native.coders} worker coders at work`
                  : `${m.native.coders} worker coder${m.native.coders === 1 ? '' : 's'} took the steps`
              : m.pool.working
              ? `pool of ${m.pool.size}: ${m.pool.working - m.pool.waiting} coding, ${m.pool.waiting} waiting for a step`
              : !m.scheduler.calls
                ? m.pool.size
                  ? `pool of ${m.pool.size} coder${m.pool.size === 1 ? '' : 's'} took the steps`
                  : 'decides what goes next'
              : m.scheduler.allPass
                ? m.verified
                  ? `every step passes · verified ${m.verified}x, no model`
                  : 'every step passes: verify next'
                : [m.scheduler.batch.length ? `send ${m.scheduler.batch.join(', ')}` : null, m.scheduler.waiting ? `${m.scheduler.waiting} waiting` : null, m.scheduler.queued ? `${m.scheduler.queued} queued` : null, m.scheduler.held ? `${m.scheduler.held} held` : null].filter(Boolean).join(' · ') || 'nothing to send'
          }
        />
        {(() => {
          const last = audit?.reports?.[audit.reports.length - 1] || null;
          const now = audit?.live || null;
          const t = last?.totals;
          const fails = audit?.loop ? audit.loop.failed + audit.loop.timeouts + audit.loop.unavailable : 0;
          return (
            <Node
              x={X.reviewer}
              y={sideY - 16}
              h={NODE_H + 16}
              glyph="≡"
              title="Audit"
              model="no model · 0 tokens"
              status={now ? 'counting' : last ? `turn ${last.turn + 1}` : 'standing by'}
              working={Boolean(now)}
              dim={!now && !last}
              sub={now ? `${fmtTokens(now.tokens)} tokens · ${fmtUsd(now.costUsd)} so far` : t ? `${fmtTokens(t.tokens)} tokens · ${fmtUsd(t.costUsd)}` : 'tokens per action, failed checks'}
            >
              <div className="loopv__sub">{fails ? `${fails} failed check${fails === 1 ? '' : 's'} collected` : last || now ? 'no failed checks' : ''}</div>
            </Node>
          );
        })()}
      </div>
      </div>
    </div>
  );
}
