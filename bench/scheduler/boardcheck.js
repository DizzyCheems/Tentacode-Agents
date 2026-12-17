// The board on test 4's real records at +260 s: does it now show the first round that failed?
const fs = require('fs'), os = require('os'), path = require('path');
const P = require(path.join(process.argv[2], 'progress.js'));
const RES = path.join(os.homedir(), 'Downloads', 'Tentacode-Hydrogen-Tests', 'results', '4-feature-with-pm');
const rec = JSON.parse(fs.readFileSync(path.join(RES, 'run.json'), 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
const loopFile = path.join(dir, 'loop.json');
const T = rec.started + 260000;
const full = JSON.parse(fs.readFileSync(path.join(RES, 'scheduler-state.json'), 'utf8'));
const pool = fs.readFileSync(path.join(RES, 'coders-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.at <= T && e.step !== 'm5');
const steps = rec.dispatches[1].input.modules.map((m) => ({ id: m.id, title: m.title, files: m.owns, after: m.after || [], agent: true }));
fs.writeFileSync(loopFile, JSON.stringify({ version: 2, steps, attempts: steps.map((s) => ({ step: s.id, n: 1, pass: true, by: 'coder' })), queue: [] }));
fs.writeFileSync(loopFile + '.pool.jsonl', pool.map((e) => JSON.stringify(e)).join('\n'));
const b = P.board({ loopFile, queue: [], busySince: Date.now() - 260000, leadLog: [] });
console.log(JSON.stringify(b.facts));
console.log(b.text.split('\n').filter((l) => /Earlier rounds|^- "/.test(l)).map((l) => l.slice(0, 330)).join('\n'));
