'use strict';

/**
 * The Keys page's API: paste a service's key, see which models that key can use, pick the one the
 * coders run on, try it; and choose who codes when the first choice cannot. Mounted at /api/keys.
 *
 *   deepseek   the coders: DeepSeek V4.1 flash through DeepSeek's own API.
 *   gemini     an optional fallback coder (Gemini 3.5 Flash Lite) through Google's OpenAI-compatible
 *              address.
 *   fallback   who writes the code when DeepSeek cannot be reached: Haiku coders (Claude agents),
 *              Gemini and then Haiku, or Gemini only. Kept in crew.json.
 *
 * A key goes into secrets.json (secrets.js) and is never sent back: the page sees only that a key
 * is there and its last four characters. Requests from another site's page are refused: the
 * server allows any origin for its ordinary API, and that must not include changing a key.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { DEFAULTS, workers, WORKERS_FILE, ask, keyOf, notUsable, findCli, runCli } = require('./worker-mcp');
const { setSecret, removeSecret, describeSecret } = require('./secrets');

const OLLAMA = /^https?:\/\/(127\.0\.0\.1|localhost):11434/;
const SERVICES = {
  deepseek: { name: 'DeepSeek', want: [/4[.-]?1.*flash/i, /flash/i, /chat/i] },
  gemini: { name: 'Gemini', want: [/3[.-]?5.*flash.*lite/i, /flash.*lite/i, /flash/i] },
};
const FALLBACKS = ['haiku', 'gemini', 'gemini-only'];
// Who writes the code first: DeepSeek through its API, or Gemini through the owner's Google AI Pro
// subscription (Google's Antigravity CLI, run as it is).
const CODERS = ['deepseek', 'agy'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'];
const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const CREW_FILE = path.join(DATA_DIR, 'crew.json');

/** Only this app's own page (or a script on this computer) may touch keys. */
function sameOrigin(req, res, next) {
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const { hostname } = new URL(origin);
    if (hostname === '127.0.0.1' || hostname === 'localhost') return next();
  } catch {
    /* not an origin we know */
  }
  return res.status(403).json({ error: 'keys can only be changed from the Tentacode page on this computer' });
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
};
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Change one worker's settings in workers.json. */
function saveWorker(id, patch) {
  const file = readJson(WORKERS_FILE);
  // From before DeepSeek had a key of its own: "deepseek" was the Ollama route. It keeps its entry.
  if (id === 'deepseek' && file.deepseek && OLLAMA.test(file.deepseek.url || '')) {
    if (!file['deepseek-ollama']) file['deepseek-ollama'] = { ...DEFAULTS['deepseek-ollama'], ...file.deepseek, label: DEFAULTS['deepseek-ollama'].label };
    delete file.deepseek;
  }
  // An entry from before this service had a page of its own (no address in it): start from the defaults.
  const old = file[id] && (file[id].url || file[id].cli) ? file[id] : {};
  file[id] = { ...DEFAULTS[id], ...old, ...patch };
  for (const k of Object.keys(file[id])) if (file[id][k] === undefined) delete file[id][k];
  writeJson(WORKERS_FILE, file);
  return file[id];
}

/** The model ids this key may use, as the service lists them. */
async function listModels(id) {
  const worker = workers()[id];
  const key = keyOf(worker);
  const res = await fetch(`${worker.url.replace(/\/+$/, '')}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15000) });
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new Error(`${SERVICES[id].name} did not accept this key (it answered ${res.status}). Check that the whole key was pasted and that it is still active.`);
  if (!res.ok) throw new Error(`${SERVICES[id].name} answered ${res.status} when asked for its models: ${(await res.text()).slice(0, 160)}`);
  const data = await res.json();
  // Google lists them as "models/<id>": the id alone is what a request names.
  return (Array.isArray(data?.data) ? data.data : []).map((m) => String(m.id || '').replace(/^models\//, '')).filter(Boolean);
}

/** The model the coders should run on, from what the key offers. */
function pickModel(id, ids, current) {
  if (current && ids.includes(current)) return current;
  for (const re of SERVICES[id].want) {
    const hit = ids.find((x) => re.test(x));
    if (hit) return hit;
  }
  return ids[0] || null;
}

const fallbackNow = () => (FALLBACKS.includes(readJson(CREW_FILE).fallback) ? readJson(CREW_FILE).fallback : 'haiku');

function describe(id) {
  const w = workers()[id];
  return { worker: id, name: SERVICES[id].name, label: w.label, ...describeSecret(w.secret || id), url: w.url, model: w.model || '', price: w.price || null, usable: !notUsable(w), why: notUsable(w) };
}
const coderNow = () => (CODERS.includes(readJson(CREW_FILE).coder) ? readJson(CREW_FILE).coder : 'deepseek');
/** The subscription CLI: no key here, only whether the program is installed and what it is set to. */
function describeAgy() {
  const w = workers().agy;
  const exe = findCli(w.cli);
  return { worker: 'agy', label: w.label, program: w.cli, installed: Boolean(exe), path: exe, model: w.model || '', effort: w.effort || '', usable: !notUsable(w), why: notUsable(w) };
}
const describeAll = () => ({ services: Object.fromEntries(Object.keys(SERVICES).map((id) => [id, describe(id)])), agy: describeAgy(), coder: coderNow(), fallback: fallbackNow() });

function createKeysRouter() {
  const router = express.Router();
  router.use(sameOrigin);
  const wrap = (fn) => (req, res) => fn(req, res).catch((err) => res.status(400).json({ error: String(err.message || err) }));
  const service = (req) => {
    const id = String(req.params.service || '');
    if (!SERVICES[id]) throw new Error(`no such service: ${id}`);
    return id;
  };

  router.get('/', wrap(async (req, res) => res.json(describeAll())));

  // Who codes when DeepSeek cannot be reached.
  router.post(
    '/fallback',
    wrap(async (req, res) => {
      const want = String((req.body || {}).fallback || '');
      if (!FALLBACKS.includes(want)) throw new Error(`the fallback is one of: ${FALLBACKS.join(', ')}`);
      writeJson(CREW_FILE, { ...readJson(CREW_FILE), fallback: want });
      res.json(describeAll());
    }),
  );

  // Who writes the code first.
  router.post(
    '/coder',
    wrap(async (req, res) => {
      const want = String((req.body || {}).coder || '');
      if (!CODERS.includes(want)) throw new Error(`the coder is one of: ${CODERS.join(', ')}`);
      writeJson(CREW_FILE, { ...readJson(CREW_FILE), coder: want });
      res.json(describeAll());
    }),
  );

  // The subscription CLI: what the program itself says (its version, the models and the quota of
  // the signed-in account). Tentacode runs it with fixed arguments and shows what it prints.
  router.post(
    '/agy/check',
    wrap(async (req, res) => {
      const w = workers().agy;
      const exe = findCli(w.cli);
      if (!exe) throw new Error(`The program "${w.cli}" is not installed on this computer.`);
      const say = async (args) => {
        const r = await runCli(exe, args, { cwd: os.tmpdir(), timeoutS: 30 });
        return { ok: r.code === 0 && !r.timedOut, text: `${r.out}${r.err ? `\n${r.err}` : ''}`.trim().slice(0, 4000) || (r.timedOut ? '(no answer in 30 s)' : '(nothing printed)') };
      };
      const [version, models, usage] = await Promise.all([say(['--version']), say(['models']), say(['usage'])]);
      res.json({ ...describeAll(), check: { version, models, usage } });
    }),
  );
  router.post(
    '/agy/settings',
    wrap(async (req, res) => {
      const b = req.body || {};
      const patch = {};
      if (typeof b.model === 'string') {
        const m = b.model.trim();
        if (m && !/^[A-Za-z0-9._:\/-]{1,80}$/.test(m)) throw new Error('a model id has only letters, digits, dots, dashes, colons and slashes');
        patch.model = m;
      }
      if (typeof b.effort === 'string') {
        if (!EFFORTS.includes(b.effort)) throw new Error(`the effort is one of: ${EFFORTS.filter(Boolean).join(', ')} (or empty for the program's own default)`);
        patch.effort = b.effort;
      }
      saveWorker('agy', patch);
      res.json(describeAll());
    }),
  );
  router.post(
    '/agy/test',
    wrap(async (req, res) => {
      const w = workers().agy;
      const started = Date.now();
      const got = await ask(w, [{ role: 'user', content: 'Reply with the single word: ready' }], { cwd: os.tmpdir() });
      res.json({ ok: true, ms: Date.now() - started, model: w.model || "(the program's default)", effort: w.effort || '(default)', reply: got.text.trim().slice(0, 160) });
    }),
  );

  // Paste a key: save it, then ask the service which models it opens and pick the right one.
  router.post(
    '/:service',
    wrap(async (req, res) => {
      const id = service(req);
      setSecret(workers()[id].secret || id, (req.body || {}).key);
      let models = [];
      let warning = null;
      try {
        models = await listModels(id);
        const picked = pickModel(id, models, null);
        if (picked) saveWorker(id, { model: picked });
      } catch (err) {
        warning = String(err.message || err);
      }
      res.json({ ...describeAll(), models, warning });
    }),
  );

  router.get(
    '/:service/models',
    wrap(async (req, res) => res.json({ models: await listModels(service(req)) })),
  );

  // The model the coders use, the service address, and (for the Audit) what a million tokens cost.
  router.post(
    '/:service/settings',
    wrap(async (req, res) => {
      const id = service(req);
      const b = req.body || {};
      const patch = {};
      if (typeof b.model === 'string' && b.model.trim()) patch.model = b.model.trim();
      if (typeof b.url === 'string' && b.url.trim()) {
        const u = new URL(b.url.trim());
        if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('the address must start with https://');
        patch.url = b.url.trim().replace(/\/+$/, '');
      }
      if (b.price === null) patch.price = undefined;
      else if (b.price && (b.price.in != null || b.price.out != null)) {
        const num = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : 0);
        patch.price = { in: num(b.price.in), out: num(b.price.out) };
      }
      saveWorker(id, patch);
      res.json(describeAll());
    }),
  );

  // One tiny request: proof that the key, the address and the model work together.
  router.post(
    '/:service/test',
    wrap(async (req, res) => {
      const w = workers()[service(req)];
      const started = Date.now();
      const got = await ask(w, [{ role: 'user', content: 'Reply with the single word: ready' }], { maxTokens: 40 });
      res.json({ ok: true, ms: Date.now() - started, model: w.model, reply: got.text.slice(0, 80), tokens: { in: got.promptTokens, out: got.tokens } });
    }),
  );

  router.delete(
    '/:service',
    wrap(async (req, res) => {
      const id = service(req);
      removeSecret(workers()[id].secret || id);
      res.json(describeAll());
    }),
  );

  return router;
}

module.exports = { createKeysRouter, pickModel, FALLBACKS, CODERS };
