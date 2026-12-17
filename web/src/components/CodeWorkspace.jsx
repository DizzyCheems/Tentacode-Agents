import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { basename, relativeTime } from '../lib/format';
import Icon from './Icon';
import MapPage from './MapPage';
import RunView from './RunView';
import Composer from './Composer';
import Sidebar from './Sidebar';
import Timeline from './Timeline';
import ContinueComposer from './ContinueComposer';
import Collapse, { FadeSwap } from './Collapse';
import SocietyView from './SocietyView';
import Prose from './Prose';
import { NewSide, SidePanel, SideStrip } from './SideJobs';
import AttachChips from './AttachChips';
import { useAttachments } from '../lib/attachments';
import { CREW_CHOICES, MODEL_CHOICES, crewParam, readModelChoice, writeCrewChoice, writeModelChoice } from '../lib/crewPref';
import { readPermissionMode } from '../lib/permissionMode';

/**
 * The Code workspace: one calm place to hand a coding task to a crew and follow it.
 *
 * Left, the same rail as Studio (search, providers, the folder tree, the conversations) with this
 * workspace's own things on top: the Code / Studio switch, New task, and the tasks as a dropdown.
 * Right, the task as a conversation: your request, what each agent and check did, and the decision
 * that is yours at the gate. Tabs beside the conversation open the same task as the live Map, its
 * agents, its list of tasks and its changes -- the views Studio has always had, unchanged.
 */

const STATUS = {
  running: 'Working',
  awaiting_gate: 'Needs your decision',
  done: 'Done',
  attention: 'Needs you',
  failed: 'Stopped with a problem',
  stopped: 'Stopped',
};
const NEEDS_YOU = ['awaiting_gate', 'attention'];
const SPINE = 'proofing-spine';

/** A run's request without its `package:` / `project:` lines: what the owner actually asked for. */
export function taskTitle(goal) {
  const lines = String(goal || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\b(package|project)\s*:\s*("[^"]*"|\S+)/gi, '').trim())
    .filter(Boolean);
  return lines[0] || 'Untitled task';
}

function packageOf(goal) {
  const m = /\bpackage\s*:\s*([A-Za-z0-9][\w.-]*)/i.exec(String(goal || ''));
  return m ? m[1] : null;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const secs = (a, b) => (a && b ? `${((b - a) / 1000).toFixed(b - a < 10000 ? 1 : 0)} s` : '');

export function ModeSwitch({ mode, onChange }) {
  return (
    <div className="modeswitch" role="tablist" aria-label="Workspace">
      <button className={`modeswitch__btn${mode === 'code' ? ' is-on' : ''}`} onClick={() => onChange('code')} title="Hand a coding task to a crew and follow it">
        <Icon name="terminal" size={14} /> Code
      </button>
      <button className={`modeswitch__btn${mode === 'studio' ? ' is-on' : ''}`} onClick={() => onChange('studio')} title="Gallery, conversations, Map, Crew, Docs and Live">
        <Icon name="viewModule" size={14} /> Studio
      </button>
    </div>
  );
}

export default function CodeWorkspace(props) {
  const { pipelines, onPipelineChange, runs, activeRunId, activeRun, onSelectRun, mode, onMode, sidebar } = props;
  // What the right side shows: the start screen, a crew task, a chat with one agent, or a recorded conversation.
  const [open, setOpen] = useState({ kind: 'new' });
  const [tab, setTab] = useState('chat');
  const [prefill, setPrefill] = useState(null);
  const [tasksOpen, setTasksOpen] = useState(() => localStorage.getItem('tentacode.code.tasksOpen') !== '0');
  // Finished tasks stay folded away until asked for: the rail is for what is live.
  const [recentOpen, setRecentOpen] = useState(false);
  const query = sidebar.search || '';

  const chats = useMemo(() => runs.filter((r) => r.meta?.kind !== 'pipeline' && r.meta?.kind !== 'mission' && !r.meta?.side), [runs]);
  const sidesOf = (id) => runs.filter((r) => r.meta?.parentRunId === id);
  const task = open.kind === 'task' ? pipelines.find((p) => p.id === open.id) || null : null;
  useEffect(() => {
    if (open.kind === 'task' && !task) setOpen({ kind: 'new' });
  }, [open, task]);

  const match = (text) => !query.trim() || String(text).toLowerCase().includes(query.trim().toLowerCase());
  const shown = pipelines.filter((p) => match(p.goal) || match(p.teamName));
  const groups = [
    ['Needs you', shown.filter((p) => NEEDS_YOU.includes(p.status))],
    ['Working', shown.filter((p) => p.status === 'running')],
    ['Recent', shown.filter((p) => !NEEDS_YOU.includes(p.status) && p.status !== 'running').slice(0, 40)],
  ];

  const openTask = (id) => {
    setOpen({ kind: 'task', id });
    setTab('chat');
  };
  const openChat = (id) => {
    onSelectRun(id);
    setOpen({ kind: 'chat' });
    setTab('chat');
  };
  const newTask = (fill = null) => {
    setPrefill(fill);
    setOpen({ kind: 'new' });
  };

  const where = `${open.kind}:${open.kind === 'task' ? open.id : open.kind === 'session' ? sidebar.selectedSession : open.kind === 'chat' ? activeRunId || 'new' : ''}`;

  const header = (
    <div className="code-railhead">
      <ModeSwitch mode={mode} onChange={onMode} />
      <button className={`code-new${open.kind === 'new' ? ' is-on' : ''}`} onClick={() => newTask()}>
        <Icon name="add" size={16} /> New task
      </button>
    </div>
  );

  const tasks = (
    <section className="sidebar__section code-tasks">
      <h2 className="sidebar__heading ftree__heading">
        <button
          className="ftree__toggle"
          onClick={() => {
            localStorage.setItem('tentacode.code.tasksOpen', tasksOpen ? '0' : '1');
            setTasksOpen((o) => !o);
          }}
          aria-expanded={tasksOpen}
        >
          <Icon name={tasksOpen ? 'expandLess' : 'expandMore'} size={12} />
          Tasks
        </button>
        <span className="ftree__current">
          {groups[0][1].length ? `${groups[0][1].length} need${groups[0][1].length === 1 ? 's' : ''} you` : groups[1][1].length ? `${groups[1][1].length} working` : `${shown.length}`}
        </span>
      </h2>
      <Collapse open={tasksOpen}>
        <div className="code-tasks__list">
          {groups.map(([label, items]) =>
            items.length ? (
              <div key={label} className="code-group">
                {label === 'Recent' ? (
                  <h3>
                    <button className="code-group__toggle" onClick={() => setRecentOpen((o) => !o)} aria-expanded={recentOpen}>
                      <Icon name={recentOpen ? 'expandLess' : 'expandMore'} size={11} /> {label} <span>{items.length}</span>
                    </button>
                  </h3>
                ) : (
                  <h3>
                    {label} <span>{items.length}</span>
                  </h3>
                )}
                <Collapse open={label !== 'Recent' || recentOpen || Boolean(query.trim())}>
                {items.map((p) => (
                  <button key={p.id} className={`code-item${open.kind === 'task' && open.id === p.id ? ' is-on' : ''}`} onClick={() => openTask(p.id)} title={p.goal}>
                    <span className={`code-dot is-${p.status}`} aria-hidden="true" />
                    <span className="code-item__text">
                      <span className="code-item__title">{taskTitle(p.goal)}</span>
                      <span className="code-item__sub">
                        {p.template?.name || p.teamName} · {relativeTime(iso(p.createdAt))}
                      </span>
                    </span>
                  </button>
                ))}
                </Collapse>
              </div>
            ) : null,
          )}
          {chats.filter((r) => match(r.title || r.cwd)).length > 0 && (
            <div className="code-group">
              <h3>
                Chats <span>{chats.length}</span>
              </h3>
              {chats
                .filter((r) => match(r.title || r.cwd))
                .map((r) => (
                  <button key={r.id} className={`code-item${open.kind === 'chat' && activeRunId === r.id ? ' is-on' : ''}`} onClick={() => openChat(r.id)}>
                    <span className={`code-dot is-${r.pendingPermission ? 'attention' : r.status === 'busy' ? 'running' : 'done'}`} aria-hidden="true" />
                    <span className="code-item__text">
                      <span className="code-item__title">{r.title || basename(r.cwd)}</span>
                      <span className="code-item__sub">{r.meta?.agent?.name || (r.meta?.roster ? `Lead + crew of ${r.meta.roster.length}` : 'One agent')} · {r.status}
                        {sidesOf(r.id).length > 0 && ` · ${sidesOf(r.id).length} side job${sidesOf(r.id).length === 1 ? '' : 's'}${sidesOf(r.id).some((x) => x.status === 'busy') ? ' working' : ''}`}
                      </span>
                    </span>
                  </button>
                ))}
            </div>
          )}
          {shown.length === 0 && chats.length === 0 && <p className="sidebar__empty">{query.trim() ? 'No task matches the search.' : 'No task yet. Describe one on the right.'}</p>}
        </div>
      </Collapse>
    </section>
  );

  return (
    <div className="code">
      <Sidebar
        {...sidebar}
        header={header}
        extra={tasks}
        onSelectSession={(id) => {
          sidebar.onSelectSession(id);
          setOpen({ kind: 'session' });
        }}
        onNewInFolder={(folder) => {
          sidebar.onNewInFolder(folder);
          setOpen({ kind: 'chat' });
          setTab('chat');
        }}
      />

      <main className="code-main">
        <FadeSwap id={where} className="code-swap">
          {open.kind === 'new' && (
            <NewTask
              {...props}
              prefill={prefill}
              onStarted={(p) => {
                onPipelineChange(p);
                openTask(p.id);
              }}
              onPlainChat={() => openChat(null)}
              onChatStarted={(runId) => openChat(runId)}
            />
          )}
          {open.kind === 'task' && task && <TaskView {...props} p={task} tab={tab} onTab={setTab} onNewOnPackage={(pkg) => newTask({ pkg })} onOpenAgentChat={openChat} />}
          {open.kind === 'chat' && <ChatView {...props} run={activeRun} tab={tab} onTab={setTab} />}
          {open.kind === 'session' && (
            <SessionView
              {...props}
              onContinue={async (...args) => {
                await props.onContinueSession(...args);
                setOpen({ kind: 'chat' });
                setTab('chat');
              }}
            />
          )}
        </FadeSwap>
      </main>
    </div>
  );
}

/** A conversation read back from disk (picked in the rail), with the box that continues it as a live chat. */
function SessionView({ sidebar, session, refreshToken, onOpenImage, onContinue, continuing }) {
  const id = sidebar.selectedSession;
  if (!id) return <div className="code-pane code-pane--empty">Pick a conversation in the list on the left.</div>;
  return (
    <div className="code-task">
      <div className="main__content code-embed">
        <Timeline sessionId={id} refreshToken={refreshToken} onOpenImage={onOpenImage} onContinue={onContinue} onOpenInstance={sidebar.onSelectSession} continuing={continuing} />
      </div>
      <ContinueComposer sessionId={id} session={session} sending={continuing} onContinue={onContinue} />
    </div>
  );
}

/* ------------------------------------------------------------------ new task */

function NewTask({ pipelines, prefill, onStarted, onPlainChat, onChatStarted, onStartRun, sidebar }) {
  const [teams, setTeams] = useState([]);
  const [how, setHow] = useState(() => localStorage.getItem('tentacode.code.how') || `${SPINE}::code-task`);
  const [text, setText] = useState('');
  const [pkg, setPkg] = useState(prefill?.pkg || '');
  const [project, setProject] = useState('');
  // The folder picked in the rail is where a new package's code is copied from, unless another is typed.
  const picked = sidebar?.selectedFolder || '';
  useEffect(() => {
    setProject(picked);
  }, [picked]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const box = useRef(null);
  // A crew's task is text: what is attached (pictures included) is given as paths its agents open.
  const att = useAttachments({ wantImages: false });

  const [model, setModel] = useState(readModelChoice);

  // The teams come from the engine, which may still be starting when this screen first shows (right
  // after the app opens or takes an update): keep asking until it answers, instead of an empty list.
  useEffect(() => {
    let stop = false;
    let timer = null;
    const load = (tries) => {
      api
        .teams()
        .then((d) => {
          if (stop) return;
          setTeams(d.teams || []);
          if (!(d.teams || []).length && tries < 30) timer = setTimeout(() => load(tries + 1), 2000);
        })
        .catch(() => {
          if (!stop && tries < 30) timer = setTimeout(() => load(tries + 1), 2000);
        });
    };
    load(0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (prefill?.pkg) setPkg(prefill.pkg);
    box.current?.focus();
  }, [prefill]);

  // Every crew that can take a task: each team's templates, or the team's own workflow when it has none.
  const options = useMemo(() => {
    // A chat with a lead and its crew is always there: it needs nothing from the teams' files.
    const out = CREW_CHOICES.map((c) => ({
      value: `chat::${c.value}`,
      chat: c.value,
      label: c.value === 'none' ? 'Chat with one agent' : `Chat with a ${c.label.replace(/ crew$| coders$/, '')} crew`,
      group: c.value === 'none' ? '' : c.value === 'claude' ? 'Haiku coders' : c.label,
      hint: `${c.detail} The work is done in the folder you choose; there are no test gates.`,
    }));
    for (const t of teams) {
      const templates = t.templates || [];
      if (!templates.length) out.push({ value: `${t.team}::`, team: t.team, template: null, label: t.name, hint: '' });
      for (const tpl of templates) out.push({ value: `${t.team}::${tpl.id}`, team: t.team, template: tpl.id, label: `${tpl.name}`, group: t.name, hint: tpl.use_when });
    }
    return out;
  }, [teams]);
  const chosen = options.find((o) => o.value === how) || options[0] || null;
  const known = useMemo(() => [...new Set(pipelines.map((p) => packageOf(p.goal)).filter(Boolean))], [pipelines]);
  const spine = chosen?.team === SPINE;
  const firstTime = pkg.trim() && !known.includes(pkg.trim());

  const start = async () => {
    if (!text.trim() || !chosen || busy || att.working) return;
    if (chosen.chat && !project.trim()) {
      setError('Choose the folder to work in: click one in the list on the left, or type its path below.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (chosen.chat) {
        // A chat: the lead and its crew start in the folder, and the text is their first message.
        localStorage.setItem('tentacode.code.how', chosen.value);
        if (chosen.chat !== 'none') writeCrewChoice(chosen.chat);
        const runId = await onStartRun({ cwd: project.trim(), text: att.textWith(text.trim()), permissionMode: readPermissionMode(), crew: crewParam(chosen.chat), model: model || undefined });
        att.clear();
        onChatStarted(runId);
        return;
      }
      const head = [];
      if (spine && pkg.trim()) head.push(`package: ${pkg.trim()}`);
      if (spine && pkg.trim() && project.trim()) head.push(`project: "${project.trim()}"`);
      const goal = [...head, att.textWith(text.trim())].join('\n');
      att.clear();
      localStorage.setItem('tentacode.code.how', chosen.value);
      const started = await api.startPipeline({ team: chosen.team, goal, template: chosen.template || undefined });
      onStarted(started);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="code-start">
      <div className="code-start__inner">
        <img className="code-start__logo" src="/logo.png" alt="" />
        <h1>What should the crew build?</h1>

        <div className="code-card">
          <label className="code-field">
            <span>Crew</span>
            <select value={chosen?.value || ''} onChange={(e) => setHow(e.target.value)}>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.group ? `${o.label}  ·  ${o.group}` : o.label}
                </option>
              ))}
            </select>
          </label>
          {chosen?.hint && <p className="code-card__hint">{chosen.hint}</p>}
          {chosen?.chat && (
            <div className="code-card__row">
              <label className="code-field">
                <span>Folder to work in</span>
                <input value={project} onChange={(e) => setProject(e.target.value)} placeholder="click a folder on the left, or type C:/path/to/the/project" spellCheck={false} />
              </label>
              <label className="code-field">
                <span>Lead model</span>
                <select
                  value={model}
                  onChange={(e) => {
                    writeModelChoice(e.target.value);
                    setModel(e.target.value);
                  }}
                >
                  {MODEL_CHOICES.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {spine && (
            <div className="code-card__row">
              <label className="code-field">
                <span>Package</span>
                <input list="code-packages" value={pkg} onChange={(e) => setPkg(e.target.value)} placeholder="optional: a name, e.g. billing" spellCheck={false} />
                <datalist id="code-packages">
                  {known.map((k) => (
                    <option key={k} value={k} />
                  ))}
                </datalist>
              </label>
              {firstTime && (
                <label className="code-field">
                  <span>Copy its code from</span>
                  <input value={project} onChange={(e) => setProject(e.target.value)} placeholder="optional: C:/path/to/the/project (only read)" spellCheck={false} />
                </label>
              )}
            </div>
          )}
        </div>

        {(error || att.error) && <div className="notice notice--error">{error || att.error}</div>}

        <div className="code-compose" onDragOver={(e) => e.preventDefault()} onDrop={att.onDrop}>
          <AttachChips att={att} />
          <textarea
            ref={box}
            rows={3}
            value={text}
            onPaste={att.onPaste}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) start();
            }}
            placeholder="Describe a task: what to build or change, and what must be true when it is done"
          />
          <div className="code-compose__bar">
            <span className="code-compose__meta">
              <Icon name="memory" size={13} /> This computer
              {chosen && (
                <>
                  <span aria-hidden="true">·</span>
                  <Icon name="smartToy" size={13} /> {chosen.label}
                </>
              )}
            </span>
            <button className="code-send" onClick={start} disabled={busy || !text.trim() || !chosen} title="Start (Ctrl+Enter)">
              {busy ? 'Starting…' : 'Start'} <Icon name="send" size={14} />
            </button>
          </div>
        </div>

        <button className="code-link" onClick={onPlainChat}>
          <Icon name="forum" size={13} /> Or open the chat box, to pick the folder, crew, model and mode there
        </button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- a crew task */

const TABS = [
  ['chat', 'Chat', 'forum'],
  ['map', 'Map', 'accountTree'],
  ['flow', 'Flow', 'flow'],
  ['agents', 'Agents', 'smartToy'],
  ['tasks', 'Tasks', 'route'],
  ['changes', 'Changes', 'description'],
];

function Tabs({ tab, onTab, tabs = TABS, badge = {} }) {
  return (
    <nav className="code-tabs" role="tablist">
      {tabs.map(([id, label, icon]) => (
        <button key={id} role="tab" aria-selected={tab === id} className={`code-tab${tab === id ? ' is-on' : ''}`} onClick={() => onTab(id)}>
          <Icon name={icon} size={14} /> {label}
          {badge[id] ? <span className="code-tab__n">{badge[id]}</span> : null}
        </button>
      ))}
    </nav>
  );
}

function TaskView(props) {
  const { p, tab, onTab, runs, onPipelineChange } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const act = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      onPipelineChange(await fn());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const asks = runs.filter((r) => r.meta?.pipelineId === p.id && r.pendingPermission);
  const agents = new Set(p.steps.filter((s) => s.agentId).map((s) => s.node)).size;
  const end = p.finishedAt || Date.now();

  return (
    <div className="code-task">
      <header className="code-head">
        <div className="code-head__title">
          <h1 title={p.goal}>{taskTitle(p.goal)}</h1>
          <p>
            <span className={`code-chip is-${p.status}`}>{STATUS[p.status] || p.status}</span>
            {p.template?.name || p.teamName}
            {packageOf(p.goal) && ` · package ${packageOf(p.goal)}`} · {Math.max(1, Math.round((end - p.createdAt) / 60000))} min
            {p.costUsd ? ` · about $${p.costUsd.toFixed(2)} at API prices` : ''}
          </p>
        </div>
        <div className="code-head__btns">
          {p.status === 'running' && (
            <button className="btn" disabled={busy} onClick={() => act(() => api.stopPipeline(p.id))}>
              <Icon name="stop" size={13} /> Stop
            </button>
          )}
          {(p.status === 'attention' || p.status === 'failed') && (
            <button className="btn btn--primary" disabled={busy} onClick={() => act(() => api.retryPipeline(p.id))}>
              <Icon name="replay" size={13} /> Retry this step
            </button>
          )}
        </div>
      </header>
      <Tabs tab={tab} onTab={onTab} badge={{ chat: asks.length + (p.status === 'awaiting_gate' ? 1 : 0), agents }} />
      {error && <div className="notice notice--error">{error}</div>}

      <FadeSwap id={tab} className="code-swap">
      {tab === 'chat' && <TaskChat {...props} asks={asks} />}
      {tab === 'map' && (
        <div className="main__content code-embed">
          <MapPage
            runs={props.runs}
            activityOf={props.activityOf}
            activityVersion={props.activityVersion}
            activeRunId={null}
            sessionId={null}
            missions={props.missions}
            pipelines={props.pipelines}
            focusPipeline={p.id}
            onPipelineChange={onPipelineChange}
            onAnswer={props.onAnswerRaw}
            onOpenRun={props.onOpenAgentChat}
            onSeedRun={props.onSeedRun}
          />
        </div>
      )}
      {tab === 'flow' && <SocietyView {...props} />}
      {tab === 'agents' && <TaskAgents {...props} />}
      {tab === 'tasks' && <TaskOperations p={p} />}
      {tab === 'changes' && <TaskChanges p={p} />}
      </FadeSwap>
    </div>
  );
}

/** The run as a conversation: the request, each agent's and each check's turn, and the owner's decision. */
function TaskChat({ p, asks, onPipelineChange, onAnswerRaw, onNewOnPackage }) {
  const end = useRef(null);
  const steps = useMemo(() => p.steps.filter((s) => s.status !== 'standby' && s.status !== 'skipped').sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)), [p.steps]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [steps.length, p.status]);

  // Scripts are quick and many: consecutive ones fold into one quiet block between the agents' turns.
  const blocks = [];
  for (const s of steps) {
    const last = blocks[blocks.length - 1];
    if (!s.agentId && last && last.kind === 'scripts') last.steps.push(s);
    else blocks.push(s.agentId ? { kind: 'agent', step: s } : { kind: 'scripts', steps: [s] });
  }
  const pkg = packageOf(p.goal);

  return (
    <div className="code-chat">
      <div className="code-chat__col">
        <div className="code-msg code-msg--you">
          <div className="code-msg__who">You</div>
          <div className="code-msg__body code-msg__body--plain">{p.goal}</div>
        </div>

        {blocks.map((b, i) =>
          b.kind === 'agent' ? (
            <div className="code-msg" key={`a${b.step.n}`}>
              <div className="code-msg__who">
                <span className="code-glyph" aria-hidden="true">{b.step.glyph || '○'}</span> {b.step.agentName}
                <span className="code-msg__when">
                  {b.step.status === 'working' ? 'working…' : b.step.status === 'failed' ? 'stopped' : secs(b.step.startedAt, b.step.endedAt)}
                </span>
              </div>
              {b.step.summary ? (
                <Prose text={b.step.summary} />
              ) : (
                <div className="code-msg__body is-live">{b.step.now || (b.step.status === 'working' ? 'Thinking…' : 'Finished.')}</div>
              )}
            </div>
          ) : (
            <Steps key={`s${i}`} steps={b.steps} />
          ),
        )}

        {asks.map((run) => (
          <Ask key={run.id} run={run} onAnswer={onAnswerRaw} />
        ))}
        {p.status === 'awaiting_gate' && p.gate?.package && <GateCard p={p} onChange={onPipelineChange} />}
        {(p.status === 'attention' || p.status === 'failed') && (
          <div className="code-callout is-warn">
            <Icon name="warning" size={15} />
            <div>
              <strong>{p.status === 'attention' ? 'This needs you' : 'The run stopped'}</strong>
              <p>{p.error || 'See the last step above.'}</p>
            </div>
          </div>
        )}
        {p.status === 'done' && (
          <div className="code-callout">
            <Icon name="check" size={15} />
            <div>
              <strong>Done</strong>
              <p>The Changes tab has the diff{pkg ? `, and the release is in the package "${pkg}"` : ''}.</p>
            </div>
          </div>
        )}
        <div ref={end} />
      </div>

      <div className="code-chat__foot">
        <span>A crew run takes no further messages: each run is one request.</span>
        <button className="btn" onClick={() => onNewOnPackage(pkg)}>
          <Icon name="add" size={13} /> New task{pkg ? ` on ${pkg}` : ''}
        </button>
      </div>
    </div>
  );
}

function Steps({ steps }) {
  const busy = steps.some((s) => s.status === 'working' || s.status === 'failed');
  const [open, setOpen] = useState(busy);
  useEffect(() => {
    if (busy) setOpen(true);
  }, [busy]);
  return (
    <div className="code-steps">
      <button className="code-steps__head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name={steps.some((s) => s.status === 'failed') ? 'warning' : steps.some((s) => s.status === 'working') ? 'playArrow' : 'check'} size={13} />
        {steps.length === 1 ? steps[0].agentName : `${steps.length} checks and orchestrator steps`}
        <Icon name={open ? 'expandLess' : 'expandMore'} size={12} />
        <span className="code-msg__when">{secs(steps[0].startedAt, steps[steps.length - 1].endedAt)}</span>
      </button>
      <Collapse open={open}>
        <ul>
          {steps.map((s) => (
            <li key={s.n} className={`is-${s.status}`}>
              <span>{s.agentName}</span>
              <em>{s.status === 'working' ? s.now || 'running…' : s.status === 'failed' ? 'stopped' : secs(s.startedAt, s.endedAt)}</em>
            </li>
          ))}
        </ul>
      </Collapse>
    </div>
  );
}

function GateCard({ p, onChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pkg = p.gate.package;
  const src = (f) => `/api/pipelines/${p.id}/file?path=${encodeURIComponent(f)}`;
  const decide = async (decision) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.decidePipeline(p.id, decision, ''));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="code-gate">
      <h3>
        <Icon name="verifiedUser" size={15} /> Your decision: {pkg.title || 'approve or cancel'}
      </h3>
      <pre>{pkg.caption}</pre>
      {pkg.files?.length > 0 && (
        <ul className="code-gate__files">
          {pkg.files.map((f) => (
            <li key={f}>
              <a href={src(f)} target="_blank" rel="noreferrer" title={f}>
                <Icon name="description" size={13} /> {f.replace(/\\/g, '/').split('/').slice(-2).join('/')}
              </a>
            </li>
          ))}
        </ul>
      )}
      {error && <div className="notice notice--error">{error}</div>}
      <div className="code-gate__btns">
        <button className="btn btn--primary" disabled={busy} onClick={() => decide('approve')}>
          <Icon name="check" size={14} /> {pkg.approve_label || 'Approve'}
        </button>
        <button className="btn" disabled={busy} onClick={() => decide('cancel')}>
          Cancel
        </button>
        <span className="code-gate__note">Nothing is stored or released until you approve.</span>
      </div>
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
    <div className="code-gate">
      <h3>
        <Icon name="warning" size={15} /> {run.meta?.agent?.name || 'An agent'} asks to use {q.toolName}
      </h3>
      <pre>{String(what).slice(0, 600)}</pre>
      <div className="code-gate__btns">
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

/** The actors of the run: every agent of the crew, what it is, and where it stands. */
function TaskAgents({ p, runs, onOpenAgentChat }) {
  // Which model each agent runs on: the node's own setting in this crew's graph, else the agent's.
  const [defs, setDefs] = useState([]);
  useEffect(() => {
    api.agents().then((d) => setDefs(d.agents || d || [])).catch(() => {});
  }, []);
  const modelOf = (node, agentId) => {
    const def = defs.find((a) => a.id === agentId) || defs.find((a) => a.team === p.team && a.role === node);
    const model = (p.flow || []).find((n) => n.id === node)?.model || def?.model;
    return model ? `${model}${def?.effort ? ` · ${def.effort} effort` : ''}` : '—';
  };
  const byNode = new Map();
  for (const s of p.steps) if (s.agentId) byNode.set(s.node, [...(byNode.get(s.node) || []), s]);
  const nodes = p.graph.nodes.filter((n) => n.kind !== 'script' && n.kind !== 'gate');
  return (
    <div className="code-pane">
      <table className="code-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Model</th>
            <th>Status</th>
            <th>Turns</th>
            <th>Last turn</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => {
            const turns = byNode.get(n.id) || [];
            const last = turns[turns.length - 1];
            const run = last ? runs.find((r) => r.id === last.runId) : null;
            const status = !last ? 'not reached yet' : last.status === 'working' ? 'working' : last.status === 'standby' ? 'standing by' : last.status === 'failed' ? 'stopped' : 'done';
            return (
              <tr key={n.id} className={last?.status === 'working' ? 'is-live' : ''}>
                <td>
                  <span className="code-glyph" aria-hidden="true">{last?.glyph || '○'}</span> {n.label}
                </td>
                <td>{modelOf(n.id, last?.agentId)}</td>
                <td>{status}</td>
                <td>{turns.filter((t) => t.startedAt).length || '—'}</td>
                <td className="code-table__wide">{last ? (last.summary || last.now || '').slice(0, 160) : ''}</td>
                <td>
                  {run && (
                    <button className="code-link" onClick={() => onOpenAgentChat(run.id)}>
                      Open its conversation
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A file of the run folder, re-read whenever the run moves on. null = not there (yet). */
function useRunFile(p, name, parse) {
  const [data, setData] = useState(undefined);
  const stamp = `${p.id}:${p.steps.length}:${p.status}`;
  useEffect(() => {
    let stale = false;
    fetch(`/api/pipelines/${p.id}/file?path=${encodeURIComponent(`${p.runDir}/${name}`)}`)
      .then((r) => (r.ok ? r.text() : null))
      .then((t) => {
        if (stale) return;
        try {
          setData(t === null ? null : parse ? parse(t) : t);
        } catch {
          setData(null);
        }
      })
      .catch(() => !stale && setData(null));
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, name]);
  return data;
}

/** Every task of the operation: the crew's operations.json when it has one, else the steps of the run. */
function TaskOperations({ p }) {
  const ops = useRunFile(p, 'operations.json', JSON.parse);
  if (ops === undefined) return <div className="code-pane code-pane--empty">Reading…</div>;
  const rows = ops?.operations
    ? ops.operations.map((o) => ({ id: o.id, phase: o.phase, role: o.role, who: o.who, task: o.task, status: o.status, detail: o.detail }))
    : p.steps
        .filter((s) => s.startedAt)
        .map((s) => ({ id: `#${s.n}`, phase: s.agentId ? 'agent' : 'step', role: s.agentId ? 'agent' : 'orchestrator', who: s.agentName, task: s.summary || s.agentName, status: s.status === 'working' ? 'in progress' : s.status, detail: secs(s.startedAt, s.endedAt) }));
  const count = (st) => rows.filter((r) => r.status === st).length;
  return (
    <div className="code-pane">
      <p className="code-pane__lead">
        {rows.length} tasks · {count('done')} done · {count('in progress')} in progress · {count('planned')} planned for you
        {!ops?.operations && ' · this crew keeps no operations file, so these are the steps of the run'}
      </p>
      <table className="code-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Phase</th>
            <th>Who</th>
            <th>Task</th>
            <th>Status</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={r.status === 'in progress' ? 'is-live' : ''}>
              <td>{r.id}</td>
              <td>{r.phase}</td>
              <td>{r.who}</td>
              <td className="code-table__wide">{r.task}</td>
              <td>
                <span className={`code-chip is-${String(r.status).replace(/[^a-z]/g, '')}`}>{r.status}</span>
              </td>
              <td className="code-table__wide">{r.detail || ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The diff of the run (changes.patch), as the reviewer and the owner read it. */
function TaskChanges({ p }) {
  const patch = useRunFile(p, 'changes.patch');
  if (patch === undefined) return <div className="code-pane code-pane--empty">Reading…</div>;
  if (!patch) return <div className="code-pane code-pane--empty">No changes yet. The diff appears once every task has passed and the full suite is green.</div>;
  const lines = patch.split('\n');
  const files = lines.filter((l) => l.startsWith('diff --git')).length;
  const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
  const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
  return (
    <div className="code-pane">
      <p className="code-pane__lead">
        {files} file{files === 1 ? '' : 's'} · +{added} −{removed} lines ·{' '}
        <a href={`/api/pipelines/${p.id}/file?path=${encodeURIComponent(`${p.runDir}/changes.patch`)}`} target="_blank" rel="noreferrer">
          open changes.patch
        </a>
      </p>
      <pre className="code-diff">
        {lines.map((l, i) => (
          <span key={i} className={l.startsWith('diff --git') ? 'is-file' : l.startsWith('@@') ? 'is-hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'is-add' : l.startsWith('-') && !l.startsWith('---') ? 'is-del' : ''}>
            {l || ' '}
            {'\n'}
          </span>
        ))}
      </pre>
    </div>
  );
}

/* ----------------------------------------------------------- one agent, plain */

function ChatView(props) {
  const { run, tab, onTab, runs } = props;
  const tabs = [TABS[0], TABS[1]];
  // Side jobs: other agents started from inside this conversation, working at the same time.
  const sides = useMemo(() => (run ? runs.filter((r) => r.meta?.parentRunId === run.id).sort((a, b) => a.createdAt - b.createdAt) : []), [runs, run?.id]);
  const [side, setSide] = useState(null); // null | 'new' | the id of the side job shown beside the chat
  useEffect(() => {
    setSide(null);
  }, [run?.id]);
  const child = side && side !== 'new' ? sides.find((r) => r.id === side) || null : null;
  const working = sides.filter((r) => r.status === 'busy' || r.status === 'starting').length;

  return (
    <div className="code-task">
      <header className="code-head">
        <div className="code-head__title">
          <h1>{run ? run.title || basename(run.cwd) : 'Chat with one agent'}</h1>
          <p>
            {run
              ? `${run.meta?.agent?.name || (run.meta?.roster ? `A lead and a crew of ${run.meta.roster.length}` : 'One agent')} · ${run.cwd || ''} · ${run.status}${sides.length ? ` · ${sides.length} side job${sides.length === 1 ? '' : 's'}${working ? `, ${working} working now` : ''}` : ''}`
              : 'Pick a folder and say what you need: a lead agent with a crew it hands work to, or one agent on its own. No test gates, unlike a crew task.'}
          </p>
        </div>
      </header>
      <Tabs tab={tab === 'chat' || tab === 'map' ? tab : 'chat'} onTab={onTab} tabs={tabs} />
      {tab !== 'map' ? (
        <div className={`code-split${side ? ' has-side' : ''}`}>
          <div className="code-split__main">
            <div className="main__content code-embed">
              <RunView
                key={run?.id || 'none'}
                run={run}
                messages={props.runMessages}
                partialMessage={props.partialMessage}
                onAnswer={props.onAnswer}
                answering={props.answering}
                activity={props.runActivity}
                activityVersion={props.activityVersion}
                noMap={Boolean(side)}
              />
            </div>
            {run && run.status !== 'stopped' && run.status !== 'error' && (
              <SideStrip run={run} sides={sides} open={side} onOpen={setSide} activityOf={props.activityOf} activityVersion={props.activityVersion} />
            )}
            <Composer
              run={run}
              projects={props.projects}
              presetCwd={props.presetCwd}
              sending={props.runSending}
              onStart={props.onStartRun}
              onSend={props.onSend}
              onStop={props.onStopRun}
              onOpenTranscript={props.onOpenTranscript}
              onSwitchCrew={props.onSwitchCrew}
            />
          </div>
          {run && side && (
            <aside className="code-split__side">
              {child ? (
                <SidePanel
                  child={child}
                  parent={run}
                  messages={props.messagesByRun?.[child.id] || []}
                  partialMessage={props.partialOf ? props.partialOf(child.id) : null}
                  activity={props.activityOf(child.id)}
                  activityVersion={props.activityVersion}
                  onAnswer={props.onAnswer}
                  answering={props.answering}
                  sending={props.runSending}
                  onSend={props.onSend}
                  onStop={props.onStopRun}
                  onOpenTranscript={props.onOpenTranscript}
                  onSeed={props.onSeedRun}
                  onClose={() => setSide(null)}
                />
              ) : (
                <NewSide
                  run={run}
                  onStart={async (opts) => {
                    const id = await props.onStartSide(run.id, opts);
                    setSide(id);
                  }}
                  onClose={() => setSide(null)}
                />
              )}
            </aside>
          )}
        </div>
      ) : (
        <div className="main__content code-embed">
          <MapPage
            runs={props.runs}
            activityOf={props.activityOf}
            activityVersion={props.activityVersion}
            activeRunId={run?.id || null}
            sessionId={null}
            missions={props.missions}
            pipelines={props.pipelines}
            onPipelineChange={props.onPipelineChange}
            onAnswer={props.onAnswerRaw}
            onOpenRun={props.onSelectRun}
            onSeedRun={props.onSeedRun}
          />
        </div>
      )}
    </div>
  );
}
