'use strict';

/**
 * Builds an agent team from a pipeline manifest.
 *
 *   node scripts/import-manifest.js <manifest.json> [--config <deployment.json>] [--prefix <id>] [--dry-run]
 *
 * A manifest describes one operations pipeline on a third-party service -- a
 * Facebook Page, a store, a social account -- as agents with instructions,
 * guardrails, typed artifacts and owner gates (format: manifest_version 1.0,
 * e.g. Documents/PROJECTS/Tentacit/automation/manifest.json). The manifest stays
 * the source of truth; this turns it into Tentacode agent files:
 *
 *  - one team (the manifest's id) holding every agent, shown together in the Crew tab;
 *  - a team memory agent from `shared_context` (brand rules, banned material,
 *    lessons, history), which Tentacode places in front of every member's
 *    instructions -- so a rule is changed in one place;
 *  - one agent per manifest agent: a platform-neutral description of its role,
 *    then the manifest's own instructions, guardrails, inputs, outputs and
 *    output schemas;
 *  - limits worked out from the tools the manifest gives each agent (below),
 *    and the owner's approval enforced by the harness, not only asked for.
 *
 * A deployment file beside the manifest (`tentacode.json`) supplies `${CONFIG}`
 * values that may not live in the manifest, and extra lessons. Values left
 * unset are written as "not configured: ask the owner", never guessed.
 *
 * Re-running replaces this manifest's agents (and removes any it no longer
 * lists). It never touches an agent it did not make. Edits belong in the
 * manifest, then a re-import.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentStore } = require('../src/agents');

const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const manifestPath = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--config' && args[args.indexOf(a) - 1] !== '--prefix');
if (!manifestPath) {
  console.error('usage: node scripts/import-manifest.js <manifest.json> [--config <deployment.json>] [--prefix <id>] [--dry-run]');
  process.exit(1);
}
const manifestFile = path.resolve(manifestPath);
const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
if (String(m.manifest_version) !== '1.0') throw new Error(`unsupported manifest_version ${m.manifest_version}`);
const deployFile = value('--config') ? path.resolve(value('--config')) : path.join(path.dirname(manifestFile), 'tentacode.json');
const deploy = fs.existsSync(deployFile) ? JSON.parse(fs.readFileSync(deployFile, 'utf8')) : {};
const team = String(m.id).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60);
const prefix = (value('--prefix') || deploy.prefix || team.split('-')[0]).toLowerCase();
const teamName = deploy.team_name || m.name;
const source = `manifest:${m.id}`;
const N = (s) => String(s || '').trim();

// ------------------------------------------------------------------ config
const conf = { RUNS_DIR: { default: path.join(path.dirname(manifestFile), 'runs').replace(/\\/g, '/'), description: 'One folder per post or change; the agents pass artifacts through it.' }, ...(m.config || {}) };
const values = {};
for (const [k, spec] of Object.entries(conf)) {
  const v = deploy.config && deploy.config[k] !== undefined ? deploy.config[k] : spec && spec.default;
  values[k] = v === null || v === undefined || v === '' ? null : String(v);
}
const resolve = (text, depth = 0) =>
  String(text).replace(/\$\{([A-Z0-9_]+)\}/g, (whole, k) => {
    if (!(k in values)) return whole;
    if (values[k] === null) return `[${k}: not configured -- ask the owner]`;
    let v = values[k].replace(/^~(?=[\\/])/, os.homedir().replace(/\\/g, '/'));
    if (depth < 4) v = resolve(v, depth + 1);
    return v;
  });
const R = (x) => resolve(typeof x === 'string' ? x : JSON.stringify(x));

// ------------------------------------------------------------- the roles
/**
 * What each role is, whatever the service. The manifest's instructions say how
 * it is done for this brand and platform; this says what the job is, so the
 * same team shape serves a Page, an account makeover, a store or any network.
 */
const ROLES = {
  planner: 'You decide what happens next on the account: the next post, or the next change to a profile or page. You plan; you do not write the final words, gather facts or touch the account.',
  researcher: 'You supply facts, quotes and references that can be traced to a real source, and you reject what cannot. Nothing you hand on is a guess.',
  copywriter: 'You write the exact words that will appear in public -- captions, card text, bios, descriptions -- in the brand voice, using only verified facts.',
  designer: 'You turn approved words into images: you render them yourself or write precise prompts for an image model. You never invent text or logos that were not given to you.',
  image_generator: 'You obtain images from an image model for each prompt. When the model is used by hand, you hand the prompts to the owner and wait for the files. You do not judge quality.',
  asset_fixer: 'You make pictures ready to upload: the real logo, the right size, the right order, in the folder the browser operator reads from. Mechanical work only: you never change wording.',
  brand_guard: 'You inspect everything before the owner sees it -- text, images, logos, layout -- against the brand rules, and route every problem to the agent that can fix it. Passing means "ready to show the owner", never "approved".',
  publisher: 'You carry out an approved change on the third-party account exactly as approved: a new post, an edit to a live one, or a profile or page setting such as a bio, a picture, a cover or a link. You act through the browser operator, and every step that commits something waits for the owner.',
  post_checker: 'You prove that what is live matches what was approved -- who it was posted as, who can see it, every picture and word -- and that nothing appeared where it must not. Then you leave the browser as you found it. You change nothing.',
  post_editor: 'You turn the owner\'s request to change something already live into an exact plan: which item, which steps, and what will be lost. You only look; the change itself is carried out by the publisher after the owner approves the plan.',
  brand_memory: 'You keep the team\'s shared memory current: rules the owner gives, lessons about the platform, and the history of what was published. Nothing is removed without the owner saying so.',
  engagement: 'You read what people say in reply and draft answers in the brand voice for the owner to approve. You post nothing yourself.',
  insights: 'You measure how published work did and report it plainly, so planning can learn from it.',
};
const GLYPH = { planner: '◈', researcher: '○', copywriter: '□', designer: '■', image_generator: '△', asset_fixer: '▲', brand_guard: '◇', publisher: '●', post_checker: '◇', post_editor: '◆', brand_memory: '✦', engagement: '○', insights: '△' };

const NO_EDIT = ['Edit', 'NotebookEdit'];
const NO_SHELL = ['Bash', 'PowerShell'];
const NO_WEB = ['WebSearch', 'WebFetch'];
const both = (...patterns) => patterns.flatMap((p) => [`Bash(${p})`, `PowerShell(${p})`]);
const cmd = (...commands) => both(...commands.flatMap((c) => [`${c}:*`, `${c} *`]));
const NO_SHIPPING = cmd('git push', 'ssh', 'scp');
/** The browser operator's "this step commits something" flag. Verified: a leading-wildcard rule catches it anywhere in a command. */
const COMMIT = both('*--approved*');
/**
 * Who approves the publisher's committing steps. "each" (the default): every
 * one stops for the owner. "gate": the owner's approval of the package at the
 * Tentacode gate covers the steps that carry out exactly that package.
 */
const commitAtGate = deploy.commit_approval === 'gate';
/** Teams that act through the browser operator get its approval rules; other teams are not told about it. */
const usesOperator = (m.tools || []).some((t) => t.id === 'workm8_operate');
/** Reusable recipes for a kind of run (tentacode.json "templates"), folders beside the manifest. */
const templates = (deploy.templates || []).map((t) => ({ ...t, dir: path.join(path.dirname(manifestFile), t.path).replace(/\\/g, '/') }));
const TEMPLATE_ROLES = new Set(['planner', 'researcher', 'copywriter', 'designer', 'asset_fixer', 'brand_guard', 'publisher', 'post_checker']);

function modelFor(a) {
  const hint = `${a.model_hint || ''} ${a.kind || ''}`.toLowerCase();
  if (/opus|high-reasoning/.test(hint)) return 'opus';
  if (/haiku/.test(hint) || /script|tool_runner/.test(a.kind || '')) return 'haiku';
  return 'sonnet';
}

/**
 * A write rule for one folder, in the form the CLI matches on Windows:
 * `C:/a/b` becomes `//c/a/b/**` (verified; `//C:/a/b/**` does not match).
 */
function folderRule(dir) {
  const p = String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
  const unix = /^[A-Za-z]:\//.test(p) ? `/${p[0].toLowerCase()}${p.slice(2)}` : p;
  return `Edit(/${unix}/**)`;
}

// A ban under a folder, same path form as folderRule: Read(//c/a/b/<glob>), e.g. glob "**/hidden/**";
// tool 'Edit' bans writes there.
function readRule(dir, glob, tool = 'Read') {
  const p = String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
  const unix = /^[A-Za-z]:\//.test(p) ? `/${p[0].toLowerCase()}${p.slice(2)}` : p;
  return `${tool}(/${unix}/${String(glob).replace(/^\/+/, '')})`;
}

/** Limits from the tools the manifest gives the agent. */
function limitsFor(a) {
  const tools = (a.tools || []).map(String);
  const uses = (t) => tools.some((x) => x.split(' ')[0] === t);
  const readOnlyOperator = tools.some((x) => /workm8_operate.*read-only/.test(x));
  const shell = ['svg_render', 'logo_fix', 'image_ops', 'workm8_operate'].some(uses) || a.id === 'brand_memory';
  const web = uses('web_search') || uses('web_fetch');
  const disallowed = [...NO_SHIPPING];
  const ask = [];
  if (!shell) disallowed.push(...NO_SHELL);
  if (!web) disallowed.push(...NO_WEB);
  // Inspectors write their report and nothing else.
  if (a.id === 'brand_guard' || a.id === 'post_checker' || a.inspector === true) disallowed.push(...NO_EDIT);
  if (uses('workm8_operate')) {
    // Only the publisher commits anything, and only what the owner approved:
    // step by step, or (commit_approval "gate") the whole package at the gate.
    if (a.id === 'publisher' && !readOnlyOperator) {
      if (!commitAtGate) ask.push(...COMMIT);
    } else disallowed.push(...COMMIT);
  }
  const allowed = [];
  let mode = 'auto';
  if (!shell) {
    // Agents that only produce documents write freely in the run folder and
    // nowhere else: any other write stops and asks the owner. (Verified: with
    // Write but no Edit, an inspector told to change a file used Write.)
    mode = 'default';
    allowed.push(folderRule(resolve('${RUNS_DIR}')));
    if (web) allowed.push('WebSearch', 'WebFetch');
  }
  // The memory is the team's rulebook: every change to it is shown to the owner.
  if (a.id === 'brand_memory') {
    mode = 'default';
    allowed.length = 0;
  }
  return { disallowedTools: [...new Set(disallowed)], askTools: ask, allowedTools: allowed, permissionMode: mode };
}

// ------------------------------------------------------------ team memory
const sc = m.shared_context || {};
const extraLessons = (deploy.extra_lessons || []).map(String);
const configLines = Object.entries(conf).map(([k, spec]) => `- ${k} = ${values[k] === null ? '(not configured: ask the owner)' : resolve(`\${${k}}`)}${spec && spec.description ? ` -- ${spec.description}` : ''}`);
const memoryPrompt = [
  `${teamName}. ${R(m.summary || '')}`,
  `The source of truth for this team is ${manifestFile.replace(/\\/g, '/')}. This memory is generated from its shared_context; changes go there (through the Brand memory keeper), then the team is re-imported.`,
  '## Rules',
  ...(sc.brand_rules || []).map((r) => `- ${R(r)}`),
  sc.banned_quotes && sc.banned_quotes.length ? '## Material that must never be used' : null,
  ...(sc.banned_quotes || []).map((q) => `- "${q.text}" (usually credited to ${q.usually_credited_to}): ${q.why}`),
  `## ${m.lessons_title || 'What the team has learned about the platform'}`,
  ...(sc.lessons || []).map((l) => `- ${R(l)}`),
  ...extraLessons.map((l) => `- ${R(l)}`),
  sc.past_posts && sc.past_posts.length ? '## Published so far' : null,
  ...(sc.past_posts || []).map((p) => `- ${p.date}: ${p.topic} (${p.format})`),
  '## Settings',
  ...configLines,
  '## How the team works',
  `- Agents hand work to each other as files: one folder per ${m.unit || 'post or change'}, ${resolve('${RUNS_DIR}')}/<slug>/, holding <artifact>.json files (${(m.artifacts || []).map((x) => x.id).join(', ')}). Read your inputs there; write every output there, matching its schema.`,
  `- Owner approval: ${(m.gates || []).map((g) => `${g.id} (${(g.shows || []).join(', ')})`).join('; ')}. ${!usesOperator ? 'Nothing passes a gate without the owner approving it in Tentacode.' : commitAtGate ? "Only the Publisher may run a browser-operator command with --approved, and only to carry out a package the owner approved at the gate (publish_package.json carries the approval and its content_hash)." : "In Tentacode, any browser-operator command that carries --approved stops and waits for the owner, whatever else is allowed. Never add --approved without the owner's explicit yes in this conversation."}`,
  templates.length ? '## Templates' : null,
  ...templates.map((t) => `- ${t.name} (${t.id}): ${t.dir}/template.json -- use for ${t.use_when}.`),
  `- Loop limits: ${JSON.stringify((m.workflow && m.workflow.loop_limits) || {})}.`,
]
  .filter((x) => x !== null)
  .join('\n');

// ----------------------------------------------------------------- agents
const toolText = new Map((m.tools || []).map((t) => [t.id, `${t.id} (${t.kind}${t.side_effects ? `; ${t.side_effects}` : ''}): ${R(t.description)}`]));
const artifactSchema = new Map((m.artifacts || []).map((x) => [x.id, x]));
const idFor = (manifestId) => `${prefix}-${manifestId.replace(/_/g, '-')}`.slice(0, 40);

const defs = [
  {
    id: `${prefix}-memory`.slice(0, 40),
    name: `${teamName} memory`.slice(0, 60),
    kind: 'memory',
    glyph: '✦',
    description: `What every ${teamName} agent knows: rules, banned material, platform lessons, history. Generated from the manifest.`,
    model: 'haiku',
    permissionMode: 'default',
    disallowedTools: ['Edit', 'Write', 'NotebookEdit', ...NO_SHELL],
    askTools: [],
    mcpServers: ['none'],
    team,
    teamName,
    source,
    manifest: manifestFile.replace(/\\/g, '/'),
    prompt: memoryPrompt,
  },
];

for (const [index, a] of (m.agents || []).entries()) {
  const lim = limitsFor(a);
  const outs = (a.outputs || []).map((o) => String(o).replace(/\s*\(.*\)$/, '').replace(/\?$/, ''));
  const schemas = outs.filter((o) => artifactSchema.has(o)).map((o) => `- ${o}: ${artifactSchema.get(o).description}\n  ${JSON.stringify(artifactSchema.get(o).schema)}`);
  const tools = (a.tools || []).map((t) => toolText.get(String(t).split(' ')[0]) || String(t));
  const off = a.phase && a.phase !== 'v1';
  const prompt = [
    ROLES[a.id] || N(a.role_summary),
    off ? `This role belongs to phase ${a.phase} of the pipeline and is not switched on yet. If you are started, say so, and do only what the owner asks you to try.` : null,
    `## Your job: ${a.name}\n${R(a.goal)}`,
    `## How to do it\n${R(a.instructions)}`,
    a.guardrails && a.guardrails.length ? `## Never\n${a.guardrails.map((g) => `- ${R(g)}`).join('\n')}` : null,
    `## Inputs\n${(a.inputs || []).map((i) => `- ${i}`).join('\n')}`,
    `## Outputs\nWrite each of these to the run folder as <name>.json:\n${outs.map((o) => `- ${o}`).join('\n')}${schemas.length ? `\nSchemas:\n${schemas.join('\n')}` : ''}`,
    `## Tools in this pipeline\n${tools.map((t) => `- ${t}`).join('\n')}`,
    a.id === 'publisher' && commitAtGate
      ? "## The approval gate in Tentacode\nThe owner approves the whole package at the gate in Tentacode; publish_package.json then carries approval.content_hash. That approval is your yes for the steps that carry out exactly that package on the Page, so you run them with --approved without asking again. Before you start, check the approval's content_hash matches the package. Before each committing step, look again and confirm the page still shows exactly the approved pictures, caption and audience; look and act in the same command, and click committing buttons by their exact visible text ({\"action\":\"click\",\"find\":\"Post\"}). Anything the package does not cover -- another post, a setting, deleting or editing something, switching profiles -- is not approved: stop and say what you need."
      : a.id === 'publisher'
        ? '## The approval gate in Tentacode\nBefore any step that commits something, show the owner what will go out: the preview sheet path, the caption, the picture count and order, and the package content_hash. Then stop and wait. Only after the owner says yes in this conversation may you run a step with --approved, and that step will still stop for the owner to allow it. If anything differs from what was approved, start over at the preview.'
        : null,
    templates.length && TEMPLATE_ROLES.has(a.id)
      ? `## Templates\nWhen the owner's request names a template, or plainly fits one, read its template.json first and do your part as it says (the "steps" entry for your role); change only what the request asks to change.\n${templates.map((t) => `- ${t.name}: ${t.dir}/template.json -- for ${t.use_when}.`).join('\n')}`
      : null,
    a.done_when ? `## Done when\n${R(a.done_when)}` : null,
  ]
    .filter(Boolean)
    .join('\n\n');
  defs.push({
    id: idFor(a.id),
    name: a.name,
    kind: 'custom',
    glyph: a.glyph || GLYPH[a.id] || '○',
    description: `${off ? `[${a.phase}, off] ` : ''}${R(a.goal)}`.slice(0, 300),
    model: modelFor(a),
    // "effort" in the manifest (low ... max) starts the agent's process with --effort.
    effort: a.effort || '',
    // "mcp_servers" names the MCP servers this agent is given; none unless the manifest says so.
    mcpServers: Array.isArray(a.mcp_servers) && a.mcp_servers.length ? a.mcp_servers.map(String) : ['none'],
    team,
    teamName,
    source,
    order: index + 1,
    role: a.id,
    manifest: manifestFile.replace(/\\/g, '/'),
    prompt,
    ...lim,
    // "cannot_read" / "cannot_write": paths inside the run folder this agent must never open / change
    // (e.g. hidden tests; the verified workspace). A deny rule wins over the run-folder write allowance.
    disallowedTools: [...new Set([
      ...lim.disallowedTools,
      ...(a.cannot_read || []).map((g) => readRule(resolve('${RUNS_DIR}'), g)),
      ...(a.cannot_write || []).map((g) => readRule(resolve('${RUNS_DIR}'), g, 'Edit')),
      // "cannot_use": tools this agent never gets, e.g. all but one tool of an MCP server it is given.
      ...(a.cannot_use || []).map(String),
    ])],
    // An agent that is given MCP servers may call their tools without stopping to ask each time
    // (minus whatever "cannot_use" names: a deny wins).
    allowedTools: [...new Set([
      ...(lim.allowedTools || []),
      ...(Array.isArray(a.mcp_servers) ? a.mcp_servers : []).filter((n) => String(n).toLowerCase() !== 'none')
        .map((n) => `mcp__${String(n).replace(/[^A-Za-z0-9_-]/g, '_')}`),
    ])],
  });
}

// ------------------------------------------------------------------ write
const store = new AgentStore();
const existing = store.list();
const clash = defs.filter((d) => {
  const e = existing.find((x) => x.id === d.id);
  return e && e.source !== source;
});
if (clash.length && !args.includes('--force')) {
  console.error(`these ids belong to agents not made from this manifest: ${clash.map((c) => c.id).join(', ')}\nUse --prefix to choose other ids, or --force to replace them.`);
  process.exit(1);
}
const stale = existing.filter((e) => e.source === source && !defs.some((d) => d.id === e.id));
console.log(`${teamName} (${team}): ${defs.length} agents from ${manifestFile}${fs.existsSync(deployFile) ? ` + ${deployFile}` : ''}`);
for (const d of defs) {
  console.log(`  ${d.id.padEnd(26)} ${d.kind.padEnd(7)} ${String(d.model).padEnd(7)} ${d.permissionMode.padEnd(11)} allow:${(d.allowedTools || []).length} ask:${d.askTools.length} deny:${d.disallowedTools.length} prompt:${d.prompt.length}`);
}
const unset = Object.entries(values).filter(([, v]) => v === null).map(([k]) => k);
if (unset.length) console.log(`  not configured (agents will ask the owner): ${unset.join(', ')}`);
if (args.includes('--dry-run')) {
  console.log('dry run: nothing written');
  process.exit(0);
}
for (const d of defs) store.save(d, d.id);
for (const e of stale) store.remove(e.id);
console.log(`written to ${store.dir}${stale.length ? `; removed ${stale.map((s) => s.id).join(', ')}` : ''}`);
