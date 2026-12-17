import React, { useEffect, useState } from 'react';
import { firstLine, hintFor, stringify } from '../lib/parts';
import { describeCall, liveCalls } from '../lib/activity';

/**
 * The work an agent does between its replies, as a list of steps.
 *
 * Every tool call is a step: a dot on a line, the tool's name, and what it is aimed at in a few
 * words ("Write …/lib/attachments.js · 264 lines", "Bash  Run the tests"). Opened, a step shows
 * what went in (the command, the file's new text, an edit as removed and added lines) and, in the
 * step that follows it, what came back. A to-do list the agent keeps is drawn as a checklist. So the
 * progress of a job can be read in the conversation while it happens, not only its final reply.
 */

const CAP = 60;

const shortPath = (p) => {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/');
};

const lineCount = (s) => (s ? String(s).split('\n').length : 0);

/** A tool call in a few words: its target, and a small fact about its size where there is one. */
export function describeStep(tool, input) {
  const t = String(tool || '');
  const i = input && typeof input === 'object' ? input : {};
  if (/^(Bash|PowerShell|Shell)$/i.test(t)) return { what: i.description || firstLine(i.command), fact: i.run_in_background ? 'in the background' : '' };
  if (t === 'Write') return { what: shortPath(i.file_path), fact: i.content ? `${lineCount(i.content)} lines` : '' };
  if (/^(Edit|MultiEdit)$/.test(t)) {
    const edits = Array.isArray(i.edits) ? i.edits : [i];
    const minus = edits.reduce((n, e) => n + lineCount(e.old_string), 0);
    const plus = edits.reduce((n, e) => n + lineCount(e.new_string), 0);
    return { what: shortPath(i.file_path), fact: `+${plus} −${minus}` };
  }
  if (/^(Read|NotebookEdit)$/.test(t)) return { what: shortPath(i.file_path || i.notebook_path), fact: i.offset ? `from line ${i.offset}` : '' };
  if (t === 'Grep') return { what: `"${String(i.pattern || '').slice(0, 60)}"`, fact: i.path ? `in ${shortPath(i.path)}` : i.glob || '' };
  if (t === 'Glob') return { what: String(i.pattern || ''), fact: i.path ? `in ${shortPath(i.path)}` : '' };
  if (/^(Agent|Task)$/.test(t)) return { what: i.description || firstLine(i.prompt), fact: i.subagent_type || '' };
  if (/^Web(Fetch|Search)$/.test(t)) return { what: i.url || i.query || '', fact: '' };
  if (t === 'TodoWrite') {
    const todos = Array.isArray(i.todos) ? i.todos : [];
    return { what: `${todos.filter((x) => x.status === 'completed').length} of ${todos.length} done`, fact: '' };
  }
  return { what: hintFor(i), fact: '' };
}

function clip(text) {
  const lines = String(text || '').split('\n');
  return lines.length > CAP ? { text: lines.slice(0, CAP).join('\n'), more: lines.length - CAP } : { text: lines.join('\n'), more: 0 };
}

/** What went into a step, in the form that reads best for its tool. */
function StepInput({ tool, input }) {
  const t = String(tool || '');
  const i = input && typeof input === 'object' ? input : {};
  if (/^(Bash|PowerShell|Shell)$/i.test(t) && i.command) return <pre className="step__pre">{i.command}</pre>;
  if (t === 'Write' && typeof i.content === 'string') {
    const c = clip(i.content);
    return (
      <pre className="step__pre">
        {c.text}
        {c.more > 0 && <span className="step__more">{`\n… ${c.more} more lines`}</span>}
      </pre>
    );
  }
  if (/^(Edit|MultiEdit)$/.test(t)) {
    const edits = Array.isArray(i.edits) ? i.edits : [i];
    return (
      <pre className="step__pre step__pre--diff">
        {edits.map((e, k) => (
          <React.Fragment key={k}>
            {k > 0 && <span className="step__more">{'\n'}</span>}
            {String(e.old_string || '').split('\n').slice(0, CAP).map((l, j) => (
              <span key={`o${j}`} className="step__del">{`- ${l}\n`}</span>
            ))}
            {String(e.new_string || '').split('\n').slice(0, CAP).map((l, j) => (
              <span key={`n${j}`} className="step__add">{`+ ${l}\n`}</span>
            ))}
          </React.Fragment>
        ))}
      </pre>
    );
  }
  return <pre className="step__pre">{stringify(input)}</pre>;
}

/** The agent's own to-do list, as a checklist: the plainest picture of how far a job is. */
function Todos({ todos }) {
  return (
    <ul className="step__todos">
      {todos.map((todo, k) => (
        <li key={k} className={`is-${todo.status || 'pending'}`}>
          <span className="step__check" aria-hidden="true" />
          <span>{todo.status === 'in_progress' ? todo.activeForm || todo.content : todo.content}</span>
        </li>
      ))}
    </ul>
  );
}

export function ToolStep({ part }) {
  const tool = part.toolName || 'Tool';
  if (part.streaming) {
    return (
      <div className="step is-running">
        <span className="step__dot" aria-hidden="true" />
        <div className="step__line">
          <strong className="step__name">{tool}</strong>
          <span className="step__what">writing the call…</span>
        </div>
      </div>
    );
  }
  const { what, fact } = describeStep(tool, part.input);
  const todos = tool === 'TodoWrite' && Array.isArray(part.input?.todos) ? part.input.todos : null;
  if (todos) {
    return (
      <div className="step step--todos">
        <span className="step__dot" aria-hidden="true" />
        <div className="step__line">
          <strong className="step__name">Plan</strong>
          <span className="step__what">{what}</span>
        </div>
        <Todos todos={todos} />
      </div>
    );
  }
  return (
    <details className="step">
      <summary className="step__line">
        <span className="step__dot" aria-hidden="true" />
        <strong className="step__name">{tool}</strong>
        <span className="step__what" title={what}>
          {what}
        </span>
        {fact && <span className="step__fact">{fact}</span>}
      </summary>
      <div className="step__io">
        <span className="step__tag">IN</span>
        <StepInput tool={tool} input={part.input} />
      </div>
    </details>
  );
}

export function ResultStep({ part }) {
  const c = clip(part.text);
  return (
    <details className={`step step--out${part.isError ? ' is-error' : ''}`}>
      <summary className="step__line">
        <span className="step__tag">{part.isError ? 'ERR' : 'OUT'}</span>
        <span className="step__what" title={firstLine(part.text)}>
          {firstLine(part.text)}
        </span>
        {lineCount(part.text) > 1 && <span className="step__fact">{lineCount(part.text)} lines</span>}
      </summary>
      <div className="step__io">
        <pre className="step__pre">
          {c.text}
          {c.more > 0 && <span className="step__more">{`\n… ${c.more} more lines`}</span>}
        </pre>
      </div>
    </details>
  );
}

export function ThinkingStep({ part }) {
  return (
    <details className="step step--thinking">
      <summary className="step__line">
        <span className="step__dot" aria-hidden="true" />
        <strong className="step__name">Thinking</strong>
        <span className="step__fact">{`${Math.max(1, Math.round(String(part.text || '').length / 4))} tokens`}</span>
      </summary>
      <div className="step__io">
        <pre className="step__pre step__pre--prose">{part.text}</pre>
      </div>
    </details>
  );
}

const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/**
 * What is happening right now, under the conversation, for as long as the agent works: what it is
 * doing, how many of its crew are at it, and for how long.
 */
export function LiveStatus({ run, activity, writing }) {
  const busy = run && (run.status === 'busy' || run.status === 'starting' || run.compacting);
  const [since, setSince] = useState(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!busy) {
      setSince(null);
      return undefined;
    }
    setSince(Date.now());
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [busy]);
  if (!busy) return null;

  const calls = activity ? liveCalls(activity) : [];
  const atWork = activity ? activity.agentOrder.filter((k) => activity.agents[k].status === 'working' && k !== 'main').length : 0;
  let text = 'Thinking';
  if (run.compacting) text = 'Making room: summarising the conversation so far';
  else if (run.pendingPermission) text = 'Waiting for your approval';
  else if (run.status === 'starting') text = 'Starting the agent';
  else if (calls.length) text = describeCall(calls[calls.length - 1]) || 'Working';
  else if (writing) text = 'Writing';

  return (
    <div className={`livestatus${run.pendingPermission ? ' is-waiting' : ''}`} role="status">
      <svg className="livestatus__spark" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
        <path d="M12 2v20M2 12h20M4.9 4.9l14.2 14.2M19.1 4.9L4.9 19.1" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" fill="none" />
      </svg>
      <span className="livestatus__text">{text.charAt(0).toUpperCase() + text.slice(1)}…</span>
      {atWork > 0 && <span className="livestatus__fact">{atWork} of the crew working</span>}
      {calls.length > 1 && <span className="livestatus__fact">{calls.length} steps at once</span>}
      {since && <span className="livestatus__fact">{clock(Date.now() - since)}</span>}
    </div>
  );
}
