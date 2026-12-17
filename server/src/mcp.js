'use strict';

/**
 * Which MCP servers an agent is started with.
 *
 * Left alone, every `claude` process gets every server configured on the
 * computer: the Market Analyst's trading tools would also be in the Laravel
 * Builder's hands. An agent definition names the servers it should have, and
 * this turns that list into how the process is started.
 *
 * Two mechanisms, both verified against the CLI (2.1.331):
 *
 *  - **Strict list.** `--strict-mcp-config --mcp-config <file>` starts the
 *    process with exactly the servers in the file. Nothing else exists for it.
 *    This is the strong form, and the one used whenever it can be.
 *  - **Deny by name.** `--disallowedTools mcp__<server>` removes one server's
 *    tools from a process that otherwise has everything.
 *
 * The strict list can only carry servers whose definition is on this computer
 * (in ~/.claude.json or the project's .mcp.json). The claude.ai connectors --
 * Docs, Gmail, Drive, Calendar -- live in the account, not in a file, and a
 * strict list would drop them. So an agent that needs one of those is started
 * without the strict list and has every server it was *not* given denied by
 * name instead. That form is weaker: a server added to the computer later is
 * not on the deny list until the agent is next started.
 *
 * **Tentacode's own servers.** `~/.tentacode/mcp.json` (same `mcpServers` shape) holds servers
 * that exist only for agents here: a browser for the QA Tester, say. They are in no Claude
 * Code configuration, so an ordinary session never starts them; an agent gets one only by
 * naming it. A strict list carries them like any local server. An agent that also needs a
 * claude.ai connector (the deny-by-name form) gets them through a plain `--mcp-config` file
 * added on top of everything else (`extra` below).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('./config');

const USER_CONFIG = path.join(os.homedir(), '.claude.json');
const OWN_CONFIG = path.join(config.DATA_DIR, 'mcp.json');
const CONNECTORS = ['claude.ai Claude Docs', 'claude.ai Gmail', 'claude.ai Google Drive', 'claude.ai Google Calendar'];
const FRESH_MS = 15000;

const pathKey = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
/** How the CLI spells a server in a tool name: `claude.ai Gmail` -> `mcp__claude_ai_Gmail`. */
const toolPrefix = (name) => `mcp__${String(name).replace(/[^A-Za-z0-9_-]/g, '_')}`;

let cache = { at: 0, user: {}, projects: {}, own: {} };

function readUserConfig() {
  if (Date.now() - cache.at < FRESH_MS) return cache;
  let user = {};
  const projects = {};
  try {
    const json = JSON.parse(fs.readFileSync(USER_CONFIG, 'utf8'));
    user = json.mcpServers || {};
    for (const [dir, cfg] of Object.entries(json.projects || {})) {
      if (cfg && cfg.mcpServers && Object.keys(cfg.mcpServers).length) projects[pathKey(dir)] = cfg.mcpServers;
    }
  } catch {
    /* no config, or unreadable: no local servers */
  }
  let own = {};
  try {
    own = JSON.parse(fs.readFileSync(OWN_CONFIG, 'utf8')).mcpServers || {};
  } catch {
    /* no Tentacode-level servers */
  }
  cache = { at: Date.now(), user, projects, own };
  return cache;
}

/** Server definitions an agent started in `cwd` can be given: user-level, Tentacode's own, then that folder's. */
function localServers(cwd) {
  const { user, projects, own } = readUserConfig();
  const out = { ...user, ...own };
  if (cwd) {
    Object.assign(out, projects[pathKey(cwd)] || {});
    try {
      const file = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8'));
      Object.assign(out, file.mcpServers || {});
    } catch {
      /* the project has no .mcp.json */
    }
  }
  return out;
}

/** Every server an agent could be given here, for the editor to offer. */
function knownServers(cwd) {
  return [
    ...Object.keys(localServers(cwd)).map((name) => ({ name, where: name in readUserConfig().own ? 'Tentacode only' : 'this computer' })),
    ...CONNECTORS.map((name) => ({ name, where: 'claude.ai connector' })),
  ];
}

/**
 * @param {string[]} wanted `['*']`, `['none']`, or server names
 * @param {string|null} cwd
 * @returns {{ strict: boolean, servers: object|null, deny: string[], unknown: string[], extra?: object }}
 *   `strict` with `servers` to write as the process's whole MCP config, or
 *   `deny` to add to its disallowed tools. `unknown` are names that matched
 *   nothing, kept for the caller to report. `extra` (deny form only) are
 *   Tentacode's own servers the agent named, to add with `--mcp-config`.
 */
function planMcp(wanted, cwd) {
  const names = (Array.isArray(wanted) ? wanted : []).map((n) => String(n).trim()).filter(Boolean);
  if (names.length === 0 || names.includes('*')) return { strict: false, servers: null, deny: [], unknown: [] };
  if (names.some((n) => same(n, 'none'))) return { strict: true, servers: {}, deny: [], unknown: [] };

  const local = localServers(cwd);
  const localNames = Object.keys(local);
  const wantsLocal = localNames.filter((l) => names.some((n) => same(n, l)));
  const wantsConnector = CONNECTORS.filter((c) => names.some((n) => same(n, c)));
  const unknown = names.filter((n) => !localNames.some((l) => same(n, l)) && !CONNECTORS.some((c) => same(n, c)));

  if (wantsConnector.length === 0) {
    const servers = {};
    for (const name of wantsLocal) servers[name] = local[name];
    return { strict: true, servers, deny: [], unknown };
  }
  const deny = [
    ...localNames.filter((l) => !wantsLocal.includes(l)),
    ...CONNECTORS.filter((c) => !wantsConnector.includes(c)),
  ].map(toolPrefix);
  const { own } = readUserConfig();
  const extra = {};
  for (const name of wantsLocal) if (name in own) extra[name] = own[name];
  return { strict: false, servers: null, deny, unknown, extra };
}

module.exports = { planMcp, knownServers, localServers, toolPrefix, CONNECTORS };
