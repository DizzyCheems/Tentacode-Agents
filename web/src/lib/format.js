/** Small display formatters shared across components. */

export function humanBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Compact relative time, e.g. "3h ago". */
export function relativeTime(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diff = Date.now() - then;
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;

  if (diff < min) return 'just now';
  if (diff < hour) return `${Math.floor(diff / min)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function absoluteTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

export function clockTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Last path segment of a Windows or POSIX path. */
export function basename(p) {
  if (!p) return '';
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

/** Shorten a long path for display, keeping the tail. */
export function shortenPath(p, max = 44) {
  if (!p || p.length <= max) return p || '';
  return `…${p.slice(p.length - max + 1)}`;
}

/** Friendly label for a model id like "claude-sonnet-5". */
export function modelLabel(model) {
  if (!model) return '';
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

export function dimensions(width, height) {
  return width && height ? `${width}×${height}` : '';
}

/**
 * Best available label for a session: the user-set title, else the generated
 * one, else the opening prompt, else a placeholder.
 */
export function sessionTitle(session) {
  if (!session) return 'Untitled session';
  return session.title || session.firstPrompt || 'Untitled session';
}

/**
 * Providers, in the order they should appear in filters.
 *
 * The UI is monochrome, so providers are told apart by their glyph and by how
 * that glyph is drawn -- filled, hollow, ringed -- rather than by colour. The
 * shapes echo the circuit vias in the logo: a filled via for the provider that
 * served the turn, an open one for everything else.
 */
export const PROVIDERS = {
  claude: { label: 'Claude', glyph: '◆', order: 0, note: 'Anthropic models' },
  deepseek: { label: 'DeepSeek', glyph: '◇', order: 1, note: 'DeepSeek models' },
  ollama: { label: 'Ollama', glyph: '◈', order: 2, note: 'Locally served models' },
  openai: { label: 'OpenAI', glyph: '△', order: 3, note: 'GPT / o-series' },
  google: { label: 'Google', glyph: '▽', order: 4, note: 'Gemini models' },
  other: { label: 'Other', glyph: '·', order: 5, note: 'Unrecognised model family' },
  unknown: { label: 'Unknown', glyph: '○', order: 6, note: 'No model recorded in the transcript' },
};

/** The providers the user explicitly asked to be able to filter on, first. */
export const PRIMARY_PROVIDERS = ['claude', 'deepseek', 'ollama'];

export function providerMeta(provider) {
  return PROVIDERS[provider] || { label: provider || 'Unknown', glyph: '·', order: 99, note: '' };
}

export function providerLabel(provider) {
  return providerMeta(provider).label;
}

/** Providers a session belongs to -- every one it used, not just the primary. */
export function sessionProviders(session) {
  if (!session) return ['unknown'];
  return session.providers?.length ? session.providers : [session.provider || 'unknown'];
}
