/**
 * Small display helpers for a message part.
 *
 * These live outside the components because more than one view needs them: the
 * timeline renders parts read off disk, and the permission prompt renders the
 * live `tool_use` block the agent is blocked on. Both want the same one-line
 * summary of a tool's arguments.
 */

/**
 * A short, useful preview of a tool's arguments for a collapsed summary.
 * Deliberately key-first: the usual suspects are checked in the order a human
 * would look for them.
 */
export function hintFor(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of [
    'file_path',
    'path',
    'command',
    'pattern',
    'url',
    'description',
    'query',
    'prompt',
  ]) {
    if (typeof input[key] === 'string') return input[key].slice(0, 110);
  }
  return '';
}

/** The first non-blank line of a block of text, trimmed for a summary. */
export function firstLine(text) {
  if (!text) return '';
  const line = text.split('\n').find((l) => l.trim()) || '';
  return line.slice(0, 110);
}

/** Pretty-print a tool input, tolerating anything that is not JSON. */
export function stringify(value) {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
