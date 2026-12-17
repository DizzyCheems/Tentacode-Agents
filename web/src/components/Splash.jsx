import React from 'react';

/**
 * Boot screen. Shows the TENTACODE wordmark while the first scan of the index
 * is loaded, then fades out.
 *
 * It stays mounted for the duration of the leave animation, so `leaving` is a
 * separate prop from whether the component renders -- App keeps it around for
 * one animation frame longer than it is logically needed.
 */
export default function Splash({ leaving, detail }) {
  return (
    <div className={`splash${leaving ? ' is-leaving' : ''}`} role="status" aria-live="polite">
      <div className="splash__art">
        <span className="splash__ring" aria-hidden="true" />
        <span className="splash__ring splash__ring--inner" aria-hidden="true" />
        <img src="/tentacode.png" alt="TENTACODE" />
      </div>

      <div className="splash__status">
        <span className="splash__label">Indexing sessions</span>
        <div className="splash__bar" aria-hidden="true">
          <span />
        </div>
        <span className="splash__hint">{detail || 'reading transcripts…'}</span>
      </div>
    </div>
  );
}
