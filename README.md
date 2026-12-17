# TENTACODE

A local web app for browsing **the images you've attached to your Claude Code sessions** and **tracking those conversations**.

It reads Claude Code's own session transcripts straight off disk — nothing is uploaded, nothing leaves your machine. Point it at `~/.claude/projects` and it builds a searchable index of every session, every turn, and every attached image.

---

## What it does

**Image gallery** — every image you've ever attached, across all projects, in one grid. Filter by provider, project, session, media type, or free-text; sort by date or size; open any image full-screen with metadata and a download button. Identical images are stored once and badged with how many places they appear in.

**Conversation tracking** — open any session to read its full timeline: your prompts, the model's replies, thinking blocks, tool calls and their results, and the images inline where they were attached. Subagent (sidechain) transcripts are merged in and tagged, so you can see the delegated work in context.

**Grouped by provider** — sessions are grouped by the model provider that served them (Claude, DeepSeek, Ollama, and others), and can be filtered down to a single provider from the sidebar. Provider is not recorded in the transcript, so it is inferred from the models that actually served turns — see [Provider detection](#provider-detection).

**Live updates, two ways** — a WebSocket pushes changes as they happen; if the socket can't connect or drops, the client automatically falls back to polling `/api/events` and catches up from a cursor. The header always shows which transport is currently carrying updates, so you're never guessing whether the view is stale.

---

## Requirements

- Node.js 18+ (developed against Node 24)
- A Claude Code installation with session history in `~/.claude/projects`

---

## Setup

```bash
cd "Agent Workspace"
npm run setup     # installs server/ and web/ dependencies
```

## Run

**Development** (Vite dev server with hot reload + API on port 4517):

```bash
npm run dev
```

Then open **http://localhost:4518**.

**Production** (single server, no dev tooling):

```bash
npm run build
npm start
```

Then open **http://localhost:4517**.

**Desktop app** (its own window, no browser or terminal):

```bash
npm run desktop        # build the UI, then open the app from source
npm run desktop:dist   # compile it: desktop/release/Tentacode-Setup-<version>.exe (installer)
                       #         and desktop/release/Tentacode-Portable-<version>.exe (single file)
```

The desktop app is an Electron shell (`desktop/main.js`) around the same server and UI:

- It starts the server as a child process and stops it — and every agent it started — when the
  window closes. If agents are mid-task it asks first.
- If a Tentacode server is already running on port 4517 (`npm start`), the window attaches to it
  instead of starting a second one, and leaves it running on quit.
- From source it shares this folder's `.cache/`. The installed app keeps its index and extracted
  images in `%APPDATA%\Tentacode\cache`, so its first launch re-indexes your transcripts.
- Logs: `%APPDATA%\Tentacode\logs\shell.log` (the shell) and `server.log` (the server).
- It needs the `claude` CLI installed, like the browser version; it is not bundled.

**Updating an installed copy without reinstalling.** The installed program is a shell (Electron,
370 MB) around an engine (server, interface, docs, agents; about 2 MB). A feature changes only the
engine, so:

```bash
npm run desktop:update -- --notes "what changed"   # deliver to the copy installed on this computer
npm run desktop:update -- --out <folder>            # or write it out, to copy to another computer's
                                                    # %APPDATA%\Tentacode\updates\incoming
```

The app shows "An update is ready" and applies it on request or at its next start; an update that
does not start is rolled back (`desktop/main.js`, "engine"). A change to `desktop/main.js` itself,
or a new server library, still needs `npm run desktop:dist`.

---

## Crew: several agents on one goal

The **Crew** tab is a small agent framework on top of the runs above. The full technical documentation
(also served by the app at `/docs`, and shown in its **Docs** tab) —
agent design, the mission loop, workflow patterns, what is built and what is planned — is
[docs/agent-orchestration-framework.html](docs/agent-orchestration-framework.html). The same document holds the
work inventory (every app and kind of request, counted from the conversation logs on this
machine), the MCP servers, and the roster of agents to develop. To refresh those figures:

```bash
node server/scripts/inventory/mine2.js <data-folder>       # read the logs (a few minutes)
node server/scripts/inventory/group.js <data-folder>       # group into lines of work
node server/scripts/inventory/build-doc.js <data-folder> docs <data-folder>/inventory.html
node server/scripts/inventory/merge-into-framework.js docs/agent-orchestration-framework.html <data-folder>/inventory.html
```

Use a data folder outside the repository: `mine2.js` writes the text of your requests there.

**Agents** are definitions, not processes: Markdown files in `~/.tentacode/agents/<id>.md`
(frontmatter for the settings, the body for the instructions). Twelve ship with the app
(`server/src/agent-library.js`) and can be edited or reset; any number of custom ones can be added.

| Agent             | Does                                                        | Limits (defaults)                                              |
| ----------------- | ----------------------------------------------------------- | -------------------------------------------------------------- |
| Persona           | The crew's identity: values, voice, who it works for. Placed in front of every agent's instructions | Not a worker. No edit or shell tools |
| In My Own Words   | Says the goal back in its own words before a mission is planned | Sonnet. No edit or shell tools. `context-vault` only |
| Planner           | Turns the goal into tasks, each with a check and a builder  | Your default model. No edit or shell tools. `context-vault` only |
| Builder           | Builds one task in any language                             | Sonnet, `auto`. Push and SSH refused. No MCP                   |
| Verifier          | Reviews a finished task, assuming it has a bug              | Sonnet, `auto`. No edit tools. No MCP                          |
| Request Analyst   | Turns a pasted client message into a brief                  | No edit or shell tools. `context-vault` only                   |
| Laravel Builder   | Builds one task in a Laravel app                            | Sonnet, `auto`. Push and SSH refused. No MCP                   |
| Interface Builder | Builds or improves one screen, proves it with a screenshot  | Sonnet, `auto`. Push and SSH refused. No MCP                   |
| Data Auditor      | Checks records against what was reported; changes nothing   | Sonnet. No edit tools. Every shell command is approved by you  |
| QA Tester         | Uses the running app as a user would                        | Sonnet, `auto`. No edit tools. No MCP                          |
| Release Operator  | Commits, pushes, deploys, with a backup and a check         | No edit tools. Force-push refused. Every push, commit, SSH command and migration is approved by you |
| Update Writer     | Writes the client-facing update; sends nothing              | Sonnet. No shell. Claude Docs only                             |

**Teams.** Agents can belong to a team (`team`, `teamName` in the file); a team's `memory` agent is
placed in front of every member's instructions, after the crew identity. A team can be generated
from a pipeline manifest:

```bash
node server/scripts/import-manifest.js ../../PROJECTS/Tentacit/automation/manifest.json
```

That builds the Tentacit social-operations team (13 agents + memory) from the manifest and the
`tentacode.json` beside it. Document-only agents may write freely in the team's run folder and must
ask for anything else; only the Publisher may run a WorkM8 step with `--approved`, and each one asks.

Four fields set an agent's limits, and `npm run verify:agents -- <scratch folder>` starts every
agent for real (on Haiku, about five cents in all) and checks them:

- `disallowedTools` — a tool that does not exist for the agent, or one command that is refused.
- `askTools` — approved by a person every time. This outranks the "always allow" rules in your own
  Claude settings, which otherwise apply to every agent.
- `allowedTools` — may be used without asking.
- `mcpServers` — `*`, `none`, or the servers it is given (`server/src/mcp.js`).

**A mission** runs them (`server/src/missions.js`):

1. In My Own Words says the goal back; you confirm it or correct it (switch off with
   `restate: false`). Then the Planner reads the project and replies with a plan. Nothing is built until you approve it
   (or send it back with changes).
2. Builders take tasks in parallel — up to the number you chose, and only when the files a task
   claims do not overlap a running task's, because they share one working folder. The planner
   names the builder for each task when more than one is defined; the rest go to the Builder.
3. Every finished task goes to a **new** Verifier process that has not seen the builder's
   reasoning. A fail goes back to the same builder with the issues; a pass closes the task. A task
   that runs out of attempts lands in "Needs you", and anything depending on it is blocked.

Every agent is an ordinary run: open it from the board, watch the whole crew on the Map (one lane
per agent), and answer a permission request on the card it is blocking. History is kept in
`~/.tentacode/missions/`. `npm run verify:missions` exercises the whole loop with scripted agents,
at no cost.

Things worth knowing before a first mission:

- **Cost.** Each agent is a full Claude session and pays for its own starting context. Measured on
  a two-task mission: about $1 per agent on Fable, about $0.20 on Sonnet — $1.72 for the mission
  with the defaults above, $5 with every agent on Fable.
- **Permissions.** Runs are started with `--permission-prompt-tool stdio`; without it the CLI has
  nobody to ask and silently refuses whatever would have prompted.
- **No isolation between builders.** They edit the same folder. The file claims keep them apart
  only as far as the plan listed its files correctly.

---

## How it works

```
~/.claude/projects/<project>/<session>.jsonl          <- source of truth
                      /<session>/subagents/*.jsonl
                    ↓  streaming parse (never readFileSync)
        .cache/index.json      sessions + image metadata
        .cache/images/<sha1>   decoded images, content-addressed
                    ↓
        Express REST  +  socket.io  +  chokidar watcher
                    ↓
              React UI  (socket, with polling fallback)
```

**Streaming, not slurping.** The corpus here is ~950 transcript files and roughly 1 GB, and the largest single transcript is 743 MB — past Node's maximum string length. Every read goes through `readline` over a `createReadStream`, so file size is never a constraint.

**Summary index, lazy timelines.** The persisted index holds only one record per session and one per unique image — a few hundred KB. Full message bodies are rebuilt on demand when you open a session, then cached in memory (LRU, 12 sessions). This keeps startup fast despite the size of the underlying data.

**Content-addressed images.** Each image is SHA-1 hashed and written once to `.cache/images/<hash>.<ext>`. Roughly 5,000 image attachments across the corpus collapse to ~2,960 unique files (~418 MB). Rescans skip any hash already on disk, so only genuinely new images cost anything.

**Incremental rescans.** Every transcript is fingerprinted by `mtime` + size. A file that hasn't changed is skipped entirely, which is what makes the file watcher cheap enough to run continuously.

### Provider detection

Transcripts record `message.model` but never a provider, so the provider is derived from the models a session actually used:

| Provider | Matched by | Glyph |
| --- | --- | --- |
| Claude | `claude-*` | ◆ |
| DeepSeek | `deepseek*` | ◇ |
| Ollama | local model families — `llama*`, `mistral*`, `qwen*`, `phi*`, `gemma*`, and similar | ◈ |
| OpenAI | `gpt-*`, `o1`/`o3`/`o4` | △ |
| Google | `gemini*` | ▽ |
| Unknown | no model recorded | ○ |

`<synthetic>` is a placeholder Claude Code writes for messages that were never actually generated (interruptions, errors). It says nothing about the provider and is excluded, so a session whose only records are synthetic lands in **Unknown** rather than being mislabelled as Claude.

A session that switched models mid-conversation is counted under **every** provider it used, so it can be found under either. That means the per-provider session counts can sum above the total session count — this is intentional, and matches how the filter behaves.

Because the interface is monochrome, providers are distinguished by glyph and weight rather than colour.

---

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness, resolved paths, current cursor |
| `GET` | `/api/stats` | Totals: sessions, projects, images, bytes, per-provider roll-up |
| `GET` | `/api/providers` | Sessions and images tallied per provider |
| `GET` | `/api/projects` | Project folders with session/image counts |
| `GET` | `/api/sessions` | Session summaries — `project`, `search`, `withImagesOnly`, `provider`, `limit`, `offset` |
| `GET` | `/api/sessions/:id` | One session's summary and metadata |
| `GET` | `/api/sessions/:id/timeline` | Full conversation, subagents merged (built lazily, then cached) |
| `GET` | `/api/images` | Image occurrences — `project`, `sessionId`, `mediaType`, `search`, `sort`, `provider`, `limit`, `offset` |
| `GET` | `/api/images/:hash` | Metadata for one image and everywhere it appears |
| `GET` | `/api/images/:hash/raw` | The image bytes (`?download=true` to force a save) |
| `GET` | `/api/events?since=N` | **Polling** — every event after cursor `N`, plus a new cursor |
| `POST` | `/api/scan?force=true` | Trigger a rescan |

`provider` accepts a comma-separated list (`?provider=claude,deepseek`).

### Socket events

`hello` (carries the current cursor) · `scan:start` · `scan:progress` · `scan:done` · `session:changed` · `session:removed` · `image:added`

Every event carries a monotonic `seq`. The client tracks the highest `seq` it has seen and, if the socket drops, resumes polling from exactly there — so switching transports neither replays nor skips events.

---

## Configuration

Environment variables, all optional:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4517` | API/server port |
| `HOST` | `127.0.0.1` | Bind address (loopback by default) |
| `CLAUDE_DIR` | `~/.claude` | Claude Code data directory |

Tunables live in `server/src/config.js` — timeline cache size, watcher debounce, event log length, and the per-message text cap.

---

## Command-line scan

Build or refresh the index without starting the server:

```bash
npm run scan              # incremental
npm run scan -- --force   # re-read every transcript
```

Useful for a first run, since the initial scan extracts every image (~418 MB) and takes a minute or two. Later scans only touch what changed.

## Verifying

**Live updates.** With the server running, this checks that both transports actually deliver events — it connects a socket, triggers a scan, and confirms the same events are retrievable by polling:

```bash
npm run verify
```

**The interface.** This drives the real app in a headless Chromium over the DevTools protocol and asserts the things that are invisible from the server side: that the boot screen appears and is then replaced, that sessions group by provider, that a provider chip filters both the session list and the gallery, and that the modal pops out *before* it unmounts rather than vanishing.

```bash
npm start            # in one terminal
npm run verify:ui    # in another
```

It needs a Chromium-based browser; set `EDGE_PATH` to point at one if it is not at the default Edge location, and `APP_URL` if the app is not on `127.0.0.1:4517`.

Modal timings are measured inside the page with a `MutationObserver`. Reading them from the driver does not work: `requestAnimationFrame` is throttled in headless mode, and a DevTools round-trip is slow enough to miss a 180ms exit animation entirely.

---

## Layout

```
server/src/
  config.js     paths, tunables, app name
  util.js       hashing, image header parsing, provider classification, formatting
  scanner.js    streaming transcript parser + timeline builder
  store.js      index, queries, event log
  indexer.js    scan orchestration (incremental)
  watcher.js    chokidar -> debounced rescan
  routes.js     REST + polling endpoint
  index.js      express + socket.io bootstrap
  scan-cli.js   headless scan

server/scripts/
  verify-live.js   asserts socket push and poll pull both deliver
  verify-ui.js     drives the real UI headless: boot screen, grouping, modal

web/public/
  logo.png         mark, used in the header and as the favicon
  tentacode.png    wordmark, used on the boot screen
  theme.png        source artwork the palette is drawn from

web/src/
  App.jsx                 view state, live wiring, boot screen gate
  styles.css              the monochrome circuit theme
  lib/api.js              REST client
  lib/useLive.js          socket + polling fallback
  lib/format.js           display formatters, provider metadata
  components/
    Splash.jsx            boot screen
    StatusBar.jsx         stats, transport pill, scan progress
    Sidebar.jsx           provider filter, projects, grouped sessions
    Gallery.jsx           image grid
    Timeline.jsx          conversation view
    Lightbox.jsx          full-screen viewer
```

---

## The interface

The theme is taken from the logo: pure black ground, pure white line art, hairline circuit traces, circular vias where traces terminate, and binary digits as texture. There is no hue anywhere — emphasis comes from weight, opacity, and inversion (white block, black text).

- **Boot screen** — the TENTACODE wordmark with counter-rotating rings while the first index load settles, then it fades away and the app fades in behind it.
- **Modals** pop in with a slight overshoot and pop back out on close; the exit animation runs before the dialog unmounts.
- **Content** fades in on load, with tiles and messages staggered so a large grid resolves rather than snapping in at once.
- All motion is disabled under `prefers-reduced-motion`.

---

## Notes and limits

- **Read-only.** The app never writes to `~/.claude`. All derived data lives in `.cache/`, which is safe to delete — it will be rebuilt on the next scan.
- **First run is the slow one.** It decodes and hashes every attachment. Subsequent runs are incremental.
- **Timeline build time** for the largest sessions is a second or two on first open, then instant from cache.
- **No thumbnails.** Images are served whole and lazy-loaded by the browser, which avoids a native image dependency (sharp, etc.) at the cost of more bytes over loopback.
- Deleting `.cache/index.json` forces a full rebuild on next start.
