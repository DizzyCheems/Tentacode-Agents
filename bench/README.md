# Bench: the tests and measurements behind the crew's speed-ups

Scripts written while making the worker crew faster (December 2026). They are kept so each
measurement can be repeated after a change. None of them is part of the app.

Most take the path of a file under `server/src` (or the `server/src` folder itself) as their first
argument, and work in folders of their own next to them (`*-work/`, `*-data/`), which are ignored by
git. Scripts that talk to the running app expect it on port 4517; a test engine can be started on
another port with its own data:

```
PORT=4521 TENTACODE_DATA_DIR=<scratch>/dev-data TENTACODE_CACHE_DIR=<scratch>/cache node server/src/index.js
```

Never point a second engine at the live `~/.tentacode` or the app's own cache.

## scheduler/ — the crew's Scheduler and coders, mostly without any model

| Script | What it checks | Model used |
|---|---|---|
| `quicker.js <server/src>` | a coder that changes nothing reaches the lead after two turns; held parts come with their failing output; finished work is verified and sent once | stand-ins |
| `sharedtest.js <server/src> fix\|stuck\|own` | parts that share one check are judged together | stand-ins |
| `simultest.js <server/src>` | finished parts reach the lead while others are written; a user message reaches the lead mid-work; two coders never hold the same file | stand-ins |
| `synccheck.js <server/src> <old src> <scratch>` | the conversation-file reader: new against old on real transcripts, and reading a growing file in pieces against reading it whole | none |
| `scanprof.js`, `profserver.js` + `profread.js`, `lagprobe.js` | where the engine's time goes, and how often it stalls | none |
| `desktest.js <server/src>` | the progress desk on the real records of hard test 1 | Haiku |
| `livedesk.js` | the progress desk in the running app, with a Haiku-led crew job | Haiku, Hydrogen |
| `agenttest.js`, `noedit.js`, `sharedagy.js` | real coders on small modules (`CODER=agy` for Hydrogen) | DeepSeek or Hydrogen |
| `readtest.js`, `indextest.js`, `maptest.js`, `livemap.js`, `brieftest.js` | the code index and the lead's map | none or the coders |

The Scheduler's black-box regression check is `hard-tasks/acceptance/accept-2-split.js`: run with
the current code and an untouched copy, it compares 34 answers of the MCP server and a whole
dispatch to stand-in coders.

## hard-tasks/ — four hard tasks for an Opus lead with Hydrogen low coders

`hardbench.js <1|2|3|5>` and `hardbench4.js` (task 4, with a project manager writing during the
work) run a task in the live app and record everything in
`<Downloads>/Tentacode-Hydrogen-Tests/results/<task>/`. The task texts are in `tasks/`. Each result
is scored by an acceptance check the crew never sees (`acceptance/`). `compare.js` takes runs apart
(planning, coders at work, when the lead first had code, cost), and `report.js` builds the
`RESULTS.html` page from them and `report-notes.json`.

These cost real Opus usage (about $1 to $1.50 a task).

### Results (16 December 2026, one run each)

| Task | Time | Opus | Hidden checks |
|---|---|---|---|
| 1. Spreadsheet formula engine, from an empty folder | 9m 56s | $1.43 | 56 of 56 |
| 2. Split the 1,337-line Scheduler, behaviour unchanged | 5m 06s | $0.79 | 9 of 9 |
| 3. A real scanner inside the code index | 8m 21s | $0.85 | 32 of 33 |
| 4. Columns, SUMIF and named ranges, with a project manager writing | 5m 19s | $1.24 | 26 of 26 |
| 1 again, after the day's changes | 4m 05s | $1.08 | 56 of 56 |
| 4 again, after the day's changes | 4m 14s | $0.90 | 26 of 26 |

## ui/ — the earlier UI-polish comparison

`uibench.js`, `uibench2.js` (DeepSeek against Hydrogen coders, agents against tests, against Opus
alone), `uieval.js`, and `timeline.js <run folder>`, which lays out where a recorded run's time went.
