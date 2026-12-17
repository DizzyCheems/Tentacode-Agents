'use strict';

/**
 * The engine's side of updating without reinstalling.
 *
 * The desktop app is two parts. The *shell* is the installed program: Electron,
 * the window, about 370 MB, and it almost never changes. The *engine* is what
 * the shell runs inside it -- this server, the web interface, the documentation
 * and the agents -- about 12 MB, and it is what every new feature changes.
 *
 * An update is a new copy of the engine, delivered as a folder into the shell's
 * `updates/incoming`. The shell moves it into place and restarts the engine;
 * the installed program is not touched (see desktop/main.js).
 *
 * This module only reports and asks. It tells the interface which engine is
 * running and whether a newer one is waiting, and passes "apply it now" to the
 * shell. It never moves files itself: the engine cannot replace the code it is
 * running from.
 */

const fs = require('fs');
const path = require('path');

/** Set by the shell. Absent when the server runs on its own (`npm start`). */
const UPDATES_DIR = process.env.TENTACODE_UPDATES_DIR || null;
const VERSION = process.env.TENTACODE_PAYLOAD_VERSION || null;

/** A delivered update that has not been applied yet, or null. */
function pending() {
  if (!UPDATES_DIR) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(UPDATES_DIR, 'incoming', 'payload.json'), 'utf8'));
    if (!meta.version || (VERSION && String(meta.version) <= VERSION)) return null;
    return { version: String(meta.version), notes: String(meta.notes || '').slice(0, 500) };
  } catch {
    return null;
  }
}

function status() {
  return { version: VERSION, managed: Boolean(UPDATES_DIR && process.send), update: pending() };
}

/** Ask the shell to restart the engine on the waiting update. */
function apply() {
  if (!process.send || !UPDATES_DIR) throw new Error('this server was not started by the desktop app, so there is nothing to restart it');
  if (!pending()) throw new Error('no update is waiting');
  process.send({ type: 'apply-update' });
  return { applying: true };
}

module.exports = { status, apply, pending };
