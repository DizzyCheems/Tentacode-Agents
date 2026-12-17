'use strict';

const os = require('os');
const path = require('path');

/** Product name, used in the startup banner and the health payload. */
const APP_NAME = 'Tentacode';

// Root of the Claude Code data directory. Overridable for testing / other machines.
const CLAUDE_DIR = process.env.CLAUDE_DIR || path.join(os.homedir(), '.claude');

const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const IMAGE_CACHE_DIR = path.join(CLAUDE_DIR, 'image-cache');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
// Where the index and extracted images live. The desktop app points this at
// its per-user data folder: an installed program cannot write beside itself.
const CACHE_DIR = process.env.TENTACODE_CACHE_DIR || path.join(ROOT_DIR, '.cache');
// What the user authors and expects to keep: agent definitions and mission
// history. Under the home folder, not the cache, so a rescan never touches it
// and the browser version and the installed desktop app share one set.
const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
// The technical documentation, served at /docs beside the app.
const DOCS_DIR = process.env.TENTACODE_DOCS_DIR || path.join(ROOT_DIR, 'docs');
// The built web UI this server serves. Overridable for the packaged desktop app.
const WEB_DIST = process.env.TENTACODE_WEB_DIST || path.join(ROOT_DIR, 'web', 'dist');
const IMAGES_DIR = path.join(CACHE_DIR, 'images');
const INDEX_FILE = path.join(CACHE_DIR, 'index.json');

const PORT = Number(process.env.PORT || 4517);
const HOST = process.env.HOST || '127.0.0.1';

// Messages longer than this are stored truncated in the timeline payload.
const MAX_TEXT_CHARS = 20000;

// How many built session timelines to keep in memory.
const TIMELINE_CACHE_SIZE = 12;

// Debounce for filesystem watcher bursts (ms).
const WATCH_DEBOUNCE_MS = 400;

// Ring buffer size for the polling event log.
const EVENT_LOG_SIZE = 500;

// ---------------------------------------------------------------- agent runs --

// The CLI binary driving agent runs. Defaults to whatever is on PATH; set
// CLAUDE_BIN when the CLI lives somewhere PATH does not cover.
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

// How many agent runs may be alive at once. Each is a real process holding a
// real context window, so this is a deliberate ceiling rather than a nicety.
// A team run keeps its whole crew loaded and standing by (five or six agents), beside the owner's
// own conversations.
const RUN_MAX_CONCURRENT = Number(process.env.RUN_MAX_CONCURRENT || 12);

// Per-run replay buffer, so a client that switches to a run mid-turn sees the
// recent past. Deliberately small: streaming events must never reach the
// polling ring buffer above, and the durable record is the transcript.
const RUN_BUFFER_SIZE = 500;

// How long a run may sit without doing anything before it is reaped (ms).
// Long, because "waiting on a permission decision" is a legitimate idle state.
const RUN_IDLE_TIMEOUT_MS = Number(process.env.RUN_IDLE_TIMEOUT_MS || 45 * 60 * 1000);

// Grace period between closing a run's stdin and killing it (ms).
const RUN_STOP_GRACE_MS = 3000;

// The CLI caps piped stdin at 10MB, so refuse oversized prompts here where the
// error can be explained rather than mid-write.
const RUN_MAX_STDIN_BYTES = 10 * 1024 * 1024;

module.exports = {
  APP_NAME,
  CLAUDE_DIR,
  PROJECTS_DIR,
  IMAGE_CACHE_DIR,
  ROOT_DIR,
  CACHE_DIR,
  DATA_DIR,
  DOCS_DIR,
  WEB_DIST,
  IMAGES_DIR,
  INDEX_FILE,
  PORT,
  HOST,
  MAX_TEXT_CHARS,
  TIMELINE_CACHE_SIZE,
  WATCH_DEBOUNCE_MS,
  EVENT_LOG_SIZE,
  CLAUDE_BIN,
  RUN_MAX_CONCURRENT,
  RUN_BUFFER_SIZE,
  RUN_IDLE_TIMEOUT_MS,
  RUN_STOP_GRACE_MS,
  RUN_MAX_STDIN_BYTES,
};
