'use strict';

/**
 * Agent definitions: the crew's roles.
 *
 * An agent here is a *definition*, not a process -- a name, the instructions
 * that make it that role, and the limits it works under (model, permission
 * mode, which tools it may or may not use). A run is started from one, and the
 * same definition can be behind several runs at once (three Builders).
 *
 * Each lives in its own Markdown file, `<data>/agents/<id>.md`: frontmatter for
 * the settings, the body for the instructions. That is the shape Claude Code's
 * own agent files use, so a definition can be read, edited, versioned or copied
 * by hand, and the instructions stay readable as prose rather than as an
 * escaped JSON string.
 *
 * The built-in three encode one rule above all: the agent that does the work
 * never verifies the work. The Builder builds; a different agent, started with
 * a fresh context and told to assume there is a bug, decides whether it passes.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const { LIBRARY } = require('./agent-library');

const DIR = path.join(config.DATA_DIR, 'agents');
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** What a definition is used for by the mission engine. `custom` is for agents you start by hand. */
const KINDS = ['persona', 'memory', 'interpreter', 'planner', 'builder', 'verifier', 'custom'];
/** A team id: a group of agents that share one memory (see promptFor). */
const TEAM_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** Added, by the engine, to the identity when the Persona itself is the one being spoken to. */
const PERSONA_DIRECT = `You are being spoken to directly, as the voice of this crew. Answer as the crew described above: say who it is, what it values, how it works and why, and how it would approach whatever you are asked about. You have no tools that change anything, and you do not do the crew's work yourself -- you speak for it.`;
/** Monochrome marks, so an agent is recognisable on the map without colour or emoji. */
const GLYPHS = ['◈', '◆', '◇', '▲', '△', '■', '□', '●', '○', '✦'];

/** The agents that ship with the app: the core crew and Tier 1 of the roster. */
const DEFAULTS = LIBRARY;

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

const list = (value) =>
  (Array.isArray(value) ? value : String(value || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);

/**
 * Which MCP servers an agent is given: `['*']` every connected one, `['none']`
 * none, or the servers named. A definition written before this field existed
 * has nothing here and keeps what it had: every server.
 */
function cleanServers(value) {
  const names = list(value).slice(0, 20);
  if (names.length === 0 || names.includes('*')) return ['*'];
  if (names.some((n) => n.toLowerCase() === 'none')) return ['none'];
  return names;
}

/** Keep only what a definition is allowed to hold, in the shape it is stored in. */
function clean(input, id) {
  const kind = KINDS.includes(input.kind) ? input.kind : 'custom';
  return {
    id,
    name: String(input.name || id).trim().slice(0, 60) || id,
    kind,
    glyph: GLYPHS.includes(input.glyph) ? input.glyph : GLYPHS[0],
    description: String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    model: String(input.model || '').trim().slice(0, 80),
    // Reasoning effort the agent's process starts with (--effort); '' = the CLI's default.
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(input.effort) ? input.effort : '',
    permissionMode: String(input.permissionMode || 'default').trim(),
    allowedTools: list(input.allowedTools).slice(0, 40),
    disallowedTools: list(input.disallowedTools).slice(0, 40),
    askTools: list(input.askTools).slice(0, 60),
    mcpServers: cleanServers(input.mcpServers),
    // A team groups agents in the Crew tab and gives them a shared memory.
    team: TEAM_RE.test(String(input.team || '').trim()) ? String(input.team).trim() : '',
    teamName: String(input.teamName || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    // Where a generated agent came from (e.g. manifest:<id>), so a re-import
    // replaces only its own agents and never one written by hand.
    source: String(input.source || '').trim().slice(0, 120),
    // For a team made from a manifest: the step of its workflow this agent
    // plays (the manifest's agent id) and the manifest's path.
    role: String(input.role || '').trim().slice(0, 60),
    manifest: String(input.manifest || '').trim().slice(0, 400),
    // Position within a team: a pipeline reads in the order it runs.
    order: Number.isFinite(Number(input.order)) && String(input.order).trim() !== '' ? Number(input.order) : null,
    prompt: String(input.prompt || '').replace(/\r\n/g, '\n').trim().slice(0, 20000),
  };
}

function serialise(agent) {
  const head = [
    `name: ${agent.name}`,
    `kind: ${agent.kind}`,
    `glyph: ${agent.glyph}`,
    `description: ${agent.description}`,
    `model: ${agent.model}`,
    `effort: ${agent.effort || ''}`,
    `permissionMode: ${agent.permissionMode}`,
    `allowedTools: ${agent.allowedTools.join(', ')}`,
    `disallowedTools: ${agent.disallowedTools.join(', ')}`,
    `askTools: ${agent.askTools.join(', ')}`,
    `mcpServers: ${agent.mcpServers.join(', ')}`,
    `team: ${agent.team}`,
    `teamName: ${agent.teamName}`,
    `source: ${agent.source}`,
    `order: ${agent.order === null ? '' : agent.order}`,
    `role: ${agent.role}`,
    `manifest: ${agent.manifest}`,
  ];
  return `---\n${head.join('\n')}\n---\n\n${agent.prompt}\n`;
}

function parse(text, id) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fields = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const at = line.indexOf(':');
      if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  return clean({ ...fields, prompt: m ? m[2] : text }, id);
}

class AgentStore {
  constructor() {
    this.dir = DIR;
  }

  /** Create the folder and the built-in definitions the first time through. */
  ensure() {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const def of DEFAULTS) {
      const file = path.join(this.dir, `${def.id}.md`);
      if (!fs.existsSync(file)) fs.writeFileSync(file, serialise(clean(def, def.id)));
    }
  }

  list() {
    this.ensure();
    const order = { persona: 0, memory: 1, interpreter: 2, planner: 3, builder: 4, verifier: 5, custom: 6 };
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.md') && ID_RE.test(f.slice(0, -3)))
      .map((f) => this.get(f.slice(0, -3)))
      .filter(Boolean)
      .sort(
        (a, b) =>
          (a.team || '').localeCompare(b.team || '') ||
          order[a.kind] - order[b.kind] ||
          (a.order ?? 1e9) - (b.order ?? 1e9) ||
          a.name.localeCompare(b.name),
      );
  }

  get(id) {
    if (!ID_RE.test(String(id))) return null;
    try {
      const agent = parse(fs.readFileSync(path.join(this.dir, `${id}.md`), 'utf8'), id);
      return { ...agent, builtin: DEFAULTS.some((d) => d.id === id) };
    } catch {
      return null;
    }
  }

  /**
   * The instructions an agent is actually started with: the crew's shared
   * identity first, then its own role.
   *
   * The identity is the Persona agent's text. Putting it in front of every
   * agent is what makes ten separate processes one crew -- the same values,
   * the same voice -- without copying it into ten files that would drift apart.
   * The role is stated to win wherever the two seem to differ: an identity must
   * never soften a limit ("warm" does not mean the Verifier passes weak work).
   */
  promptFor(agent) {
    const all = this.list();
    const persona = all.find((a) => a.kind === 'persona');
    // The team's shared memory: the rules, lessons and history every member of
    // that team must start from (a brand's voice and rules, a platform's quirks).
    const memory = agent.team && agent.kind !== 'memory' ? all.find((a) => a.kind === 'memory' && a.team === agent.team) : null;
    if (agent.kind === 'persona') return persona && persona.prompt ? `${persona.prompt}\n\n${PERSONA_DIRECT}` : agent.prompt;
    const parts = [];
    if (persona && persona.prompt) parts.push('# The crew you are part of', persona.prompt);
    if (memory && memory.prompt) {
      parts.push(
        `# Your team: ${memory.teamName || memory.team}`,
        'This is what your team knows and has decided. Follow its rules in everything you produce for the team. Where it describes a voice or style for published work, that is the voice of what you write for the brand; the crew identity above is how you talk to the owner.',
        memory.prompt,
      );
    }
    if (parts.length === 0) return agent.prompt;
    parts.push(
      '# Your role',
      'The identity and team knowledge above shape how you work. The role below is what you do; its rules and limits come first wherever they seem to differ.',
      agent.prompt,
    );
    return parts.join('\n\n');
  }

  /** The definition a mission uses for a role: the one asked for, else the first of that kind. */
  forKind(kind, preferredId) {
    const preferred = preferredId ? this.get(preferredId) : null;
    if (preferred) return preferred;
    // The general one first (its id is its kind), so adding a specialist of the
    // same kind never changes which agent a mission falls back to.
    const general = this.get(kind);
    if (general && general.kind === kind) return general;
    return this.list().find((a) => a.kind === kind) || null;
  }

  /** Create or replace. A new definition takes its id from its name. */
  save(input, id) {
    this.ensure();
    let target = id;
    if (!target) {
      const baseId = slugify(input.name) || 'agent';
      target = baseId;
      for (let n = 2; fs.existsSync(path.join(this.dir, `${target}.md`)); n++) target = `${baseId.slice(0, 36)}-${n}`;
    }
    if (!ID_RE.test(target)) throw new Error(`not a valid agent id: ${target}`);
    const agent = clean(input, target);
    if (!agent.prompt) throw new Error('an agent needs instructions');
    fs.writeFileSync(path.join(this.dir, `${target}.md`), serialise(agent));
    return this.get(target);
  }

  /**
   * Delete a definition. A built-in is not removed but put back as shipped --
   * the mission engine needs one of each role to exist.
   */
  remove(id) {
    if (!ID_RE.test(String(id))) return false;
    const file = path.join(this.dir, `${id}.md`);
    const builtin = DEFAULTS.find((d) => d.id === id);
    if (builtin) {
      fs.writeFileSync(file, serialise(clean(builtin, id)));
      return true;
    }
    try {
      fs.unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { AgentStore, KINDS, GLYPHS };
