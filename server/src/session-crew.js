'use strict';

/**
 * Crew mode for conversations Tentacode did not start (a session open in VS Code, the CLI, or a
 * recorded one): one user-level hook, switched on per conversation.
 *
 *   install()        copies crew-hook.js to ~/.tentacode and adds it to ~/.claude/settings.json
 *                    (once; the file is backed up first; other settings are left as they are)
 *   set(id, on)      switches crew mode on or off for one session
 *   isOn(id)         whether it is on
 *   uninstall()      removes the hook entries again
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');

const HOME = os.homedir();
const SETTINGS = path.join(process.env.CLAUDE_DIR || path.join(HOME, '.claude'), 'settings.json');
const HOOK_DST = path.join(config.DATA_DIR, 'crew-hook.js');
const FLAGS = path.join(config.DATA_DIR, 'crew-sessions');
const MARK = 'tentacode-crew-hook';
const command = () => `node "${HOOK_DST.split(path.sep).join('/')}" --${MARK}`;
const isOurs = (entry) => (entry?.hooks || []).some((h) => String(h.command || '').includes(MARK));

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    // A settings file we cannot read is never overwritten.
    throw new Error(`could not read ${SETTINGS}: ${err.message}`);
  }
}

function writeSettings(data) {
  const tmp = `${SETTINGS}.tentacode-tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, SETTINGS);
}

function installed() {
  const s = readSettings();
  return ['PreToolUse', 'UserPromptSubmit'].every((ev) => (s.hooks?.[ev] || []).some(isOurs)) && fs.existsSync(HOOK_DST);
}

function install() {
  fs.mkdirSync(path.dirname(HOOK_DST), { recursive: true });
  fs.mkdirSync(FLAGS, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'crew-hook.js'), HOOK_DST);
  const s = readSettings();
  if (['PreToolUse', 'UserPromptSubmit'].every((ev) => (s.hooks?.[ev] || []).some(isOurs))) return { changed: false };
  if (fs.existsSync(SETTINGS)) {
    const stamp = new Date().toISOString().slice(0, 10);
    const backup = `${SETTINGS}.bak-${stamp}-before-crew-hook`;
    if (!fs.existsSync(backup)) fs.copyFileSync(SETTINGS, backup);
  }
  s.hooks = s.hooks || {};
  const entry = (extra) => ({ ...extra, hooks: [{ type: 'command', command: command(), timeout: 10 }] });
  if (!(s.hooks.PreToolUse || []).some(isOurs)) {
    s.hooks.PreToolUse = [...(s.hooks.PreToolUse || []), entry({ matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Grep|Glob|Agent|Task' })];
  }
  if (!(s.hooks.UserPromptSubmit || []).some(isOurs)) {
    s.hooks.UserPromptSubmit = [...(s.hooks.UserPromptSubmit || []), entry({})];
  }
  writeSettings(s);
  return { changed: true };
}

function uninstall() {
  const s = readSettings();
  if (!s.hooks) return { changed: false };
  let changed = false;
  for (const ev of ['PreToolUse', 'UserPromptSubmit']) {
    const before = (s.hooks[ev] || []).length;
    s.hooks[ev] = (s.hooks[ev] || []).filter((e) => !isOurs(e));
    if (s.hooks[ev].length !== before) changed = true;
    if (!s.hooks[ev].length) delete s.hooks[ev];
  }
  if (!Object.keys(s.hooks).length) delete s.hooks;
  if (changed) writeSettings(s);
  return { changed };
}

const valid = (id) => /^[0-9a-f-]{36}$/i.test(String(id || ''));

function allOn() {
  return fs.existsSync(path.join(FLAGS, '_all'));
}

function isOn(id) {
  if (!valid(id)) return false;
  if (fs.existsSync(path.join(FLAGS, id))) return true;
  return allOn() && !fs.existsSync(path.join(FLAGS, `${id}.off`));
}

/** Crew mode for every Claude Code conversation on this computer (each can still be switched off). */
function setAll(on) {
  if (on) {
    install();
    fs.mkdirSync(FLAGS, { recursive: true });
    fs.writeFileSync(path.join(FLAGS, '_all'), `${JSON.stringify({ on: true, since: new Date().toISOString() })}\n`);
  } else {
    fs.rmSync(path.join(FLAGS, '_all'), { force: true });
  }
  return { all: allOn(), installed: installed() };
}

function set(id, on) {
  if (!valid(id)) throw new Error('not a conversation id');
  if (on) {
    install();
    fs.mkdirSync(FLAGS, { recursive: true });
    fs.writeFileSync(path.join(FLAGS, id), `${JSON.stringify({ on: true, since: new Date().toISOString() })}\n`);
    fs.rmSync(path.join(FLAGS, `${id}.off`), { force: true });
  } else {
    fs.rmSync(path.join(FLAGS, id), { force: true });
    // With crew mode on for every conversation, this one is switched off by name.
    if (allOn()) fs.writeFileSync(path.join(FLAGS, `${id}.off`), '');
  }
  return { on: isOn(id), all: allOn(), installed: installed() };
}

module.exports = { install, uninstall, installed, isOn, set, allOn, setAll, SETTINGS };
