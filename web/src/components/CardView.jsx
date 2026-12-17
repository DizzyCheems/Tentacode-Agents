import React, { createContext, memo, useContext, useMemo, useState } from 'react';
import Icon from './Icon';
import { SPECIAL, describeCall } from '../lib/activity';
import { lineDiff, trimContext } from '../lib/diff';

/**
 * Cards: one per thing the agents are working on, each showing what is being
 * made inside it.
 *
 *   - a file being written shows its body arriving as the agent types it
 *   - a file being edited shows the diff of the edit
 *   - a file read or searched shows what came back
 *   - the terminal shows the commands and the tail of their output
 *   - the web shows the queries and pages fetched
 *
 * Whatever is being worked on right now glows and sorts to the front. Each
 * card keeps a strip of its own history underneath; clicking an entry shows
 * that step instead of the latest.
 *
 * The activity model is mutated in place, so cards are memoised on a cheap
 * signature of what they display rather than on object identity -- a streaming
 * write re-renders its own card, not all forty.
 */

const OP_VERB = { read: 'reading', edit: 'editing', write: 'writing', search: 'searching', run: 'running', web: 'fetching', shell: 'running' };
const OP_LETTER = { read: 'R', edit: 'E', write: 'W', search: 'S', run: '$', web: 'W', shell: '$' };
const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'changes', label: 'Changes' },
  { key: 'reads', label: 'Reads' },
  { key: 'commands', label: 'Commands' },
];
const PAGE = 40;

const base = (p) => (p ? String(p).split('/').pop() : '');
const isLive = (c) => c.endedAt == null;

/** Every call, grouped by the target it touched, oldest first. */
export function callsByTarget(activity) {
  const map = new Map();
  if (!activity) return map;
  for (const id of activity.callOrder) {
    const call = activity.calls[id];
    for (const t of call.targets) {
      if (!map.has(t.key)) map.set(t.key, []);
      map.get(t.key).push(call);
    }
  }
  return map;
}

/** The arguments as known so far: streamed fields, overlaid by the confirmed input. */
function argsOf(call) {
  return { ...(call.live || {}), ...(call.input || {}) };
}

const diffCache = new Map();
function cachedDiff(call, before, after) {
  const key = `${call.id}:${before.length}:${after.length}`;
  let hit = diffCache.get(key);
  if (!hit) {
    hit = trimContext(lineDiff(before, after), 2);
    diffCache.set(key, hit);
    if (diffCache.size > 400) diffCache.delete(diffCache.keys().next().value);
  }
  return hit;
}

/**
 * Dense cards live inside the Flow graph, where space is tight: every body
 * shows a handful of lines instead of a screenful.
 */
const DenseCtx = createContext(false);
const DENSE_LINES = 7;

function Lines({ text, max: maxProp = 40, tail = false, caret = false, numbered = false }) {
  const dense = useContext(DenseCtx);
  const max = dense ? Math.min(maxProp, DENSE_LINES) : maxProp;
  const all = String(text ?? '').replace(/\r/g, '').split('\n');
  const shown = tail ? all.slice(-max) : all.slice(0, max);
  const offset = tail ? all.length - shown.length : 0;
  const hidden = all.length - shown.length;
  return (
    <pre className="tcard__code">
      {tail && hidden > 0 && <span className="tcard__more">… {hidden} line{hidden === 1 ? '' : 's'} above</span>}
      {shown.map((line, i) => (
        <span key={i} className="tcard__line">
          {numbered && <span className="tcard__ln">{offset + i + 1}</span>}
          {line || ' '}
          {caret && i === shown.length - 1 && <span className="tcard__caret" />}
        </span>
      ))}
      {!tail && hidden > 0 && <span className="tcard__more">… {hidden} more line{hidden === 1 ? '' : 's'}</span>}
    </pre>
  );
}

function Diff({ call, before, after, streaming }) {
  const dense = useContext(DenseCtx);
  const lines = cachedDiff(call, before, after);
  // Streaming: keep the newest lines in view, where the typing is happening.
  const cap = dense ? DENSE_LINES + 1 : 60;
  const shown = streaming && lines.length > cap ? lines.slice(-cap) : lines.slice(0, cap);
  return (
    <pre className="tcard__code tcard__code--diff">
      {shown.map((l, i) => (
        <span key={i} className={`tcard__line tcard__line--${l.op === '+' ? 'add' : l.op === '-' ? 'del' : l.op === '…' ? 'skip' : 'ctx'}`}>
          <span className="tcard__sign">{l.op === '…' ? '' : l.op}</span>
          {l.text || ' '}
          {streaming && i === shown.length - 1 && <span className="tcard__caret" />}
        </span>
      ))}
      {lines.length > shown.length && <span className="tcard__more">… {lines.length - shown.length} more diff lines</span>}
    </pre>
  );
}

function Note({ children }) {
  return <p className="tcard__note">{children}</p>;
}

/** What one call made, drawn for the card it belongs to. */
function CallBody({ call, targetKey }) {
  const t = call.targets.find((x) => x.key === targetKey) || call.targets[0];
  const args = argsOf(call);
  const streaming = call.status === 'pending';
  const running = isLive(call);
  const truncated = args._truncated;

  switch (t?.op) {
    case 'write': {
      if (typeof args.content !== 'string') {
        return <Note>{truncated ? 'The file body is too large to keep in the transcript summary.' : streaming ? 'Starting to write…' : 'No content recorded.'}</Note>;
      }
      return <Lines text={args.content} max={streaming ? 28 : 40} tail={streaming} caret={streaming} numbered />;
    }
    case 'edit': {
      if (Array.isArray(args.edits)) {
        return (
          <>
            {args.edits.slice(0, 4).map((e, i) => (
              <Diff key={i} call={{ id: `${call.id}#${i}` }} before={e.old_string || ''} after={e.new_string || ''} />
            ))}
          </>
        );
      }
      if (typeof args.new_string === 'string' || typeof args.old_string === 'string') {
        return <Diff call={call} before={args.old_string || ''} after={args.new_string || ''} streaming={streaming} />;
      }
      if (typeof args.new_source === 'string') return <Lines text={args.new_source} max={30} numbered />;
      return <Note>{truncated ? 'The edit is too large to keep in the transcript summary.' : 'Preparing the edit…'}</Note>;
    }
    case 'read':
      if (running) return <Note>Reading…</Note>;
      return call.result ? <Lines text={call.result} max={22} /> : <Note>Read finished.</Note>;
    case 'search':
      return (
        <>
          <div className="tcard__query">
            <Icon name="filterList" size={12} /> {args.pattern || t.label || '(pattern)'}
            {args.glob ? <span className="tcard__dim"> in {args.glob}</span> : null}
          </div>
          {running ? <Note>Searching…</Note> : call.result ? <Lines text={call.result} max={14} /> : <Note>No matches recorded.</Note>}
        </>
      );
    case 'shell':
      return (
        <>
          <div className="tcard__cmd">$ {String(args.command || '').split('\n')[0]}</div>
          <Note>Named in a shell command — a guess, not a confirmed touch.</Note>
        </>
      );
    default:
      return <Note>{describeCall(call)}</Note>;
  }
}

/** The terminal and the web are logs, not documents: show the recent entries. */
function LogBody({ calls, kind }) {
  const dense = useContext(DenseCtx);
  const recent = calls.slice(dense ? -2 : -5).reverse();
  return (
    <div className="tcard__log">
      {recent.map((call) => {
        const args = argsOf(call);
        const head =
          kind === 'terminal'
            ? `$ ${String(args.command || '').split('\n')[0]}`
            : args.url || args.query || describeCall(call);
        return (
          <div key={call.id} className={`tcard__entry${isLive(call) ? ' is-live' : ''}${call.status === 'error' ? ' is-error' : ''}`}>
            <div className="tcard__cmd">
              {head}
              {call.status === 'pending' && <span className="tcard__caret" />}
            </div>
            {isLive(call) ? (
              <p className="tcard__note">{call.status === 'pending' ? 'writing the command…' : 'running…'}</p>
            ) : call.result ? (
              <Lines text={call.result} max={kind === 'terminal' ? 6 : 3} tail={kind === 'terminal'} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function cardSig(row, calls, selected) {
  const last = calls[calls.length - 1];
  const live = last?.live;
  return [
    row.lastAt,
    calls.length,
    last?.status,
    live?.content?.length || 0,
    live?.new_string?.length || 0,
    live?.command?.length || 0,
    last?.result?.length || 0,
    last?.input ? 1 : 0,
    selected || '',
  ].join('|');
}

/**
 * One card. Exported for the Graph view, which pops a card up when a node is
 * clicked.
 */
export const TargetCard = memo(
  function TargetCard({ row, calls, activity, onClose, dense = false }) {
    const [picked, setPicked] = useState(null);
    const last = calls[calls.length - 1];
    // Open on the latest *real* touch: a shell command that merely mentions the
    // file says nothing about what is inside it.
    const lastReal = [...calls].reverse().find((c) => !c.targets.find((t) => t.key === row.key)?.guess) || last;
    const shown = (picked && calls.find((c) => c.id === picked)) || lastReal;
    const live = calls.some(isLive);
    const special = row.kind === 'special';
    const kind = row.key === SPECIAL.terminal ? 'terminal' : row.key === SPECIAL.web ? 'web' : null;
    const agent = last ? activity.agents[last.agent] : null;
    const op = (live ? calls.filter(isLive).pop() : last)?.targets.find((t) => t.key === row.key)?.op || row.lastOp;
    const cwd = activity.cwd;
    const dir = row.path ? row.path.slice(0, row.path.length - base(row.path).length - 1) : '';
    const relDir = cwd && dir.toLowerCase().startsWith(cwd.toLowerCase()) ? dir.slice(cwd.length).replace(/^\//, '') || '.' : dir;
    const status = live
      ? `${OP_VERB[op] || 'working'}…`
      : last?.status === 'error'
        ? 'failed'
        : row.edits || row.writes
          ? 'changed'
          : 'done';

    return (
      <article
        className={[
          'tcard',
          live ? 'is-live' : '',
          row.edits || row.writes ? 'is-changed' : '',
          last?.status === 'error' ? 'is-error' : '',
          row.guess ? 'is-guess' : '',
        ].join(' ')}
      >
        {/* Re-keyed on every touch, so the flash replays without a timer. */}
        <span key={row.lastAt} className="tcard__flash" />
        <header className="tcard__head">
          <Icon name={kind === 'terminal' ? 'terminal' : kind === 'web' ? 'public' : row.kind === 'dir' ? 'folder' : 'description'} size={15} />
          <div className="tcard__title">
            <h3 title={row.path || row.label || ''}>{special ? kind : base(row.path) || row.path}</h3>
            {!special && <p title={dir}>{relDir}</p>}
          </div>
          {agent && (
            <span className="tcard__agent" title={agent.label}>
              {agent.glyph}
            </span>
          )}
          <span className={`tcard__status${live ? ' is-live' : ''}`}>{status}</span>
          {onClose && (
            <button className="tcard__close" onClick={onClose} aria-label="Close">
              <Icon name="close" size={13} />
            </button>
          )}
        </header>

        <div className="tcard__body">
          <DenseCtx.Provider value={dense}>
          {kind ? <LogBody calls={calls} kind={kind} /> : shown ? <CallBody call={shown} targetKey={row.key} /> : null}
          </DenseCtx.Provider>
        </div>

        {!kind && calls.length > 0 && (
          <footer className="tcard__steps">
            {calls.slice(-14).map((c) => {
              const o = c.targets.find((t) => t.key === row.key)?.op;
              return (
                <button
                  key={c.id}
                  className={`tcard__step tcard__step--${o}${c === shown ? ' is-on' : ''}${isLive(c) ? ' is-live' : ''}${c.status === 'error' ? ' is-error' : ''}`}
                  title={`${describeCall(c)}${c.status === 'error' ? ' (failed)' : ''}`}
                  onClick={() => setPicked(c === lastReal ? null : c.id)}
                >
                  {OP_LETTER[o] || '·'}
                </button>
              );
            })}
            <span className="tcard__count">
              {[row.reads && `${row.reads} read`, row.edits && `${row.edits} edit`, row.writes && `${row.writes} write`, row.searches && `${row.searches} search`]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </footer>
        )}
      </article>
    );
  },
  (a, b) => a.sig === b.sig && a.activity === b.activity && a.onClose === b.onClose && a.dense === b.dense,
);

/** A card for one target key, with its signature computed for the memo. */
export { cardSig };

export function CardFor({ activity, groups, targetKey, onClose }) {
  const row = activity?.targets[targetKey];
  const calls = groups.get(targetKey) || [];
  if (!row) return null;
  return <TargetCard row={row} calls={calls} activity={activity} onClose={onClose} sig={cardSig(row, calls)} />;
}

export default function CardView({ activity, version }) {
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(PAGE);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => callsByTarget(activity), [activity, version]);

  const rows = useMemo(() => {
    if (!activity) return [];
    const list = Object.values(activity.targets).filter((row) => {
      if (filter === 'changes') return row.edits || row.writes;
      if (filter === 'reads') return row.reads || row.searches;
      if (filter === 'commands') return row.kind === 'special';
      return true;
    });
    const liveAt = (row) => {
      // A file merely named in a shell command is a guess; it never jumps the queue.
      if (row.guess) return 0;
      const calls = groups.get(row.key) || [];
      const live = calls.filter(isLive);
      return live.length ? live[live.length - 1].startedAt : 0;
    };
    // Live work first (newest first), then everything else by last touch.
    return list
      .map((row) => ({ row, live: liveAt(row) }))
      .sort((a, b) => (b.live > 0) - (a.live > 0) || b.live - a.live || b.row.lastAt - a.row.lastAt)
      .map((x) => x.row);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, version, filter, groups]);

  if (!activity) return null;

  return (
    <div className="cardview">
      <div className="cardview__bar">
        <div className="seg">
          {FILTERS.map((f) => (
            <button key={f.key} className={`seg__btn${filter === f.key ? ' is-on' : ''}`} onClick={() => setFilter(f.key)}>
              {f.label}
            </button>
          ))}
        </div>
        <span className="cardview__n">
          {rows.length} card{rows.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="cardview__grid">
        {rows.length === 0 && <p className="cardview__empty">Nothing here yet — cards appear the moment an agent touches something.</p>}
        {rows.slice(0, limit).map((row) => {
          const calls = groups.get(row.key) || [];
          return <TargetCard key={row.key} row={row} calls={calls} activity={activity} sig={cardSig(row, calls)} />;
        })}
        {rows.length > limit && (
          <button className="btn cardview__more" onClick={() => setLimit((l) => l + PAGE)}>
            Show {Math.min(PAGE, rows.length - limit)} more
          </button>
        )}
      </div>
    </div>
  );
}
