import React, { useEffect, useRef, useState } from 'react';

/** Must match the transition in code.css (.collapse). */
const CLOSE_MS = 240;
const SWAP_MS = 150;

/**
 * A dropdown's content: it eases open and fades in, eases shut and fades out, and is only in the
 * page while it is open or on its way out. One that starts open is simply there (no animation on
 * the first paint).
 */
export default function Collapse({ open, children, className = '' }) {
  const [present, setPresent] = useState(open);
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) {
      setPresent(true);
      // Two frames: the closed state has to be painted once before the open one can ease in.
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }
    setShown(false);
    const t = setTimeout(() => setPresent(false), CLOSE_MS);
    return () => clearTimeout(t);
  }, [open]);
  if (!present) return null;
  return (
    <div className={`collapse${shown ? ' is-open' : ''}${className ? ` ${className}` : ''}`} aria-hidden={!open}>
      <div className="collapse__inner">{children}</div>
    </div>
  );
}

/**
 * Content that is replaced as a whole (another tab, another task): what was there fades out,
 * then what replaces it fades in. `id` names what is being shown.
 */
export function FadeSwap({ id, children, className = '' }) {
  const [state, setState] = useState({ id, phase: 'in' });
  const kept = useRef(children);
  if (id === state.id) kept.current = children; // while the old content leaves, it is what stays on screen
  useEffect(() => {
    if (id === state.id) return undefined;
    setState((s) => ({ ...s, phase: 'out' }));
    const t = setTimeout(() => setState({ id, phase: 'in' }), SWAP_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  return (
    <div className={`fadeswap is-${state.phase}${className ? ` ${className}` : ''}`} key={state.id}>
      {id === state.id ? children : kept.current}
    </div>
  );
}

/**
 * Text as it is being generated: each word fades in as it arrives. Words already on screen are
 * left alone (they keep their place in the list), so only what is new moves.
 */
export function StreamText({ text }) {
  return String(text || '')
    .split(/(\s+)/)
    .map((w, i) =>
      /^\s*$/.test(w) ? (
        w
      ) : (
        <span key={i} className="streamword">
          {w}
        </span>
      ),
    );
}
