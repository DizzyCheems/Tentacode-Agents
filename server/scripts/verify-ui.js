/**
 * End-to-end UI verification against the running server.
 *
 * Drives the real app in a headless Edge over the DevTools protocol and asserts
 * the things that are easy to get wrong and invisible from the server side:
 *
 *   1. the boot screen appears, then goes away and the app fades in
 *   2. the gallery renders tiles and the sidebar groups them by provider
 *   3. a provider chip filters both the session list and the gallery
 *   4. the modal pops in on open, and pops OUT before unmounting on close
 *
 * Timings are measured in-page with a MutationObserver rather than from here:
 * requestAnimationFrame is throttled in headless mode, and DevTools round-trips
 * are slow enough to miss a 180ms exit animation entirely.
 *
 * Requires the server to be running (npm start) and a Chromium-based browser.
 * Set EDGE_PATH to override the browser location.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EDGE =
  process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.CDP_PORT || 9333);
const APP = process.env.APP_URL || 'http://127.0.0.1:4517/';
const OUT = path.join(__dirname, '..', '..', '.cache', 'verify');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs inside the page. Returns everything the assertions below need, with the
 * modal timings captured as they actually happen.
 */
const PROBE = `(async () => {
  const result = { steps: [] };
  const step = (name, data) => result.steps.push({ name, ...data });

  const modalLog = [];
  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.removedNodes) {
        if (node.classList && node.classList.contains('lightbox')) {
          modalLog.push({ event: 'removed', t: Math.round(performance.now()) });
        }
      }
      if (rec.type === 'attributes' && rec.target.classList?.contains('lightbox')) {
        const stage = rec.target.querySelector('.lightbox__stage');
        modalLog.push({
          event: 'closing',
          t: Math.round(performance.now()),
          stageAnim: stage ? getComputedStyle(stage).animationName : null,
          veilAnim: getComputedStyle(rec.target).animationName,
        });
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  // ---- 1. boot ------------------------------------------------------------
  step('boot', {
    splashPresent: !!document.querySelector('.splash'),
    appReady: document.querySelector('.app')?.classList.contains('is-ready'),
    statusbarOpacity: getComputedStyle(document.querySelector('.statusbar')).opacity,
  });

  // ---- 2. gallery + grouping ---------------------------------------------
  step('gallery', {
    tiles: document.querySelectorAll('.tile').length,
    groups: [...document.querySelectorAll('.sgroup__head')].map((e) => e.textContent.trim()),
    chips: [...document.querySelectorAll('.providers__chip')].map((c) => ({
      label: c.textContent.trim(),
      active: c.classList.contains('is-active'),
      disabled: c.disabled,
    })),
    providerStat: [...document.querySelectorAll('.stat')]
      .find((s) => s.textContent.includes('PROVIDERS'))?.querySelector('.stat__value')?.textContent,
  });

  // ---- 3. modal open ------------------------------------------------------
  document.querySelector('.tile').click();
  await new Promise((r) => setTimeout(r, 700));
  const stage = document.querySelector('.lightbox__stage');
  step('modal-open', {
    open: !!document.querySelector('.lightbox'),
    stageAnim: getComputedStyle(stage).animationName,
    fields: [...document.querySelectorAll('.field__label')].map((e) => e.textContent),
    counter: document.querySelector('.lightbox__counter')?.textContent,
  });

  // keyboard navigation
  const before = document.querySelector('.lightbox__counter').textContent;
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await new Promise((r) => setTimeout(r, 250));
  step('modal-navigate', {
    before,
    after: document.querySelector('.lightbox__counter').textContent,
  });

  // ---- 4. modal close (the part that needs in-page timing) ----------------
  const tClose = Math.round(performance.now());
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise((r) => setTimeout(r, 700));
  mo.disconnect();

  const closing = modalLog.find((e) => e.event === 'closing');
  const removed = modalLog.find((e) => e.event === 'removed');
  step('modal-close', {
    exitAnimation: closing?.stageAnim || null,
    veilAnimation: closing?.veilAnim || null,
    unmountDelayMs: removed ? removed.t - tClose : null,
    unmounted: !document.querySelector('.lightbox'),
  });

  // ---- 5. provider filter -------------------------------------------------
  const chip = [...document.querySelectorAll('.providers__chip')].find((c) =>
    c.textContent.includes('DeepSeek'),
  );
  chip.click();
  await new Promise((r) => setTimeout(r, 1400));
  step('provider-filter', {
    active: [...document.querySelectorAll('.providers__chip')]
      .filter((c) => c.classList.contains('is-active'))
      .map((c) => c.textContent.trim()),
    groups: document.querySelectorAll('.sgroup__head').length,
    tiles: document.querySelectorAll('.tile').length,
    count: document.querySelector('.gallery__count')?.textContent.trim(),
    sessionHeading: [...document.querySelectorAll('.sidebar__heading')]
      .map((e) => e.textContent.trim())
      .find((t) => t.startsWith('Sessions')),
  });

  // ---- 6. the live console ------------------------------------------------
  // No agent process is started here: this checks the shape of the console and
  // the fact that the composer is actually styled, which is the thing that
  // silently breaks (textarea is missing from the global font reset).
  [...document.querySelectorAll('.tab')].find((t) => t.textContent.startsWith('Live')).click();
  await new Promise((r) => setTimeout(r, 800));

  const composerInput = document.querySelector('.composer__input');
  const scroller = document.querySelector('.runview__scroll');
  const bar = document.querySelector('.composer__bar');
  const modeSelect = document.querySelector('.composer__select--mode');
  step('live-console', {
    strip: !!document.querySelector('.runtabs'),
    newButton: !!document.querySelector('.runtabs .btn'),
    composer: !!document.querySelector('.composer'),
    textarea: !!composerInput,
    textareaFont: composerInput ? getComputedStyle(composerInput).fontFamily : null,
    textareaResize: composerInput ? getComputedStyle(composerInput).resize : null,
    // Selected by label, not by class: the bar holds two pickers now and the
    // first composer select is no longer the only one.
    projectPicker: !!document.querySelector('[aria-label="Project folder"]'),
    projectOptions: document.querySelectorAll('[aria-label="Project folder"] option').length,
    modePicker: !!modeSelect,
    modeValues: [...document.querySelectorAll('.composer__select--mode option')].map((o) => o.value),
    modeLabels: [...document.querySelectorAll('.composer__select--mode option')].map((o) => o.textContent.trim()),
    modeSelected: modeSelect?.value,
    // Adding a control to a flex row is exactly how a bar starts spilling.
    barOverflow: bar ? bar.scrollWidth - bar.clientWidth : null,
    startLabel: document.querySelector('.composer .btn--primary')?.textContent.trim(),
    emptyHeading: document.querySelector('.runview .empty h3')?.textContent,
    ownScroller: scroller ? getComputedStyle(scroller).overflowY : null,
    // Nothing new may push the page itself sideways.
    hOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    // The live view fills the pane exactly, so the outer container never scrolls.
    fillsPane: (() => {
      const view = document.querySelector('.runview');
      const pane = document.querySelector('.main__content');
      if (!view || !pane) return null;
      return Math.abs(view.getBoundingClientRect().height - pane.getBoundingClientRect().height) < 2;
    })(),
  });

  // ---- 7. the way from a transcript to a live conversation ----------------
  // A scanned session cannot be prompted into, which is not obvious from a view
  // that reads exactly like a live one. This is the affordance that says so and
  // offers the way out, so it has to actually be there.
  const sessionsItem = document.querySelector('.sessions__item');
  if (sessionsItem) sessionsItem.click();
  await new Promise((r) => setTimeout(r, 2200));

  const carryon = document.querySelector('.timeline__carryon');
  const continueButton = carryon?.querySelector('.btn--primary');
  step('continue-session', {
    reachable: !!sessionsItem,
    conversationTabActive: [...document.querySelectorAll('.tab')]
      .find((t) => t.textContent.startsWith('Conversation'))
      ?.classList.contains('is-active'),
    carryon: !!carryon,
    explainsReadOnly: /transcript on disk/.test(carryon?.textContent || ''),
    modeOptions: carryon ? carryon.querySelectorAll('.composer__select--mode option').length : 0,
    buttonLabel: continueButton?.textContent.trim() || null,
    // Disabled only when the transcript cannot be resumed at all.
    buttonDisabled: continueButton?.disabled ?? null,
    buttonTitle: continueButton?.title || null,
    hOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  });

  return JSON.stringify(result);
})()`;

async function main() {
  if (!fs.existsSync(EDGE)) {
    console.error(`browser not found at ${EDGE} — set EDGE_PATH to a Chromium binary`);
    process.exit(1);
  }

  // Fail fast with a clear message rather than a blank page.
  try {
    const health = await (await fetch(new URL('/api/health', APP))).json();
    if (!health.ok) throw new Error('not ok');
  } catch (err) {
    console.error(`cannot reach the server at ${APP} — start it with \`npm start\` first`);
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const edge = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--window-size=1500,950',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, '.edge-profile')}`,
    APP,
  ]);

  try {
    let page = null;
    for (let i = 0; i < 40 && !page; i++) {
      await sleep(300);
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
        page = list.find((t) => t.type === 'page' && t.url.startsWith('http')) || null;
      } catch {
        /* endpoint not up yet */
      }
    }
    if (!page) throw new Error('devtools endpoint never became ready');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });

    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    };
    const send = (method, params = {}) =>
      new Promise((res) => {
        const mid = ++id;
        pending.set(mid, res);
        ws.send(JSON.stringify({ id: mid, method, params }));
      });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: APP });

    // The splash only lives for ~1.3s, so it has to be sampled while it is up.
    // Polling from here would be too coarse, so this runs in-page.
    const early = await send('Runtime.evaluate', {
      expression: `(async () => {
        const seen = { splashEverSeen: false, appReadyDuringSplash: null, firstSample: null };
        const t0 = performance.now();
        while (performance.now() - t0 < 2500) {
          const splash = document.querySelector('.splash');
          const app = document.querySelector('.app');
          if (splash) {
            seen.splashEverSeen = true;
            if (seen.firstSample === null) {
              seen.firstSample = {
                hasWordmark: !!splash.querySelector('img[src*="tentacode"]'),
                rings: splash.querySelectorAll('.splash__ring').length,
                label: splash.querySelector('.splash__label')?.textContent,
                appReady: app?.classList.contains('is-ready'),
              };
            }
          }
          await new Promise((r) => requestAnimationFrame(r));
        }
        return JSON.stringify(seen);
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const bootSeen = JSON.parse(early.result.result.value);

    await sleep(3000); // let the fade-in finish

    const r = await send('Runtime.evaluate', {
      expression: PROBE,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));

    const { steps } = JSON.parse(r.result.result.value);
    const get = (name) => steps.find((s) => s.name === name) || {};

    // ---- assertions --------------------------------------------------------
    const checks = [];
    const check = (label, ok, detail) => checks.push({ label, ok, detail });

    const boot = get('boot');
    check(
      'boot screen appeared on load',
      bootSeen.splashEverSeen === true,
      bootSeen.splashEverSeen ? 'seen' : 'never rendered',
    );
    check(
      'boot screen shows the TENTACODE wordmark',
      bootSeen.firstSample?.hasWordmark === true,
      `img=${bootSeen.firstSample?.hasWordmark}, rings=${bootSeen.firstSample?.rings}, label=${bootSeen.firstSample?.label}`,
    );
    check(
      'app content is held hidden behind the boot screen',
      bootSeen.firstSample?.appReady === false,
      `is-ready during splash=${bootSeen.firstSample?.appReady}`,
    );
    check('boot screen is gone afterwards', boot.splashPresent === false, `splashPresent=${boot.splashPresent}`);
    check('app has faded in (is-ready)', boot.appReady === true, `is-ready=${boot.appReady}`);

    const gal = get('gallery');
    check('gallery rendered tiles', gal.tiles > 0, `${gal.tiles} tiles`);
    check('sessions are grouped by provider', (gal.groups || []).length > 0, (gal.groups || []).join(' | '));
    check(
      'provider chips include Claude, DeepSeek and Ollama',
      ['Claude', 'DeepSeek', 'Ollama'].every((n) => (gal.chips || []).some((c) => c.label.includes(n))),
      (gal.chips || []).map((c) => c.label).join(' | '),
    );

    const open = get('modal-open');
    check('modal opened', open.open === true, `anim=${open.stageAnim}`);
    check('modal pops in on open', open.stageAnim === 'tentacode-pop-in', open.stageAnim);
    check('modal shows a Provider field', (open.fields || []).includes('Provider'), (open.fields || []).join(','));

    const nav = get('modal-navigate');
    check('arrow key navigates images', nav.before !== nav.after, `${nav.before} -> ${nav.after}`);

    const close = get('modal-close');
    check('modal pops OUT before unmounting', close.exitAnimation === 'tentacode-pop-out', close.exitAnimation);
    check('veil fades out with the modal', close.veilAnimation === 'tentacode-veil-out', close.veilAnimation);
    check(
      'unmount waits for the exit animation (>=150ms)',
      close.unmountDelayMs >= 150,
      `${close.unmountDelayMs}ms`,
    );
    check('modal is gone afterwards', close.unmounted === true, `unmounted=${close.unmounted}`);

    const filt = get('provider-filter');
    check('provider chip becomes active', (filt.active || []).some((a) => a.includes('DeepSeek')), (filt.active || []).join(','));
    check('filtered gallery is non-empty', filt.tiles > 0, `${filt.tiles} tiles`);
    check('gallery count names the provider', /DeepSeek/.test(filt.count || ''), filt.count);
    check('single-provider view is not grouped', filt.groups === 0, `${filt.groups} groups`);

    const live = get('live-console');
    check('live console has a run strip', live.strip === true && live.newButton === true);
    check(
      'live console has a composer with a textarea',
      live.composer === true && live.textarea === true,
    );
    // A textarea is absent from the global `button, input, select { font: inherit }`
    // reset, so an unstyled one falls back to the browser default (monospace).
    check(
      'composer textarea is styled, not browser-default',
      live.textareaFont !== 'monospace' && /Segoe|system-ui|Inter|Roboto/i.test(live.textareaFont || ''),
      live.textareaFont,
    );
    check('composer textarea does not resize its own box', live.textareaResize === 'none', live.textareaResize);
    check(
      'composer offers a project picker',
      live.projectPicker === true && live.projectOptions > 0,
      `${live.projectOptions} option(s)`,
    );
    // The permission modes the CLI actually accepts, minus the one it tells you
    // not to use outside a sandbox. Named rather than counted: a count passes
    // just as happily when a mode is dropped or a typo replaces one.
    check(
      'composer offers the CLI permission modes',
      ['plan', 'default', 'dontAsk', 'acceptEdits', 'auto'].every((m) => (live.modeValues || []).includes(m)) &&
        !(live.modeValues || []).includes('bypassPermissions'),
      (live.modeLabels || []).join(' | '),
    );
    check('a permission mode is selected by default', Boolean(live.modeSelected), live.modeSelected);
    check(
      'composer bar does not overflow sideways',
      live.barOverflow !== null && live.barOverflow <= 0,
      `${live.barOverflow}px`,
    );
    check('composer offers to start a run', /Start/i.test(live.startLabel || ''), live.startLabel);
    check('empty live view explains itself', Boolean(live.emptyHeading), live.emptyHeading);
    check('live transcript owns its scroll region', live.ownScroller === 'auto', live.ownScroller);
    check('live view fills the pane exactly', live.fillsPane === true, `fillsPane=${live.fillsPane}`);
    check('live console does not overflow sideways', live.hOverflow <= 0, `${live.hOverflow}px`);

    const cont = get('continue-session');
    check(
      'a scanned session opens the conversation view',
      cont.reachable === true && cont.conversationTabActive === true,
      `reachable=${cont.reachable}, tabActive=${cont.conversationTabActive}`,
    );
    check('conversation view offers to continue it live', cont.carryon === true && Boolean(cont.buttonLabel), cont.buttonLabel);
    // The whole point of the affordance: a transcript on disk has nothing to
    // prompt, and a reader who is not told that will try anyway.
    check('conversation view says a transcript cannot be chatted in', cont.explainsReadOnly === true);
    check(
      'continuing offers the same permission modes',
      cont.modeOptions >= 5,
      `${cont.modeOptions} option(s)`,
    );
    check(
      'continuing names the project it will resume into',
      /Resume this session in .+ as a new conversation/.test(cont.buttonTitle || ''),
      cont.buttonTitle,
    );
    check('conversation view does not overflow sideways', cont.hOverflow <= 0, `${cont.hOverflow}px`);

    // ---- report ------------------------------------------------------------
    console.log('');
    for (const c of checks) {
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? `  (${c.detail})` : ''}`);
    }
    const failed = checks.filter((c) => !c.ok).length;
    console.log('');
    console.log(`  ${checks.length - failed}/${checks.length} checks passed`);
    console.log('');

    ws.close();
    process.exit(failed ? 1 : 0);
  } finally {
    edge.kill();
  }
}

main().catch((err) => {
  console.error('verification failed:', err.message);
  process.exit(1);
});
