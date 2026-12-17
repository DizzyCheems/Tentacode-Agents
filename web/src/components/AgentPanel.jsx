import React from 'react';
import { describeCall, agentModelLine, agentTaskLine } from '../lib/activity';

/**
 * The agents, one card each, beside the graph.
 *
 * Each card carries a small "port" on its graph-facing edge. The NeuralMap
 * looks those up through `portsRef` and launches every spark from there, so a
 * signal visibly leaves the agent that sent it and crosses into the project.
 */

const OP_MARK = { read: '○', edit: '■', write: '■', search: '◇', run: '›', web: '›', shell: '·' };
const base = (p) => (p ? String(p).split('/').pop() : '');

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

export default function AgentPanel({ activity, portsRef, now = Date.now() }) {
  const agents = activity ? activity.agentOrder.map((k) => activity.agents[k]) : [];

  // Per-agent history, newest first, from the tail of the call log.
  const history = new Map();
  if (activity) {
    for (let i = activity.callOrder.length - 1; i >= 0 && i >= activity.callOrder.length - 400; i--) {
      const call = activity.calls[activity.callOrder[i]];
      const list = history.get(call.agent) || [];
      if (list.length < 6) list.push(call);
      history.set(call.agent, list);
    }
  }

  const setPort = (key) => (el) => {
    if (!portsRef) return;
    if (el) portsRef.current.set(key, el);
    else portsRef.current.delete(key);
  };

  return (
    <aside className="apanel">
      <header className="apanel__head">
        <span>Agents</span>
        <span className="apanel__n">{agents.length}</span>
      </header>
      {agents.length === 0 && <p className="apanel__empty">Agents appear here as soon as they act.</p>}
      <div className="apanel__list">
        {agents.map((agent) => {
          const current = agent.lastCall ? activity.calls[agent.lastCall] : null;
          const calls = history.get(agent.key) || [];
          let edits = 0;
          let total = 0;
          for (const id of activity.callOrder) {
            const c = activity.calls[id];
            if (c.agent !== agent.key) continue;
            total++;
            if (c.targets.some((t) => t.op === 'edit' || t.op === 'write')) edits++;
          }
          return (
            <section key={agent.key} className={`acard acard--${agent.status}`}>
              <span className="acard__port" ref={setPort(agent.key)} />
              <div className="acard__top">
                <span className="acard__glyph">{agent.glyph}</span>
                <div className="acard__id">
                  <span className="acard__name" title={agent.label}>
                    {agent.label}
                  </span>
                  <span className="acard__status">
                    {agent.standby ? 'standing by' : agent.status === 'working' ? 'working' : agent.status}
                    {' · '}
                    {total} calls · {edits} edits
                  </span>
                  {agentModelLine(agent) && <span className="acard__model">{agentModelLine(agent)}</span>}
                </div>
              </div>
              {!agent.standby && agentTaskLine(agent) && <div className="acard__task">{agentTaskLine(agent)}</div>}
              <div className="acard__now">
                {agent.status === 'working' ? describeCall(current) : current ? `last: ${describeCall(current)}` : agent.standby ? agent.role || 'standing by until the lead calls it' : agent.task || 'waiting'}
              </div>
              {calls.length > 0 && (
                <ol className="acard__log">
                  {calls.map((c) => {
                    const t = c.targets[0];
                    return (
                      <li key={c.id} className={`acard__ev acard__ev--${c.status}`}>
                        <span className="acard__op">{OP_MARK[t?.op] || '·'}</span>
                        <span className="acard__what">
                          {t?.path ? base(t.path) : t?.label ? String(t.label).split('\n')[0] : c.tool}
                        </span>
                        <span className="acard__when">
                          {c.endedAt == null ? (c.status === 'pending' ? 'writing' : 'running') : now - c.endedAt < 4e7 && c.endedAt > 1e12 ? ago(now - c.endedAt) : ''}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
