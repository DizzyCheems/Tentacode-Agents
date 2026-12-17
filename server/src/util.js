'use strict';

const crypto = require('crypto');

/**
 * Decode an encoded Claude Code project directory name back into a real path.
 * Claude encodes `C:\Users\JUSTINE` as `C--Users-JUSTINE` (separators and the
 * drive colon collapse into dashes). This is lossy for paths that already
 * contain dashes, so it is a best-effort display helper only -- the transcripts
 * carry the authoritative `cwd` field, which callers should prefer.
 */
function decodeProjectDir(name) {
  let s = name;
  if (/^[a-zA-Z]--/.test(s)) {
    s = s[0] + ':' + s.slice(3);
  }
  return s.replace(/-/g, '\\');
}

/** SHA-1 of a string or Buffer, used as the content address for images. */
function sha1(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

/** Map an image media type to a file extension. */
function extForMediaType(mediaType) {
  switch (mediaType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/bmp':
      return 'bmp';
    default:
      return 'bin';
  }
}

function mediaTypeForExt(ext) {
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Read intrinsic dimensions straight from the file header. Avoids pulling in an
 * image library just to lay out a gallery grid. Returns null when unknown.
 */
function imageSize(buf) {
  if (!buf || buf.length < 16) return null;

  // PNG: IHDR width/height are big-endian uint32 at offsets 16 and 20.
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // GIF: little-endian uint16 at 6 and 8.
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }

  // WEBP: three container variants.
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fourcc = buf.toString('ascii', 12, 16);
    if (fourcc === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (fourcc === 'VP8 ') {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (fourcc === 'VP8L') {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  // JPEG: walk the marker segments looking for a Start-Of-Frame.
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off++;
        continue;
      }
      const marker = buf[off + 1];
      // SOF0..SOF15, excluding the non-frame markers DHT(c4), JPG(c8), DAC(cc).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
        off += 2;
        continue;
      }
      const len = buf.readUInt16BE(off + 2);
      if (len < 2) break;
      off += 2 + len;
    }
  }

  return null;
}

/** Human-readable byte size. */
function humanBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Truncate long text, flagging that it was cut. */
function clampText(text, max) {
  if (typeof text !== 'string') return { text: '', truncated: false };
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

/** Strip ANSI escape sequences so terminal output renders cleanly in the UI. */
function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return typeof s === 'string' ? s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '') : s;
}

/** First N chars of a string collapsed to a single line -- used for previews. */
function preview(text, n = 140) {
  if (!text) return '';
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > n ? `${oneLine.slice(0, n - 1)}…` : oneLine;
}

/**
 * Models served locally through Ollama. The transcripts record a model name but
 * no provider, so local models are recognised by their family name.
 */
const LOCAL_MODEL_PREFIXES = [
  'llama', 'codellama', 'mistral', 'mixtral', 'qwen', 'phi', 'gemma', 'vicuna',
  'orca', 'dolphin', 'starling', 'zephyr', 'neural-chat', 'solar', 'yi-',
  'command-r', 'falcon', 'wizard', 'nomic', 'smollm', 'tinyllama', 'granite',
];

/**
 * Map a model id to the provider that served it.
 *
 * `<synthetic>` is a placeholder Claude Code writes for messages that were never
 * actually generated (interruptions, errors); it says nothing about the provider
 * and must be ignored.
 */
function providerOfModel(model) {
  if (!model) return 'unknown';
  const m = String(model).toLowerCase();
  if (m.startsWith('<')) return 'synthetic';
  if (m.startsWith('claude-')) return 'claude';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) return 'openai';
  if (m.startsWith('gemini') || m.startsWith('gemma-2')) return 'google';
  if (LOCAL_MODEL_PREFIXES.some((p) => m.startsWith(p))) return 'ollama';
  return 'other';
}

/**
 * Derive a session's provider from the models it actually used.
 *
 * Returns a primary provider (the one behind most turns) plus the full set, so
 * a session that switched models mid-way can still be found under either.
 */
function providerForModels(modelCounts = {}) {
  const totals = {};
  for (const [model, count] of Object.entries(modelCounts)) {
    const provider = providerOfModel(model);
    if (provider === 'synthetic') continue;
    totals[provider] = (totals[provider] || 0) + count;
  }

  const providers = Object.keys(totals);
  if (providers.length === 0) return { provider: 'unknown', providers: [] };

  const primary = providers.sort((a, b) => totals[b] - totals[a] || a.localeCompare(b))[0];
  return { provider: primary, providers: providers.sort() };
}

module.exports = {
  decodeProjectDir,
  sha1,
  extForMediaType,
  mediaTypeForExt,
  imageSize,
  humanBytes,
  clampText,
  stripAnsi,
  preview,
  providerOfModel,
  providerForModels,
};
