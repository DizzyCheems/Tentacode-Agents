'use strict';

/**
 * Headless scan. Useful for building the index before first launch, or for
 * verifying the scanner without starting the server.
 *
 *   npm run scan            incremental
 *   npm run scan -- --force re-read every transcript
 */

const { Store } = require('./store');
const { runScan, ensureDirs } = require('./indexer');

async function main() {
  const force = process.argv.includes('--force');

  ensureDirs();
  const store = new Store();
  store.load();

  let lastLine = '';
  const onProgress = (state) => {
    const pct = state.filesTotal ? Math.round((state.filesDone / state.filesTotal) * 100) : 0;
    const line =
      `\r  ${pct}%  ${state.filesDone}/${state.filesTotal} files  ` +
      `${state.imagesWritten} new images  `;
    if (line !== lastLine) {
      process.stdout.write(line);
      lastLine = line;
    }
  };

  console.log(`\n  scanning ${require('./config').PROJECTS_DIR}${force ? ' (force)' : ''}\n`);

  const result = await runScan(store, { force, onProgress });

  process.stdout.write('\r' + ' '.repeat(lastLine.length) + '\r');
  console.log('  scan complete');
  console.log(`    duration          ${(result.durationMs / 1000).toFixed(1)}s`);
  console.log(`    transcript files  ${result.filesTotal}`);
  console.log(`    files rescanned   ${result.filesScanned}`);
  console.log(`    sessions          ${result.sessions}`);
  console.log(`    subagents         ${result.subagents}`);
  console.log(`    projects          ${result.projects}`);
  console.log(`    unique images     ${result.uniqueImages}`);
  console.log(`    image occurrences ${result.imageOccurrences}`);
  console.log(`    image bytes       ${result.imageBytesHuman}`);
  console.log(`    index written to  ${require('./config').INDEX_FILE}`);
  console.log('');
}

main().catch((err) => {
  console.error('scan failed:', err);
  process.exit(1);
});
