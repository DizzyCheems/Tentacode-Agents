import React, { useMemo, useState } from 'react';
import {
  PRIMARY_PROVIDERS,
  providerMeta,
  relativeTime,
  sessionProviders,
  sessionTitle,
} from '../lib/format';
import FolderPicker from './FolderPicker';
import Collapse from './Collapse';

/**
 * Left rail: provider filter, project filter, session list, search.
 * Selecting a session scopes both the gallery and the conversation view.
 *
 * Sessions are grouped by provider when no single provider is selected, so the
 * "everything" view stays readable without hiding the grouping from the user.
 */
export default function Sidebar({
  folders,
  sessions,
  totalSessions,
  providers,
  selectedProvider,
  onSelectProvider,
  selectedFolder,
  onSelectFolder,
  onNewInFolder,
  selectedSession,
  onSelectSession,
  search,
  onSearch,
  imagesOnly,
  onToggleImagesOnly,
  loading,
  // The Code workspace puts its own things in the same rail: `header` above the search (the Code /
  // Studio switch, New task) and `extra` above the folders (its tasks). Studio passes neither.
  header = null,
  extra = null,
}) {
  const [collapsed, setCollapsed] = useState(() => new Set());

  const toggleGroup = (provider) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(provider)) next.delete(provider);
      else next.add(provider);
      return next;
    });

  // Group the sessions by provider, preserving the incoming (recency) order
  // both between groups and within them.
  const groups = useMemo(() => {
    const map = new Map();
    for (const session of sessions) {
      // A session that switched models appears under each provider it used.
      for (const provider of sessionProviders(session)) {
        if (!map.has(provider)) map.set(provider, []);
        map.get(provider).push(session);
      }
    }
    return [...map.entries()].sort(
      (a, b) => providerMeta(a[0]).order - providerMeta(b[0]).order || b[1].length - a[1].length,
    );
  }, [sessions]);

  const grouped = !selectedProvider;

  return (
    <aside className="sidebar">
      {header}
      <div className="sidebar__search">
        <input
          type="search"
          placeholder="Search sessions, prompts, models…"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          aria-label="Search sessions"
        />
      </div>

      <ProviderFilter
        providers={providers}
        selected={selectedProvider}
        onSelect={onSelectProvider}
        totalSessions={totalSessions}
      />

      <label className="sidebar__toggle">
        <input type="checkbox" checked={imagesOnly} onChange={(e) => onToggleImagesOnly(e.target.checked)} />
        Only sessions with images
      </label>

      {extra}

      <FolderPicker folders={folders} selected={selectedFolder} onSelect={onSelectFolder} onNew={onNewInFolder} />

      <section className="sidebar__section sidebar__section--grow">
        <h2 className="sidebar__heading">
          Conversations <span className="sidebar__count">{sessions.length}</span>
          {grouped && groups.length > 1 && <span className="sidebar__count">· {groups.length} providers</span>}
        </h2>

        {/* Only announce loading when there is nothing to show yet. A background
            refresh (a live event, a finished scan) keeps the current list up
            rather than flashing "Loading…" over it. */}
        {loading && sessions.length === 0 && <p className="sidebar__empty">Loading…</p>}
        {!loading && sessions.length === 0 && (
          <p className="sidebar__empty">No sessions match the current filters.</p>
        )}

        {grouped ? (
          <div className="sessions">
            {groups.map(([provider, items], gi) => {
              const meta = providerMeta(provider);
              const isCollapsed = collapsed.has(provider);
              return (
                <div className="sgroup fade-in" key={provider} style={{ '--i': gi }}>
                  <button
                    className="sgroup__head"
                    onClick={() => toggleGroup(provider)}
                    aria-expanded={!isCollapsed}
                  >
                    <span className={`sgroup__caret${isCollapsed ? ' is-collapsed' : ''}`} aria-hidden="true">
                      ▼
                    </span>
                    <span className="sgroup__glyph" aria-hidden="true">
                      {meta.glyph}
                    </span>
                    {meta.label}
                    <span className="sgroup__n">{items.length}</span>
                  </button>
                  <Collapse open={!isCollapsed}>
                    <ul className="sessions__list">
                      {items.map((s) => (
                        <SessionItem
                          key={`${provider}:${s.id}`}
                          session={s}
                          selected={selectedSession === s.id}
                          onSelect={onSelectSession}
                        />
                      ))}
                    </ul>
                  </Collapse>
                </div>
              );
            })}
          </div>
        ) : (
          <ul className="sessions">
            {sessions.map((s) => (
              <SessionItem
                key={s.id}
                session={s}
                selected={selectedSession === s.id}
                onSelect={onSelectSession}
              />
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

/**
 * Provider chips. The three the user named are always offered, even at zero, so
 * an empty result is visibly empty rather than looking like a missing feature.
 */
function ProviderFilter({ providers, selected, onSelect, totalSessions }) {
  const counts = useMemo(() => {
    const map = new Map();
    for (const p of providers || []) map.set(p.provider, p);
    return map;
  }, [providers]);

  const rows = useMemo(() => {
    const named = new Set([...PRIMARY_PROVIDERS, ...counts.keys()]);
    return [...named]
      .map((name) => ({
        name,
        meta: providerMeta(name),
        count: counts.get(name)?.sessions ?? 0,
        images: counts.get(name)?.images ?? 0,
      }))
      .sort((a, b) => a.meta.order - b.meta.order || b.count - a.count);
  }, [counts]);

  return (
    <div className="providers">
      <button
        className={`providers__chip${!selected ? ' is-active' : ''}`}
        onClick={() => onSelect(null)}
        title="Show sessions from every provider"
      >
        All
        <span className="providers__n">{totalSessions}</span>
      </button>

      {rows.map((row) => {
        const empty = row.count === 0;
        return (
          <button
            key={row.name}
            className={`providers__chip${selected === row.name ? ' is-active' : ''}`}
            onClick={() => onSelect(selected === row.name ? null : row.name)}
            disabled={empty && selected !== row.name}
            title={
              empty
                ? `No ${row.meta.label} sessions found in your transcripts`
                : `${row.meta.note} · ${row.count} sessions · ${row.images} images`
            }
          >
            <span className="providers__glyph" aria-hidden="true">
              {row.meta.glyph}
            </span>
            {row.meta.label}
            <span className="providers__n">{row.count}</span>
          </button>
        );
      })}
    </div>
  );
}

function SessionItem({ session, selected, onSelect }) {
  const providers = sessionProviders(session);
  const multi = providers.length > 1;

  return (
    <li>
      <button
        className={`sessions__item${selected ? ' is-active' : ''}`}
        onClick={() => onSelect(session.id)}
      >
        <span className="sessions__title">{sessionTitle(session)}</span>
        <span className="sessions__meta">
          <span>{relativeTime(session.updatedAt)}</span>
          {session.forkCount > 0 && (
            <span
              className="badge badge--fork"
              title={`${session.forkCount} branched instance${session.forkCount === 1 ? '' : 's'} — open this conversation to see them`}
            >
              ⑂ {session.forkCount}
            </span>
          )}
          {session.imageCount > 0 && <span className="badge badge--image">{session.imageCount} img</span>}
          {session.subagents?.length > 0 && <span className="badge badge--agent">{session.subagents.length} sub</span>}
          {multi && (
            <span className="ptag" title={`Used ${providers.map((p) => providerMeta(p).label).join(', ')}`}>
              {providers.map((p) => providerMeta(p).glyph).join('')}
            </span>
          )}
        </span>
        {session.lastPrompt && <span className="sessions__prompt">{session.lastPrompt}</span>}
      </button>
    </li>
  );
}
