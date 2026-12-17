import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { modelName } from '../lib/activity';
import { basename } from '../lib/format';

/**
 * The Audit: what a conversation spent, per agent and per action, priced twice -- at what it
 * really cost, and at what the same tokens would cost on Claude Opus 5.5 -- plus every check that
 * failed, ranked by how critical it is, and a table of recent turns to compare conversations (a
 * crew against a lone Opus) side by side. The numbers are the server's (audit.js), which reads
 * them from the CLI; nothing here is estimated except the turn still in progress.
 */

export const fmtTokens = (n) => (n == null ? '–' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
export const fmtUsd = (n) => (n == null ? '–' : n >= 10 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : n > 0 ? `$${n.toFixed(4)}` : '$0');
const fmtSecs = (ms) => (ms == null ? '–' : ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);
const tokensOf = (r) => (r.input || 0) + (r.cacheWrite5m || 0) + (r.cacheWrite1h || 0) + (r.cacheRead || 0) + (r.output || 0);
const shownModel = (m) => modelName(m) || m || '–';
/** How much less than all-Opus, as a sentence part. */
export function saving(cost, opus) {
  if (!opus || cost == null) return null;
  const pct = Math.round((1 - cost / opus) * 100);
  return pct >= 0 ? `${pct}% less than all Opus 5.5` : `${-pct}% more than all Opus 5.5`;
}

/** The audit of one live conversation, fetched every few seconds while shown. */
export function useAudit(runId, enabled = true) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!runId || !enabled) return undefined;
    let stop = false;
    const pull = () =>
      api
        .runAudit(runId)
        .then((d) => !stop && setData(d))
        .catch(() => {});
    pull();
    const t = setInterval(pull, 3000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [runId, enabled]);
  return data;
}

/** The line at the end of a turn in the conversation. */
export function AuditNote({ part }) {
  const a = part.audit;
  const [open, setOpen] = useState(false);
  if (!a?.totals) return null;
  const t = a.totals;
  return (
    <div className="auditnote">
      <button className="auditnote__head" onClick={() => setOpen((o) => !o)} title="What this turn spent, per agent">
        <span className="auditnote__tag">Audit</span>
        <span>{fmtTokens(t.tokens)} tokens</span>
        <span>{fmtUsd(t.costUsd)}</span>
        <span className="auditnote__dim">{fmtSecs(a.durationMs)}</span>
        {a.loop && (
          <span className="auditnote__dim">
            {a.loop.passed} of {a.loop.steps} steps pass{a.loop.failed ? ` · ${a.loop.failed} failed checks` : ''}
            {a.loop.timeouts ? ` · ${a.loop.timeouts} timeouts` : ''}
          </span>
        )}
        <span className="auditnote__more">{open ? 'less' : `${a.agents.length} agent${a.agents.length === 1 ? '' : 's'}`}</span>
      </button>
      {open && (
        <table className="audit__table audit__table--note">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Model</th>
              <th className="num">Messages</th>
              <th className="num">Tokens</th>
              <th className="num">Cost</th>
              <th className="num" title="These same tokens at Opus 5.5 prices. Not what a lone Opus would spend: one agent uses far fewer tokens.">these tokens at Opus 5.5</th>
            </tr>
          </thead>
          <tbody>
            {a.agents.map((x, i) => (
              <tr key={i}>
                <td>
                  {x.agent}
                  {x.step ? <span className="audit__step">{x.step}</span> : null}
                </td>
                <td>{shownModel(x.model)}</td>
                <td className="num">{x.messages}</td>
                <td className="num">{fmtTokens(x.tokens)}</td>
                <td className="num">{x.role === 'worker' && !x.costUsd ? 'not priced' : fmtUsd(x.costUsd)}</td>
                <td className="num">{fmtUsd(x.opusUsd)}</td>
              </tr>
            ))}
            {a.background?.tokens > 0 && (
              <tr className="audit__muted">
                <td>Claude Code background</td>
                <td>titles, summaries</td>
                <td />
                <td className="num">{fmtTokens(a.background.tokens)}</td>
                <td className="num">{fmtUsd(a.background.costUsd)}</td>
                <td />
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

const LEVEL_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export default function AuditView({ runId }) {
  const audit = useAudit(runId);
  const [pick, setPick] = useState('last');
  const [turns, setTurns] = useState([]);
  const [tab, setTab] = useState('actions');

  useEffect(() => {
    let stop = false;
    const pull = () =>
      api
        .auditTurns(30)
        .then((d) => !stop && setTurns(d.turns || []))
        .catch(() => {});
    pull();
    const t = setInterval(pull, 10000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [audit?.reports?.length]);

  const reports = audit?.reports || [];
  const report = pick === 'live' ? null : pick === 'last' ? reports[reports.length - 1] || null : reports.find((r) => String(r.turn) === pick) || null;
  const live = audit?.live || null;
  const showLive = pick === 'live' || (!report && live);
  const actions = showLive ? live?.actions || [] : report?.actions || [];
  const cases = useMemo(() => [...(report?.cases || [])].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || b.score - a.score), [report]);

  if (!audit) return <div className="audit audit--empty">Reading the audit…</div>;

  const t = report?.totals;
  return (
    <div className="audit">
      <div className="audit__bar">
        <div className="seg" role="tablist" aria-label="Turn">
          {reports.map((r) => (
            <button key={r.turn} className={`seg__btn${(pick === String(r.turn) || (pick === 'last' && r === reports[reports.length - 1])) && !showLive ? ' is-on' : ''}`} onClick={() => setPick(String(r.turn))}>
              Turn {r.turn + 1}
            </button>
          ))}
          {live && (
            <button className={`seg__btn${showLive ? ' is-on' : ''}`} onClick={() => setPick('live')} title="The turn in progress: crew members' output is an estimate until the turn ends">
              Now
            </button>
          )}
        </div>
        <span className="audit__hint">Audit and Scheduler are part of Tentacode itself, not models: they cost no tokens.</span>
      </div>

      {showLive ? (
        <div className="audit__totals">
          <div className="audit__stat">
            <b>{fmtTokens(live?.tokens)}</b>
            <span>tokens so far</span>
          </div>
          <div className="audit__stat">
            <b>{fmtUsd(live?.costUsd)}</b>
            <span>cost so far{live?.estimated ? ' (estimate)' : ''}</span>
          </div>
          <div className="audit__stat">
            <b>{fmtUsd(live?.opusUsd)}</b>
            <span>these same tokens at Opus 5.5 prices</span>
          </div>
        </div>
      ) : t ? (
        <div className="audit__totals">
          <div className="audit__stat">
            <b>{fmtTokens(t.tokens)}</b>
            <span>tokens ({fmtTokens(t.newTokens)} new, {fmtTokens(t.cacheRead)} cache reads)</span>
          </div>
          <div className="audit__stat">
            <b>{fmtUsd(t.costUsd)}</b>
            <span>real cost (the CLI's figure)</span>
          </div>
          <div className="audit__stat">
            <b>{fmtUsd(t.opusUsd)}</b>
            <span>these same tokens at Opus 5.5 prices</span>
          </div>
          <div className="audit__stat">
            <b>{fmtSecs(report.durationMs)}</b>
            <span>{report.mode === 'crew' ? `crew of ${report.agents.filter((x) => x.role !== 'worker').length}, lead ${shownModel(report.leadModel)}` : `one agent, ${shownModel(report.leadModel)}`}</span>
          </div>
          {report.loop && (
            <div className="audit__stat">
              <b>
                {report.loop.passed}/{report.loop.steps}
              </b>
              <span>
                steps pass · {report.loop.attempts} checks, {report.loop.failed} failed{report.loop.timeouts ? `, ${report.loop.timeouts} timed out` : ''}
                {report.loop.unavailable ? `, ${report.loop.unavailable} unreachable` : ''}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div className="audit__totals audit__muted">No turn has finished yet.</div>
      )}

      {!showLive && report && (
        <p className="audit__foot audit__foot--top">
          The Opus 5.5 column prices this conversation's own tokens at Opus rates. It is not what Opus alone would cost: a single agent reads and writes far fewer tokens than a crew. For that comparison, run the same task both ways and look under Compare conversations.
        </p>
      )}
      {!showLive && report && (
        <section className="audit__section">
          <h3>Per agent</h3>
          <table className="audit__table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Model</th>
                <th className="num">Messages</th>
                <th className="num">Input</th>
                <th className="num">Cache write</th>
                <th className="num">Cache read</th>
                <th className="num">Output</th>
                <th className="num">Cost</th>
                <th className="num" title="These same tokens at Opus 5.5 prices. Not what a lone Opus would spend: one agent uses far fewer tokens.">these tokens at Opus 5.5</th>
              </tr>
            </thead>
            <tbody>
              {report.agents.map((x, i) => (
                <tr key={i}>
                  <td>
                    {x.agent}
                    {x.step ? <span className="audit__step">{x.step}</span> : null}
                  </td>
                  <td>{shownModel(x.model)}</td>
                  <td className="num">{x.messages}</td>
                  <td className="num">{fmtTokens(x.input)}</td>
                  <td className="num">{fmtTokens(x.cacheWrite5m + x.cacheWrite1h)}</td>
                  <td className="num">{fmtTokens(x.cacheRead)}</td>
                  <td className="num">{fmtTokens(x.output)}</td>
                  <td className="num">{x.role === 'worker' && !x.costUsd ? 'not priced' : fmtUsd(x.costUsd)}</td>
                  <td className="num">{fmtUsd(x.opusUsd)}</td>
                </tr>
              ))}
              {tokensOf(report.background) > 0 && (
                <tr className="audit__muted">
                  <td>Claude Code background</td>
                  <td>titles, summaries</td>
                  <td />
                  <td className="num">{fmtTokens(report.background.input)}</td>
                  <td className="num">{fmtTokens(report.background.cacheWrite5m + report.background.cacheWrite1h)}</td>
                  <td className="num">{fmtTokens(report.background.cacheRead)}</td>
                  <td className="num">{fmtTokens(report.background.output)}</td>
                  <td className="num">{fmtUsd(report.background.costUsd)}</td>
                  <td className="num">{fmtUsd(report.background.opusUsd)}</td>
                </tr>
              )}
              <tr className="audit__sum">
                <td>Total</td>
                <td />
                <td />
                <td className="num">{fmtTokens(t.input)}</td>
                <td className="num">{fmtTokens(t.cacheWrite5m + t.cacheWrite1h)}</td>
                <td className="num">{fmtTokens(t.cacheRead)}</td>
                <td className="num">{fmtTokens(t.output)}</td>
                <td className="num">{fmtUsd(t.costUsd)}</td>
                <td className="num">{fmtUsd(t.opusUsd)}</td>
              </tr>
            </tbody>
          </table>
        </section>
      )}

      <div className="seg audit__tabs" role="tablist" aria-label="Detail">
        <button className={`seg__btn${tab === 'actions' ? ' is-on' : ''}`} onClick={() => setTab('actions')}>
          Per action ({showLive ? actions.length : report?.actionsTotal ?? 0})
        </button>
        <button className={`seg__btn${tab === 'cases' ? ' is-on' : ''}`} onClick={() => setTab('cases')}>
          Failed checks ({cases.length})
        </button>
        <button className={`seg__btn${tab === 'compare' ? ' is-on' : ''}`} onClick={() => setTab('compare')}>
          Compare conversations ({turns.length})
        </button>
      </div>

      {tab === 'actions' && (
        <table className="audit__table">
          <thead>
            <tr>
              <th className="num">#</th>
              <th>Agent</th>
              <th>Action</th>
              <th>Model</th>
              <th className="num">Tokens</th>
              <th className="num">Output</th>
              <th className="num">Cost</th>
              <th className="num" title="These same tokens at Opus 5.5 prices. Not what a lone Opus would spend: one agent uses far fewer tokens.">these tokens at Opus 5.5</th>
            </tr>
          </thead>
          <tbody>
            {actions.map((r, i) => (
              <tr key={i} className={r.final === false ? 'audit__est' : ''}>
                <td className="num audit__muted">{i + 1}</td>
                <td>{r.agent}</td>
                <td className="audit__action" title={r.action}>
                  {r.action}
                </td>
                <td>{shownModel(r.model)}</td>
                <td className="num">{fmtTokens(r.tokens)}</td>
                <td className="num">
                  {fmtTokens(r.output)}
                  {r.final === false ? '*' : ''}
                </td>
                <td className="num">{r.role === 'worker' && !r.costUsd ? '–' : fmtUsd(r.costUsd)}</td>
                <td className="num">{fmtUsd(r.opusUsd)}</td>
              </tr>
            ))}
            {!actions.length && (
              <tr>
                <td colSpan={8} className="audit__muted">
                  Nothing yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      {tab === 'actions' && actions.some((r) => r.final === false) && <p className="audit__foot">* a crew member's output so far: the final count is read from its transcript when the turn ends.</p>}

      {tab === 'cases' && (
        <div className="audit__cases">
          {cases.map((c) => (
            <div key={c.key} className={`audit__case audit__case--${c.level}`}>
              <div className="audit__case-head">
                <span className={`audit__level audit__level--${c.level}`}>{c.level}</span>
                <span className="audit__step">{c.step}</span>
                <b>{c.title}</b>
                <span className={`audit__status audit__status--${c.status}`}>{c.status === 'passed' ? `passed on attempt ${c.passedOnAttempt}` : c.status}</span>
              </div>
              <div className="audit__case-facts">
                {c.failures} failed{c.timeouts ? ` · ${c.timeouts} timed out` : ''}
                {c.unavailable ? ` · ${c.unavailable} unreachable` : ''}
                {c.testerRegression ? ' · passed for the coder, failed for the tester' : ''} · files {c.files.map(basename).join(', ')}
              </div>
              <div className="audit__case-check">$ {c.check}</div>
              <div className="audit__case-attempts">
                {c.attempts.map((a) => (
                  <span key={a.n} className={`audit__try audit__try--${a.kind}`} title={a.sig || a.kind}>
                    {a.n}
                    {a.by === 'tester' ? 't' : ''}
                  </span>
                ))}
                {c.attempts.filter((a) => a.sig).slice(-1).map((a) => (
                  <code key="sig" className="audit__sig">
                    {a.sig}
                  </code>
                ))}
              </div>
              {c.related.length > 0 && (
                <div className="audit__case-rel">
                  related:{' '}
                  {c.related.map((r, i) => (
                    <span key={i}>
                      {r.step} ({r.why}){i < c.related.length - 1 ? ', ' : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
          {!cases.length && <p className="audit__muted">No check failed in this turn. Every failed check is kept across conversations for comparison (data folder, audit/cases.json).</p>}
        </div>
      )}

      {tab === 'compare' && (
        <>
          <table className="audit__table">
            <thead>
              <tr>
                <th>When</th>
                <th>Conversation</th>
                <th>How</th>
                <th className="num">Time</th>
                <th className="num">Tokens</th>
                <th className="num">Worker tokens</th>
                <th className="num">Cost</th>
                <th className="num" title="These same tokens at Opus 5.5 prices. Not what a lone Opus would spend: one agent uses far fewer tokens.">these tokens at Opus 5.5</th>
                <th className="num">Steps</th>
              </tr>
            </thead>
            <tbody>
              {turns.map((r, i) => (
                <tr key={i} className={r.runId === runId ? 'audit__this' : ''}>
                  <td className="audit__muted">{new Date(r.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                  <td title={r.cwd}>{r.title || basename(r.cwd)}</td>
                  <td>{r.mode === 'crew' ? `crew · lead ${shownModel(r.leadModel)}` : `solo · ${shownModel(r.leadModel)}`}</td>
                  <td className="num">{fmtSecs(r.durationMs)}</td>
                  <td className="num">{fmtTokens(r.tokens)}</td>
                  <td className="num">{r.workerTokens ? fmtTokens(r.workerTokens) : '–'}</td>
                  <td className="num">{fmtUsd(r.costUsd)}</td>
                  <td className="num">{fmtUsd(r.opusUsd)}</td>
                  <td className="num">{r.steps != null ? `${r.passed}/${r.steps}` : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="audit__foot">One line per finished turn, newest first. To compare fairly, give the same task to a crew and to a single Opus 5.5 conversation, then check both results the same way: here the real cost of each sits side by side.</p>
        </>
      )}
    </div>
  );
}
