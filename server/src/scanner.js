'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const config = require('./config');
const util = require('./util');

/**
 * The scanner turns Claude Code's append-only JSONL transcripts into two things:
 *
 *   1. A compact *summary* per session (title, counts, timestamps) -- cheap to
 *      hold for every session at once, and enough to render the sidebar.
 *   2. A list of *image references* per session, with the decoded bytes written
 *      once into a content-addressed cache.
 *
 * Message bodies are deliberately NOT retained here. There are ~390k of them and
 * one transcript is 743MB, so the full timeline is rebuilt on demand by
 * `buildTimeline()` when a session is actually opened.
 *
 * Every read goes through a stream + readline. `fs.readFileSync` is not usable
 * on this dataset: the largest transcript exceeds Node's max string length.
 */

// Record types that carry no user-facing conversation content.
const IGNORED_RECORD_TYPES = new Set([
  'progress',
  'file-history-snapshot',
  'file-history-delta',
  'queue-operation',
  'atis-latch',
  'mode',
  'permission-mode',
  'cost-state',
  'frame-link',
  'bridge-session',
  'artifact-comment-monitor',
  'artifact-autoreact-ledger',
  'last-prompt',
  'ai-title',
  'custom-title',
  'system',
  'attachment',
]);

/**
 * Walk `<claude>/projects` and enumerate every transcript.
 * Layout:
 *   projects/<project>/<sessionId>.jsonl
 *   projects/<project>/<sessionId>/subagents/agent-<agentId>.jsonl
 */
function discoverFiles() {
  const out = [];
  if (!fs.existsSync(config.PROJECTS_DIR)) return out;

  for (const project of fs.readdirSync(config.PROJECTS_DIR, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectPath = path.join(config.PROJECTS_DIR, project.name);

    for (const entry of fs.readdirSync(projectPath, { withFileTypes: true })) {
      const full = path.join(projectPath, entry.name);

      // Top-level session transcript.
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push({
          file: full,
          project: project.name,
          sessionId: entry.name.replace(/\.jsonl$/, ''),
          agentId: null,
          kind: 'session',
        });
        continue;
      }

      // Subagent transcripts live under <sessionId>/subagents/.
      if (entry.isDirectory()) {
        const subDir = path.join(full, 'subagents');
        if (!fs.existsSync(subDir)) continue;
        for (const sub of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (!sub.isFile() || !sub.name.endsWith('.jsonl')) continue;
          out.push({
            file: path.join(subDir, sub.name),
            project: project.name,
            sessionId: entry.name,
            agentId: sub.name.replace(/^agent-/, '').replace(/\.jsonl$/, ''),
            kind: 'subagent',
          });
        }
      }
    }
  }

  return out;
}

/** Normalise a `message.content` value into an array of blocks. */
function contentBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

/**
 * Persist decoded image bytes into the content-addressed cache.
 * Returns the metadata to store in the index. Writing is skipped when the hash
 * is already present on disk, which makes rescans cheap.
 */
function persistImage(dataB64, mediaType, imagesDir) {
  const hash = util.sha1(dataB64);
  const ext = util.extForMediaType(mediaType);
  const file = path.join(imagesDir, `${hash}.${ext}`);

  let bytes = 0;
  let dims = null;
  let written = false;

  if (fs.existsSync(file)) {
    bytes = fs.statSync(file).size;
    // Header-only read; no need to pull the whole file back in.
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(Math.min(64, bytes));
      fs.readSync(fd, head, 0, head.length, 0);
      dims = util.imageSize(head);
    } finally {
      fs.closeSync(fd);
    }
  } else {
    const buf = Buffer.from(dataB64, 'base64');
    fs.writeFileSync(file, buf);
    bytes = buf.length;
    dims = util.imageSize(buf);
    written = true;
  }

  return {
    hash,
    mediaType,
    ext,
    bytes,
    file,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    written,
  };
}

/**
 * Stream one transcript, invoking `visit(record, lineNumber)` for every parsed
 * record. Malformed lines are skipped rather than aborting the file -- a
 * transcript being appended to while we read can yield a partial last line.
 */
async function streamRecords(file, visit, { start = 0, lineBase = 0 } = {}) {
  // Read as bytes and cut at line feeds here, not through readline. Two reasons, both measured on
  // 2026-12-17: readline's own splitting was a quarter of the scan's time, and only by counting
  // bytes can a later scan carry on from where this one stopped (a transcript only ever grows, so
  // reading it again from its first line each time it grows was most of the engine's work: a live
  // conversation of hundreds of MB took 15 to 33 s per sync).
  const PROGRESS = Buffer.from('"type":"progress"');
  let lineNo = lineBase;
  let offset = start; // bytes of complete lines read so far
  const take = (buf) => {
    lineNo++;
    if (buf.length < 2) return true;
    // Cheap pre-filter: most records are `progress` noise, and skipping the
    // JSON.parse on them is a large win across ~950 files.
    if (buf.includes(PROGRESS)) return true;
    let record;
    try {
      record = JSON.parse(buf.toString('utf8'));
    } catch {
      return false;
    }
    visit(record, lineNo);
    return true;
  };

  let sliceStart = Date.now();
  let parts = []; // a line that runs over several chunks (an attached picture is megabytes on one line)
  const stream = fs.createReadStream(file, { start, highWaterMark: 1 << 20 });
  for await (const chunk of stream) {
    let from = 0;
    for (;;) {
      const nl = chunk.indexOf(10, from);
      if (nl === -1) break;
      let line = chunk.subarray(from, nl);
      if (parts.length) {
        parts.push(line);
        line = Buffer.concat(parts);
        parts = [];
      }
      offset += line.length + 1;
      take(line);
      from = nl + 1;
      // Give the engine's other work its turn: a megabyte of lines with pictures in them was
      // otherwise one stretch of up to 0.3 s in which nothing else was answered.
      if (Date.now() - sliceStart > 20) {
        await new Promise((resolve) => setImmediate(resolve));
        sliceStart = Date.now();
      }
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  }
  // A last line without its line feed: a finished record of a file that ends without one counts;
  // a record still being written does not, and is read by the next scan when it is whole.
  if (parts.length) {
    const rest = Buffer.concat(parts);
    lineNo++;
    let whole = false;
    if (rest.length >= 2 && !rest.includes(PROGRESS)) {
      try {
        const record = JSON.parse(rest.toString('utf8'));
        visit(record, lineNo);
        whole = true;
      } catch {
        /* half written */
      }
    }
    if (whole) offset += rest.length;
    else lineNo--;
  }
  return { offset, lines: lineNo };
}

/** A fingerprint of the bytes just before an offset: the same file, grown, still has them there. */
function tailMark(file, offset) {
  const n = Math.min(96, offset);
  if (n <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, offset - n);
    return util.sha1(buf.toString('latin1'));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Extract image blocks from a record, including images nested inside
 * `tool_result.content` arrays (screenshots returned by tools).
 *
 * `onImage` receives a stable position key for the block so that every
 * occurrence can be tracked individually -- two identical images attached in
 * the same session are still two distinct occurrences.
 */
function extractImages(record, onImage) {
  const blocks = contentBlocks(record.message?.content);

  blocks.forEach((block, index) => {
    if (block?.type === 'image' && block.source?.type === 'base64' && block.source.data) {
      onImage(block.source.data, block.source.media_type || 'image/png', `${index}`);
      return;
    }

    // A tool_result may itself carry an array of content blocks.
    if (block?.type === 'tool_result' && Array.isArray(block.content)) {
      block.content.forEach((inner, innerIndex) => {
        if (inner?.type === 'image' && inner.source?.type === 'base64' && inner.source.data) {
          onImage(inner.source.data, inner.source.media_type || 'image/png', `${index}.${innerIndex}`);
        }
      });
    }
  });
}

/**
 * Scan a single transcript file and return its summary plus image references.
 *
 * @param {object} entry      from discoverFiles()
 * @param {object} opts
 * @param {string} opts.imagesDir       content-addressed image cache directory
 * @param {Set<string>} opts.knownHashes hashes already in the index
 * @param {(n:number)=>void} [opts.onImageWritten] progress callback
 */
async function scanFile(entry, opts) {
  const { imagesDir, knownHashes, onImageWritten } = opts;
  const stat = fs.statSync(entry.file);

  // Carry on from an earlier scan of the same file when it has only grown: `opts.resume` is what
  // that scan returned as `state`, with the summary it made. The bytes before the old end must
  // still be the same ones; otherwise (the file was rewritten, or is shorter) it is read whole.
  let resume = opts.resume && opts.resume.summary && opts.resume.offset > 0 && stat.size >= opts.resume.offset ? opts.resume : null;
  if (resume) {
    try {
      if (tailMark(entry.file, resume.offset) !== resume.tail) resume = null;
    } catch {
      resume = null;
    }
  }

  const summary = resume ? { ...JSON.parse(JSON.stringify(resume.summary)), mtimeMs: stat.mtimeMs, size: stat.size, file: entry.file } : {
    id: entry.sessionId,
    project: entry.project,
    kind: entry.kind,
    agentId: entry.agentId,
    file: entry.file,
    mtimeMs: stat.mtimeMs,
    size: stat.size,

    cwd: null,
    gitBranch: null,
    version: null,
    entrypoint: null,
    title: null,
    titleSource: null,
    // Fallback label for the many sessions that never got a generated title.
    firstPrompt: null,
    lastPrompt: null,

    startedAt: null,
    updatedAt: null,

    userTurns: 0,
    assistantTurns: 0,
    toolUses: 0,
    imageCount: 0,
    models: [],
    // Provider is not recorded in the transcript; it is inferred from the models
    // that actually served turns. See util.providerForModels.
    provider: 'unknown',
    providers: [],
    modelCounts: {},
  };

  const images = [];
  const seenModels = new Set(summary.models || []);
  let currentLine = 0;

  const read = await streamRecords(entry.file, (record, lineNo) => {
    currentLine = lineNo;
    const ts = record.timestamp || null;
    if (ts) {
      if (!summary.startedAt || ts < summary.startedAt) summary.startedAt = ts;
      if (!summary.updatedAt || ts > summary.updatedAt) summary.updatedAt = ts;
    }

    if (record.cwd && !summary.cwd) summary.cwd = record.cwd;
    if (record.gitBranch && !summary.gitBranch) summary.gitBranch = record.gitBranch;
    if (record.version && !summary.version) summary.version = record.version;
    if (record.entrypoint && !summary.entrypoint) summary.entrypoint = record.entrypoint;

    // Titles: a user-set custom title wins over the generated one, and the last
    // occurrence in the file is the most current.
    if (record.type === 'custom-title' && record.customTitle) {
      summary.title = record.customTitle;
      summary.titleSource = 'custom';
    } else if (record.type === 'ai-title' && record.aiTitle && summary.titleSource !== 'custom') {
      summary.title = record.aiTitle;
      summary.titleSource = 'ai';
    }

    if (record.type === 'last-prompt' && typeof record.prompt === 'string') {
      summary.lastPrompt = record.prompt;
    }

    if (record.type === 'user') {
      summary.userTurns++;

      // Keep the opening prompt as a stand-in title for sessions that never
      // received an `ai-title` or `custom-title` record.
      if (!summary.firstPrompt) {
        const text = contentBlocks(record.message?.content)
          .filter((b) => b?.type === 'text')
          .map((b) => b.text || '')
          .join(' ')
          .trim();
        // Skip the synthetic environment/context blocks that open many sessions.
        if (text && !text.startsWith('<') && !/^\[Request interrupted/.test(text)) {
          summary.firstPrompt = util.preview(text, 180);
        }
      }
    }
    if (record.type === 'assistant') {
      summary.assistantTurns++;
      const model = record.message?.model;
      if (model) {
        summary.modelCounts[model] = (summary.modelCounts[model] || 0) + 1;
        if (!seenModels.has(model)) {
          seenModels.add(model);
          summary.models.push(model);
        }
      }
    }

    for (const block of contentBlocks(record.message?.content)) {
      if (block?.type === 'tool_use') summary.toolUses++;
    }

    extractImages(record, (dataB64, mediaType, blockIndex) => {
      const info = persistImage(dataB64, mediaType, imagesDir);
      summary.imageCount++;
      images.push({
        hash: info.hash,
        mediaType: info.mediaType,
        ext: info.ext,
        bytes: info.bytes,
        width: info.width,
        height: info.height,
        ref: {
          sessionId: entry.sessionId,
          project: entry.project,
          agentId: entry.agentId,
          messageUuid: record.uuid || null,
          // Line + block position uniquely identifies this occurrence, even
          // when a record has no uuid or repeats the same image.
          line: currentLine,
          blockIndex,
          ts: record.timestamp || null,
          role: record.message?.role || record.type,
        },
      });
      // Only count genuinely new bytes written, not images already in the cache.
      if (info.written) {
        knownHashes.add(info.hash);
        if (onImageWritten) onImageWritten(1);
      }
    });
  }, resume ? { start: resume.offset, lineBase: resume.lines } : {});

  const { provider, providers } = util.providerForModels(summary.modelCounts);
  summary.provider = provider;
  summary.providers = providers;

  let tail = '';
  try {
    tail = tailMark(entry.file, read.offset);
  } catch {
    /* the next scan then reads it whole */
  }
  // `resumed`: `images` holds only the pictures of the part read now. `state`: where to carry on.
  return { summary, images, resumed: Boolean(resume), state: { offset: read.offset, lines: read.lines, tail } };
}

/**
 * Build the full conversation timeline for one session, merging its own
 * transcript with those of its subagents.
 *
 * Records are emitted in file order, which is the order they were appended --
 * this preserves true causality even when timestamps collide within a
 * millisecond. Subagent turns are interleaved by timestamp and tagged with
 * `isSidechain` so the UI can collapse them.
 */
async function buildTimeline(sessionId, files) {
  const entries = [];

  for (const fileEntry of files) {
    // Which call started this sub-agent (agent-<id>.meta.json, written by the CLI next to its transcript).
    let parentToolId = null;
    if (fileEntry.agentId) {
      try {
        parentToolId = JSON.parse(fs.readFileSync(fileEntry.file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).toolUseId || null;
      } catch {
        /* older transcripts have no such record: the sub-agent keeps a row of its own */
      }
    }
    await streamRecords(fileEntry.file, (record) => {
      const type = record.type;
      if (IGNORED_RECORD_TYPES.has(type)) return;
      if (type !== 'user' && type !== 'assistant') return;

      const message = record.message || {};
      const blocks = contentBlocks(message.content);
      if (blocks.length === 0) return;

      const images = [];
      const parts = [];

      for (const block of blocks) {
        switch (block?.type) {
          case 'text': {
            const { text, truncated } = util.clampText(util.stripAnsi(block.text || ''), config.MAX_TEXT_CHARS);
            if (text.trim()) parts.push({ kind: 'text', text, truncated });
            break;
          }
          case 'thinking': {
            const { text, truncated } = util.clampText(util.stripAnsi(block.thinking || ''), config.MAX_TEXT_CHARS);
            if (text.trim()) parts.push({ kind: 'thinking', text, truncated });
            break;
          }
          case 'tool_use': {
            parts.push({
              kind: 'tool_use',
              toolId: block.id || null,
              toolName: block.name || 'tool',
              input: summariseToolInput(block.name, block.input),
            });
            break;
          }
          case 'tool_result': {
            const result = summariseToolResult(block);
            parts.push(result);
            // Screenshots returned by tools are indexed as images too.
            if (Array.isArray(block.content)) {
              for (const inner of block.content) {
                if (inner?.type === 'image' && inner.source?.data) {
                  images.push(util.sha1(inner.source.data));
                }
              }
            }
            break;
          }
          case 'image': {
            if (block.source?.data) images.push(util.sha1(block.source.data));
            break;
          }
          default:
            break;
        }
      }

      if (parts.length === 0 && images.length === 0) return;

      entries.push({
        uuid: record.uuid || null,
        parentUuid: record.parentUuid || null,
        role: message.role || type,
        ts: record.timestamp || null,
        isSidechain: Boolean(record.isSidechain),
        agentId: record.agentId || fileEntry.agentId || null,
        parentToolId,
        model: message.model || null,
        provider: message.model ? util.providerOfModel(message.model) : null,
        parts,
        images,
      });
    });
  }

  // Stable sort by timestamp; records lacking one keep their original position.
  entries.forEach((e, i) => {
    e._i = i;
  });
  entries.sort((a, b) => {
    if (a.ts && b.ts && a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    return a._i - b._i;
  });
  entries.forEach((e) => {
    delete e._i;
  });

  return entries;
}

/** Condense a tool invocation for display without dumping huge payloads. */
function summariseToolInput(name, input) {
  if (input == null) return null;
  try {
    const json = JSON.stringify(input);
    if (json.length <= 4000) return input;

    // Large payloads: keep the identifying fields, drop the bulk.
    if (typeof input === 'object' && !Array.isArray(input)) {
      const slim = {};
      for (const key of ['file_path', 'path', 'command', 'pattern', 'url', 'description', 'prompt', 'query']) {
        if (input[key] !== undefined) {
          slim[key] = typeof input[key] === 'string' ? util.clampText(input[key], 2000).text : input[key];
        }
      }
      // What a write or edit *made* is the point of the Map's cards, so the
      // body survives the slimming -- clamped, but far more generously.
      for (const key of ['content', 'old_string', 'new_string', 'new_source']) {
        if (typeof input[key] === 'string') slim[key] = util.clampText(input[key], 40000).text;
      }
      if (Object.keys(slim).length) {
        slim._truncated = `input omitted (${util.humanBytes(json.length)})`;
        return slim;
      }
    }
    return { _truncated: `${name || 'tool'} input omitted (${util.humanBytes(json.length)})` };
  } catch {
    return { _truncated: 'unserialisable input' };
  }
}

/** Condense a tool result, which is frequently a very large text blob. */
function summariseToolResult(block) {
  const raw = block.content;
  let text = '';
  let isError = Boolean(block.is_error);

  if (typeof raw === 'string') {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((c) => (c?.type === 'text' ? c.text : c?.type === 'image' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n');
  }

  const { text: clamped, truncated } = util.clampText(util.stripAnsi(text), config.MAX_TEXT_CHARS);
  return {
    kind: 'tool_result',
    toolId: block.tool_use_id || null,
    text: clamped,
    truncated,
    isError,
  };
}

module.exports = {
  discoverFiles,
  scanFile,
  buildTimeline,
  streamRecords,
  contentBlocks,
};
