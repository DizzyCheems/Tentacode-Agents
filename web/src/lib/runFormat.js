/**
 * Adapter from live run events to the message shape the timeline renders.
 *
 * A run streams raw `claude` stream-json events: `assistant` and `user` records
 * whose `message.content[]` holds the same block types the transcript scanner
 * already understands. Rather than write a second renderer for live output,
 * this converts those events into the exact shape `Timeline.Message` consumes
 * (`{role, parts, images, ...}`), so a streamed reply and a re-read transcript
 * look identical -- and a completed run looks the same before and after the
 * scanner picks its transcript up off disk.
 */

/** Blocks the timeline renderer knows how to draw. */

/** A tool result's content may be a string or an array of blocks. */
function toolResultText(block) {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part?.type === 'text' ? part.text || '' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Pull out any images a tool returned. Unlike the scanner path these have no
 * hash -- the bytes only ever existed on the wire -- so they are carried as data
 * URLs and rendered directly.
 */
function toolResultImages(block) {
  if (!Array.isArray(block.content)) return [];
  const out = [];
  for (const part of block.content) {
    if (part?.type === 'image' && part.source?.data) {
      out.push({
        dataUrl: `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`,
        live: true,
      });
    }
  }
  return out;
}

/**
 * Convert one run event into zero or more displayable messages.
 *
 * @param {string} type    the run event type (`message`, `result`, ...)
 * @param {object} payload
 * @param {object} run     the run summary, for model/provider attribution
 * @returns {Array<object>} messages to append to the live conversation
 */
/** The provider behind a model id, as the scanner names it (live messages had none: "Unknown"). */
function providerOfModel(model) {
  const m = String(model || '').toLowerCase();
  if (!m || m.startsWith('<')) return null;
  if (m.startsWith('claude-') || /^(opus|sonnet|haiku)/.test(m)) return 'claude';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.startsWith('gemini')) return 'google';
  if (/^(gpt-|o1|o3|o4)/.test(m)) return 'openai';
  return 'other';
}

export function runEventToMessages(type, payload, run) {
  if (type === 'result') {
    // A turn boundary is worth showing: it is where cost and duration are known.
    if (!payload || payload.isError) return [];
    return [
      {
        // Keyed by the event's own timestamp: two turns of equal duration would
        // otherwise collide as React keys.
        uuid: `result-${payload.ts ?? Date.now()}`,
        role: 'meta',
        ts: new Date(payload.ts || Date.now()).toISOString(),
        parts: [
          {
            kind: 'turn_end',
            durationMs: payload.durationMs ?? null,
            costUsd: payload.costUsd ?? null,
            numTurns: payload.numTurns ?? null,
          },
        ],
        images: [],
      },
    ];
  }

  if (type !== 'message' || !payload?.event) return [];

  const event = payload.event;
  if (event.type !== 'assistant' && event.type !== 'user') return [];

  const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
  if (blocks.length === 0) return [];

  const parts = [];
  let images = [];
  let hasText = false;

  for (const block of blocks) {
    switch (block?.type) {
      case 'text':
        if (block.text?.trim()) {
          parts.push({ kind: 'text', text: block.text });
          hasText = true;
        }
        break;
      case 'thinking':
        if (block.thinking?.trim()) parts.push({ kind: 'thinking', text: block.thinking });
        break;
      case 'tool_use':
        parts.push({
          kind: 'tool_use',
          toolId: block.id || null,
          toolName: block.name || 'tool',
          input: block.input,
        });
        break;
      case 'tool_result': {
        parts.push({
          kind: 'tool_result',
          // The Map view needs this to know which call just finished.
          toolId: block.tool_use_id || null,
          text: toolResultText(block),
          isError: Boolean(block.is_error),
        });
        const found = toolResultImages(block);
        if (found.length) images = images.concat(found);
        break;
      }
      case 'image':
        if (block.source?.data) {
          images.push({
            dataUrl: `data:${block.source.media_type || 'image/png'};base64,${block.source.data}`,
            live: true,
          });
        }
        break;
      default:
        break;
    }
  }

  if (parts.length === 0 && images.length === 0) return [];

  // Every `user` record on the wire is a tool handing its result back, not the
  // person speaking -- our own turns are echoed separately as `run:turn`. A
  // result-only record is drawn as an annotation rather than as a message from
  // you, which is what the person icon would otherwise claim.
  const role = event.type === 'user' && !hasText ? 'meta' : event.type === 'assistant' ? 'assistant' : 'user';

  return [
    {
      uuid: event.uuid || `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role,
      ts: event.timestamp || new Date().toISOString(),
      isSidechain: Boolean(event.parent_tool_use_id),
      /** The Agent call that spawned the subagent speaking, if any. */
      parentToolId: event.parent_tool_use_id || null,
      model: event.message?.model || run?.model || null,
      provider: providerOfModel(event.message?.model || run?.model),
      parts,
      images,
    },
  ];
}

// ------------------------------------------------------------------ streaming
//
// With `--include-partial-messages` the CLI forwards the raw model stream as
// `stream_event` records. Those are deltas, not messages: text arrives a few
// characters at a time and only becomes a real `assistant` message when the
// block closes. So they are accumulated into a *partial* that is rendered under
// the confirmed messages and thrown away the moment the real one lands. The
// alternative -- waiting for complete blocks -- would mean nothing appears until
// a whole reply is written, which is not "watching it stream".

/** Start a partial for a new assistant message. */
function partialFromMessageStart(streamEvent, run) {
  const inner = streamEvent.event || {};
  return {
    uuid: streamEvent.uuid || `partial-${Date.now()}`,
    ts: new Date().toISOString(),
    model: inner.message?.model || run?.model || null,
    blocks: [],
  };
}

/** A streamed block only knows its type and, for tools, its name up front. */
function blockFromStart(contentBlock) {
  switch (contentBlock?.type) {
    case 'thinking':
    case 'redacted_thinking':
      return { kind: 'thinking', text: '' };
    case 'tool_use':
      return { kind: 'tool_use', toolName: contentBlock.name || 'tool', toolId: contentBlock.id || null };
    default:
      return { kind: 'text', text: '' };
  }
}

/** Fold one delta into the block it belongs to. */
function appendDelta(block, delta) {
  if (!delta) return block;
  if (delta.type === 'text_delta' && block.kind === 'text') {
    return { ...block, text: block.text + (delta.text || '') };
  }
  if (delta.type === 'thinking_delta' && block.kind === 'thinking') {
    return { ...block, text: block.text + (delta.thinking || '') };
  }
  // `input_json_delta` streams a tool's arguments as *incomplete* JSON, which
  // cannot be parsed until the block closes. The name alone is what the user
  // needs while it runs; the arguments appear when the real message lands.
  return block;
}

/**
 * Advance a partial. Pure: pass the previous partial in, get the next one out.
 *
 * @returns {object|null} the new partial, or null when it should be cleared
 */
export function applyStreamEvent(partial, streamEvent, run) {
  const inner = streamEvent?.event || streamEvent;
  switch (inner?.type) {
    case 'message_start':
      return partialFromMessageStart(streamEvent, run);
    case 'content_block_start': {
      if (!partial) return partial;
      const blocks = partial.blocks.slice();
      blocks[inner.index] = blockFromStart(inner.content_block);
      return { ...partial, blocks };
    }
    case 'content_block_delta': {
      if (!partial) return partial;
      const current = partial.blocks[inner.index];
      if (!current) return partial;
      const blocks = partial.blocks.slice();
      blocks[inner.index] = appendDelta(current, inner.delta);
      return { ...partial, blocks };
    }
    case 'message_stop':
      // The confirmed `assistant` message follows immediately; keeping the
      // partial would render the reply twice for an instant.
      return null;
    default:
      return partial;
  }
}

/** Render a partial through the same shapes the confirmed messages use. */
export function partialToMessage(partial) {
  if (!partial?.blocks) return null;
  const parts = [];
  for (const block of partial.blocks) {
    if (!block) continue;
    if (block.kind === 'text' && block.text) parts.push({ kind: 'text', text: block.text });
    else if (block.kind === 'thinking' && block.text) parts.push({ kind: 'thinking', text: block.text });
    else if (block.kind === 'tool_use') {
      parts.push({ kind: 'tool_use', toolName: block.toolName, toolId: block.toolId, input: null, streaming: true });
    }
  }
  if (parts.length === 0) return null;
  return {
    uuid: partial.uuid,
    role: 'assistant',
    ts: partial.ts,
    model: partial.model,
    provider: providerOfModel(partial.model),
    parts,
    images: [],
    streaming: true,
  };
}

/** "1.2s", "3m 04s" -- compact, for a turn boundary. */
export function formatDuration(ms) {
  if (ms == null) return '';
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

/** "12.4k" -- token counts are only ever read approximately. */
export function formatTokens(n) {
  if (n == null) return null;
  if (n < 1000) return String(n);
  if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1000000).toFixed(1)}m`;
}

/** Short human description of a run's status, for the tab strip. */
export function runStatusLabel(run) {
  if (!run) return 'idle';
  if (run.compacting) return 'compacting';
  switch (run.status) {
    case 'starting':
      return 'starting';
    case 'busy':
      return 'working';
    case 'stopped':
      return 'stopped';
    case 'error':
      return 'error';
    default:
      return run.pendingPermission ? 'needs approval' : 'idle';
  }
}

// ------------------------------------------------------------ permission modes
//
// The values are the CLI's `--permission-mode` choices and the descriptions are
// its own, read out of the installed binary. There is nothing to invent here,
// only to explain -- and `manual` is absent because it is only an alias the CLI
// normalises to `default`, so offering both would be two names for one mode.
//
// The order is the CLI's own tightness ranking, which happens to be the useful
// way to read the list: `plan` (0) cannot run a tool at all, `default` and
// `dontAsk` (1) both refuse rather than act, `acceptEdits` (2) acts on files but
// still asks about commands, and `auto` (3) is the most that can be delegated
// without leaving the sandbox. Least to most autonomy.
//
// `bypassPermissions` is not offered. The CLI's own help says it is "recommended
// only for sandboxes with no internet access", and these runs work in real
// project directories.

/** @type {Array<{value: string, label: string, detail: string}>} */
export const PERMISSION_MODES = [
  {
    value: 'plan',
    label: 'Plan mode',
    detail: 'Reads and proposes an approach — no tool is actually run.',
  },
  {
    value: 'default',
    label: 'Ask every time',
    detail: 'Prompts before anything dangerous. The CLI’s standard mode.',
  },
  {
    value: 'dontAsk',
    label: 'Don’t ask',
    detail: 'Never prompts at all — anything not already allowed is refused instead.',
  },
  {
    value: 'acceptEdits',
    label: 'Accept edits',
    detail: 'File edits apply on their own; commands still ask.',
  },
  {
    value: 'auto',
    label: 'Auto',
    detail: 'A model classifier approves or denies each prompt on your behalf.',
  },
];

/**
 * What to call a mode the server reported.
 *
 * The server can report a mode outside the list above (`--permission-mode` is
 * passed straight through when a caller names one explicitly), so this falls back
 * to the raw value rather than pretending it is not there.
 */
export function permissionModeLabel(mode) {
  if (!mode) return null;
  return PERMISSION_MODES.find((m) => m.value === mode)?.label || mode;
}

/** The explanatory line for a mode, or null when we have nothing to add. */
export function permissionModeDetail(mode) {
  if (!mode) return null;
  return PERMISSION_MODES.find((m) => m.value === mode)?.detail || null;
}
