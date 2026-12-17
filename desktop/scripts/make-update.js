'use strict';

/**
 * Makes an update for an installed Tentacode, without building an installer.
 *
 *   node scripts/make-update.js                      deliver to the app installed on this computer
 *   node scripts/make-update.js --out <folder>       write it to a folder, to carry to another computer
 *   node scripts/make-update.js --notes "what changed"
 *   node scripts/make-update.js --no-build           use web/dist as it is
 *
 * An update is the engine only: the server's code, the built interface and the
 * documentation, a few megabytes. The installed program is not touched. The
 * app picks the update up the next time it starts, or at once when "Apply the
 * update" is pressed in it; if the update does not start, the app goes back to
 * the engine it had (see desktop/main.js).
 *
 * To update another computer, copy the --out folder to
 *   %APPDATA%\Tentacode\updates\incoming
 * on it.
 *
 * What an update cannot carry is a change to the shell itself (desktop/main.js,
 * Electron) or a new library for the server. Those need a new installer; this
 * script says so when it sees one.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

const repo = path.join(__dirname, '..', '..');
const userData = process.env.TENTACODE_USER_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Tentacode');
const target = value('--out') ? path.resolve(value('--out')) : path.join(userData, 'updates', 'incoming');

if (!flag('--no-build')) {
  console.log('building the interface…');
  const built = spawnSync('npm', ['run', 'build', '--prefix', path.join(repo, 'web')], { stdio: 'inherit', shell: true });
  if (built.status !== 0) {
    console.error('the interface did not build; no update was made');
    process.exit(1);
  }
}
if (!fs.existsSync(path.join(repo, 'web', 'dist', 'index.html'))) {
  console.error('web/dist is missing: build the interface first');
  process.exit(1);
}

// A library the installed program does not have cannot arrive in an update.
const installed = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tentacode', 'resources', 'server', 'package.json');
if (!value('--out') && fs.existsSync(installed)) {
  const have = Object.keys(JSON.parse(fs.readFileSync(installed, 'utf8')).dependencies || {});
  const need = Object.keys(require(path.join(repo, 'server', 'package.json')).dependencies || {});
  const missing = need.filter((d) => !have.includes(d));
  if (missing.length) {
    console.error(`the server now needs ${missing.join(', ')}, which the installed program does not have.\nThis change needs a new installer: npm run desktop:dist`);
    process.exit(1);
  }
}

// Assemble beside the target and move it in whole, so the app never sees half an update.
const staging = `${target}.staging-${process.pid}`;
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(path.join(staging, 'server'), { recursive: true });
fs.cpSync(path.join(repo, 'server', 'src'), path.join(staging, 'server', 'src'), { recursive: true });
fs.copyFileSync(path.join(repo, 'server', 'package.json'), path.join(staging, 'server', 'package.json'));
fs.cpSync(path.join(repo, 'web', 'dist'), path.join(staging, 'web', 'dist'), { recursive: true });
fs.mkdirSync(path.join(staging, 'docs'), { recursive: true });
for (const file of fs.readdirSync(path.join(repo, 'docs'))) {
  if (file.endsWith('.html')) fs.copyFileSync(path.join(repo, 'docs', file), path.join(staging, 'docs', file));
}

const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
const size = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0);
const meta = { version: new Date().toISOString(), notes: value('--notes') || '', files: count(staging), app: require('../package.json').version };
fs.writeFileSync(path.join(staging, 'payload.json'), `${JSON.stringify(meta, null, 2)}\n`);

fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.renameSync(staging, target);

console.log(`\nupdate ${meta.version}: ${meta.files} files, ${(size(target) / 1048576).toFixed(1)} MB`);
console.log(`written to ${target}`);
console.log(
  value('--out')
    ? 'Copy that folder to %APPDATA%\\Tentacode\\updates\\incoming on the other computer.'
    : 'The installed app applies it the next time it starts, or now if you press "Apply the update" in it.',
);
