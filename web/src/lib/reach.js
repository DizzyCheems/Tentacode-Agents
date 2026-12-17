/**
 * Where an agent's call reached outside this computer.
 *
 * The flow graph draws one "outside world" endpoint per place a team run
 * touches -- a website it read, the Facebook Page it operates through
 * ZeroTouch, an MCP service -- and a live line from the agent to it while the
 * call is out. This file decides what counts and what to call it, from the
 * call alone (tool name, input, and what came back), so the same rules work
 * live and for a run replayed after a restart.
 */

const URL_RE = /\bhttps?:\/\/[^\s"'`<>)\]]+/i;

/** `python -m workm8 operate do --approved '{"click": 12}'` -> { verb: 'do', rest: ... } */
const OPERATE_RE = /\b(?:workm8|zerotouch)\s+operate\s+(\w+)([^\n]*)/i;

function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** One line on what a ZeroTouch step does, out of its command. */
function operateDetail(verb, rest) {
  const approved = /--approved\b/.test(rest);
  // The step itself is a JSON object or a quoted phrase; show the gist.
  const json = /\{.*\}/.exec(rest);
  let what = '';
  if (json) {
    try {
      const step = JSON.parse(json[0]);
      const [k, v] = Object.entries(step)[0] || [];
      if (k) what = `${k}${v != null && typeof v !== 'object' ? ` ${String(v).slice(0, 40)}` : ''}`;
    } catch {
      what = json[0].slice(0, 48);
    }
  }
  return `${verb}${what ? `: ${what}` : ''}${approved ? ' (approved)' : ''}`;
}

/**
 * @returns {{ key: string, label: string, kind: 'web'|'site'|'social'|'mcp', detail: string, commits?: boolean } | null}
 */
export function reachOf(call) {
  if (!call) return null;
  const tool = String(call.tool || '');
  const inp = call.input && typeof call.input === 'object' ? call.input : {};

  if (tool === 'WebFetch') {
    const host = hostOf(inp.url);
    if (!host) return null;
    let detail = inp.url;
    try {
      detail = `GET ${new URL(inp.url).pathname}`;
    } catch {
      /* keep the url */
    }
    return { key: `web:${host}`, label: host, kind: 'web', detail };
  }
  if (tool === 'WebSearch') return { key: 'web:search', label: 'Web search', kind: 'web', detail: String(inp.query || '').slice(0, 60) };

  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    const server = mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ');
    return { key: `mcp:${mcp[1]}`, label: server, kind: 'mcp', detail: mcp[2].replace(/_/g, ' ') };
  }

  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(inp.command || '');
    const op = OPERATE_RE.exec(cmd);
    if (op) {
      const verb = op[1].toLowerCase();
      return { key: 'social:zerotouch', label: 'Facebook · ZeroTouch', kind: 'social', detail: operateDetail(verb, op[2]), commits: /--approved\b/.test(op[2]) };
    }
    // A command that names a URL (curl, Invoke-WebRequest, a script given one) reaches that site.
    const url = URL_RE.exec(cmd.split('<<')[0]);
    if (url) {
      const host = hostOf(url[0]);
      if (host && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
        return { key: `web:${host}`, label: host, kind: 'site', detail: cmd.replace(/\s+/g, ' ').slice(0, 60) };
      }
    }
  }
  return null;
}

/**
 * What a ZeroTouch call says it is looking at: the page URL and the marked
 * screenshot it saved (only the latest is kept, so it is shown with a
 * cache-buster from when the call ended).
 */
export function screenOf(call) {
  const text = `${call?.result || ''}\n${call?.resultTail || ''}`;
  const shot = /^SCREEN\s+(.+\.png)\s*$/m.exec(text);
  const url = /^URL\s+(\S+)/m.exec(text);
  const status = /^STATUS\s+(.+)$/m.exec(text);
  if (!shot && !url) return null;
  return { path: shot ? shot[1].trim() : null, url: url ? url[1] : null, status: status ? status[1].trim() : null, at: call.endedAt || call.startedAt };
}
