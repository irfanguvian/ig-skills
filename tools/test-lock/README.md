# test-lock

A small bash script that locks test files with sha256 hashes, plus a Claude Code hook that blocks direct edits to them.
Use it when tests are written first and the agent then writes the code: the agent must make the code pass the tests, not change the tests.
The lock is a seal: it does not stop the main agent, it shows what happened.

## Why it exists

An AI agent that cannot get a test green will often edit the test instead: loosen an assertion, skip a case, or update a snapshot.
Asking it nicely not to do that does not work every time.
test-lock turns the rule into a check:

- `lock` records a hash of every test file and snapshot baseline, plus the spec files you name with `--spec`, and keeps a copy (the record) outside the repo. The first `lock` of a run is also kept as the baseline.
- The `guard` hook blocks `Edit` and `Write` on locked files, the lock and the record folder.
- `verify` proves nothing changed, so a gate can fail the run if something did.
- `finish` ends the run. It compares the tests with the baseline and prints what changed since the first lock.

The agent opens the lock itself, with `finish` or `unlock --reason`. Every opening is logged.

## How it works

```mermaid
flowchart TD
  A[Tests written and reviewed] --> B["test-lock.sh lock --check 'lint and typecheck' --spec 'ticket spec'"]
  B --> C{check passed?}
  C -->|no| D[No lock written. Fix lint or types first]
  C -->|yes| E[Hash test files and the named specs into .claude/test-lock.json, copy it to the record]
  E --> F[Agent writes code]
  F --> G{Agent tool call}
  G -->|Edit or Write on a locked file, the lock or the record folder| H[guard blocks: exit 2]
  G -->|a helper runs unlock or finish| H
  G -->|anything else, Bash too| I[allowed]
  I --> J[test-lock.sh verify]
  J -->|lock missing, changed, empty or corrupt| K[exit 1: run fails]
  J -->|a file changed or removed| K
  J -->|all same, or only added files| L[test-lock.sh finish]
  L -->|a file changed or removed since first lock| N["exit 1, or close with --reason: logged"]
  L -->|nothing changed| O["ok: lock, record and baseline removed, logged"]
```

What counts as a locked file (any depth, so monorepos work):

- `*.spec.ts`, `*.spec.tsx`, `*.test.ts`, `*.test.tsx`, `*.e2e-spec.ts`
- anything under an `e2e/` folder, a `*-snapshots/` folder or a `__snapshots__/` folder
- `*.md` files under `.learning/specs/` in the main checkout (also when you run from a linked git worktree): only the files named with `lock --spec`, or all of them when `lock` gets no `--spec`. All linked worktrees share that folder, so pass `--spec`: then one ticket's spec edit does not fail another ticket's `verify`.

Test files are found with `git ls-files -co --exclude-standard` (tracked and untracked, not ignored).
The lock file `.claude/test-lock.json` is added to `.git/info/exclude`, so it never gets committed.

The record is a byte copy of the lock at `${XDG_STATE_HOME:-$HOME/.local/state}/test-lock/<sha256 of the repo root path>.json` (folder mode 700). Each checkout, linked worktrees too, has its own record. It lets `verify` notice a lock that was deleted, replaced or edited.

The baseline is the first `lock` of a run, saved in the same folder as `<sha256 of the repo root path>.base.json`. A later `lock` keeps it. Only `finish` removes it.

The openings log is `openings.log` in the same folder. `unlock` and `finish` each add one JSON line: time, repo, action, reason, clean, changed, removed, added.

## Requirements

- bash 3.2 or newer. Tested with macOS `/bin/bash` 3.2 and bash 5.
- git 2.31 or newer (uses `git rev-parse --path-format=absolute`).
- `jq`.
- `shasum` (ships with macOS; on Linux it comes with perl).
- `cmp` (part of the base system on macOS and Linux).
- Claude Code, for the `guard` hook.
- Must run inside a git repository.

## Install

Manual steps. There is no install script.

1. Clone the repo:
   ```sh
   git clone <this repo url> ~/code/ig-skills
   ```
2. Link the script to where the hook will call it:
   ```sh
   mkdir -p ~/.claude/hooks
   ln -s ~/code/ig-skills/tools/test-lock/test-lock.sh ~/.claude/hooks/test-lock.sh
   chmod +x ~/code/ig-skills/tools/test-lock/test-lock.sh
   ```
3. Register the guard in a Claude Code settings file (`~/.claude/settings.json` for all projects). Use the full path to your home folder in place of `<home>`:
   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "matcher": "Edit|Write|MultiEdit|Bash",
           "hooks": [
             { "type": "command", "command": "bash <home>/.claude/hooks/test-lock.sh guard" }
           ]
         }
       ]
     }
   }
   ```
   If the file already has a `hooks.PreToolUse` list, add this entry to it.
4. Restart Claude Code so it loads the hook.

In a repo with no `.claude/test-lock.json` no file is locked (see below), so it is safe to register the guard for every project.

## Usage

Run these from anywhere inside the repo. The script finds the repo root itself.

```sh
bash ~/.claude/hooks/test-lock.sh lock --check "npx eslint src/a.test.ts && npx tsc --noEmit" --spec .learning/specs/billing/billing-fees.md
bash ~/.claude/hooks/test-lock.sh lock      # works, but prints notices: lint/typecheck not verified, ALL specs locked
bash ~/.claude/hooks/test-lock.sh verify    # "ok: N locked files unchanged (specs: ...)", or one line per change
bash ~/.claude/hooks/test-lock.sh finish    # end of the run: compare with the first lock, then remove the lock
bash ~/.claude/hooks/test-lock.sh finish --reason "<why>"   # close even though a locked file changed
bash ~/.claude/hooks/test-lock.sh unlock --reason "<why>"   # a locked file must change: change it, then lock again
bash ~/.claude/hooks/test-lock.sh log       # this repo's lines from the openings log
```

- `lock --check "<cmd>"` runs `<cmd>` with `bash -c` from the repo root first. If it fails, no lock is written and the last 20 lines of its output are shown.
- `lock --spec <file>` locks only that spec file; repeat it for more files. The path can be absolute, relative to where you are, or `.learning/specs/...` of the main checkout. It must be an existing `.md` file inside `.learning/specs/` (no symlink, no `../` way out, no backslash or newline in the path), else no lock is written. If a named spec cannot be hashed (for example it cannot be read), no lock is written either. The lock keeps the list in `"specs"`. Without `--spec`, `"specs"` is `"all"` and a notice is printed.
- `lock` prints the spec scope: `locked: N files (specs: .learning/specs/a/a.md) -> <lock file>`, or `(specs: all)`. `verify` prints the same scope in its `ok:` line. Check that it names the ticket's spec.
- `lock` refuses when a lock or a record for this repo already exists, and points to `finish` or `unlock --reason`. So deleting the lock and locking again does not work.
- The first `lock` of a run writes the baseline. A later `lock` keeps it.
- `lock` refuses when there is nothing to lock (no test, snapshot or spec file).
- `verify` fails (exit 1) when:
  - the lock has no record (record deleted, or lock made by an older test-lock). Close it with `finish`, then lock again.
  - a record exists but the lock file is gone, or differs from the record,
  - the lock is empty, not valid JSON, or has no files,
  - the lock's `"specs"` is not `"all"` or a list of `.learning/specs/*.md` paths. A lock with no `"specs"` (made by an older test-lock) checks all specs, as before.
  - a spec in the `"specs"` list has no hash in `"files"`.
  - any locked file is `changed: <path>` or `removed: <path>` (one line each).
- A new test file written while the lock is on prints `added: <path>`, and `verify` still exits 0.
- `finish` compares the tests with the baseline:
  - nothing changed or removed: prints `ok: N locked files unchanged since first lock (specs: ...)`, removes the lock, the record and the baseline, exit 0.
  - a locked file changed or was removed: prints `changed since first lock: <path>` or `removed since first lock: <path>`, exit 1, removes nothing.
  - a file the first lock never saw (a test added later, another spec) is judged by the last lock: `changed since last lock: <path>` or `removed since last lock: <path>`, also exit 1.
  - `finish --reason "<why>"` (10 or more characters) closes anyway and logs the reason and the changed files.
  - It also works on a record whose lock file is gone, and on a lock from an older version with no baseline (its own hashes are the baseline).
- `unlock --reason "<why>"` (10 or more characters, for everyone) deletes the lock and its record, keeps the baseline, and logs the reason. So "unlock, change an old test, lock again" still shows up at `finish`. Use it only when a locked file must change (wrong spec locked, more cases in the ticket's own test file). Then change the file and `lock` again.
- `log` prints this repo's lines from the openings log.
- `guard` is the hook mode. It reads the hook JSON on stdin.

What the guard blocks:

- `Edit`, `Write` and `MultiEdit` on a file listed in the lock, or on the lock file itself. A `.learning/specs/*.md` file is blocked when the lock lists it: with `--spec`, only the named specs; with no `--spec`, every spec that existed at lock time. A new test or spec file is free. A `../` path whose folder does not exist is blocked (a symlinked spec file always is). When the lock cannot be read, test-like paths are blocked until `finish`.
- `Edit`, `Write` and `MultiEdit` on anything inside the record folder.
- For a helper (a subagent: the hook input has `agent_id`), a Bash command that runs `test-lock.sh unlock` or `test-lock.sh finish`.
- Any `Edit` or `Write` call, and any call that names `test-lock`, when jq is missing or the hook input is not valid JSON, if the raw input mentions `test-lock`, `.claude`, `.local/state`, the record folder or a locked-file pattern (`.spec.ts`, `.test.ts`, `.e2e-spec.ts`, `e2e/`, `snapshots/`, `.learning/specs`). Other calls are allowed, so a missing jq does not block all Bash.

The guard does not refuse shell commands by their text. A shell edit of a locked test is not blocked; `verify` and `finish` show it.

When it blocks a locked file, the agent sees: `This file is in the test lock. New test: write a new file. It must change: test-lock.sh unlock --reason "<why>", change it, lock again. An old test looks wrong: stop and ask the user.` A helper that tries `unlock` or `finish` sees: `a helper cannot open the test lock (unlock, finish). Report back to the main session; it decides.`

Exit codes:

- `lock`, `verify`, `unlock`, `finish`: `0` ok, `1` error or changed or removed files.
- `guard`: `0` allow, `2` block (Claude Code treats exit 2 as "deny this tool call").

## Tests

The test lives in the test-engineer-irfan skill folder. It builds a throwaway git repo in a temp folder and sets `HOME` to that folder, so it never touches a real lock.

```sh
TL=~/code/ig-skills/tools/test-lock/test-lock.sh \
  PATH=/bin:/usr/bin:/opt/homebrew/bin bash ~/code/ig-skills/skills/test-engineer-irfan/tests/test-lock-check.sh
# PASS: 30 cases (...)
```

Without `TL` it tests `~/.claude/hooks/test-lock.sh`. The `PATH` above makes it run under macOS `/bin/bash` 3.2.
It also sets `XDG_STATE_HOME` inside the temp folder, so it never touches the real record folder. It checks:

- `lock --check`: passing check, failing check, empty check, no check, and a lock that appears while the check runs.
- `verify`: normal lock ok, a lock without a record fails, empty, corrupt and zero-file locks fail, delete then edit then lock again is caught, a hand-made lock that differs from the record is caught.
- `unlock`: refused with no reason, a one-letter reason or a blank one; with a reason it removes the lock and the record, keeps the baseline and writes a log line.
- `finish`: a clean run closes with exit 0 and removes lock, record and baseline; a changed or removed test is named and needs `--reason`; a new file is listed as `added:` and passes; unlock, change an old test, lock again is still named at `finish`; a record with no lock file and an old lock with no baseline can be finished; the next lock after a finish starts a new baseline.
- `log`: one line per opening of this repo, with the reason; another repo does not see it.

A second file, `tests/test-lock-last-lock-check.sh` (same folder, same `TL` and `PATH`, prints `PASS: 7 cases (...)`), checks: a test added after the first lock and sealed by a second lock is named at `finish` when it is weakened or deleted, and so is a spec that only the second lock covers; the helper rule blocks a real `unlock` or `finish` call (also quoted) but not text that only mentions it; another letter case, a symlink to a locked file and the lock file in capitals are blocked; an `unlock` that could not compare is not logged as clean.
- `lock --spec`: only the named spec is locked (three path forms, one entry), the scope in the `locked:` and `ok:` lines, refused paths (missing, not `.md`, outside `.learning/specs`, `../` way out, backslash in the name), an unreadable spec stops the lock, no `--spec` locks all specs, an older lock with no `"specs"` checks all specs, a corrupt `"specs"` or a listed spec with no hash fails `verify`. The guard lets `Edit` change other specs but blocks the locked one (also through `../` or a symlinked folder), and lets a new spec file through. A linked worktree locks a spec in the main checkout, and another spec's edit there does not fail its `verify`.
- `guard`: shell commands are not refused by their text (reads of the lock, `sort -u`, `sed -i` on source, redirects, the record folder), and a shell edit of a locked test shows in `verify`. `Edit` and `Write` are blocked on a listed file, the lock file, the record and the log, and allowed on a new test file and on a scratch file outside the repo. A helper cannot run `unlock` or `finish`; the main session can. jq missing still fails closed (Bash on the lock, Edit on a test file).

## Limits and known gaps

test-lock is a seal against an agent quietly editing tests. It is not a sandbox.
The seal does not stop the main agent. It makes changes visible.
What catches a weakened test is the `finish` output in the report, the review, and the mutation check.

- The guard does not read shell commands. A shell write to a locked test, the lock or the record folder is not blocked.
- An agent that can write the lock, the record and the baseline (same user, same machine) can forge them, and `verify` and `finish` would pass.
- Locks made by an older test-lock have no record, so `verify` fails on them. Close them and lock again.
- Small race window: `lock` checks for an existing lock again after the check command, but there are still a few milliseconds before the write. Two `lock` calls at the exact same moment could both write. The fix would be an exclusive create (`O_EXCL`).
- New test files are allowed while locked. `verify` lists them as `added:`, but it does not check what the new tests assert.
- Patterns are for JavaScript and TypeScript projects. Python `test_*.py` or Go `*_test.go` files are not locked unless you edit `is_locked` in the script.
- The guard only sees Claude Code tool calls. Other terminals and tools are not checked.
- The lock is local to one checkout. It is not shared with other machines.

## Licence

MIT
