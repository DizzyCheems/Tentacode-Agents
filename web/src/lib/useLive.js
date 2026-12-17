import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { api } from './api';

/**
 * Live updates over a socket, with automatic fallback to polling.
 *
 * Both transports are always wired to the same event stream:
 *
 *   - While the socket is connected, events arrive as pushes and a shared
 *     `cursor` is advanced from each event's `seq`.
 *   - If the socket drops (or never connects), the hook starts polling
 *     `/api/events?since=<cursor>` on an interval, which returns every event
 *     the client missed. The cursor is what makes the two seamless: switching
 *     transports never replays or skips an event.
 *
 * `mode` reports which transport is currently carrying updates, so the UI can
 * show it honestly.
 */
export function useLive({ onEvent, pollIntervalMs = 3000 } = {}) {
  const [mode, setMode] = useState('connecting');
  const [scan, setScan] = useState(null);
  const [lastEventAt, setLastEventAt] = useState(null);

  // The cursor is shared between both transports, so it lives in a ref.
  const cursor = useRef(0);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    let stopped = false;
    let pollTimer = null;
    // Until the cursor is synced, the app has not yet seen any event and the
    // initial data load already covers current state -- so the first contact
    // with the server adopts its cursor without replaying the backlog.
    let primed = false;

    const dispatch = (event) => {
      setLastEventAt(Date.now());
      handler.current?.(event);
    };

    const applyScanState = (state) => {
      if (state) setScan(state);
    };

    const primeCursor = (value) => {
      cursor.current = Math.max(cursor.current, value || 0);
      primed = true;
    };

    // ------------------------------------------------------------ polling

    const pollOnce = async () => {
      if (stopped) return;
      try {
        const data = await api.events(cursor.current);
        if (stopped) return;

        if (!primed) {
          primeCursor(data.cursor);
        } else if (data.cursor !== cursor.current) {
          for (const event of data.events) dispatch(event);
          cursor.current = data.cursor;
        }

        applyScanState(data.scan);
      } catch {
        // Transient failures are expected (server restarting, machine asleep).
        // The next tick retries; the UI keeps showing the last known state.
      }
    };

    const startPolling = () => {
      if (pollTimer || stopped) return;
      setMode('polling');
      pollOnce();
      pollTimer = setInterval(pollOnce, pollIntervalMs);
    };

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    // ------------------------------------------------------------- socket

    const socket = io({
      transports: ['websocket', 'polling'],
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
    });

    socket.on('connect', () => {
      if (stopped) return;
      setMode('socket');
      stopPolling();
    });

    socket.on('disconnect', () => {
      if (stopped) return;
      startPolling();
    });

    socket.on('connect_error', () => {
      if (stopped) return;
      // The socket layer itself failed; polling carries updates instead.
      startPolling();
    });

    socket.on('hello', (data) => {
      if (stopped) return;
      // Adopt the server's cursor without replaying history we already have.
      primeCursor(data.cursor);
      applyScanState(data.scan);
    });

    const SOCKET_EVENTS = [
      'scan:start',
      'scan:progress',
      'scan:done',
      'session:changed',
      'session:removed',
      'image:added',
      // Agent runs. These carry no `seq`, so they never move the cursor -- which
      // matters, because they are far too frequent to belong in the event log
      // the polling fallback replays (see the note in server/src/runs.js).
      'run:status',
      'run:init',
      'run:mode',
      'run:side',
      'run:queue',
      'run:turn',
      'run:message',
      'run:result',
      'run:error',
      'run:log',
      'run:permission:request',
      'run:permission:resolved',
      'run:compact:state',
      'run:compacted',
      // The crew's mission board. Pushed whole, with no `seq`: like run events,
      // it must never move the event-log cursor.
      'mission:update',
      'pipeline:update',
    ];

    for (const type of SOCKET_EVENTS) {
      socket.on(type, (payload) => {
        if (stopped) return;
        // Only *event-log* events carry a position in this cursor. Run events
        // have their own per-run sequence, and letting one of those move this
        // cursor would silently skip that many entries of the real log.
        if (!type.startsWith('run:') && typeof payload?.seq === 'number') {
          cursor.current = Math.max(cursor.current, payload.seq);
        }
        if (type === 'scan:progress' || type === 'scan:start') {
          applyScanState(payload);
        }
        dispatch({ type, ...payload });
      });
    }

    // If the socket has not come up shortly after mount, assume it cannot and
    // begin polling rather than leaving the UI silently stale.
    const fallbackTimer = setTimeout(() => {
      if (!stopped && !socket.connected) startPolling();
    }, 2500);

    return () => {
      stopped = true;
      clearTimeout(fallbackTimer);
      stopPolling();
      socket.close();
    };
  }, [pollIntervalMs]);

  /** Force an immediate poll, e.g. right after a manual rescan. */
  const refreshNow = useCallback(async () => {
    try {
      const data = await api.events(cursor.current);
      if (data.cursor !== cursor.current) {
        for (const event of data.events) handler.current?.(event);
        cursor.current = data.cursor;
      }
      if (data.scan) setScan(data.scan);
    } catch {
      /* ignore */
    }
  }, []);
  return { mode, scan, lastEventAt, refreshNow };
}
