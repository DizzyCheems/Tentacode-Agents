// Runs Tentacode's engine (a test copy: its own port, a scratch cache and data folder) under the CPU
// profiler for a while, then writes the profile.   node profserver.js <server/src/index.js> <seconds> <out.cpuprofile>
const fs = require('fs');
const inspector = require('node:inspector');
const session = new inspector.Session();
session.connect();
const SECS = Number(process.argv[3] || 60);
session.post('Profiler.enable', () => {
  session.post('Profiler.setSamplingInterval', { interval: 1000 }, () => {
    session.post('Profiler.start', () => {
      require(process.argv[2]);
      setTimeout(() => {
        session.post('Profiler.stop', (err, res) => {
          if (!err) fs.writeFileSync(process.argv[4], JSON.stringify(res.profile));
          console.log(err ? `profile failed: ${err.message}` : `profile written: ${process.argv[4]}`);
          process.exit(0);
        });
      }, SECS * 1000);
    });
  });
});
