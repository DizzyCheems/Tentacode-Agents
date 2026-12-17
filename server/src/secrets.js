'use strict';

/**
 * API keys the owner pasted in (the Keys page), kept in <data folder>/secrets.json on this
 * computer only. A key is never sent back to the page, never logged, and leaves this machine only
 * in the Authorization header of a request to the service it belongs to.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const FILE = path.join(DATA_DIR, 'secrets.json');

function readAll() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeAll(all) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  // Owner-only where the system has such a thing (it is ignored on Windows, where the profile
  // folder's own permissions apply).
  fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

/** The key itself: for the request that needs it, nothing else. */
const getSecret = (name) => readAll()[name]?.key || null;

function setSecret(name, key) {
  const clean = String(key || '').trim();
  if (!clean) throw new Error('the key is empty');
  if (/\s/.test(clean)) throw new Error('a key has no spaces or line breaks in it: paste only the key');
  const all = readAll();
  all[name] = { key: clean, savedAt: new Date().toISOString() };
  writeAll(all);
}

function removeSecret(name) {
  const all = readAll();
  delete all[name];
  writeAll(all);
}

/** What the page may see: that a key is there, its last four characters, and when it was saved. */
function describeSecret(name) {
  const s = readAll()[name];
  return s?.key ? { set: true, tail: s.key.slice(-4), savedAt: s.savedAt || null } : { set: false };
}

module.exports = { getSecret, setSecret, removeSecret, describeSecret, SECRETS_FILE: FILE };
