// Does the new way of reading a conversation file give the same result as the old one?
//   node synccheck.js <new server/src> <old src folder (scanner, util, config as they were)> <scratch folder>
// 1. Old reader against new reader, whole files, on real conversations (read only).
// 2. New reader carrying on after a file grew (cut in the middle of a line, then the rest added)
//    against the new reader on the whole file: the two must be identical.
// 3. How long each takes.
const fs = require('fs');
const path = require('path');
const NEW = path.resolve(process.argv[2]);
const OLD = path.resolve(process.argv[3]);
const TMP = path.resolve(process.argv[4]);
fs.mkdirSync(TMP, { recursive: true });
const config = require(path.join(NEW, 'config.js'));
const scanNew = require(path.join(NEW, 'scanner.js'));
const scanOld = require(path.join(OLD, 'scanner.js'));
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `\n      ${String(extra).slice(0, 900).replace(/\n/g, '\n      ')}` : ''}`);
const opts = () => ({ imagesDir: config.IMAGES_DIR, knownHashes: new Set() });
const strip = (s) => {
  const { mtimeMs, size, file, ...rest } = s;
  return rest;
};
const imgKey = (i) => `${i.hash}|${i.ref.line}|${i.ref.blockIndex}|${i.ref.messageUuid}`;

(async () => {
  const all = scanNew.discoverFiles().map((f) => ({ ...f, size: fs.statSync(f.file).size })).filter((f) => f.size > 0);
  all.sort((a, b) => a.size - b.size);
  // A spread of sizes: every 12th file, and the ten largest that are not being written right now.
  const quiet = (f) => Date.now() - fs.statSync(f.file).mtimeMs > 120000;
  const sample = [...all.filter((_, i) => i % 12 === 0), ...all.slice(-14)].filter(quiet).filter((f, i, a) => a.findIndex((x) => x.file === f.file) === i);
  let same = 0;
  let moreRecords = 0;
  const differ = [];
  let oldMs = 0;
  let newMs = 0;
  let bytes = 0;
  for (const f of sample) {
    let t = Date.now();
    const a = await scanOld.scanFile(f, opts());
    oldMs += Date.now() - t;
    t = Date.now();
    const b = await scanNew.scanFile(f, opts());
    newMs += Date.now() - t;
    bytes += f.size;
    const sa = JSON.stringify(strip(a.summary));
    const sb = JSON.stringify(strip(b.summary));
    const ia = a.images.map(imgKey).join('\n');
    const ib = b.images.map(imgKey).join('\n');
    if (sa === sb && ia === ib) same++;
    else {
      // The old reader cut a record in two at certain characters and lost it; the new one reads it.
      const more = b.summary.userTurns >= a.summary.userTurns && b.summary.assistantTurns >= a.summary.assistantTurns && b.summary.toolUses >= a.summary.toolUses && b.images.length >= a.images.length;
      if (more) moreRecords++;
      differ.push(`${path.basename(f.file)} (${(f.size / 1048576).toFixed(1)} MB): turns ${a.summary.userTurns}/${a.summary.assistantTurns} -> ${b.summary.userTurns}/${b.summary.assistantTurns}, tool uses ${a.summary.toolUses} -> ${b.summary.toolUses}, pictures ${a.images.length} -> ${b.images.length}${more ? '' : '  [FEWER]'}`);
    }
  }
  ok(`1. whole files, old reader against new: ${same} of ${sample.length} identical; ${differ.length} differ, ${moreRecords} of them because the new one reads records the old one lost`, differ.length === moreRecords, differ.slice(0, 8).join('\n'));
  console.log(`   time for the ${sample.length} files (${(bytes / 1048576).toFixed(0)} MB): old ${(oldMs / 1000).toFixed(1)} s, new ${(newMs / 1000).toFixed(1)} s`);

  // 2. Carrying on after a file grew.
  const picks = [...all.filter(quiet).filter((f) => f.size > 200000)].filter((_, i, a) => i % Math.max(1, Math.floor(a.length / 9)) === 0).slice(0, 9).concat(all.filter(quiet).slice(-2));
  let good = 0;
  const bad = [];
  let fullMs = 0;
  let resumeMs = 0;
  for (const f of picks) {
    const src = fs.readFileSync(f.file);
    const tmp = path.join(TMP, `grow-${path.basename(f.file)}`);
    const entry = { ...f, file: tmp };
    // Three growths, each cut at an arbitrary byte (so usually in the middle of a line).
    const cuts = [Math.floor(src.length * 0.37), Math.floor(src.length * 0.81), src.length - 137, src.length].filter((c, i, a) => c > 0 && (i === 0 || c > a[i - 1]));
    fs.writeFileSync(tmp, src.subarray(0, cuts[0]));
    let got = await scanNew.scanFile(entry, opts());
    const images = [...got.images];
    let carried = 0;
    for (let k = 1; k < cuts.length; k++) {
      fs.appendFileSync(tmp, src.subarray(cuts[k - 1], cuts[k]));
      const t = Date.now();
      got = await scanNew.scanFile(entry, { ...opts(), resume: { ...got.state, summary: got.summary } });
      if (k === cuts.length - 1) resumeMs += Date.now() - t;
      if (got.resumed) carried++;
      images.push(...got.images);
    }
    const t = Date.now();
    const whole = await scanNew.scanFile(entry, opts());
    fullMs += Date.now() - t;
    const a = JSON.stringify(strip(whole.summary));
    const b = JSON.stringify(strip(got.summary));
    const ia = whole.images.map(imgKey).join('\n');
    const ib = images.map(imgKey).join('\n');
    if (a === b && ia === ib && carried === cuts.length - 1 && got.state.offset === whole.state.offset && got.state.lines === whole.state.lines) good++;
    else bad.push(`${path.basename(f.file)}: summary ${a === b ? 'same' : 'DIFFERS'}, pictures ${ia === ib ? 'same' : `DIFFER (${whole.images.length} vs ${images.length})`}, carried on ${carried} of ${cuts.length - 1} times, end ${got.state.offset} vs ${whole.state.offset}, lines ${got.state.lines} vs ${whole.state.lines}`);
    fs.rmSync(tmp, { force: true });
  }
  ok(`2. a file read in four growing pieces gives exactly what reading it whole gives: ${good} of ${picks.length} files`, good === picks.length, bad.join('\n'));
  console.log(`   for those ${picks.length} files: reading each whole ${(fullMs / 1000).toFixed(2)} s in all; carrying on after the last 137 bytes were added ${(resumeMs / 1000).toFixed(3)} s in all`);

  // 3. A file that was rewritten (same length or longer, other content) is read whole again, not carried on.
  const f = picks[0];
  const tmp = path.join(TMP, 'rewritten.jsonl');
  const src = fs.readFileSync(f.file);
  fs.writeFileSync(tmp, src.subarray(0, Math.floor(src.length / 2)));
  const first = await scanNew.scanFile({ ...f, file: tmp }, opts());
  const other = Buffer.from(src);
  for (let i = 0; i < Math.min(4000, first.state.offset); i++) if (other[i] !== 10) other[i] = 32 + ((other[i] + 7) % 90); // different bytes before the old end, same line feeds
  fs.writeFileSync(tmp, other);
  const second = await scanNew.scanFile({ ...f, file: tmp }, { ...opts(), resume: { ...first.state, summary: first.summary } });
  const changedTail = Buffer.from(src);
  const at = first.state.offset - 10;
  changedTail[at] = changedTail[at] === 65 ? 66 : 65;
  fs.writeFileSync(tmp, changedTail);
  const third = await scanNew.scanFile({ ...f, file: tmp }, { ...opts(), resume: { ...first.state, summary: first.summary } });
  fs.writeFileSync(tmp, src.subarray(0, Math.floor(src.length / 4)));
  const fourth = await scanNew.scanFile({ ...f, file: tmp }, { ...opts(), resume: { ...first.state, summary: first.summary } });
  fs.rmSync(tmp, { force: true });
  ok('3. a file whose end was changed, or that got shorter, is read whole again', third.resumed === false && fourth.resumed === false, `changed near the old end: carried on ${third.resumed}; shorter: carried on ${fourth.resumed}; changed far before the old end (not looked at, by design): carried on ${second.resumed}`);
  process.exit(0);
})();
