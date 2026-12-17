'use strict';

/**
 * Puts the work inventory and the agent roster inside the framework document,
 * so there is one file to read before agents are developed.
 *
 *   node merge-into-framework.js <framework.html> <inventory.html>
 *
 * The inventory page comes from build-doc.js (figures counted from the
 * conversation logs). Its sections are placed where they belong in the
 * framework's argument, every section is renumbered, the contents list is
 * rebuilt, and each cross-reference written as
 *
 *     <a class="ref" href="#roster">section 0</a>
 *
 * gets the number its target ended up with. Safe to run again: the sections it
 * inserted last time are removed first, so regenerating the inventory after
 * more work has been done only replaces them.
 */

const fs = require('fs');

const [, , FRAMEWORK, INVENTORY] = process.argv;
if (!FRAMEWORK || !INVENTORY) {
  console.error('usage: node merge-into-framework.js <framework.html> <inventory.html>');
  process.exit(1);
}

/** Inventory section id -> the framework section it goes in front of. */
const PLACE = {
  method: 'agent-anatomy',
  apps: 'agent-anatomy',
  activities: 'agent-anatomy',
  stack: 'agent-anatomy',
  workflows: 'agent-anatomy',
  roster: 'mission',
  crews: 'communication',
  mcp: 'cost',
  decisions: 'sources',
};

const NAV = [
  ['Overview', ['why', 'status', 'concepts', 'architecture']],
  ['The work to be divided', ['method', 'apps', 'activities', 'stack', 'workflows']],
  ['Agentic engineering', ['agent-anatomy', 'agent-rules', 'agent-file', 'roles', 'roster']],
  ['Workflow engineering', ['mission', 'states', 'patterns', 'workflow-defs', 'verification', 'crews', 'communication', 'research', 'social-ops']],
  ['Operating it', ['permissions', 'mcp', 'cost', 'storage', 'updates', 'observe', 'howto']],
  ['Reference', ['api', 'limits', 'roadmap', 'decisions', 'sources']],
];
/** Shorter names for the contents list where the heading is long. */
const SHORT = {
  'agent-rules': 'Design rules',
  apps: 'Every app and line of work',
  roster: 'The agents required',
  crews: 'Which agents work together',
};

const EXTRA_CSS = `
  /* inventory styles */
  .mini { font-size: 12px; color: var(--faint); }
  td.num { text-align: right; }
  th.r { text-align: right; }
  tr.sep td { padding-top: 22px; font: 700 10.5px var(--sans); letter-spacing: .16em; text-transform: uppercase; color: var(--faint); border-bottom: 1px solid var(--mid); }
  table.wide { max-width: none; }
  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; max-width: 940px; margin: 14px 0 6px; }
  .stat { padding: 12px 14px; border: 1px solid var(--line); border-radius: 4px; background: var(--raised); }
  .stat b { display: block; font: 600 22px var(--mono); }
  .stat span { font-size: 12px; color: var(--faint); }
  @media (max-width: 980px) { .stats { grid-template-columns: repeat(2, 1fr); } }
`;

let doc = fs.readFileSync(FRAMEWORK, 'utf8');
const inventory = fs.readFileSync(INVENTORY, 'utf8');

// What the last run inserted, and the old decorative numbered rules.
doc = doc.replace(/<!-- merged:start [\w-]+ -->[\s\S]*?<!-- merged:end -->\n*/g, '');
doc = doc.replace(/<!-- =+ \d+ -->\n/g, '');

if (!doc.includes('/* inventory styles */')) doc = doc.replace('</style>', `${EXTRA_CSS}</style>`);

const sections = new Map();
for (const m of inventory.matchAll(/<section id="([\w-]+)">[\s\S]*?<\/section>/g)) sections.set(m[1], m[0]);
for (const id of Object.keys(PLACE)) {
  if (!sections.has(id)) throw new Error(`the inventory page has no "${id}" section`);
}

// Insert, keeping the inventory's own order within each insertion point.
const byTarget = new Map();
for (const [id, target] of Object.entries(PLACE)) {
  if (!byTarget.has(target)) byTarget.set(target, []);
  byTarget.get(target).push(id);
}
for (const [target, ids] of byTarget) {
  const marker = `<section id="${target}">`;
  if (doc.split(marker).length !== 2) throw new Error(`expected exactly one ${marker}`);
  const block = ids.map((id) => `<!-- merged:start ${id} -->\n${sections.get(id)}\n<!-- merged:end -->\n\n`).join('');
  doc = doc.replace(marker, `${block}${marker}`);
}

// Number every section in the order it now appears.
const number = new Map();
const title = new Map();
let n = 0;
doc = doc.replace(/<section id="([\w-]+)">([\s\S]*?)<\/section>/g, (whole, id, body) => {
  n += 1;
  const label = String(n).padStart(2, '0');
  number.set(id, n);
  const h2 = /<h2><span class="n">\d+<\/span>([\s\S]*?)<\/h2>/.exec(body);
  if (!h2) throw new Error(`section "${id}" has no numbered heading`);
  title.set(id, h2[1].replace(/<span class="st[^>]*>[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '').trim());
  return `<section id="${id}">${body.replace(/<h2><span class="n">\d+<\/span>/, `<h2><span class="n">${label}</span>`)}</section>`;
});

// Cross-references take the number their target was given.
let refs = 0;
doc = doc.replace(/<a class="ref" href="#([\w-]+)">([^<]*)<\/a>/g, (whole, id, text) => {
  if (!number.has(id)) throw new Error(`a reference points at "#${id}", which is not a section`);
  refs += 1;
  const word = /^(Sections?|sections?)\b/.exec(text);
  return `<a class="ref" href="#${id}">${word ? `${word[1]} ` : ''}${number.get(id)}</a>`;
});

// The contents list.
const listed = new Set(NAV.flatMap(([, ids]) => ids));
for (const id of number.keys()) if (!listed.has(id)) throw new Error(`section "${id}" is not in the contents list`);
const nav = NAV.map(
  ([group, ids]) =>
    `  <h4>${group}</h4>\n` +
    ids
      .map((id) => {
        if (!number.has(id)) throw new Error(`the contents list names "${id}", which is not in the document`);
        return `  <a href="#${id}"><span>${String(number.get(id)).padStart(2, '0')}</span>${SHORT[id] || title.get(id)}</a>`;
      })
      .join('\n'),
).join('\n\n');
doc = doc.replace(
  /<nav>[\s\S]*?<\/nav>/,
  `<nav>\n  <div class="brand">TENTACODE</div>\n  <div class="sub">Agent Orchestration Framework<br />Technical documentation · v0.6</div>\n\n${nav}\n</nav>`,
);

fs.writeFileSync(FRAMEWORK, doc);
console.log(`merged ${sections.size} inventory sections; ${n} sections in all; ${refs} cross-references numbered`);
for (const [group, ids] of NAV) console.log(`  ${group}: ${ids.map((id) => `${number.get(id)} ${id}`).join(', ')}`);
