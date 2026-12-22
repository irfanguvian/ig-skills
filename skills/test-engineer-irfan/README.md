# test-engineer-irfan

A Claude Code skill for spec-first testing.
For any behaviour change it makes the agent write a short spec first, get it approved, write tests from the spec only, see them fail, and only then write the code. At the end it lists every old test that changed, and each one needs your yes.
The pass or fail verdict comes from real command output, never from the agent's own notes.
It also has an end-to-end QA mode: test a doc or a diff against the running app with curl or a real browser, and save the evidence.

The skill is instructions (Markdown) plus two checks backed by code: `old-tests-changed.sh` lists old test files changed since the run started, and a sha256 of the approved spec shows if the spec changed. [test-lock](../../tools/test-lock/README.md) is a separate tool in this repo; the skill does not call it.

## Why it exists

AI agents are bad at testing their own code in a few known ways:

- Tests written by reading the code copy the code's bugs. The expected value should come from the rule, not from the code.
- When a test fails, the agent edits, skips or weakens the test to get green.
- The agent writes "verified" with no command output behind it.
- Coverage looks high, but the tests would still pass if the code was broken.

This skill answers each one: expected values are worked out by hand in a spec, the tests are written from the approved spec only, never from the code's output, a check at the end lists every old test that changed, and a mutation check proves the tests can fail.

## Narrated videos

A filmed UI flow is also narrated: per step, a voice says what is done and why it matters for the business (taken from `.learning/` or the ticket, never guessed), the captions match, and one mp4 comes out. See [narrated-video.md](narrated-video.md); the engine and its tests are in `narrated-video/`.

## How it works

```mermaid
flowchart TD
  A[Change request] --> P{Only one rule changes?}
  P -->|yes| L[Lite path: 1-3 bug rows in the module bug spec]
  P -->|no| C[Read one module doc from the learning database]
  C --> I[Short interview: max 2 rounds of 4 questions]
  I --> S[Spec draft with example tables worked by hand]
  L --> V[Review page for the user]
  S --> V
  V --> Q{User approves?}
  Q -->|changes| S
  Q -->|yes| T[Main writes tests from the spec only]
  T --> R[Red check: new tests fail for the right reason]
  R --> K[Lint and types on the new tests]
  K --> M[Agent writes the code. New tests may get stronger, never weaker]
  M --> X[Verify: test suite, old-tests check, spec hash, mutation check]
  X -->|a mutation survives| U[New spec row the user approves, new test file]
  U --> T
  X -->|clean| D[Report quotes the old-tests check]
```

Files:

- `SKILL.md`: the main workflow (Phase 1 to 8, lite path, hard rules).
- `templates.md`: spec, bug spec, index line, review page, rule-to-test map, red check and report shapes.
- `e2e-qa.md`: the QA mode (test cases, plan approval, curl and browser execution, evidence report).
- `tests/test-lock-check.sh`: self-test for the separate `test-lock.sh` tool (lock, verify, unlock, finish, log, guard).
- `tests/test-lock-last-lock-check.sh`: self-test for `finish` against the last lock, the helper rule and path spelling.

## Requirements

Required:

- Claude Code (the skill uses the Skill tool, subagents and AskUserQuestion).
- `old-tests-changed.sh` at `~/.claude/skills/irfan-gates/bin/`, from the author's `irfan-gates` skill. It is not in this repo yet. Without it the report says the old-tests check did not run.
- `shasum`, for the spec hash.
- The [learning](../learning/README.md) skill at `~/.claude/skills/learning`. Specs live in `<repo>/.learning/specs/` and the skill calls `learn.sh find` and `learn.sh build`.
- Node.js with `npm`, for the review page tool `lavish-axi` (run with `npm exec --yes --package=lavish-axi@0.1.90 -- lavish-axi ...`, so no global install).
- The top-level version is pinned; its dependencies still resolve by range. Bump the pin on purpose, after you check the new release.

Optional (used when the project has them, or when you say yes to installing):

- A test runner in your project. The text assumes Vitest or Jest for unit and integration tests and Playwright for browser e2e.
- `fast-check` for property tests, `@stryker-mutator` for mutation tests. The skill asks before installing either.
- [postgres-irfan-axi](../postgres-irfan-axi/README.md) for integration tests against a real local database.
- `curl` and `newman` for backend QA.
- The `chrome-devtools-axi` skill, or the Claude in Chrome tools, for browser QA.
- `python3` with `openpyxl`, only when the QA input is an `.xlsx` file.
- `jobq` (see `tools/jobq`) when your project queues heavy commands like lint and typecheck.

## Install

Manual steps. There is no install script.

1. Clone the repo:
   ```sh
   git clone <this repo url> ~/code/ig-skills
   ```
2. Optional: install [test-lock](../../tools/test-lock/README.md) if you also want a hash seal on test files. The skill does not need it.
3. Install the learning skill. Follow [skills/learning/README.md](../learning/README.md).
4. Give Claude Code this skill by linking the skill folder:
   ```sh
   ln -s ~/code/ig-skills/skills/test-engineer-irfan ~/.claude/skills/test-engineer-irfan
   ```
5. Restart Claude Code.

## Usage

In Claude Code:

```text
/test-engineer-irfan add a late fee to invoices      # full path, Phase 1 to 8
/test-engineer-irfan fix: refund rounds down          # one-rule bugfix, lite path
/test-engineer-irfan full path ...                    # force the full path
qa this docs/feature-x.md                             # QA mode against the running app
e2e test my changes                                   # QA mode on the current git diff
```

What you do as the user:

1. Answer the interview questions (max 2 rounds).
2. Read the review page and approve the spec, or ask for changes. No test code is written before you approve.
3. When the agent says an old test looks wrong, decide. That is a product decision.
4. Read the report. It quotes the old-tests check: an `ok:` line, or each old test file that changed since the start. Each listed file needs your yes, or the run fails.

QA mode always shows you the test plan first and runs nothing before you approve it.
On a remote or staging target it only reads data. It never targets production.

## Tests

The self-tests here are for the separate test-lock tool:

```sh
PATH=/bin:/usr/bin:/opt/homebrew/bin bash ~/code/ig-skills/skills/test-engineer-irfan/tests/test-lock-check.sh
# PASS: 30 cases (...)
```

It tests `~/.claude/hooks/test-lock.sh` by default. Set `TL=<path to test-lock.sh>` to test another copy.
It runs in a temp git repo with `HOME` set to a temp folder. The `PATH` above makes it run under macOS `/bin/bash` 3.2.

The Markdown workflow itself has no automated test.

## Limits and known gaps

- Only the old-tests check and the spec hash are backed by code. They show changes, they do not stop the agent. Everything else (spec first, approval gate, "never read the implementation", red check) is instructions the model follows. It can still drift; the user's review is the real gate.
- The lazy context step reads one module doc. If the learning database is missing or stale, the spec has less context.
- The review page needs `lavish-axi` through `npm exec`; on some setups `npx -y lavish-axi` fails.
- Browser QA needs a headed browser the agent can drive. Without one, browser cases are BLOCKED, never faked.
- The mutation check is only asked for critical code (payment, auth, money). Manual mutation is 3 to 5 changes, not a full mutation run.

## Licence

MIT
