# Narrated video: a filmed flow that explains itself

Every filmed UI flow is also narrated. For each plan step, a voice says what is done and **why it matters for the business**. The captions show the same words, and the result is one mp4 a reviewer can watch like a person testing.

```mermaid
flowchart LR
  L[".learning/ business process<br/>+ ticket expectation"] --> P["Plan rows<br/>step · expected · why · source"]
  P --> V["Voice first<br/>one clip per row"]
  V --> R["Rehearse<br/>full speed, no voice"]
  R --> F["Film once<br/>each step holds for its voice line"]
  F --> M["Merge: video + voice + captions<br/>+ closing line from the real result"]
  M --> O["&lt;flow&gt;-&lt;actor&gt;-&lt;width&gt;-narrated.mp4"]
  O --> K["Check: audio + subtitle track,<br/>length, frames looked at"]
```

## Plan rows

```js
{ step: 'Open the invoices page', expected: 'The Invoices heading shows',
  why: 'Tutors bill parents from this page, so it must list every unpaid lesson',
  source: '.learning/modules/invoices.md#Rules' }
```

- **why:** one sentence giving the business reason for this step. Easy words, no codes.
- **source:** where that reason comes from, either `.learning/<file>[#section]` (the file must exist in the project repo) or `ticket: <id> <expectation row>`.
- A reason is never made up. If neither the business process nor the ticket covers a step, ask the user before filming. Never write a guess.
- A row with no `why` or no `source` makes the film refuse to start (exit 2), the same as a missing plan.
- Old flows without these lines get them the first time they are filmed again.

## What the engine does

1. Before the browser opens, it checks the plan rows, checks that each `.learning/` source exists, and checks that the base URL is on the project's `allowedHosts` (local or `staging.` only).
2. It makes the voice clips first (macOS `say`). It knows each clip's length, so each step stays on screen until its line is finished, plus a gap. This pause is narration pacing, not a test wait: checks still wait on the expected state.
3. The caption bar shows the spoken line, with `Expected: …` under it.
4. After filming, each actor's mp4 gets its own steps' voice, a soft subtitle track (`.srt` kept next to it) and a closing line. The closing line is built from `result.json`: the voice never says "passed" unless the film's own checks passed.
5. It saves the captions twice: the `.srt` subtitle file and `<name>-narrated.captions.md`, a readable table (step number, time, spoken words, expected, source, result). The reviewer can point at a time ("at 00:12") or a step ("step 2"), and the agent reads that file to know what was on screen and why.
6. It checks the narrated mp4 with `ffprobe`: video, audio and subtitle tracks are present, and the length is at least the video plus the closing line. A failed merge makes the film FAIL.

The engine is `narrated-video/lib/film-engine.mjs`. A project keeps its own login and flows and passes them in: `filmFlow(flow, options, { chromium, getLoginStateFile, bannerButtons, defaultBaseUrl, baseUrlEnvName, settings })`.

## Per project setup (once)

1. The project has `.learning/` with its business process (`/learning onboard` if not).
2. A settings file **outside every repo**: `~/.claude/narrated-video/projects/<project>.json`

   ```json
   { "voice": "Samantha", "rate": 175, "gapMs": 600,
     "allowedHosts": ["localhost", "127.0.0.1", "staging.<app host>"],
     "repoDir": "<absolute path of the project repo that holds .learning/>" }
   ```
3. The project's filming tool calls the engine (see above), and its local rules (`CLAUDE.local.md`) name that tool.

## Checks

- Unit and integration tests: `cd narrated-video && npm install && npx vitest run` (the integration test needs macOS `say` and `ffmpeg`).
- The report links the narrated mp4 **and** its `.captions.md`. When the user quotes a time or a step, read the captions file first.
- Before calling a narrated film done: play it, look at frames at the key moments, and listen to one step to make sure the voice matches the caption.
