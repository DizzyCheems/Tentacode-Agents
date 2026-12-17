# Tentacode TODO

Open items, most urgent first. The first group blocks a smooth MVP recording
(a team run from the request to the live Facebook post, shown on the Map).

## Before the MVP recording

- [ ] **A request waiting for the owner must show without reloading the page.**
  On 2026-12-05 the owner could not see the publisher's Allow/Deny box until
  the page was reloaded, twice. The server had restarted twice that night, and
  the box only appears when the run is in the page's own list of runs.
  - Put each step's pending request in the team run's own record (the
    `pipeline:update` event), so the Map shows it from the run alone.
  - After the socket reconnects, or when the server reports a new start time,
    fetch runs and team runs again instead of waiting for the next event.
  - Show a "1 request waiting" badge in the top bar that opens the request from
    any tab, and play a short sound when one arrives.
- [ ] **Commit clicks must never use an outdated element number.** Facebook's
  Post settings dialog closed on its own twice, so the number the publisher had
  pointed at a link on an older post (caught both times: once denied, once
  refused by the operator). Now: the publisher looks and acts in one command and
  clicks Post by its text. Still to do in ZeroTouch: refuse a numbered step
  that commits when the page changed since the last look.
- [ ] **Recording checklist** (until the first item is done):
  1. Start Tentacode fresh (no old tabs: reload once after any server restart).
  2. Nothing to open by hand: Tentacode starts ZeroTouch in the background when the
     run starts, so it is ready before the publisher (it takes 17 to 90 s).
  3. Arrange two windows: Tentacode on the Map (team run selected), and the
     ZeroTouch Chrome window, where the pointer shows each step.
  4. Crew → Social operations: Tentacit → Run this team → template
     "Song player video" (or "Song spotlight post") → type the song → Start.
  5. Approve at the gate on the Map (the video plays in the panel); from there
     the publisher and the post checker run on their own.

- [ ] **ZeroTouch is slow when its window is hidden.** A look takes about 5 s with the window on screen and
  30 to 110 s when it is covered or minimized (the screenshot times out). For the recording keep it visible;
  later, bring the window forward before each look, or take the picture without depending on the window.

## Next

- [ ] Re-run the Brand memory keeper for the "Our Song" run: it was stopped
  before it finished, so `kb_updates.json` is written but not applied to the
  manifest.
- [ ] Switching back to the personal profile after a post needs
  `PERSONAL_PROFILE_URL` and `PERSONAL_PROFILE_NAME`; until the owner sets
  them, the browser stays acting as the Page.
- [ ] A team run's sub-agents (the researcher delegates web reads) are only on
  the Map live; replaying an old run from its transcript loses them. Rebuild
  from the sub-agent transcripts too.
- [ ] Rebuild the desktop installer with the live Map, retry, templates and the
  event log.
- [ ] More templates from runs that went well (cover change, About section
  edit, genre explainer carousel).

## Done

- [x] 2026-12-05: Tentacode opens the ZeroTouch session itself before the
  publisher, post checker or post editor starts (server/src/operator.js;
  tentacode.json "operator"); the graph shows "opening the browser…".
- [x] 2026-12-05: ZeroTouch shows a pointer in operator sessions
  (zerotouch/pointer.py): it glides to each element with a label chip, ripples
  on clicks, breathes while waiting, and scrolls smoothly. `--no-pointer` turns
  it off; recipes and tests never use it.
- [x] 2026-12-05: "Song player video" template: the website's player, animated
  in sync with the song (bars, progress, time, spectrogram), 1080x1920 MP4;
  the gate panel plays videos.

- [x] 2026-12-05: Song spotlight template saved
  (`Tentacit/automation/templates/song-spotlight`) and selectable in Crew.
- [x] 2026-12-05: `commit_approval: "gate"` for the Tentacit team: the gate's
  approval covers the publisher's steps for exactly that package.
- [x] 2026-12-05: Retry a failed team step; refused after the gate unless the
  package still matches what was approved.
- [x] 2026-12-04: Live Map: per-call node activity, hand-over packets,
  "Outside world" endpoints, the operator's live view; team-run events kept on
  disk across restarts.

- 2026-12-10: **Code workspace** added as a parent tab beside Studio (`web/src/components/CodeWorkspace.jsx`, `web/src/code.css`): start a crew task from a chat-style screen, follow it as a conversation, with tabs for Map, Agents, Tasks and Changes. Studio is unchanged. Not done: the desktop installer was not rebuilt; a crew run still takes no follow-up message; the Agents tab cannot open the conversation of an agent whose process has already ended.
- 2026-12-10: **Whole-crew view**: every agent of a team run on one map (`web/src/lib/society.js`, `web/src/components/SocietyView.jsx`), in Flow, Graph, Cards and Lanes. It is the Flow tab of a task in the Code tab, and the "Whole crew" switch on a team run in Studio's Map. Not done: agents whose process ended before the page was opened are seeded from their transcripts one by one, so the first view of an old run fills in over a few seconds.
- 2026-12-11: installer rebuilt as **1.1.0** (`desktop/release/Tentacode-Setup-1.1.0.exe`) with the Code workspace and the whole-crew view. Not done: other model programs than `claude` (Gemini, Ollama as an agent) cannot be started by the server yet; the installer is unsigned.
- 2026-12-11: chat features: conversations open at their newest message; images, files and folders can be pasted, dropped or picked into every message box (`web/src/lib/attachments.js`); a running conversation can switch permission mode, Auto included; a chat starts with a crew of five named sub-agents shown from the start (`server/src/chat-crew.js`). Installer 1.2.0. Not done: dropping a folder and pasting from File Explorer were not exercised by an automated test (a test cannot fake them); copies in `~/.tentacode/attachments` are never cleaned up; the crew's members and models are fixed in code, not editable in the app.
- 2026-12-11: agent replies are set as documents (`web/src/components/Prose.jsx`: headings, lists with sub-lines, tables, code, links), also while streaming; an Auto on/off button beside the mode dropdown; plain chats get a short instruction to structure replies. Delivered to the installed app as an engine update (`desktop/scripts/make-update.js`), not a new installer. Not done: no copy button on code blocks.
- 2026-12-11: side jobs (`server` route `/runs/:id/side`, `web/src/components/SideJobs.jsx`) and the work drawn as steps with a live status line (`web/src/components/Steps.jsx`). Not done: side jobs are not on the Map tab's whole-crew view; nothing stops two agents editing the same file; a side job cannot be started from a crew task (New task), only from a chat; the message box bar wraps when the side panel is open on a narrow window.
- 2026-12-12: a crew chat's lead orchestrates only (its own changes are refused by a hook); crew templates Claude / DeepSeek / Gemini with a worker ladder (`server/src/chat-crew.js`, `server/src/worker-mcp.js`, `~/.tentacode/workers.json`); model picker and live model switch. Not done: Gemini is not connected (no endpoint or key); the page does not yet show whether a template's worker is reachable (`GET /api/crews` has it); the worker rewrites whole files, so small edits in large files stay with the Haiku coder.
