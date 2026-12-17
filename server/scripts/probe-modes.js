/**
 * What the CLI actually does with `--permission-mode` and `--resume --fork-session`.
 *
 *   npm run probe:modes
 *
 * NOT FREE, and NOT part of `npm run verify`: every mode below starts a real
 * `claude` process and sends it a real prompt, so running this costs ten turns
 * against whatever model the CLI is configured with. It is a probe, not a test --
 * it asserts nothing, it prints what happened, because the point is to read the
 * CLI's own answers when a build changes.
 *
 * The ground truth is the `system/init` event: it reports the `permission_mode`
 * and `session_id` the CLI settled on *after* normalising whatever was asked
 * for, which is the only way to tell an accepted mode from an accepted alias.
 *
 * Two things this settled, both of which the code depends on:
 *
 *   1. `manual` is an alias, not a mode. The canonical list is `default`,
 *      `acceptEdits`, `plan`, `dontAsk`, `auto`, `bypassPermissions` -- so
 *      offering both `manual` and `default` in a UI would be two names for one
 *      thing, and `init` always answers with `default`.
 *
 *   2. `--resume <id> --fork-session` inherits the conversation's history under a
 *      NEW session id, which is what makes "continue this conversation" safe:
 *      the transcript being continued is never written to.
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const CLAUDE = process.env.CLAUDE_BIN || 'claude';
/** Somewhere harmless and real; the CLI needs a working directory. */
const CWD = path.join(__dirname, '..', '..');

/** Run one turn and collect every stdout line until `result`, or the deadline. */
function runTurn({ sessionId, permissionMode, prompt, resume, fork, timeoutMs = 90000 }) {
  return new Promise((resolve) => {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      // Matches how the server spawns a run, so a mode that would block on a
      // host approval blocks here too rather than silently behaving differently.
      '--permission-prompts',
      'host',
    ];
    if (resume) {
      args.push('--resume', resume);
      if (fork) args.push('--fork-session');
    } else {
      args.push('--session-id', sessionId);
    }
    if (permissionMode) args.push('--permission-mode', permissionMode);

    const child = spawn(CLAUDE, args, { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    const events = [];
    let stderr = '';
    let settled = false;

    const done = (note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve({ events, stderr, note });
    };

    const timer = setTimeout(() => done('TIMEOUT'), timeoutMs);

    child.on('error', (err) => {
      stderr += `spawn error: ${err.message}\n`;
      done('SPAWN_ERROR');
    });

    // stdout is newline-delimited JSON; a trailing partial line is normal.
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          events.push(event);
          if (event.type === 'result') done('result');
        } catch {
          stderr += `non-json: ${line.slice(0, 200)}\n`;
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.stdin.write(
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: prompt }] },
      }) + '\n',
    );
  });
}

const initOf = (events) => events.find((e) => e.type === 'system' && e.subtype === 'init');
const resultOf = (events) => events.find((e) => e.type === 'result');

/** One line of stderr, which is where an argument the CLI rejects will appear. */
const firstStderr = (r) =>
  r.stderr
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, 2)
    .join(' | ');

async function main() {
  console.log('');
  console.log('  permission modes — what the CLI normalises each to');
  console.log('');

  // The CLI's own `--help` advertises `manual`; the wire name for the same mode
  // is `default`. Asking for both is how you see that they are one mode.
  const MODES = ['default', 'manual', 'plan', 'acceptEdits', 'auto', 'dontAsk'];
  for (const mode of MODES) {
    const r = await runTurn({
      sessionId: crypto.randomUUID(),
      permissionMode: mode,
      prompt: 'Reply with exactly the word: ok',
    });
    const init = initOf(r.events);
    const result = resultOf(r.events);
    const resolved = init?.permission_mode ?? null;
    const renamed = resolved && resolved !== mode ? `  (asked for "${mode}")` : '';
    console.log(
      `    ${mode.padEnd(12)} -> ${JSON.stringify(resolved)}${renamed}` +
        `  turns=${result?.num_turns ?? '-'} error=${result?.is_error ?? '-'} (${r.note})`,
    );
    if (!init && firstStderr(r)) console.log(`        stderr: ${firstStderr(r)}`);
  }

  console.log('');
  console.log('  resume + fork — does continuing a conversation keep its context?');
  console.log('');

  const original = crypto.randomUUID();
  const first = await runTurn({
    sessionId: original,
    prompt: 'Remember the number 47. Reply with exactly: stored',
  });
  const firstInit = initOf(first.events);
  console.log(`    turn 1   asked for ${original}`);
  console.log(`             init reported ${firstInit?.session_id ?? '(none)'}  (${first.note})`);

  const forked = await runTurn({
    resume: original,
    fork: true,
    prompt: 'What number did I ask you to remember? Reply with just the number.',
  });
  const forkInit = initOf(forked.events);
  const forkResult = resultOf(forked.events);
  const newId = forkInit?.session_id ?? null;

  console.log(`    fork     init reported ${newId ?? '(none)'}  (${forked.note})`);
  console.log(
    `             new session id: ${newId ? (newId !== original ? 'yes' : 'NO — reused the original') : '(unknown)'}`,
  );
  // The load-bearing assertion: a fork that keeps the context proves the resume
  // worked, and a new id proves the transcript it came from is untouched.
  console.log(`             remembered 47: ${/47/.test(String(forkResult?.result ?? '')) ? 'yes' : 'NO'}`);
  console.log(`             reply: ${JSON.stringify(String(forkResult?.result ?? '').slice(0, 100))}`);
  if (firstStderr(forked)) console.log(`             stderr: ${firstStderr(forked)}`);
  console.log('');
}

main().catch((err) => {
  console.error('probe failed:', err.message);
  process.exit(1);
});
