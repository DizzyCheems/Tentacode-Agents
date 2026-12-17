// Opens the two progress desks of a conversation and keeps them open for a while, so their size can be measured.
//   node deskmem.js <server/src> <seconds>
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.TENTACODE_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'deskmem-'));
const P = require(path.join(path.resolve(process.argv[2]), 'progress.js'));
const run = { loopFile: path.join(process.env.TENTACODE_CACHE_DIR, 'loop.json'), meta: null, queue: [], emit() {}, unqueue() {} };
P.warm(run);
setTimeout(() => {
  P.stop(run);
  setTimeout(() => process.exit(0), 500);
}, Number(process.argv[3] || 30) * 1000);
