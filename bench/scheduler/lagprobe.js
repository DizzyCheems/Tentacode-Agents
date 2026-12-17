// How quickly the running app's engine answers, ten times a second: every stall shows as a slow answer.
//   node lagprobe.js <seconds> [port] [label]
const SECS = Number(process.argv[2] || 60);
const BASE = `http://127.0.0.1:${process.argv[3] || '4517'}/api`;
const label = process.argv[4] || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t0 = Date.now();
  const all = [];
  const slow = [];
  let down = 0;
  while (Date.now() - t0 < SECS * 1000) {
    const a = Date.now();
    try {
      const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(30000) });
      await r.text();
      const ms = Date.now() - a;
      all.push(ms);
      if (ms >= 250) slow.push({ at: +((a - t0) / 1000).toFixed(1), ms });
    } catch {
      down++;
    }
    await sleep(Math.max(0, 100 - (Date.now() - a)));
  }
  all.sort((x, y) => x - y);
  const pct = (p) => all[Math.min(all.length - 1, Math.floor(all.length * p))];
  console.log(JSON.stringify({ label, seconds: SECS, answers: all.length, unanswered: down, medianMs: pct(0.5), p95Ms: pct(0.95), p99Ms: pct(0.99), worstMs: all[all.length - 1], stalls: slow.length, stalledMsInAll: slow.reduce((n, s) => n + s.ms, 0) }));
  if (slow.length) console.log('stalls (seconds into the probe: ms): ' + slow.map((s) => `${s.at}: ${s.ms}`).join(', ').slice(0, 1200));
})();
