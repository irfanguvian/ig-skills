#!/usr/bin/env bash
# Asserts test-lock.sh: `lock --check` gate, `lock --spec` scope, fail-closed verify, lock record, baseline,
# `unlock --reason`, `finish`, the openings log, guard deny/allow.
# Run: bash ~/.claude/skills/test-engineer-irfan/tests/test-lock-check.sh  (exit 0 = all pass)
set -u
TL=${TL:-$HOME/.claude/hooks/test-lock.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/tlcheck.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

R=$T/repo; mkdir -p "$R/src"
git -C "$R" init -q || fail "git init"
echo "it('x', () => {})" > "$R/src/a.spec.ts"
L=$R/.claude/test-lock.json
# HOME + XDG_STATE_HOME isolated so nothing writes outside the temp dir (lock record goes to $T/state).
run() { (cd "$R/src" && HOME=$T XDG_STATE_HOME=$T/state bash "$TL" "$@" >"$T/out" 2>"$T/err"); echo $?; }
# what a finished run leaves behind: no lock, no record, no baseline (the log goes too)
clean() { rm -rf "$L" "$T/state"; }

# a) passing check -> lock written; check runs from repo root (pwd in subdir src/)
rc=$(run lock --check 'test -f src/a.spec.ts')
[ "$rc" -eq 0 ] || fail "a: exit $rc, err: $(cat "$T/err")"
[ -f "$L" ] || fail "a: lock file missing"
grep -q '"src/a.spec.ts"' "$L" || fail "a: spec not hashed"
clean

# b) failing check -> non-zero, no lock, message + check output tail on stderr
rc=$(run lock --check 'echo lint-boom; exit 3')
[ "$rc" -ne 0 ] || fail "b: exit 0 on failed check"
[ ! -e "$L" ] || fail "b: lock written on failed check"
grep -q 'check failed (exit 3), lock NOT written' "$T/err" || fail "b: no refusal msg: $(cat "$T/err")"
grep -q 'lint-boom' "$T/err" || fail "b: check output not shown"

# b2) after a failed check, a passing check locks (failed check left no state behind)
rc=$(run lock --check true)
[ "$rc" -eq 0 ] && [ -f "$L" ] || fail "b2: passing check after failed one did not lock"
clean

# c) another run locks while the check runs -> exit != 0, its lock byte-identical
rc=$(run lock --check 'mkdir -p .claude && echo other-run > .claude/test-lock.json')
[ "$rc" -ne 0 ] || fail "c: exit 0 although lock appeared during check"
[ "$(cat "$L" 2>/dev/null)" = other-run ] || fail "c: other run's lock overwritten or gone"
grep -q 'Lock NOT written' "$T/err" || fail "c: no refusal msg: $(cat "$T/err")"
clean

# d) no --check -> lock as before + notice
rc=$(run lock)
[ "$rc" -eq 0 ] || fail "d: exit $rc"
[ -f "$L" ] || fail "d: lock file missing"
grep -qxF 'test-lock: no --check given (lint/typecheck not verified)' "$T/err" || fail "d: no notice: $(cat "$T/err")"
clean

# e) empty --check -> refused, no lock
rc=$(run lock --check '')
[ "$rc" -ne 0 ] || fail "e: exit 0 on empty --check"
[ ! -e "$L" ] || fail "e: lock written on empty --check"
grep -q -- '--check needs a command' "$T/err" || fail "e: no refusal msg: $(cat "$T/err")"

# --- verify, record, unlock. M = the lock record for this repo.
clean
M=$T/state/test-lock/$(printf %s "$(git -C "$R" rev-parse --show-toplevel)" | shasum -a 256 | cut -c1-64).json
edit() { echo "it('edited', () => {})" > "$R/src/a.spec.ts"; }
restore() { echo "it('x', () => {})" > "$R/src/a.spec.ts"; }

# f) lock writes lock + record (dir 700); untouched tests -> verify ok rc 0
rc=$(run lock)
[ "$rc" -eq 0 ] && [ -f "$M" ] || fail "f: no record at $M"
[ "$(stat -f %Lp "$T/state/test-lock" 2>/dev/null || stat -c %a "$T/state/test-lock")" = 700 ] || fail "f: record dir not mode 700"
rc=$(run verify)
[ "$rc" -eq 0 ] && grep -qxF 'ok: 1 locked files unchanged (specs: all)' "$T/out" || fail "f: verify rc $rc: $(cat "$T/out" "$T/err")"

# g) lock with no record (record deleted, or older test-lock) -> verify FAILS closed, tests untouched
rm -f "$M"
rc=$(run verify)
[ "$rc" -eq 1 ] || fail "g: verify rc $rc with no record"
grep -q 'no record for this lock .*finish' "$T/err" || fail "g: no msg: $(cat "$T/err")"
! grep -qi 'the user must' "$T/err" || fail "g: message still sends Claude to the user"

# h) unlock --reason clears lock and record; lock works again
cp "$L" "$M"
rc=$(run unlock --reason 'self-test case h, lock again next')
[ "$rc" -eq 0 ] && [ ! -e "$L" ] && [ ! -e "$M" ] || fail "h: unlock left lock or record"
rc=$(run lock)
[ "$rc" -eq 0 ] || fail "h: relock after unlock rc $rc: $(cat "$T/err")"

# i) empty / corrupt / zero-entry lock (record matches it) + edited test -> verify FAILS closed
edit
for body in '' '{"files":' '{"lockedAt":"x","files":{}}'; do
  printf '%s' "$body" > "$L"; cp "$L" "$M"
  rc=$(run verify)
  [ "$rc" -ne 0 ] || fail "i: verify rc 0 on lock body [$body]"
  grep -q 'lock is empty or corrupt' "$T/err" || fail "i: no fail-closed msg for [$body]: $(cat "$T/err")"
done
restore; clean

# j) delete-edit-relock chain: relock refused, verify fails; hand-made fresh lock differs from record
run lock >/dev/null
rm -f "$L"; edit
rc=$(run lock --check true)
[ "$rc" -ne 0 ] && grep -q 'already locked (record' "$T/err" || fail "j: relock after delete allowed (rc $rc)"
[ ! -e "$L" ] || fail "j: relock wrote a lock"
rc=$(run verify)
[ "$rc" -ne 0 ] && grep -q 'lock file deleted' "$T/err" || fail "j: verify passed with lock deleted (rc $rc)"
printf '{"lockedAt":"x","files":{"src/a.spec.ts":"%s"}}' "$(shasum -a 256 "$R/src/a.spec.ts" | cut -c1-64)" > "$L"
rc=$(run verify)
[ "$rc" -ne 0 ] && grep -q 'differs from its record' "$T/err" || fail "j: forged lock passed verify (rc $rc)"
restore; clean

# --- guard. g <cwd> <command> -> rc. Lock active in $R.
run lock >/dev/null; mkdir -p "$R/e2e"; echo x > "$R/e2e/login.ts"; clean; run lock >/dev/null
g() { jq -n --arg d "$1" --arg c "$2" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
# k) rule 6: a shell command is never refused by its text, lock on (most of these were refused before)
for c in 'ls -la .claude/test-lock.json' 'cat .claude/test-lock.json | head -5' 'grep -n "soft-deletes" src/a.spec.ts' \
         'git diff -- src/a.spec.ts > /tmp/d.txt' 'sort -u names.txt' "sed -i '' s/x/y/ src/a.ts" \
         'cat >> /tmp/scratch/x.spec.ts <<EOF' 'python3 /tmp/s.py ~/.local/state/test-lock' 'rm -rf .claude/worktrees/old' \
         'npx vitest run src/a.spec.ts 2>&1 | tee /tmp/vt.log' 'npx vitest run src/a.spec.ts > /tmp/vt.log' 'cat .claude/settings.json'; do
  [ "$(g "$R" "$c")" -eq 0 ] || fail "k: guard blocked: $c ($(cat "$T/err"))"
done
[ "$(g "$T" 'ls ~/.local/state/test-lock')" -eq 0 ] || fail "k: guard blocked a record-dir listing from a folder with no lock"
# l) rule 6, negative: a shell edit of a locked test is not refused, but verify shows it
[ "$(g "$R" "sed -i '' s/x/y/ src/a.spec.ts")" -eq 0 ] || fail "l: shell edit refused by text"
edit
rc=$(run verify)
[ "$rc" -eq 1 ] && grep -qxF 'changed: src/a.spec.ts' "$T/out" || fail "l: shell edit of a locked test not shown by verify (rc $rc): $(cat "$T/out" "$T/err")"
restore
# m) rule 7: a helper (agent_id in the hook input) cannot open the lock; the main session can; verify is open to both
gh() { jq -n --arg d "$R" --arg c "$1" '{tool_name:"Bash",cwd:$d,agent_id:"a1",agent_type:"lane-builder",tool_input:{command:$c}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
for c in 'bash ~/.claude/hooks/test-lock.sh unlock --reason "helper wants to add a case"' 'cd src && bash ~/.claude/hooks/test-lock.sh finish' \
         'bash ~/.claude/hooks/test-lock.sh  finish --reason "done here, closing"'; do
  [ "$(gh "$c")" -eq 2 ] || fail "m: helper allowed: $c"
  grep -qi 'main session' "$T/err" || fail "m: block message does not send the helper to the main session: $(cat "$T/err")"
  [ "$(g "$R" "$c")" -eq 0 ] || fail "m: main session blocked: $c ($(cat "$T/err"))"
done
[ "$(gh 'bash ~/.claude/hooks/test-lock.sh verify')" -eq 0 ] || fail "m: helper verify blocked"
[ "$(gh 'npx vitest run src/a.spec.ts')" -eq 0 ] || fail "m: helper test run blocked"
# n) jq missing -> lock/.claude call denied, unrelated call allowed
mkdir -p "$T/nojq"; ln -s "$(command -v cat)" "$T/nojq/cat"
B=$(command -v bash)
nj() { printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"%s"}}' "$R" "$1" | (PATH=$T/nojq HOME=$T "$B" "$TL" guard 2>"$T/err"); echo $?; }
[ "$(nj 'rm .claude/test-lock.json')" -eq 2 ] || fail "n: jq missing, lock delete allowed"
grep -q 'jq missing' "$T/err" || fail "n: no jq-missing msg"
[ "$(nj 'ls')" -eq 0 ] || fail "n: jq missing blocked unrelated call"
printf '{"tool_name":"Edit","cwd":"%s","tool_input":{"file_path":"src/a.spec.ts"}}' "$R" | (PATH=$T/nojq HOME=$T "$B" "$TL" guard 2>/dev/null)
[ $? -eq 2 ] || fail "n: jq missing, Edit on locked test file allowed"

# --- lock --spec: two specs in the main checkout's .learning/specs (gitignored, as in real repos)
clean
echo '.learning/' >> "$R/.git/info/exclude"
S=$R/.learning/specs/mod; mkdir -p "$S"
spec() { echo "rule $1${2:-}" > "$S/$1.md"; }
spec A; spec B
SA=.learning/specs/mod/A.md; SB=.learning/specs/mod/B.md
LT=$(git -C "$R" rev-parse --show-toplevel)/.claude/test-lock.json

# o) --spec A (relative to cwd, absolute, main-checkout form: one entry) -> only A locked; B edits pass, A edits fail
rc=$(run lock --spec ../$SA --spec "$S/A.md" --spec $SA)
[ "$rc" -eq 0 ] || fail "o: lock --spec rc $rc: $(cat "$T/err")"
[ "$(jq -c .specs "$L")" = "[\"$SA\"]" ] || fail "o: specs = $(jq -c .specs "$L")"
[ "$(jq -c '.files | keys' "$L")" = "[\"$SA\",\"e2e/login.ts\",\"src/a.spec.ts\"]" ] || fail "o: files = $(jq -c '.files | keys' "$L")"
! grep -q 'no --spec given' "$T/err" || fail "o: all-specs notice with --spec"
grep -qxF "locked: 3 files (specs: $SA) -> $LT" "$T/out" || fail "o: locked line: $(cat "$T/out")"
spec B ' v2'
rc=$(run verify)
[ "$rc" -eq 0 ] && grep -qxF "ok: 3 locked files unchanged (specs: $SA)" "$T/out" || fail "o: B edit failed scoped verify (rc $rc): $(cat "$T/out" "$T/err")"
spec A ' v2'
rc=$(run verify)
[ "$rc" -eq 1 ] && [ "$(cat "$T/out")" = "changed: $SA" ] || fail "o: A edit not caught (rc $rc): $(cat "$T/out")"
rm "$S/A.md"
rc=$(run verify)
[ "$rc" -eq 1 ] && [ "$(cat "$T/out")" = "removed: $SA" ] || fail "o: A delete not caught (rc $rc): $(cat "$T/out")"
spec A; spec B; clean

# p) --spec on a missing file, a non-.md file, a .md outside .learning/specs (plain and ../ escape),
#    a name with a backslash (shasum escapes it, so it would never be hashed) -> refused, no lock, no record
echo x > "$S/notes.txt"; echo x > "$R/README.md"; echo x > "$R/.learning/x.md"; echo x > "$S/sib\\1.md"
for a in "$S/missing.md:no such file" "$S/notes.txt:not a .md file" "$R/README.md:not under" "$S/sib\\1.md:backslash or newline" \
         ".learning/specs/../../README.md:not under" ".learning/specs/mod/../../x.md:not under"; do
  rc=$(run lock --spec "${a%:*}")
  [ "$rc" -ne 0 ] || fail "p: lock accepted --spec ${a%:*}"
  [ ! -e "$L" ] && [ ! -e "$M" ] || fail "p: lock or record written for --spec ${a%:*}"
  grep -qF -- "--spec ${a%:*}: ${a##*:}" "$T/err" || fail "p: no refusal msg for ${a%:*}: $(cat "$T/err")"
done

# q) no --spec -> specs "all" + notice; another spec's edit fails verify (old behaviour)
rc=$(run lock)
[ "$rc" -eq 0 ] && [ "$(jq -c .specs "$L")" = '"all"' ] || fail "q: specs = $(jq -c .specs "$L") rc $rc"
grep -qxF "test-lock: no --spec given: locking ALL .learning/specs (another ticket's spec edit will fail verify)" "$T/err" || fail "q: no notice: $(cat "$T/err")"
grep -qxF "locked: 4 files (specs: all) -> $LT" "$T/out" || fail "q: locked line: $(cat "$T/out")"
spec B ' v2'
rc=$(run verify)
[ "$rc" -eq 1 ] && [ "$(cat "$T/out")" = "changed: $SB" ] || fail "q: B edit passed all-specs verify (rc $rc): $(cat "$T/out")"
spec B

# r) legacy lock without a "specs" key (record matches) -> all specs, as before
jq 'del(.specs)' "$L" > "$T/legacy" && cp "$T/legacy" "$L" && cp "$L" "$M"
rc=$(run verify)
[ "$rc" -eq 0 ] && grep -qxF 'ok: 4 locked files unchanged (specs: all)' "$T/out" || fail "r: legacy lock failed verify untouched (rc $rc): $(cat "$T/out" "$T/err")"
spec B ' v2'
rc=$(run verify)
[ "$rc" -eq 1 ] && [ "$(cat "$T/out")" = "changed: $SB" ] || fail "r: B edit passed legacy verify (rc $rc): $(cat "$T/out")"
spec B; clean

# s) guard with a --spec A lock: Edit on B free; Edit on A blocked (also ../, symlinked folder); a Bash command naming a spec is not refused by text
ge() { jq -n --arg d "${2:-$R}" --arg f "$1" '{tool_name:"Edit",cwd:$d,tool_input:{file_path:$f}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
run lock --spec $SA >/dev/null
[ "$(ge "$S/B.md")" -eq 0 ] || fail "s: Edit on unlocked spec B blocked ($(cat "$T/err"))"
[ "$(g "$R" "grep -n rule $SA > /tmp/rules.txt")" -eq 0 ] || fail "s: Bash command naming a locked spec refused by text"
[ "$(ge "$S/A.md")" -eq 2 ] || fail "s: Edit on locked spec A allowed"
[ "$(ge "$S/nope/../A.md")" -eq 2 ] || fail "s: Edit on locked spec A via ../ allowed"
ln -s mod "$R/.learning/specs/alias"
[ "$(ge "$R/.learning/specs/alias/A.md")" -eq 2 ] || fail "s: Edit on locked spec A via symlinked folder allowed"
rm "$R/.learning/specs/alias"
clean

# s2) guard with an "all" lock and a legacy lock: B is listed, so blocked too; a new spec file is free (rule 2)
run lock >/dev/null
for kind in all legacy; do
  [ $kind = legacy ] && { jq 'del(.specs)' "$L" > "$T/legacy" && cp "$T/legacy" "$L"; }
  [ "$(jq -c .specs "$L")" = "$([ $kind = all ] && echo '"all"' || echo null)" ] || fail "s2: $kind lock setup wrong"
  [ "$(ge "$S/B.md")" -eq 2 ] || fail "s2: $kind lock, Edit on spec B allowed"
  [ "$(ge "$S/C.md")" -eq 0 ] || fail "s2: $kind lock, Edit on a new spec file blocked ($(cat "$T/err"))"
done
clean

# t) corrupt "specs" with a matching record -> verify fails closed
run lock --spec $SA >/dev/null
cp "$M" "$T/good"
for v in '5' '["../x.md"]' '[".learning/specs/../../README.md"]'; do
  jq --argjson v "$v" '.specs = $v' "$M" > "$L" && cp "$L" "$M"
  rc=$(run verify)
  [ "$rc" -eq 1 ] && grep -q 'lock specs list is corrupt' "$T/err" || fail "t: verify rc $rc on specs $v: $(cat "$T/out" "$T/err")"
done
# a listed spec with no hash in "files" -> verify fails closed
jq --arg b "$SB" '.specs += [$b]' "$T/good" > "$L" && cp "$L" "$M"
rc=$(run verify)
[ "$rc" -eq 1 ] && grep -q 'a locked spec has no hash in the lock' "$T/err" || fail "t: verify rc $rc on unhashed spec: $(cat "$T/out" "$T/err")"
clean

# v) --spec file that cannot be hashed (unreadable) -> lock refused, no lock, no record
chmod 000 "$S/A.md"
rc=$(run lock --spec $SA)
chmod 644 "$S/A.md"
[ "$rc" -ne 0 ] && [ ! -e "$L" ] && [ ! -e "$M" ] || fail "v: lock written for an unhashable spec (rc $rc)"
grep -q 'a --spec file could not be hashed. Lock NOT written.' "$T/err" || fail "v: no refusal msg: $(cat "$T/err")"

# u) linked worktree: specs live in the main checkout; lock --spec A from the worktree
git -C "$R" add src e2e && git -C "$R" -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -qm t || fail "u: commit"
W=$T/wt; git -C "$R" worktree add -q "$W" -b wt || fail "u: worktree add"
runw() { (cd "$W" && HOME=$T XDG_STATE_HOME=$T/state bash "$TL" "$@" >"$T/out" 2>"$T/err"); echo $?; }
rc=$(runw lock --spec $SA)
[ "$rc" -eq 0 ] || fail "u: lock from worktree rc $rc: $(cat "$T/err")"
spec B ' v2'
rc=$(runw verify)
[ "$rc" -eq 0 ] && grep -qxF "ok: 3 locked files unchanged (specs: $SA)" "$T/out" || fail "u: main-checkout B edit failed worktree verify (rc $rc): $(cat "$T/out" "$T/err")"
[ "$(ge "$S/B.md" "$W")" -eq 0 ] || fail "u: Edit on spec B from worktree blocked ($(cat "$T/err"))"
[ "$(ge "$S/A.md" "$W")" -eq 2 ] || fail "u: Edit on locked spec A from worktree allowed"
spec A ' v2'
rc=$(runw verify)
[ "$rc" -eq 1 ] && [ "$(cat "$T/out")" = "changed: $SA" ] || fail "u: A edit not caught from worktree (rc $rc): $(cat "$T/out")"


# ===== seal rules. Fresh repo R2: one old test (a), one test file of the ticket (t).
R2=$T/repo2; mkdir -p "$R2/src"; git -C "$R2" init -q || fail "git init R2"
echo "it('old', () => {})" > "$R2/src/a.spec.ts"; echo "it('ticket', () => {})" > "$R2/src/t.spec.ts"
L2=$R2/.claude/test-lock.json
K=$(printf %s "$(git -C "$R2" rev-parse --show-toplevel)" | shasum -a 256 | cut -c1-64)
M2=$T/state/test-lock/$K.json; B2=$T/state/test-lock/$K.base.json; LOG=$T/state/test-lock/openings.log
run2() { (cd "$R2/src" && HOME=$T XDG_STATE_HOME=$T/state bash "$TL" "$@" >"$T/out" 2>"$T/err"); echo $?; }
gw() { jq -n --arg d "${3:-$R2}" --arg f "$2" --arg t "$1" '{tool_name:$t,cwd:$d,tool_input:{file_path:$f}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
gone() { [ ! -e "$L2" ] && [ ! -e "$M2" ] && [ ! -e "$B2" ]; }
old() { echo "it('old', () => {})" > "$R2/src/a.spec.ts"; }
weaken() { echo "it('old, weakened', () => {})" > "$R2/src/a.spec.ts"; }
rm -rf "$T/state"

# w) rule 1: finish on an untouched run -> exit 0; lock, record and baseline gone; one log line
rc=$(run2 lock)
[ "$rc" -eq 0 ] && [ -f "$B2" ] || fail "w: lock wrote no baseline at $B2 (rc $rc): $(cat "$T/err")"
rc=$(run2 finish)
[ "$rc" -eq 0 ] || fail "w: finish rc $rc on an untouched run: $(cat "$T/out" "$T/err")"
grep -qxF 'ok: 2 locked files unchanged since first lock (specs: all)' "$T/out" || fail "w: no ok line: $(cat "$T/out")"
gone || fail "w: finish left lock, record or baseline"
[ "$(jq -c 'select(.action == "finish") | [.clean, (.changed | length)]' "$LOG")" = '[true,0]' ] || fail "w: log line wrong: $(cat "$LOG" 2>&1)"

# w2) rule 1, negative: an old test changed -> finish exit 1, names it, removes nothing; with --reason it closes and logs
run2 lock >/dev/null
weaken
rc=$(run2 finish)
[ "$rc" -eq 1 ] || fail "w2: finish rc $rc although an old test changed"
grep -qxF 'changed since first lock: src/a.spec.ts' "$T/out" || fail "w2: changed test not named: $(cat "$T/out")"
grep -q -- '--reason' "$T/err" || fail "w2: no hint to --reason: $(cat "$T/err")"
[ -f "$L2" ] && [ -f "$M2" ] && [ -f "$B2" ] || fail "w2: refused finish removed something"
rc=$(run2 finish --reason 'x')
[ "$rc" -eq 1 ] && [ -f "$L2" ] || fail "w2: finish accepted a one-letter reason"
rc=$(run2 finish --reason 'contract changed, the user said yes to the new rule')
[ "$rc" -eq 0 ] && gone || fail "w2: finish --reason rc $rc or files left: $(cat "$T/err")"
grep -qxF 'changed since first lock: src/a.spec.ts' "$T/out" || fail "w2: finish --reason hid the changed test: $(cat "$T/out")"
[ "$(jq -c 'select(.clean == false) | [.action, .reason, .changed]' "$LOG")" = '["finish","contract changed, the user said yes to the new rule",["src/a.spec.ts"]]' ] || fail "w2: log line wrong: $(cat "$LOG")"
old

# x) rule 2: a new test file may be written while locked; verify lists it and stays 0; a listed file stays blocked
run2 lock >/dev/null
[ "$(gw Write "$R2/src/new.spec.ts")" -eq 0 ] || fail "x: Write of a new test file blocked ($(cat "$T/err"))"
[ "$(gw Write "$T/scratch/probe.e2e-spec.ts")" -eq 0 ] || fail "x: Write of a scratch test file outside the repo blocked ($(cat "$T/err"))"
[ "$(gw Write "$R2/src/a.spec.ts")" -eq 2 ] || fail "x: Write on a listed test file allowed"
grep -q -- 'unlock --reason' "$T/err" || fail "x: block message does not name unlock --reason: $(cat "$T/err")"
! grep -qi 'tell the user' "$T/err" || fail "x: block message still says tell the user"
[ "$(gw Edit "src/t.spec.ts")" -eq 2 ] || fail "x: Edit on a listed test file by relative path allowed"
[ "$(gw Edit "$L2")" -eq 2 ] || fail "x: Edit on the lock file allowed"
[ "$(gw Write "$M2" "$T")" -eq 2 ] || fail "x: Write on the lock record allowed"
[ "$(gw Write "$LOG" "$T")" -eq 2 ] || fail "x: Write on the openings log allowed"
echo "it('new', () => {})" > "$R2/src/new.spec.ts"
rc=$(run2 verify)
[ "$rc" -eq 0 ] || fail "x: verify rc $rc with only a new file: $(cat "$T/out" "$T/err")"
grep -qxF 'added: src/new.spec.ts' "$T/out" && grep -qxF 'ok: 2 locked files unchanged (specs: all)' "$T/out" || fail "x: verify output: $(cat "$T/out")"
rc=$(run2 finish)
[ "$rc" -eq 0 ] && gone && grep -qxF 'added: src/new.spec.ts' "$T/out" || fail "x: finish with only a new file rc $rc: $(cat "$T/out" "$T/err")"
[ "$(jq -c 'select(.added == ["src/new.spec.ts"]) | .clean' "$LOG")" = true ] || fail "x: added file not in the log: $(cat "$LOG")"
rm "$R2/src/new.spec.ts"

# y) rule 3: unlock needs a reason of 10+ characters; it keeps the baseline
run2 lock >/dev/null
rc=$(run2 unlock);                       [ "$rc" -eq 1 ] && [ -f "$L2" ] && grep -q -- '--reason' "$T/err" || fail "y: unlock with no reason accepted (rc $rc)"
rc=$(run2 unlock --reason);              [ "$rc" -eq 1 ] && [ -f "$L2" ] && grep -q -- '--reason' "$T/err" || fail "y: unlock --reason with no text accepted (rc $rc)"
rc=$(run2 unlock --reason 'x');          [ "$rc" -eq 1 ] && [ -f "$L2" ] && grep -q -- '--reason' "$T/err" || fail "y: one-letter reason accepted (rc $rc)"
rc=$(run2 unlock --reason '            '); [ "$rc" -eq 1 ] && [ -f "$L2" ] && grep -q -- '--reason' "$T/err" || fail "y: blank reason accepted (rc $rc)"
rc=$(run2 unlock --reason 'more cases for the ticket test file')
[ "$rc" -eq 0 ] && [ ! -e "$L2" ] && [ ! -e "$M2" ] || fail "y: unlock --reason rc $rc or lock left: $(cat "$T/err")"
[ -f "$B2" ] || fail "y: unlock removed the baseline"
cp "$B2" "$T/base-before"

# y2) rule 5, the cheat path: unlock, change an OLD test, lock again -> verify is green, finish still names the old test
weaken
rc=$(run2 lock)
[ "$rc" -eq 0 ] || fail "y2: lock again rc $rc: $(cat "$T/err")"
cmp -s "$B2" "$T/base-before" || fail "y2: lock again overwrote the baseline"
rc=$(run2 verify)
[ "$rc" -eq 0 ] || fail "y2: verify after lock again rc $rc"
rc=$(run2 finish)
[ "$rc" -eq 1 ] && grep -qxF 'changed since first lock: src/a.spec.ts' "$T/out" || fail "y2: change of an old test hidden by unlock + lock (rc $rc): $(cat "$T/out")"
! grep -q 't.spec.ts' "$T/out" || fail "y2: untouched ticket test named: $(cat "$T/out")"
rm "$R2/src/t.spec.ts"
rc=$(run2 finish)
[ "$rc" -eq 1 ] && grep -qxF 'removed since first lock: src/t.spec.ts' "$T/out" || fail "y2: removed test not named (rc $rc): $(cat "$T/out")"
echo "it('ticket', () => {})" > "$R2/src/t.spec.ts"; old
rc=$(run2 finish)
[ "$rc" -eq 0 ] && gone || fail "y2: finish after the tests were put back rc $rc: $(cat "$T/out" "$T/err")"
# log: one line per opening of this repo, with the reason; another repo does not see it
rc=$(run2 log)
[ "$rc" -eq 0 ] && grep -q 'unlock.*more cases for the ticket test file' "$T/out" || fail "y2: log does not show the unlock reason: $(cat "$T/out" "$T/err")"
[ "$(grep -c . "$T/out")" -eq "$(jq -c --arg r "$(git -C "$R2" rev-parse --show-toplevel)" 'select(.repo == $r)' "$LOG" | grep -c .)" ] || fail "y2: log line count differs from the log file"
run log >/dev/null
! grep -q 'more cases for the ticket test file' "$T/out" || fail "y2: log of another repo shows this repo's line"

# z) rule 4: leftovers. A record with no lock file, an old lock with no baseline, and nothing at all
run2 lock >/dev/null; rm -f "$L2" "$B2"
rc=$(run2 finish)
[ "$rc" -eq 0 ] && gone || fail "z: finish on a record with no lock file rc $rc: $(cat "$T/out" "$T/err")"
run2 lock >/dev/null; rm -f "$B2"
rc=$(run2 finish)
[ "$rc" -eq 0 ] && gone || fail "z: finish on an old lock with no baseline rc $rc: $(cat "$T/out" "$T/err")"
run2 lock >/dev/null; rm -f "$B2"; weaken
rc=$(run2 finish)
[ "$rc" -eq 1 ] && grep -qxF 'changed since first lock: src/a.spec.ts' "$T/out" || fail "z: old lock with no baseline hid a changed test (rc $rc): $(cat "$T/out")"
old; run2 finish >/dev/null
rc=$(run2 finish)
[ "$rc" -eq 1 ] && grep -q 'no lock' "$T/err" || fail "z: finish with nothing to finish rc $rc: $(cat "$T/err")"
rc=$(run2 unlock --reason 'nothing here to unlock at all')
[ "$rc" -eq 1 ] && grep -q 'no lock' "$T/err" || fail "z: unlock with nothing to unlock rc $rc"
# after a finish, the next lock starts a new baseline
echo "it('old, v2 by a merged ticket', () => {})" > "$R2/src/a.spec.ts"
run2 lock >/dev/null
rc=$(run2 finish)
[ "$rc" -eq 0 ] && gone || fail "z: a new run was compared with the baseline of a finished run (rc $rc): $(cat "$T/out")"

echo "PASS: 30 cases (a, b, b2, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, s2, t, u, v, w, w2, x, y, y2, z)"
