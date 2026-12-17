/**
 * Verifies a whole agent turn, end to end, through the real UI.
 *
 *   node scripts/verify-run.js
 *
 * Unlike verify-ui.js, this one is NOT free: it starts a real `claude` process
 * and sends it a real prompt, which costs a (tiny) amount of usage and takes as
 * long as the model takes to answer. That is why it is a separate, opt-in
 * script rather than another step in `npm run verify`.
 *
 * What it covers that nothing else can: the process actually spawning, a turn
 * streaming back, the deltas being folded into a live reply, the confirmed
 * message replacing it, the turn boundary appearing with its cost, and two
 * conversations being open at once without either one disturbing the other.
 *
 * Requires a running server (`npm start` or `npm run dev`) and a Chromium
 * binary. Set EDGE_PATH if Edge is not in its usual place.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EDGE =
  process.env.EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.CDP_PORT || 9335);
const APP = process.env.APP_URL || 'http://127.0.0.1:4517/';
const OUT = path.join(__dirname, '..', '..', '.cache', 'verify-run');
/** The project to open the run in. Defaults to this repository. */
const PROJECT = process.env.RUN_CWD || path.join(__dirname, '..', '..');
/**
 * The turn that is sent. Long enough to have a middle, so that a reply is
 * actually seen arriving rather than only seen arrived. It still says "ok",
 * which is what the reply check looks for.
 */
const PROMPT = 'Reply with the word ok first, then count from one to twenty in words, one per line.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Assertions, reported in the same shape as verify-ui.js. */
const checks = [];
const check = (label, ok, detail) => checks.push({ label, ok, detail });

async function main() {
  if (!fs.existsSync(EDGE)) {
    console.error(`browser not found at ${EDGE} — set EDGE_PATH to a Chromium binary`);
    process.exit(1);
  }
  try {
    const health = await (await fetch(new URL('/api/health', APP))).json();
    if (!health.ok) throw new Error('not ok');
  } catch {
    console.error(`cannot reach the server at ${APP} — start it first`);
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const edge = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--window-size=1500,1000',
    '--force-device-scale-factor=1',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, '.edge-profile')}`,
    APP,
  ]);

  let started = [];

  try {
    let target = null;
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(300);
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith('http')) || null;
      } catch {
        /* not up yet */
      }
    }
    if (!target) throw new Error('devtools endpoint never became ready');

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    let id = 0;
    const waiting = new Map();
    const pageErrors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && waiting.has(m.id)) {
        waiting.get(m.id)(m);
        waiting.delete(m.id);
      }
      if (m.method === 'Runtime.exceptionThrown') {
        pageErrors.push(m.params.exceptionDetails?.exception?.description || 'exception');
      }
    };
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const mid = ++id;
        waiting.set(mid, resolve);
        ws.send(JSON.stringify({ id: mid, method, params }));
      });

    const evaluate = async (expression, awaitPromise = false) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result?.result?.value;
    };

    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(r.result.data, 'base64'));
    };

    /** Type into the composer the way a person would, so React sees the change. */
    const typePrompt = (text, project) => evaluate(`(() => {
      const ta = document.querySelector('.composer__input');
      if (!ta) return 'no composer';
      const sel = document.querySelector('.composer__select');
      if (sel) {
        const wanted = ${JSON.stringify(project)};
        const opt = [...sel.options].find((o) => o.value === wanted) || sel.options[0];
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'typed';
    })()`);

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: APP });
    await sleep(3600); // boot screen

    await evaluate(
      `[...document.querySelectorAll('.tab')].find((t) => t.textContent.startsWith('Live')).click()`,
    );
    await sleep(700);

    // Watch for the streaming reply *in the page*, not from here.
    //
    // A reply to a one-word prompt is streamed for a few tens of milliseconds --
    // long enough that the feature is really working, far too short for a poll
    // over the DevTools protocol to be relied on. Sampling the DOM from this
    // process reported streaming as broken when it had simply been missed. A
    // MutationObserver is called on the mutation itself rather than on a frame,
    // so it cannot be throttled away the way requestAnimationFrame can in
    // headless mode.
    // Anchored to the body rather than to `.runview__messages`: at this point the
    // conversation does not exist yet -- it is created by the send below -- so
    // there is no message list to watch. Observing the body also survives the
    // list being remounted, which it is whenever the active conversation changes.
    const watch = await evaluate(`(() => {
      const w = { seen: false, firstText: '', mutations: 0, growths: 0, lastText: '' };
      window.__streamWatch = w;
      const obs = new MutationObserver(() => {
        w.mutations++;
        const el = document.querySelector('.msg--streaming');
        if (el && !w.seen) {
          w.seen = true;
          w.firstText = (el.querySelector('.part--text') || {}).textContent || '';
        }
        // How many times the reply's text grew. A reply that arrives whole and a
        // reply that was written token by token both end up correct, but only the
        // second one is *streaming*, and this is what tells them apart when the
        // class check above misses.
        const all = [...document.querySelectorAll('.msg--assistant .part--text')]
          .map((e) => e.textContent).join('');
        if (all.length > w.lastText.length) w.growths++;
        w.lastText = all;
      });
      obs.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class'],
      });
      w.obs = obs;
      return 'watching';
    })()`);
    if (watch !== 'watching') console.log(`  could not watch for streaming: ${watch}`);

    // ------------------------------------------------------- one real turn
    //
    // Deliberately not a one-word reply. Streaming is only observable if the reply
    // takes long enough to arrive to have a middle, and a two-character answer can
    // be delivered in a single chunk -- which would leave the streaming check
    // passing or failing on how fast the model happened to be, not on whether the
    // client renders a reply that is still being written.
    await typePrompt(PROMPT, PROJECT);
    await sleep(200);
    const clicked = await evaluate(`(() => {
      const btn = document.querySelector('.composer .btn--primary');
      if (!btn || btn.disabled) return 'send disabled';
      btn.click();
      return 'clicked';
    })()`);

    await sleep(2500);
    const listed = await (await fetch(new URL('/api/runs', APP))).json();
    const run = (listed.runs || [])[0] || null;
    started = (listed.runs || []).map((r) => r.id);

    check('a conversation was created', Boolean(run), run ? run.id : 'none');
    check('it appears in the run strip', (await evaluate(`document.querySelectorAll('.runtab').length`)) > 0);
    check('the composer accepted the message', clicked === 'clicked', clicked);

    // Watch the turn land. Sampling starts immediately and fairly fast: the
    // interesting moment -- a reply being written a token at a time -- is only a
    // few seconds wide, so polling every couple of seconds could miss it entirely
    // and report the streaming as broken when it was merely unobserved.
    let sawStreaming = false;
    let final = null;
    if (!run) {
      await shot('00-no-run');
    } else {
      let sawBusy = false;
      let tookStreamingShot = false;
      for (let i = 0; i < 150; i++) {
        await sleep(800);
        const state = await (await fetch(new URL(`/api/runs/${run.id}`, APP))).json();
        const dom = await evaluate(`(() => ({
          messages: document.querySelectorAll('.runview__messages .msg').length,
          streaming: !!document.querySelector('.msg--streaming'),
          roles: [...document.querySelectorAll('.msg__role')].map((e) => e.textContent),
          assistantText: [...document.querySelectorAll('.msg--assistant .part--text')]
            .map((e) => e.textContent).join(' | ').slice(0, 120),
          turnNotes: document.querySelectorAll('.turnnote__rule').length,
          logLines: document.querySelectorAll('.turnnote__log').length,
        }))()`);

        if (state.status === 'busy') sawBusy = true;
        // Sampling from here can see the streaming state only by luck, so this is
        // a bonus rather than the check: it takes a screenshot if a poll happens
        // to land inside the window. The assertion below does not depend on it.
        if (dom.streaming && !tookStreamingShot) {
          sawStreaming = true;
          tookStreamingShot = true;
          await shot('01-streaming');
        }
        if (dom.messages > 0 && final === null) await shot('02-message-landed');

        final = { state, dom };
        // The first few samples are never allowed to end the wait: a run that has
        // just accepted a turn reports its count immediately, so an early idle
        // would otherwise be read as "finished" before it had even started.
        if (state.status === 'error') break;
        if (state.status === 'idle' && state.turns > 0 && (sawBusy || i >= 8)) break;
      }

      if (final.state.status === 'error') {
        console.log(`  the run failed: ${final.state.lastError}`);
      }

      // The page's own record of what happened between samples. Read after the
      // turn settles rather than during it: the observer has been accumulating
      // the whole time, and this is the only way to see a window that opened and
      // closed between two polls.
      const live = (await evaluate(`window.__streamWatch`)) || {};
      const sawLive = sawStreaming || live.seen === true;
      // What the reply said *while it was being written*. If that is a strict
      // prefix of what it ended up saying, the reply was caught mid-write, which
      // is proof of streaming rather than merely of a class having been applied.
      const partial = typeof live.firstText === 'string' ? live.firstText : '';
      const complete = final.dom.assistantText || '';
      const caughtMidWrite = partial.length > 0 && partial.length < complete.length;
      console.log(
        `  streaming watch: class=${live.seen ? 'seen' : 'not seen'}, ` +
          `text grew ${live.growths ?? '?'} time(s) over ${live.mutations ?? '?'} mutation(s)` +
          (partial ? `, caught mid-write at "${partial}"` : '') +
          (caughtMidWrite ? ' (a prefix of the reply, so it was still arriving)' : ''),
      );

      check('the agent process reported init', final.state.model != null, `model=${final.state.model}`);
      check('the run reached idle after the turn', final.state.status === 'idle', final.state.status);
      check('the turn was counted', final.state.turns >= 1, `${final.state.turns} turn(s)`);
      check('cost was reported', final.state.costUsd > 0, `$${final.state.costUsd}`);
      check('the user turn is in the conversation', final.dom.roles.includes('You'), final.dom.roles.join(','));
      check(
        'a reply rendered',
        /ok/i.test(final.dom.assistantText),
        final.dom.assistantText || '(no assistant text)',
      );
      check(
        'the reply streamed before it completed',
        sawLive,
        sawLive
          ? caughtMidWrite
            ? `caught mid-write at "${partial}" of "${complete}"`
            : `live reply observed (${live.mutations} mutation(s) watched)`
          : `never saw one; the reply arrived in ${live.growths ?? '?'} step(s)`,
      );
      check('the turn boundary is shown', final.dom.turnNotes > 0, `${final.dom.turnNotes} note(s)`);
      check('nothing leaked to stderr as an error', !pageErrors.length, pageErrors[0]?.slice(0, 120));
      await shot('03-turn-complete');

      // ------------------------------------------------ the compaction notice
      //
      // Compaction cannot be provoked on demand -- it happens when the context
      // grows -- so the notice is raised through the same route the `PreCompact`
      // hook posts to. That exercises the real path: a POST, a socket event, and
      // the client deciding to show something. The `done` phase comes from
      // `system/compact_boundary`, which only a real compaction produces.
      await fetch(new URL(`/api/runs/${run.id}/compacting`, APP), { method: 'POST' });
      await sleep(700);
      const toast = await evaluate(`(() => {
        const el = document.querySelector('.toast');
        return {
          present: !!el,
          label: el?.querySelector('.toast__label')?.textContent.trim() || null,
          spinning: !!document.querySelector('.toast__icon.is-spinning'),
        };
      })()`);
      check('compaction raises a notice', toast.present === true, toast.label || 'no toast');
      check('the notice says what is happening', /Compacting/i.test(toast.label || ''), toast.label);
      check('the notice animates while it waits', toast.spinning === true, `spinning=${toast.spinning}`);
      if (toast.present) await shot('05-compacting-toast');

      await evaluate(`document.querySelector('.toast__close')?.click()`);
      await sleep(600);
      const dismissed = await evaluate(`!document.querySelector('.toast')`);
      check('the notice can be dismissed', dismissed === true, `still there=${!dismissed}`);
    }

    // ------------------------------------------------- two at once
    const before = await evaluate(`document.querySelectorAll('.runtab').length`);
    await evaluate(`document.querySelector('.runtabs .btn').click()`);
    await sleep(400);
    await typePrompt('Reply with exactly the word: two', PROJECT);
    await sleep(200);
    await evaluate(`document.querySelector('.composer .btn--primary').click()`);
    await sleep(3000);

    const two = await evaluate(`(() => ({
      tabs: document.querySelectorAll('.runtab').length,
      active: document.querySelectorAll('.runtab.is-active').length,
      names: [...document.querySelectorAll('.runtab__name')].map((e) => e.textContent),
    }))()`);
    check('a second conversation opened alongside the first', two.tabs > before, `${before} -> ${two.tabs} tabs`);
    check('exactly one conversation is selected', two.active === 1, `${two.active} active`);

    // Switching back must show the first conversation's history intact.
    await evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.runtab__main')];
      tabs[tabs.length - 1].click();
    })()`);
    await sleep(1200);
    const restored = await evaluate(`document.querySelectorAll('.runview__messages .msg').length`);
    check('the first conversation is intact after switching', restored > 0, `${restored} message(s)`);
    await shot('04-two-conversations');

    const stillOpen = await (await fetch(new URL('/api/runs', APP))).json();
    started = (stillOpen.runs || []).map((r) => r.id);

    // ---- report ------------------------------------------------------------
    console.log('');
    for (const c of checks) {
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? `  (${c.detail})` : ''}`);
    }
    if (final?.dom.logLines > 0) {
      console.log(`  note: the CLI logged ${final.dom.logLines} notice(s) into the conversation`);
    }
    const failed = checks.filter((c) => !c.ok).length;
    console.log('');
    console.log(`  ${checks.length - failed}/${checks.length} checks passed`);
    console.log(`  screenshots: ${OUT}`);
    console.log('');

    ws.close();
    process.exitCode = failed ? 1 : 0;
  } finally {
    // Never leave an agent process behind, even on a crash.
    for (const runId of started) {
      try {
        await fetch(new URL(`/api/runs/${runId}/stop`, APP), { method: 'POST' });
      } catch {
        /* the server may already be gone */
      }
    }
    edge.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
