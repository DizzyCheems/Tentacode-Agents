import { useCallback, useEffect, useState } from 'react';

/**
 * A switch of the conversation view that is remembered and shared: "Show thinking" turned on in one
 * conversation is on in every conversation, in the small one beside it, and the next time the app
 * opens. (It used to be forgotten each time a conversation was opened.)
 */
const EVENT = 'tentacode:viewpref';

export function useViewPref(name, fallback) {
  const key = `tentacode.view.${name}`;
  const read = () => {
    try {
      const stored = localStorage.getItem(key);
      return stored == null ? fallback : stored === '1';
    } catch {
      return fallback;
    }
  };
  const [value, setValue] = useState(read);

  // Another view changed it: follow.
  useEffect(() => {
    const on = (e) => {
      if (e.detail === key) setValue(read());
    };
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const set = useCallback(
    (next) => {
      try {
        localStorage.setItem(key, next ? '1' : '0');
      } catch {
        /* storage is a convenience, not a requirement */
      }
      setValue(Boolean(next));
      window.dispatchEvent(new CustomEvent(EVENT, { detail: key }));
    },
    [key],
  );
  return [value, set];
}
