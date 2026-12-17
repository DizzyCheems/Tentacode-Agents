'use strict';

/**
 * Stamps the engine that goes into an installer.
 *
 * The stamp is a timestamp, and it is how the installed app decides between
 * the engine it shipped with and an update delivered later: the newer one runs.
 * Run before every `electron-builder` (the `dist` and `pack` scripts do).
 */

const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'build', 'payload.json');
const app = require('../package.json');
const stamp = { version: new Date().toISOString(), app: app.version, notes: 'bundled with the installer' };
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(stamp, null, 2)}\n`);
console.log(`engine stamped ${stamp.version}`);
