'use strict';

/**
 * The Crews page's API: what each crew is (its members and the model each runs on) and the
 * owner's choices that shape them. Mounted at /api/crew; the page is crews.html, served at /crews.
 *
 *   GET  /            the crews as a conversation would get them now, and the settings
 *   POST /settings    { coders, way, leadEffort, models: { builder, scout, planner, coder, tester, reviewer } }
 *
 * The choices are kept in crew.json (read by chat-crew.js each time a conversation starts, so a
 * change applies to the next conversation, never to one that is running). Who the worker coders
 * are, their model and their keys stay with the Keys page's API (/api/keys): this page calls it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { chatCrew, crewTemplates, crewSettings, poolSize, MEMBER_MODELS, MEMBER_DEFAULTS } = require('./chat-crew');
const { workers, notUsable } = require('./worker-mcp');

const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const CREW_FILE = path.join(DATA_DIR, 'crew.json');
const WAYS = ['auto', 'loop', 'builder'];
// How worker coders work: as agents on a module each (they read, edit in place, run the check),
// or by writing whole files against tests the lead writes.
const CODINGS = ['agents', 'tests'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Only this app's own page (or a script on this computer) may change a crew. */
function sameOrigin(req, res, next) {
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const { hostname } = new URL(origin);
    if (hostname === '127.0.0.1' || hostname === 'localhost') return next();
  } catch {
    /* not an origin we know */
  }
  return res.status(403).json({ error: 'a crew can only be changed from the Tentacode page on this computer' });
}

function settingsNow() {
  const s = crewSettings();
  const models = {};
  for (const name of Object.keys(MEMBER_DEFAULTS)) models[name] = MEMBER_MODELS.includes((s.models || {})[name]) ? s.models[name] : MEMBER_DEFAULTS[name];
  return {
    coders: poolSize(),
    way: WAYS.includes(s.way) ? s.way : 'auto',
    coding: s.coding === 'tests' ? 'tests' : 'agents',
    leadEffort: EFFORTS.includes(s.leadEffort) ? s.leadEffort : 'high',
    models,
  };
}

/** Each crew, as a conversation started now would get it. */
function crewsNow() {
  const table = workers();
  return crewTemplates().map((t) => {
    const crew = chatCrew(t.id, {});
    // The worker coders of a crew that has them: who is tried, in order, and whether each can work.
    const chain = (crew.template.chain || []).map((id) => {
      const w = table[id] || {};
      return { id, label: w.label || id, model: w.model || '', effort: w.cli ? w.effort || '' : null, usable: !notUsable(w), why: notUsable(w) };
    });
    // The templates' own words name the model they were first built with: say what is true now.
    const coderModel = crew.roster.find((m) => m.name === 'coder')?.model || 'haiku';
    const said =
      t.id === 'claude'
        ? { label: t.label, about: `Claude ${coderModel} coders write the code, sent by the lead. Every member is a Claude model.` }
        : t.id === 'deepseek'
          ? { label: `Worker crew: ${crew.pool.coder} coders`, about: `The lead writes the tests and ${crew.pool.size} ${crew.pool.coder} coders write the code. Who they are is your choice in section 1. This is the crew new conversations start with.` }
          : { label: t.label, about: t.about };
    return {
      id: t.id,
      label: said.label,
      about: said.about,
      leadEffort: crew.leadEffort,
      coding: crew.coding,
      workers: crew.pool ? { name: crew.pool.coder, size: crew.pool.size, chain, fallback: crew.template.fallback } : null,
      members: crew.roster.map((m) => ({ name: m.name, label: m.label, model: m.model, description: m.description })),
    };
  });
}

const describe = () => ({ settings: settingsNow(), crews: crewsNow(), memberModels: MEMBER_MODELS, memberDefaults: MEMBER_DEFAULTS, ways: WAYS, efforts: EFFORTS });

function createCrewRouter() {
  const router = express.Router();
  router.use(sameOrigin);
  const wrap = (fn) => (req, res) => fn(req, res).catch((err) => res.status(400).json({ error: String(err.message || err) }));

  router.get('/', wrap(async (req, res) => res.json(describe())));

  router.post(
    '/settings',
    wrap(async (req, res) => {
      const b = req.body || {};
      let file = {};
      try {
        file = JSON.parse(fs.readFileSync(CREW_FILE, 'utf8')) || {};
      } catch {
        /* no settings yet */
      }
      if (b.coders !== undefined) {
        const n = Math.round(Number(b.coders));
        if (!(n >= 1 && n <= 10)) throw new Error('the number of coders is 1 to 10');
        file.coders = n;
      }
      if (b.way !== undefined) {
        if (!WAYS.includes(b.way)) throw new Error(`the way of working is one of: ${WAYS.join(', ')}`);
        file.way = b.way;
      }
      if (b.coding !== undefined) {
        if (!CODINGS.includes(b.coding)) throw new Error(`how the coders work is one of: ${CODINGS.join(', ')}`);
        file.coding = b.coding;
      }
      if (b.leadEffort !== undefined) {
        if (!EFFORTS.includes(b.leadEffort)) throw new Error(`the lead's effort is one of: ${EFFORTS.join(', ')}`);
        file.leadEffort = b.leadEffort;
      }
      if (b.models && typeof b.models === 'object') {
        const models = { ...(file.models || {}) };
        for (const [name, model] of Object.entries(b.models)) {
          if (!(name in MEMBER_DEFAULTS)) throw new Error(`no such member: ${name}`);
          if (!MEMBER_MODELS.includes(model)) throw new Error(`a member's model is one of: ${MEMBER_MODELS.join(', ')}`);
          models[name] = model;
        }
        file.models = models;
      }
      fs.mkdirSync(path.dirname(CREW_FILE), { recursive: true });
      fs.writeFileSync(CREW_FILE, `${JSON.stringify(file, null, 2)}\n`);
      res.json(describe());
    }),
  );

  return router;
}

module.exports = { createCrewRouter };
