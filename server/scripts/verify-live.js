/**
 * Verifies both live-update transports against a running server.
 *
 *   node scripts/verify-live.js
 *
 * 1. Connects a socket.io client and triggers a scan, asserting that push
 *    events arrive.
 * 2. Reads the polling endpoint with a stale cursor, asserting that the same
 *    events are also retrievable by pull (this is what the UI falls back to).
 * 3. Starts one real run and asserts that its events reach the socket, that they
 *    stay out of the event log, that they carry a resumable cursor, and that the
 *    two rejections the run routes are supposed to make actually happen.
 */
const path = require('path');
const crypto = require('crypto');
const { io } = require(path.join(__dirname, '..', '..', 'web', 'node_modules', 'socket.io-client'));

const BASE = process.env.BASE || 'http://127.0.0.1:4517';

async function main() {
  const received = [];
  const socket = io(BASE, { transports: ['websocket', 'polling'] });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket did not connect in 8s')), 8000);
    socket.on('hello', (data) => {
      clearTimeout(timer);
      console.log(`  socket connected; hello cursor=${data.cursor} scanning=${data.scanning}`);
      resolve();
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(new Error(`connect_error: ${err.message}`));
    });
  });

  const TRACKED = ['scan:start', 'scan:progress', 'scan:done', 'session:changed', 'image:added'];
  for (const type of TRACKED) {
    socket.on(type, (payload) => received.push({ type, seq: payload.seq }));
  }

  const cursorBefore = await fetch(`${BASE}/api/events?since=0`).then((r) => r.json());
  console.log(`  cursor before scan: ${cursorBefore.cursor}`);

  // Trigger a rescan, which emits scan:start / scan:done at minimum.
  await fetch(`${BASE}/api/scan`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 1500));

  const pushed = [...new Set(received.map((e) => e.type))];
  console.log(`  socket received: ${pushed.join(', ') || '(none)'}`);

  // The same events must be retrievable by polling from the earlier cursor.
  const polled = await fetch(`${BASE}/api/events?since=${cursorBefore.cursor}`).then((r) => r.json());
  const polledTypes = [...new Set(polled.events.map((e) => e.type))];
  console.log(`  polling returned: ${polledTypes.join(', ') || '(none)'} (cursor -> ${polled.cursor})`);

  // ------------------------------------------------------------- agent runs
  //
  // The load-bearing invariant: run events are broadcast straight to clients and
  // must NOT enter the event log. That log is a 500-entry ring buffer sized for
  // index changes (config.EVENT_LOG_SIZE), and one streamed turn would flush it,
  // silently taking the polling fallback's history with it. So both halves are
  // checked -- the socket sees the run event, and the polling endpoint sees
  // neither the event nor a moved cursor.
  const RUN_EVENTS = ['run:status', 'run:init', 'run:turn', 'run:result', 'run:compact:state'];
  const sawRun = [];
  for (const type of RUN_EVENTS) {
    socket.on(type, (payload) => sawRun.push({ type, runId: payload.runId, seq: payload.seq }));
  }

  const cursorBeforeRun = (await fetch(`${BASE}/api/events?since=0`).then((r) => r.json())).cursor;

  let runId = null;
  let createError = null;
  try {
    const res = await fetch(`${BASE}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: path.join(__dirname, '..', '..'), title: 'verify-live' }),
    });
    const body = await res.json();
    if (!res.ok) createError = body.error || `${res.status}`;
    else runId = body.id;
  } catch (err) {
    createError = err.message;
  }

  let replayEvents = [];
  let cursorPage = null;
  let stalePage = null;
  if (runId) {
    // Give the agent process a moment to report its own init.
    for (let i = 0; i < 40 && !sawRun.some((e) => e.type === 'run:init'); i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const replay = await fetch(`${BASE}/api/runs/${runId}/events`).then((r) => r.json());
    replayEvents = replay.events || [];

    // The polling fallback for conversations. A client without a socket keeps a
    // run moving by asking for everything past the cursor it last saw, so the
    // cursor has to be usable as a position: asking past the end yields nothing,
    // and asking from the start yields the whole buffer.
    cursorPage = await fetch(`${BASE}/api/runs/${runId}/events?since=${replay.cursor}`).then((r) => r.json());
    stalePage = await fetch(`${BASE}/api/runs/${runId}/events?since=0`).then((r) => r.json());
  }

  const afterRun = await fetch(`${BASE}/api/events?since=0`).then((r) => r.json());
  const leaked = afterRun.events.filter((e) => String(e.type).startsWith('run:'));
  if (runId) await fetch(`${BASE}/api/runs/${runId}/stop`, { method: 'POST' });

  // ------------------------------------------------- run route validation
  //
  // The two rejections a UI mistake would land on: a permission mode the CLI
  // does not accept, and a session that cannot be resumed. Both are decided
  // before any process is spawned, so neither costs an agent run -- which is
  // what makes them worth checking on every pass rather than once by hand.
  const post = (route, body) =>
    fetch(`${BASE}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const repoRoot = path.join(__dirname, '..', '..');
  const badModeRes = await post('/api/runs', { cwd: repoRoot, permissionMode: 'not-a-mode' });
  const badModeBody = await badModeRes.json().catch(() => ({}));
  // If validation ever stops working this will have started a real process, so
  // it is stopped here rather than left running for the life of the server.
  if (badModeRes.ok && badModeBody.id) await post(`/api/runs/${badModeBody.id}/stop`, {});

  const unknownSession = crypto.randomUUID();
  const noSessionRes = await post('/api/runs/continue', { sessionId: unknownSession });
  const noSessionBody = await noSessionRes.json().catch(() => ({}));

  const modeRejected =
    badModeRes.status === 400 && /unknown permission mode/.test(badModeBody.error || '');
  const sessionRejected =
    noSessionRes.status === 404 && /no such session/.test(noSessionBody.error || '');
  console.log(`  bad permission mode: ${badModeRes.status} ${badModeBody.error || '(no error)'}`);
  console.log(`  unknown session:     ${noSessionRes.status} ${noSessionBody.error || '(no error)'}`);

  // ------------------------------------------------------- spawn arguments
  //
  // The command line of a run, built but never spawned. Getting the resume flags
  // wrong fails *silently* -- the process starts and simply does not have the
  // conversation's history, which reads as the agent ignoring its instructions --
  // so this is worth asserting exactly, and it costs nothing to do so: no process
  // is started, and the arguments are a pure function of the run's own state.
  const { Run } = require('../src/runs');
  const noop = () => {};
  const fresh = new Run({ cwd: repoRoot, onEvent: noop });
  const resumed = new Run({ cwd: repoRoot, onEvent: noop, resumeSessionId: unknownSession });
  const freshArgs = fresh.spawnArgs();
  const resumedArgs = resumed.spawnArgs();
  const has = (args, ...flags) => flags.every((f) => args.includes(f));
  /** The value that follows a flag. */
  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

  const freshOk =
    has(freshArgs, '--session-id') &&
    valueOf(freshArgs, '--session-id') === fresh.sessionId &&
    !has(freshArgs, '--resume', '--fork-session');
  // Resuming must NOT pin a session id: `--fork-session` is what decides it, and
  // passing both is what would risk writing back over the original transcript.
  const resumedOk =
    valueOf(resumedArgs, '--resume') === unknownSession &&
    has(resumedArgs, '--fork-session') &&
    !has(resumedArgs, '--session-id') &&
    resumed.sessionId === null;
  const modeOk = valueOf(freshArgs, '--permission-mode') === 'default';
  console.log(
    `  fresh run args:    --session-id ${valueOf(freshArgs, '--session-id') ? 'yes' : 'MISSING'}, ` +
      `--model ${has(freshArgs, '--model') ? 'yes' : 'no'}, mode ${valueOf(freshArgs, '--permission-mode')}`,
  );
  console.log(
    `  resumed run args:  --resume ${valueOf(resumedArgs, '--resume') ? 'yes' : 'MISSING'}, ` +
      `--fork-session ${has(resumedArgs, '--fork-session') ? 'yes' : 'MISSING'}, ` +
      `--session-id ${has(resumedArgs, '--session-id') ? 'PRESENT (wrong)' : 'absent'}`,
  );

  const runPushOk = sawRun.length > 0;
  const runIsolated = leaked.length === 0 && afterRun.cursor === cursorBeforeRun;
  const runReplayOk = replayEvents.length > 0;
  // Every run event must carry its own position, and the position must actually
  // count -- this is what lets a client resume a conversation without a reload.
  const runSeqOk = sawRun.length > 0 && sawRun.every((e) => typeof e.seq === 'number' && e.seq > 0);
  const seqs = replayEvents.map((e) => e.seq);
  const runCursorOk =
    cursorPage != null &&
    stalePage != null &&
    cursorPage.events.length === 0 &&
    stalePage.events.length === replayEvents.length &&
    seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
  console.log(`  run events on the socket: ${[...new Set(sawRun.map((e) => e.type))].join(', ') || '(none)'}`);
  console.log(`  run events in the event log: ${leaked.length} (cursor ${cursorBeforeRun} -> ${afterRun.cursor})`);
  console.log(`  run buffer replay: ${replayEvents.length} event(s), seq ${seqs[0] ?? '-'}..${seqs[seqs.length - 1] ?? '-'}`);
  if (cursorPage && stalePage) {
    console.log(
      `  run cursor resume: since=${cursorPage.cursor} -> ${cursorPage.events.length} event(s); ` +
        `from 0 -> ${stalePage.events.length}`,
    );
  }
  if (createError) console.log(`  run could not start: ${createError}`);

  socket.close();

  const pushOk = pushed.includes('scan:done');
  const pullOk = polledTypes.includes('scan:done');
  console.log('');
  console.log(`  socket push      : ${pushOk ? 'PASS' : 'FAIL'}`);
  console.log(`  poll pull        : ${pullOk ? 'PASS' : 'FAIL'}`);
  console.log(`  run events push  : ${runPushOk ? 'PASS' : 'FAIL'}`);
  console.log(`  run log bypass   : ${runIsolated ? 'PASS' : 'FAIL'}`);
  console.log(`  run buffer replay: ${runReplayOk ? 'PASS' : 'FAIL'}`);
  console.log(`  run event seq    : ${runSeqOk ? 'PASS' : 'FAIL'}`);
  console.log(`  run cursor resume: ${runCursorOk ? 'PASS' : 'FAIL'}`);
  console.log(`  mode rejected    : ${modeRejected ? 'PASS' : 'FAIL'}`);
  console.log(`  session rejected : ${sessionRejected ? 'PASS' : 'FAIL'}`);
  console.log(`  fresh run args   : ${freshOk ? 'PASS' : 'FAIL'}`);
  console.log(`  resumed run args : ${resumedOk ? 'PASS' : 'FAIL'}`);
  console.log(`  mode in args     : ${modeOk ? 'PASS' : 'FAIL'}`);

  if (
    !pushOk ||
    !pullOk ||
    !runPushOk ||
    !runIsolated ||
    !runReplayOk ||
    !runSeqOk ||
    !runCursorOk ||
    !modeRejected ||
    !sessionRejected ||
    !freshOk ||
    !resumedOk ||
    !modeOk
  ) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('verify-live failed:', err.message);
  process.exit(1);
});
