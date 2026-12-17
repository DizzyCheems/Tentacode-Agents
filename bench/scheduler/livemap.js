// The installed engine's own Scheduler, started the way a crew conversation starts it, asked for the map
// (no Claude, no model): how long from start to the map in hand.   node livemap.js <loop-mcp.js> <project> <data dir>
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const work = path.join(__dirname, 'livemap-work');
fs.mkdirSync(work, { recursive: true });
const t0 = Date.now();
const child = spawn(process.execPath, [process.argv[2]], {
  env: { ...process.env, TENTACODE_DATA_DIR: process.argv[4], TENTACODE_LOOP_FILE: path.join(work, 'loop.json'), TENTACODE_RUN_CWD: process.argv[3], TENTACODE_POOL_CHAIN: process.env.CHAIN || 'agy', TENTACODE_POOL_SIZE: '5' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let buf = ''; let asked = 0;
const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      console.log(`initialised at ${Date.now() - t0} ms`);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    } else if (msg.id === 2) {
      console.log('tools:', msg.result.tools.map((t) => t.name).join(', '));
      setTimeout(() => (asked = Date.now(), send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'map', arguments: {} } })), Number(process.env.WAIT || 0));
      
    } else if (msg.id === 3) {
      const text = msg.result.content[0].text; console.log('asked at', asked - t0, 'ms; answered', Date.now() - asked, 'ms later');
      console.log(`map in hand ${Date.now() - t0} ms after start: ${text.length} chars, error ${Boolean(msg.result.isError)}`);
      console.log(text.split('\n').slice(0, 3).join('\n').slice(0, 500));
      child.kill();
      process.exit(0);
    }
  }
});
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } });
setTimeout(() => {
  console.log('no answer in 60 s');
  child.kill();
  process.exit(1);
}, 60000);
