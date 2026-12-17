import React from 'react';
import { providerMeta, relativeTime } from '../lib/format';

/**
 * Header bar: what the app found, how updates are arriving, and scan progress.
 * The transport pill is deliberately explicit about socket vs polling.
 */
export default function StatusBar({ stats, mode, scan, onRescan, busy, lastEventAt }) {
  const scanning = Boolean(scan?.running);
  const pct = scan && scan.filesTotal ? Math.round((scan.filesDone / scan.filesTotal) * 100) : 0;

  const modeLabel = mode === 'socket' ? 'Live · socket' : mode === 'polling' ? 'Live · polling' : 'Connecting…';
  const modeHint =
    mode === 'socket'
      ? 'Server is pushing updates over a WebSocket'
      : mode === 'polling'
        ? 'Socket unavailable — polling every 3s'
        : 'Establishing connection';

  // Only providers that actually appear in the transcripts get a figure here.
  const providers = (stats?.providers || []).filter((p) => p.sessions > 0);

  return (
    <header className="statusbar">
      <div className="statusbar__brand">
        <span className="statusbar__logo" aria-hidden="true">
          <img src="/logo.png" alt="" />
        </span>
        <div>
          <h1>Tentacode</h1>
          <p>Images and conversations from your Claude Code sessions</p>
        </div>
      </div>

      <div className="statusbar__stats">
        {stats && (
          <>
            <Stat label="Sessions" value={stats.sessions} />
            <Stat label="Projects" value={stats.projects} />
            <Stat label="Images" value={stats.uniqueImages} hint={`${stats.imageOccurrences} placed`} />
            <Stat label="On disk" value={stats.imageBytesHuman} />
            <Stat label="Subagents" value={stats.subagents} />
            {providers.length > 0 && (
              <Stat
                label="Providers"
                value={providers.map((p) => `${providerMeta(p.provider).glyph} ${p.sessions}`).join('  ')}
                hint={providers.map((p) => `${providerMeta(p.provider).label}: ${p.sessions} sessions`).join('\n')}
              />
            )}
          </>
        )}
      </div>

      <div className="statusbar__actions">
        <div className={`pill pill--${mode}`} title={modeHint}>
          <span className="pill__dot" />
          {modeLabel}
          {lastEventAt && mode === 'polling' && (
            <span className="pill__sub">· {relativeTime(new Date(lastEventAt).toISOString())}</span>
          )}
        </div>

        <button className="btn btn--primary" onClick={() => onRescan(false)} disabled={busy || scanning}>
          {scanning ? 'Scanning…' : 'Rescan'}
        </button>
        <button
          className="btn"
          onClick={() => onRescan(true)}
          disabled={busy || scanning}
          title="Re-read every transcript from scratch"
        >
          Full rescan
        </button>
      </div>

      {/* Scan progress rides the header's bottom edge as an overlay, so it never
          adds or removes a row -- a scan starting or finishing used to grow and
          shrink the header, which shoved the whole app up and down. */}
      <div
        className={`scanline${scanning ? ' is-active' : ''}`}
        aria-hidden="true"
        title={
          scanning
            ? `Scanning ${scan.filesDone}/${scan.filesTotal} files${
                scan.imagesWritten > 0 ? ` · ${scan.imagesWritten} new images` : ''
              }`
            : undefined
        }
      >
        <div className="scanline__fill" style={{ width: `${pct}%` }} />
      </div>
    </header>
  );
}

function Stat({ label, value, hint }) {
  return (
    <div className="stat" title={hint || undefined}>
      <span className="stat__value">{value}</span>
      <span className="stat__label">{label}</span>
    </div>
  );
}
