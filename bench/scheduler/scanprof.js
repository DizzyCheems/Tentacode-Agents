// How long Tentacode's own syncing with the conversation files takes, and how long it freezes the
// engine while it does. Uses the real scanner on the real conversation files (read only), with a
// COPY of the app's index in a scratch folder, so nothing of the app's own data is touched.
//   node scanprof.js <server/src> <scratch cache dir holding a copy of index.json>
const fs = require('fs');
const path = require('path');
process.env.TENTACODE_CACHE_DIR = path.resolve(process.argv[3]);
const SRC = path.resolve(process.argv[2]);
const config = require(path.join(SRC, 'config.js'));
const { Store } = require(path.join(SRC, 'store.js'));
const scanner = require(path.join(SRC, 'scanner.js'));
const { runScan } = require(path.join(SRC, 'indexer.js'));

// The engine answers nothing while its one thread is busy: the longest such stretch is the freeze.
let last = Date.now();
let worst = 0;
let frozen = 0;
const tick = setInterval(() => {
  const gap = Date.now() - last - 20;
  if (gap > worst) worst = gap;
  if (gap > 50) frozen += gap;
  last = Date.now();
}, 20);
const lag = () => {
  const r = { worstFreezeMs: worst, frozenMsInAll: frozen };
  worst = 0;
  frozen = 0;
  last = Date.now();
  return r;
};
const timed = async (label, fn) => {
  lag();
  const t = Date.now();
  const out = await fn();
  await new Promise((r) => setTimeout(r, 60));
  const row = { step: label, ms: Date.now() - t - 60, ...lag(), ...(out || {}) };
  console.log(JSON.stringify(row));
  return row;
};

(async () => {
  const store = new Store();
  let t = Date.now();
  const loaded = store.load();
  console.log(JSON.stringify({ step: 'load the index', ms: Date.now() - t, loaded: Boolean(loaded), sessions: Object.keys(store.data.sessions || {}).length, files: Object.keys(store.data.files || {}).length, images: Object.keys(store.data.images || {}).length, indexBytes: fs.statSync(config.INDEX_FILE).size }));
  let files = [];
  await timed('find the conversation files (walk the folders)', async () => {
    files = scanner.discoverFiles();
    return { found: files.length, bytes: files.reduce((n, f) => { try { return n + fs.statSync(f.file).size; } catch { return n; } }, 0) };
  });
  await timed('look at each file\'s size and time (as every sync does)', async () => {
    for (const f of files) { try { fs.statSync(f.file); } catch { /* gone */ } }
    return {};
  });
  await timed('first sync (whatever changed since the app last ran)', async () => {
    const r = await runScan(store, {});
    return { rescanned: r.filesScanned, total: r.filesTotal };
  });
  await timed('sync again, nothing changed', async () => {
    const r = await runScan(store, {});
    return { rescanned: r.filesScanned };
  });
  // One conversation grew: what the app does each time a live conversation writes a line.
  const sized = files.map((f) => { try { return { ...f, size: fs.statSync(f.file).size }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.size - b.size);
  const pick = (mb) => sized.reduce((best, f) => (Math.abs(f.size - mb * 1048576) < Math.abs(best.size - mb * 1048576) ? f : best), sized[0]);
  for (const mb of [1, 10, 50]) {
    const f = pick(mb);
    if (store.data.files[f.file]) store.data.files[f.file].size = -1; // forget it: it is read again from its first line
    await timed(`one conversation of ${(f.size / 1048576).toFixed(1)} MB changed: sync`, async () => {
      const r = await runScan(store, {});
      return { rescanned: r.filesScanned };
    });
  }
  await timed('write the index to disk', async () => {
    store.save();
    return { bytes: fs.statSync(config.INDEX_FILE).size };
  });
  clearInterval(tick);
  process.exit(0);
})();
