// How long the lead's map takes, and what it looks like.   node maptest.js <server/src> <project> <chain> [data dir] [focus]
const os = require('os');
const path = require('path');
process.env.TENTACODE_DATA_DIR = process.argv[5] && process.argv[5] !== '-' ? process.argv[5] : path.join(os.homedir(), '.tentacode');
const M = require(path.join(process.argv[2], 'code-map.js'));
(async () => {
  const chain = process.argv[4].split(',').filter(Boolean);
  console.log('chain', chain, '| readers:', M.readers(chain).map((r) => r.name).join(', ') || 'none');
  for (const round of ['first', 'again']) {
    const t = Date.now();
    const calls = [];
    const map = await M.buildMap({ root: process.argv[3], chain, parallel: 5, log: (e) => calls.push(e) });
    const text = M.renderMap(map, { focus: process.argv[6] || '' });
    console.log(`${round}: ${Date.now() - t} ms | ${JSON.stringify(map.stats)} | map ${text.length} chars | model calls: ${calls.filter((c) => c.t === 'call').map((c) => `${c.files} files ${c.ms}ms in ${c.in} out ${c.out}`).join('; ') || 'none'}${calls.some((c) => c.t === 'down') ? ` | down: ${calls.filter((c) => c.t === 'down').map((c) => c.why).join(' | ')}` : ''}`);
    if (round === 'again' || process.argv[6]) console.log(text.split('\n').slice(0, Number(process.env.SHOW || 40)).join('\n'));
    if (process.argv[6]) break;
  }
  process.exit(0);
})();
