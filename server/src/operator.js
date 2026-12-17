'use strict';

/**
 * Keeps a team's browser operator (ZeroTouch) session open for the agents that
 * use it, so they never have to start it themselves.
 *
 * A team declares it in tentacode.json:
 *
 *   "operator": {
 *     "root": "C:/.../ZeroTouch",                     // where `python -m workm8` runs
 *     "start": ["--browser", "chrome", "--profile", "main", "--start-url", "${PAGE_URL}", "--allow", "facebook.com"],
 *     "roles": ["publisher", "post_checker", "post_editor"]
 *   }
 *
 * Before one of those roles starts, ensure() asks the session to look. If none
 * answers it clears a lock left by a session that died, starts one in its own
 * visible window (detached: it outlives this server, as a person's browser
 * would), and waits until it answers. Learned the hard way: an agent starting
 * the operator from its own background shell timed out twice in a row, while
 * the same command from a separate process worked first time.
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const LOOK_TIMEOUT_MS = 60000;
const START_WAIT_MS = 150000;

function run(cmd, args, cwd, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}` });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

class OperatorKeeper {
  constructor() {
    /** One start at a time per operator root, shared by every run that needs it. */
    this.pending = new Map();
  }

  /** The command that reaches the operator: `python -m workm8 operate` unless the team says otherwise. */
  static command(conf) {
    const c = Array.isArray(conf.command) && conf.command.length ? conf.command : ['python', '-m', 'workm8', 'operate'];
    return { cmd: c[0], args: c.slice(1) };
  }

  async look(conf) {
    const { cmd, args } = OperatorKeeper.command(conf);
    const r = await run(cmd, [...args, 'look'], conf.root, LOOK_TIMEOUT_MS);
    return { ok: /^STATUS\s+ok/m.test(r.out), out: r.out };
  }

  /**
   * @param {object} conf the team's operator block, ${VALUES} already filled in
   * @param {(text: string) => void} [note] progress for the run log
   * @returns {Promise<{ok: boolean, started: boolean, detail: string}>}
   */
  ensure(conf, note = () => {}) {
    const key = path.resolve(conf.root || '.');
    if (!this.pending.has(key)) {
      const job = this._ensure(conf, note).finally(() => this.pending.delete(key));
      this.pending.set(key, job);
    }
    return this.pending.get(key);
  }

  async _ensure(conf, note) {
    if (!conf.root || !fs.existsSync(conf.root)) return { ok: false, started: false, detail: `the operator folder ${conf.root} does not exist` };
    const first = await this.look(conf);
    if (first.ok) return { ok: true, started: false, detail: 'already open' };

    // A lock from a session whose process is gone would make `start` refuse.
    const stateFile = path.join(conf.root, 'workspace', 'operate', 'state.json');
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (state.pid && !alive(state.pid)) fs.rmSync(stateFile, { force: true });
      else if (state.pid) {
        // Alive but not answering: give it one more chance before calling it stuck.
        await sleep(3000);
        if ((await this.look(conf)).ok) return { ok: true, started: false, detail: 'already open' };
        return { ok: false, started: false, detail: `an operator session (process ${state.pid}) is open but not answering` };
      }
    } catch {
      /* no lock */
    }

    note('Opening the browser for ZeroTouch…');
    const { cmd, args } = OperatorKeeper.command(conf);
    const child = spawn(cmd, [...args, 'start', ...(conf.start || [])], { cwd: conf.root, detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    const until = Date.now() + START_WAIT_MS;
    while (Date.now() < until) {
      await sleep(2500);
      if ((await this.look(conf)).ok) return { ok: true, started: true, detail: 'started' };
    }
    return { ok: false, started: true, detail: `the operator did not answer within ${START_WAIT_MS / 1000} s of starting` };
  }
}

/** The team's operator block with ${CONFIG} values filled in from tentacode.json "config". */
function operatorConf(deploy) {
  const conf = deploy && deploy.operator;
  if (!conf || !conf.root) return null;
  const values = (deploy.config || {});
  const fill = (s) => String(s).replace(/\$\{([A-Z0-9_]+)\}/g, (m, k) => (values[k] != null ? String(values[k]) : m));
  return { ...conf, root: fill(conf.root), start: (conf.start || []).map(fill), roles: conf.roles || [] };
}

module.exports = { OperatorKeeper, operatorConf };
