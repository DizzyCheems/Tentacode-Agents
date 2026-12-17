/** Thin wrappers over the REST API. All requests are same-origin. */

const BASE = '/api';

async function request(path, options) {
  const res = await fetch(`${BASE}${path}`, options);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).error || '';
    } catch {
      /* non-JSON error body */
    }
    throw new Error(detail || `${res.status} ${res.statusText}`);
  }
  return res.json();
}

/** Build a query string, dropping empty values. */
function qs(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}

/** POST a JSON body. The write path for agent runs. */
function post(path, body) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

export const api = {
  health: () => request('/health'),
  stats: () => request('/stats'),
  projects: () => request('/projects'),
  folders: () => request('/folders'),

  sessions: (params) => request(`/sessions${qs(params)}`),
  session: (id) => request(`/sessions/${encodeURIComponent(id)}`),
  /** Crew mode for a conversation Tentacode did not start (open in VS Code or the CLI). */
  crewMode: (id) => request(`/sessions/${encodeURIComponent(id)}/crew-mode`),
  setCrewMode: (id, on) => post(`/sessions/${encodeURIComponent(id)}/crew-mode`, { on }),
  setCrewModeAll: (on) => post('/crew-mode/all', { on }),
  timeline: (id) => request(`/sessions/${encodeURIComponent(id)}/timeline`),

  images: (params) => request(`/images${qs(params)}`),
  image: (hash) => request(`/images/${hash}`),

  events: (since) => request(`/events${qs({ since })}`),
  scan: (force) => request(`/scan${qs({ force })}`, { method: 'POST' }),

  // -------------------------------------------------------------- agent runs

  runs: () => request('/runs'),
  run: (id) => request(`/runs/${encodeURIComponent(id)}`),
  runEvents: (id, since) => request(`/runs/${encodeURIComponent(id)}/events${qs({ since })}`),
  runAudit: (id) => request(`/runs/${encodeURIComponent(id)}/audit`),
  auditCases: (limit) => request(`/audit/cases${qs({ limit })}`),
  auditTurns: (limit) => request(`/audit/turns${qs({ limit })}`),
  startRun: (opts) => post('/runs', opts),
  /** Fork a scanned session into a live run that inherits its context. */
  continueRun: (opts) => post('/runs/continue', opts),
  /** Resume a paused (stopped) run from its own session, into a fresh process. */
  resumeRun: (id, opts) => post(`/runs/${encodeURIComponent(id)}/continue`, opts || {}),
  /** Start a side job of a conversation: another agent, same folder, at the same time. */
  startSide: (id, opts) => post(`/runs/${encodeURIComponent(id)}/side`, opts),
  /** Take a waiting message back out of a conversation's queue. */
  cancelQueued: (id, qid) => post(`/runs/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}/cancel`),
  sendTurn: (id, text, images) => post(`/runs/${encodeURIComponent(id)}/messages`, { text, images }),
  answerPermission: (id, requestId, behavior, input, message) =>
    post(`/runs/${encodeURIComponent(id)}/permissions/${encodeURIComponent(requestId)}`, {
      behavior,
      input,
      message,
    }),
  stopRun: (id) => post(`/runs/${encodeURIComponent(id)}/stop`),
  /** The crew templates a chat can start with, and whether their worker models answer now. */
  crews: () => request('/crews'),
  /** Change the model of a running conversation's own agent. */
  setRunModel: (id, model) => post(`/runs/${encodeURIComponent(id)}/model`, { model }),
  /** Switch a running conversation to another permission mode (for example Auto). */
  setRunMode: (id, mode) => post(`/runs/${encodeURIComponent(id)}/permission-mode`, { mode }),
  /** The files and folders copied in File Explorer, with their real paths. */
  clipboardFiles: () => request('/clipboard/files'),
  /** Which of these paths are files, folders, or missing. */
  fileKinds: (paths) => post('/fs/kinds', { paths }),
  /** Keep a copy of one attached file on this computer; `name` may carry sub-folders. */
  uploadAttachment: (batch, name, file) =>
    request(`/attachments${qs({ batch, name })}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }),

  // ------------------------------------------------------------------- crew

  /** Agent definitions (roles): what a run can be started as. */
  /** The folders inside a folder (or matching a half-typed name), for picking where a conversation starts. */
  dirs: (path) => request(`/fs/dirs${qs({ path })}`),
  /** Restart the engine on a waiting update (desktop app only). */
  applyUpdate: () => post('/app/update/apply'),
  agents: () => request('/agents'),
  /** MCP servers configured on this computer (optionally for one project folder). */
  mcpServers: (cwd) => request(`/mcp${qs({ cwd })}`),
  saveAgent: (agent, id) =>
    id
      ? request(`/agents/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(agent) })
      : post('/agents', agent),
  /** Deletes a custom agent; resets a built-in one. */
  removeAgent: (id) => request(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** Teams made from a manifest, which can be run through their workflow. */
  teams: () => request('/teams'),
  pipelines: () => request('/pipelines'),
  /** The team run a recorded conversation is one agent of, or `{found: null}`. */
  pipelineOfSession: (sessionId) => request(`/pipelines/of-session/${encodeURIComponent(sessionId)}`),
  startPipeline: (opts) => post('/pipelines', opts),
  decidePipeline: (id, decision, feedback) => post(`/pipelines/${encodeURIComponent(id)}/gate`, { decision, feedback }),
  stopPipeline: (id) => post(`/pipelines/${encodeURIComponent(id)}/stop`),
  retryPipeline: (id, note) => post(`/pipelines/${encodeURIComponent(id)}/retry`, { note }),
  savePathway: (id, name) => post(`/pipelines/${encodeURIComponent(id)}/pathway`, { name }),
  removePipeline: (id) => request(`/pipelines/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  missions: () => request('/missions'),
  mission: (id) => request(`/missions/${encodeURIComponent(id)}`),
  startMission: (opts) => post('/missions', opts),
  /** "In My Own Words": accept the crew's reading of the goal, or send a correction. */
  confirmUnderstanding: (id) => post(`/missions/${encodeURIComponent(id)}/understanding/confirm`),
  correctUnderstanding: (id, feedback) => post(`/missions/${encodeURIComponent(id)}/understanding/correct`, { feedback }),
  approveMission: (id) => post(`/missions/${encodeURIComponent(id)}/approve`),
  reviseMission: (id, feedback) => post(`/missions/${encodeURIComponent(id)}/revise`, { feedback }),
  stopMission: (id) => post(`/missions/${encodeURIComponent(id)}/stop`),
  retryTask: (id, taskId) => post(`/missions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/retry`),
  removeMission: (id) => request(`/missions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

/** URL for the raw image bytes. */
export function imageUrl(hash, { download = false } = {}) {
  return `${BASE}/images/${hash}/raw${download ? '?download=true' : ''}`;
}
