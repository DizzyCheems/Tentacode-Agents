import { useEffect, useMemo, useRef, useState } from 'react';
import { pathKey } from './activity';

/** Refresh at most this often while edits keep landing. */
const REFRESH_MS = 2000;

/**
 * The project's import graph, for the Map's composition links.
 *
 * Fetched once per folder, then refreshed while the agents edit -- an edit can
 * add or remove an import, and a written file can be brand new. Refreshes are
 * *throttled*, not debounced: during a busy turn (or a fast replay) edits land
 * faster than any quiet period, and a debounce would never fire. A request in
 * flight is never cancelled by a newer edit; only a change of folder discards
 * its answer.
 *
 * Failure is quiet: the Map works without composition, it just has no
 * knock-on effects to show.
 *
 * @param {string|null} cwd
 * @param {number} editCount changes when an edit lands
 * @param {() => string[]} [touched] the files edited most recently; the server
 *   re-reads just these instead of walking the whole project
 */
export function useComposition(cwd, editCount, touched) {
  const touchedRef = useRef(touched);
  touchedRef.current = touched;
  const [data, setData] = useState(null);
  const state = useRef({ cwd: null, inflight: false, lastAt: 0, timer: null, dirty: false });

  useEffect(() => {
    const s = state.current;
    s.cwd = cwd;
    s.lastAt = 0;
    s.dirty = false;
    clearTimeout(s.timer);
    setData(null);
  }, [cwd]);

  useEffect(() => () => clearTimeout(state.current.timer), []);

  useEffect(() => {
    if (!cwd) return;
    const s = state.current;

    const load = () => {
      if (s.inflight) {
        // The answer in flight predates this edit; ask again when it lands.
        s.dirty = true;
        return;
      }
      const forCwd = s.cwd;
      const first = !s.lastAt;
      s.inflight = true;
      s.dirty = false;
      s.lastAt = Date.now();
      // The first load walks the whole project anyway; later ones name what changed.
      const recent = (!first && touchedRef.current ? touchedRef.current() : []).slice(0, 40);
      const query = recent.length ? `&touched=${encodeURIComponent(recent.join('|'))}` : '';
      fetch(`/api/composition?cwd=${encodeURIComponent(forCwd)}${query}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((json) => {
          if (json && s.cwd === forCwd) setData(json);
        })
        .catch(() => {})
        .finally(() => {
          s.inflight = false;
          if (s.dirty && s.cwd === forCwd) schedule();
        });
    };

    const schedule = () => {
      clearTimeout(s.timer);
      const wait = Math.max(0, s.lastAt + REFRESH_MS - Date.now());
      s.timer = setTimeout(load, wait);
    };

    schedule();
  }, [cwd, editCount]);

  return useMemo(() => {
    const importers = new Map(); // imported key -> [importer keys]
    const imports = new Map(); // importer key -> [imported keys]
    const paths = new Map(); // key -> display path
    const edges = [];
    /** `${importer}>${imported}` -> { line, snippet }: where the import is written. */
    const where = new Map();
    for (const [from, to, line, snippet] of data?.edges || []) {
      const a = pathKey(from);
      const b = pathKey(to);
      if (!a || !b) continue;
      paths.set(a, from);
      paths.set(b, to);
      edges.push([a, b]);
      if (line) where.set(`${a}>${b}`, { line, snippet });
      if (!importers.has(b)) importers.set(b, []);
      importers.get(b).push(a);
      if (!imports.has(a)) imports.set(a, []);
      imports.get(a).push(b);
    }
    return { ready: Boolean(data), fileCount: data?.fileCount || 0, edges, importers, imports, paths, where };
  }, [data]);
}
