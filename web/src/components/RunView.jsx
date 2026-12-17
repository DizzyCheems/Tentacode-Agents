import React, { useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { Message } from './Timeline';
import PermissionPrompt from './PermissionPrompt';
import AgentMap from './AgentMap';
import { LiveStatus } from './Steps';
import { useViewPref } from '../lib/viewPrefs';
import { permissionModeDetail, permissionModeLabel } from '../lib/runFormat';
import { basename, modelLabel, shortenPath } from '../lib/format';

/**
 * A live conversation with an agent.
 *
 * This is the "watching it work" view: messages appear as the agent produces
 * them, tools show up the moment they are called, and the reply is rendered from
 * token deltas rather than waiting for the whole block. The streaming reply is
 * kept *outside* the finished message list so that it can be replaced wholesale
 * when the confirmed message lands, without disturbing anything above it.
 *
 * The scroll region belongs to this component rather than to `.main__content`,
 * because a conversation has to stay pinned to its newest line while you are at
 * the bottom, and stay put while you are reading further up.
 */
const MAP_PREF = 'tentacode.showMap';

/**
 * `noMap`: leave the file map out (something else is shown beside the conversation).
 * `compact`: a conversation shown small, beside another: no map, no view switches.
 */
export default function RunView({ run, messages, partialMessage, onAnswer, answering, activity, activityVersion, noMap = false, compact = false }) {
  const listRef = useRef(null);
  const stick = useRef(true);
  // Remembered, and shared with every other conversation view (lib/viewPrefs.js).
  const [showTools, setShowTools] = useViewPref('tools', true);
  const [showThinking, setShowThinking] = useViewPref('thinking', false);
  // On by default: watching the agent move through the project is the point.
  const [showMap, setShowMap] = useState(() => localStorage.getItem(MAP_PREF) !== '0');
  const toggleMap = (on) => {
    setShowMap(on);
    localStorage.setItem(MAP_PREF, on ? '1' : '0');
  };

  const pending = run?.pendingPermission;

  /** The crew member a message came from: its row on the map (label, glyph), or null for the lead. */
  const viaOf = (m) => {
    if (!m?.parentToolId) return null;
    const agent = activity?.agents?.[m.parentToolId];
    const call = activity?.calls?.[m.parentToolId];
    const role = call?.input?.subagent_type ? String(call.input.subagent_type).replace(/^./, (c) => c.toUpperCase()) : null;
    const label = agent?.label || role || 'A crew member';
    const task = call?.input?.description && call.input.description !== label ? call.input.description : null;
    return { key: m.parentToolId, label, role: role && role !== label ? role : null, task, glyph: agent?.glyph || '◆' };
  };

  // Follow new output only while the reader is already at the bottom; scrolling
  // up to read something must not be yanked back down by a token arriving.
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el || !stick.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, partialMessage, pending]);

  // A different conversation opens at its newest line, not wherever the previous
  // one happened to be scrolled to.
  useEffect(() => {
    stick.current = true;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [run?.id]);

  const facts = useMemo(() => {
    if (!run) return [];
    const mode = permissionModeLabel(run.permissionMode);
    return [
      run.model && { key: 'model', label: modelLabel(run.model) },
      run.turns && {
        key: 'turns',
        label: `${run.turns} turn${run.turns === 1 ? '' : 's'}`,
      },
      run.costUsd && { key: 'cost', label: `$${run.costUsd.toFixed(4)}` },
      // Always worth stating: this is what decides whether the agent asks before
      // it writes, and the reader has no other way to see it.
      mode && { key: 'mode', label: mode, title: permissionModeDetail(run.permissionMode) },
    ].filter(Boolean);
  }, [run]);

  return (
    <div className="runview">
      {run && (
        <header className="runview__head">
          <div className="runview__title">
            <h2>{run.title || basename(run.cwd) || 'Untitled conversation'}</h2>
            <p className="runview__sub" title={run.cwd}>
              {shortenPath(run.cwd, 48)}
            </p>
          </div>

          <div className="runview__facts">
            <span className={`pill pill--${run.status}`}>
              <span className={`runtab__dot${run.status === 'busy' || run.compacting ? ' is-live' : ''}`} />
              {run.compacting ? 'compacting' : run.status}
            </span>
            {run.resumedFrom && (
              <span
                className="badge badge--continued"
                title={`Started by continuing session ${run.resumedFrom}, which is left untouched`}
              >
                continued
              </span>
            )}
            {facts.map((fact) => (
              <span className="badge" key={fact.key} title={fact.title}>
                {fact.label}
              </span>
            ))}
            {run.status === 'error' && run.lastError && (
              <span className="badge" title={run.lastError}>
                {run.lastError.slice(0, 40)}
              </span>
            )}
          </div>

          {!compact && (
          <div className="runview__controls">
            <label className="gallery__check">
              <input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} />
              Show tool calls
            </label>
            <label className="gallery__check">
              <input type="checkbox" checked={showThinking} onChange={(e) => setShowThinking(e.target.checked)} />
              Show thinking
            </label>
            <label className="gallery__check">
              <input type="checkbox" checked={showMap} onChange={(e) => toggleMap(e.target.checked)} />
              Show map
            </label>
          </div>
          )}
        </header>
      )}

      {/* The scroll region exists whether or not a conversation is open, so the
          pane never changes size when one is selected. */}
      <div className="runview__body">
      <div className="runview__scroll" ref={listRef} onScroll={onScroll}>
        <div className="runview__messages">
          {!run && (
            <div className="empty empty--inline">
              <span className="empty__icon">
                <Icon name="smartToy" />
              </span>
              <h3>No conversation selected</h3>
              <p>
                Start one below, or pick a running conversation from the strip above. Several can run
                at once, in different projects, and each keeps working while you look at another.
              </p>
              <p className="empty__aside">
                This is the only place you can talk to an agent. A session on the Conversation tab is
                history read off disk, so it has nothing to prompt — continue one of those and it
                arrives here as a conversation you can send to.
              </p>
            </div>
          )}

          {run && messages.length === 0 && !partialMessage && (
            <div className="empty empty--inline">
              <span className="empty__icon">
                <Icon name="forum" />
              </span>
              <h3>Ready</h3>
              <p>
                {run.status === 'starting'
                  ? 'Starting the agent process…'
                  : 'Send the first message below and it will appear here as it is written.'}
              </p>
            </div>
          )}

          {messages.map((message, i) => {
            // A crew member's step or reply is named: without it the crew's work reads as the lead's.
            const via = viaOf(message);
            const prev = i > 0 ? viaOf(messages[i - 1]) : null;
            return (
              <Message
                key={message.uuid || i}
                message={message}
                showThinking={showThinking}
                showTools={showTools}
                via={via}
                viaStart={Boolean(via) && via.key !== prev?.key}
              />
            );
          })}

          {/* Kept outside the list: it is replaced by the confirmed message. */}
          {partialMessage && (
            <Message
              message={partialMessage}
              showThinking={showThinking}
              showTools={showTools}
            />
          )}

          {/* What is happening right now, for as long as the agent works. */}
          <LiveStatus run={run} activity={activity} writing={Boolean(partialMessage)} />
        </div>
      </div>
      {run && showMap && !noMap && !compact && (
        <div className="runview__map">
          <AgentMap
            activity={activity}
            version={activityVersion}
            emptyHint="Files appear here the moment the agent reaches for them."
          />
        </div>
      )}
      </div>

      {pending && (
        <PermissionPrompt
          permission={pending}
          busy={answering}
          onAnswer={(behavior, input, message) =>
            onAnswer(run.id, pending.requestId, behavior, input, message)
          }
        />
      )}
    </div>
  );
}
