/**
 * Several agents' activity as one: the whole crew of a team run on one map.
 *
 * Each agent of a run has its own activity model (lib/activity.js): its calls, the files it touched,
 * its subagents. The Graph, Cards, Flow and Lanes views draw one such model. To see the crew
 * together, the models are folded into one of the same shape: every agent keeps its own row and its
 * own calls (ids prefixed with its run, so two agents never collide), and a file touched by several
 * agents is one node with their touches added up.
 *
 * The result is filled into the object handed in, so its identity never changes while the crew works:
 * the views keep their layout and only redraw (they are told by `version`).
 */

export function emptySociety() {
  return { cwd: null, mainLabel: null, agents: {}, agentOrder: [], calls: {}, callOrder: [], targets: {}, streaming: {}, version: 0, totals: { calls: 0, edits: 0, reads: 0, files: 0 } };
}

/**
 * @param into     the object to fill (from emptySociety())
 * @param sources  [{ id, activity | null, label, glyph, status }] in the order the agents should appear;
 *                 an agent with no activity yet (standing by, not reached) is still listed, idle
 * @param cwd      the folder the run works in
 */
export function fillSociety(into, sources, cwd) {
  const agents = {};
  const agentOrder = [];
  const calls = {};
  const starts = [];
  const targets = {};
  const totals = { calls: 0, edits: 0, reads: 0, files: 0 };

  const addAgent = (key, agent) => {
    agents[key] = { ...agent, key, index: agentOrder.length };
    agentOrder.push(key);
  };

  for (const src of sources) {
    const a = src.activity;
    const own = (k) => `${src.id}:${k}`;
    if (!a || a.agentOrder.length === 0) {
      addAgent(own('main'), { label: src.label, glyph: src.glyph || '○', parentCall: null, lastCall: null, tool: null, status: src.status === 'working' ? 'working' : 'idle' });
      continue;
    }
    for (const k of a.agentOrder) {
      const ag = a.agents[k];
      addAgent(own(k), {
        ...ag,
        label: k === 'main' ? src.label : `${src.label} · ${ag.label}`,
        glyph: k === 'main' ? src.glyph || ag.glyph : ag.glyph,
        parentCall: ag.parentCall ? own(ag.parentCall) : null,
        lastCall: ag.lastCall ? own(ag.lastCall) : null,
      });
    }
    for (const id of a.callOrder) {
      const c = a.calls[id];
      calls[own(id)] = { ...c, id: own(id), agent: own(c.agent) };
      starts.push([c.startedAt || 0, own(id)]);
    }
    for (const [key, t] of Object.entries(a.targets)) {
      const row = targets[key];
      if (!row) {
        targets[key] = { ...t };
        continue;
      }
      for (const n of ['reads', 'edits', 'writes', 'searches', 'runs']) row[n] += t[n] || 0;
      if ((t.lastAt || 0) > (row.lastAt || 0)) {
        row.lastAt = t.lastAt;
        row.lastOp = t.lastOp;
      }
      row.firstAt = Math.min(row.firstAt || Infinity, t.firstAt || Infinity);
      row.guess = row.guess && t.guess;
      if (t.kind === 'file') row.kind = 'file';
      if (t.label) row.label = t.label;
    }
    totals.calls += a.totals.calls || 0;
    totals.edits += a.totals.edits || 0;
    totals.reads += a.totals.reads || 0;
  }
  totals.files = Object.values(targets).filter((t) => t.kind === 'file' && !t.guess).length;

  into.cwd = cwd || into.cwd;
  into.agents = agents;
  into.agentOrder = agentOrder;
  into.calls = calls;
  into.callOrder = starts.sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  into.targets = targets;
  into.totals = totals;
  into.version += 1;
  return into;
}
