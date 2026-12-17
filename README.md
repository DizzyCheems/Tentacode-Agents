# TENTACODE

**Assemble agents from many providers into one engineering loop, and watch them work.**

Tentacode puts a strong model in the lead and cheaper models from other providers on the coding.
The lead plans and splits the work. Coders on DeepSeek, Gemini, Claude or a local Ollama model
build their parts at the same time. Every part is proved by a check that runs with no model in it,
and failures go back round the loop until they pass. The whole run is drawn live, and its cost is
counted per agent.

It runs on your own computer, as a desktop app or a local web app. It drives the `claude` CLI and
the other providers' own programs and APIs; your keys stay in a file on your machine.

---

## The loop

```
   request
      │
      ▼
  ┌────────┐   map of the code    ┌──────────────┐
  │  Lead  │ ◄──────────────────  │  code index  │   exact names and lines, no model
  │ (Opus) │                      └──────────────┘
  └───┬────┘
      │ dispatch: modules, each owning its files, each with a check
      ▼
  ┌─────────────────────── Scheduler (loop-mcp.js) ───────────────────────┐
  │  coder ─ coder ─ coder ─ coder ─ coder      DeepSeek · Gemini · Claude │
  │    │ edits its own files, runs its check, fixes what fails            │
  │    ▼                                                                  │
  │  PASS ──► handed back to the lead at once, while the rest is written   │
  │  FAIL ──► the coder again;  stuck ──► held for the lead, with why      │
  └───────────────────────────────┬────────────────────────────────────────┘
                                  │ every check again (no model) + the diff
                                  ▼
                       Lead reviews against the request
                       ── defect? ──► dispatch that module again
                       ── clean   ──► answer
```

What makes it a loop rather than a chain:

- **Checks, not opinions.** A module is done when its check (its tests, the build) exits 0, run by
  the Scheduler itself. A coder's own "done" is not the proof.
- **Failures come back with their evidence.** The failing output goes to the coder; a coder that
  cannot fix it goes to the lead with its report and the output, so the lead decides on facts.
- **Work overlaps.** Finished parts reach the lead while others are still being written, and a
  change the user asks for mid-work reaches the lead without stopping the coders.
- **Nothing is written twice by two coders.** Each module owns its files; the app refuses a plan
  with a file in two modules, and never starts two coders on the same file.

---

## Providers and their roles

| Provider | How Tentacode reaches it | Used as | You need |
|---|---|---|---|
| **Claude** (Fable, Opus, Sonnet, Haiku) | the `claude` CLI, your sign-in | the lead; Claude crew members; the progress desk (Haiku) | Claude Code installed and signed in |
| **DeepSeek** V4.1 flash | DeepSeek's API (OpenAI-compatible, with tool calls) | coders working as agents; the code map's file descriptions | an API key, pasted on the Keys page |
| **Gemini** (Hydrogen and others) through **Google AI Pro** | Google's Antigravity CLI (`agy`), unmodified, run headless | coders working as agents, with their own file tools | the `agy` program, signed in to your Google account |
| **Gemini** API | Google's OpenAI-compatible address | coders, before DeepSeek ("Gemini key coders") | a Gemini API key |
| **Ollama** (local or its cloud models) | Ollama's local server | the whole conversation, lead included; a DeepSeek fallback | Ollama running |

Choose them on two pages of the app:

- **Keys** (`/keys`): paste a key, see which models it can use, pick the coder and its model and
  effort. Keys are kept in `secrets.json` in the data folder and never sent anywhere else, returned
  by the API, or written to a log.
- **Crews** (`/crews`): what each crew is made of, the model of each Claude member, how many coders
  work at once, how the coders work, and the lead's effort.

A Gemini coder run through Antigravity has its command tool switched off: it reads and edits files
with its own tools, and the Scheduler runs the checks.

---

## Crews

Every conversation chooses a crew when it starts:

| Crew | Lead | Coders | How the work is done |
|---|---|---|---|
| **Worker coders** | the model you pick (Opus in the measurements below) | DeepSeek, or Gemini through Antigravity (Keys page) | modules dispatched to coder agents, everything below |
| **Gemini key coders** | the model you pick | Gemini through an API key, then DeepSeek | the same |
| **Claude crew** | the model you pick | Claude sub-agents (Haiku unless the Crews page says otherwise) | planner, coders, tester and reviewer as Claude agents |
| **One agent** | | | one agent does everything itself |

In a worker crew:

- **The lead plans from a map.** `map` gives it every source file with what it is for, what it
  exports and who uses it, read from the code by an index (no model, about a second for a project
  it has not seen and milliseconds after). It opens a file only to quote it.
- **The lead dispatches modules.** One call: each module owns its files, says which modules it comes
  after, and has a check (its own tests where they exist, or the project's build).
- **Coders are agents.** A coder reads what it needs (it is handed its own files and the code its
  task names), edits in place, runs its check and fixes what fails. It can change only the files its
  module owns and runs no command but its check.
- **The Scheduler runs the loop** (`server/src/loop-mcp.js`, an MCP server the lead and coders
  share): it starts coders as modules become free, runs checks, retries timeouts and unreachable
  services, holds a module whose coder cannot get it to pass (six failed checks, or two turns with
  no change and a report that the fault is elsewhere) for the lead, and judges modules that share
  one check together.
- **The lead reviews.** When every module passes, every check runs again and the lead gets the diff
  of what it has not seen yet. A defect is dispatched again to the same module.
- **A progress desk answers questions while the crew works.** A message sent during the work is
  answered in a few seconds by a small model (Haiku) from the crew's board, without interrupting
  the lead. A message that changes the work is passed to the lead mid-work instead.

### Measured

Four hard tasks, Opus lead with Gemini Hydrogen (low effort) coders, each scored by acceptance
checks the crew never saw, then two of them run again after the loop was tightened:

| Task | Time | Opus | Hidden checks |
|---|---|---|---|
| Spreadsheet formula engine, from an empty folder | 9m 56s, then **4m 05s** | $1.43, then **$1.08** | 56 of 56 both times |
| Split a 1,337-line module, behaviour unchanged | 5m 06s | $0.79 | 9 of 9 |
| A code scanner across ten languages | 8m 21s | $0.85 | 32 of 33 |
| A feature, while a project manager writes in five times | 5m 19s, then **4m 14s** | $1.24, then **$0.90** | 26 of 26 both times |

One run per task each way, so treat the times as indications. The scripts, task texts and
acceptance checks are in [bench/](bench/README.md).

---

## Other ways to assemble agents

**Missions** (the Crew tab). A planner turns a goal into tasks, each naming a builder and a check;
builders work in parallel on tasks whose files do not overlap; every finished task goes to a new
verifier that has not seen the builder's reasoning; a fail goes back to the same builder. Agents
are Markdown files in `~/.tentacode/agents/<id>.md` (frontmatter for settings, body for
instructions); twelve ship with the app (`server/src/agent-library.js`). Each agent's limits are
set by `disallowedTools`, `askTools` (approved by you every time, outranking "always allow" in your
own Claude settings), `allowedTools` and `mcpServers`.

**Teams and pipelines.** A team is built from a manifest (`server/scripts/import-manifest.js`) and
runs a request through its workflow (`server/src/pipelines.js`): agents and script steps, branches
that run in parallel, joins, gates where a person approves before anything goes out, and saved
routes ("pathways") for a kind of task.

**Side jobs.** A second agent started from inside a conversation, working in the same folder at
the same time; its report is handed to the conversation's agent with your next message.

The full design document, also served by the app at `/docs`, is
[docs/agent-orchestration-framework.html](docs/agent-orchestration-framework.html).

---

## Watching it work

- **Map.** Every agent's calls drawn live as they happen: **Graph** (the project as a force graph,
  sparks from each agent to the file it touches), **Cards** (one card per file or terminal with the
  write streaming in), **Flow** (agents, files and what imports them, left to right), **Lanes** (one
  lane per agent along its path), and **Loop** (lead, Scheduler, coders and checks of a crew).
- **Audit.** What every turn cost, per agent and per model, against what the same tokens would have
  cost on Opus alone, and every failed check kept for comparison.
- **Conversations.** Every Claude Code session on the machine, from any folder, read from its
  transcript: the full timeline with tool calls and sub-agents, every attached image in a gallery,
  grouped by the provider that served it. A conversation can be continued from here.

---

## Requirements

- Node.js 18 or later (developed against Node 24)
- Claude Code (`claude`) installed and signed in
- For other providers: a DeepSeek or Gemini API key, the Antigravity CLI, or Ollama (see above)

## Setup and run

```bash
npm run setup     # installs server/, web/ and desktop/ dependencies
```

**Development** (Vite with hot reload on 4518, the engine on 4517):

```bash
npm run dev
```

**Local web app** (one server, no dev tooling), then open http://localhost:4517:

```bash
npm run build
npm start
```

**Desktop app:**

```bash
npm run desktop        # build the interface, then open the app from source
npm run desktop:dist   # build desktop/release/Tentacode-Setup-<version>.exe
```

The desktop app is an Electron shell (`desktop/main.js`) around the same engine. It starts the
engine and stops it, and every agent it started, when the window closes. If an engine is already
running on 4517 it attaches to it instead. The installed app keeps its data in
`%APPDATA%\Tentacode`; logs are in `%APPDATA%\Tentacode\logs`.

**Updating an installed copy without reinstalling.** The engine (server, interface, docs, agents;
about 3 MB) can be replaced on its own:

```bash
npm run desktop:update -- --notes "what changed"   # deliver to the copy installed on this computer
npm run desktop:update -- --out <folder>            # or write it out for another computer
```

The app applies it on request or at its next start, and rolls back an update that does not start.
A change to `desktop/main.js`, or a new server library, needs `npm run desktop:dist`.

---

## Where things live

| What | Where |
|---|---|
| Keys | `~/.tentacode/secrets.json` |
| Coder settings, crew settings | `~/.tentacode/workers.json`, `crew.json` |
| Agents, missions, pipelines | `~/.tentacode/agents/`, `missions/`, `pipelines/` |
| Code maps and indexes of your projects | `~/.tentacode/maps/` |
| Conversation index and extracted images | `.cache/` (from source) or `%APPDATA%\Tentacode\cache` (installed) |
| Each crew run's plan, checks and coder log | `<cache>/runs/<run>.loop.json` and `.pool.jsonl` |

Tentacode never writes to `~/.claude`. It reads the transcripts there, following only what was
added to a file since it last looked, with one system watch on the folder.

Environment variables, all optional: `PORT` (4517), `HOST` (127.0.0.1), `CLAUDE_DIR` (`~/.claude`),
`TENTACODE_DATA_DIR` (`~/.tentacode`), `TENTACODE_CACHE_DIR`. A second engine for testing must have
its own port and its own data and cache folders.

---

## Layout

```
server/src/
  index.js          express + socket.io bootstrap
  routes.js         REST API
  runs.js           one conversation = one `claude` process (stream-json), its queue and audit
  chat-crew.js      the crews: members, the lead's instructions, the Scheduler's settings
  loop-mcp.js       the Scheduler (MCP server): plan, dispatch, checks, retries, verify, diff
  deep-agent.js     a coder as an agent on one module (chat-model tools, or a CLI program)
  deep-coder.js     the older coder: whole files against a test the lead wrote
  worker-mcp.js     the providers: HTTP (OpenAI-compatible) and CLI workers, prices
  code-index.js     the code index: definitions and their lines, imports, who uses what
  code-map.js       the lead's map, from the index
  progress.js       the progress desk
  keys.js, crew-page.js, keys.html, crews.html   the Keys and Crews pages
  agents.js, agent-library.js, missions.js       agents and missions
  pipelines.js, operator.js                      teams and their workflows
  audit.js          what every turn cost, per agent
  scanner.js, indexer.js, watcher.js, store.js   reading the conversations on disk
web/src/            the React interface (Map views, Loop view, Audit, Crew tab, conversations)
desktop/            the Electron shell, its build and the update scripts
docs/               the framework document
bench/              tests and measurements of the crew (see bench/README.md)
```

---

## Verifying

```bash
npm run verify:missions          # the mission loop with scripted agents, at no cost
npm run verify:agents -- <dir>   # starts every shipped agent on Haiku and checks its limits
npm run verify                   # with the engine running: socket and polling both deliver
npm run verify:ui                # drives the real interface in a headless browser
```

The crew's Scheduler, coders and progress desk have their own tests in
[bench/scheduler](bench/README.md), most of them with stand-in models and no cost.

---

## Limits

- **Coders share one folder.** Ownership of files keeps them apart; there is no private copy per
  coder. A Gemini coder through Antigravity uses its own file tools, so the app cannot block a write
  outside its files: it detects it after the turn and reports it to the coder and the lead.
- **Each Claude agent is a full session** and pays for its own starting context.
- **The lead is the expensive part.** In the measured runs its own planning and review were the
  largest share of the time.
- Windows is the platform it is built and tested on.
