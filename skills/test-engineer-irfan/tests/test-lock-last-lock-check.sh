#!/usr/bin/env bash
# Asserts test-lock.sh: finish also compares with the LAST lock (files the first lock never saw),
# the helper rule matches a real call only, path spelling does not get past the guard, unlock logs what it could not check.
# Run: bash ~/.claude/skills/test-engineer-irfan/tests/test-lock-last-lock-check.sh  (exit 0 = all pass)
set -u
TL=${TL:-$HOME/.claude/hooks/test-lock.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/tllast.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

R=$T/repo; mkdir -p "$R/src" "$R/.learning/specs/mod"
git -C "$R" init -q || fail "git init"
echo '.learning/' >> "$R/.git/info/exclude"
echo "it('old', () => {})" > "$R/src/a.spec.ts"; echo "export const a = 1" > "$R/src/b.ts"
echo "rule A" > "$R/.learning/specs/mod/A.md"; echo "rule B" > "$R/.learning/specs/mod/B.md"
SA=.learning/specs/mod/A.md; SB=.learning/specs/mod/B.md
L=$R/.claude/test-lock.json
K=$(printf %s "$(git -C "$R" rev-parse --show-toplevel)" | shasum -a 256 | cut -c1-64)
M=$T/state/test-lock/$K.json; B=$T/state/test-lock/$K.base.json; LOG=$T/state/test-lock/openings.log
# HOME + XDG_STATE_HOME isolated so nothing writes outside the temp dir
run() { (cd "$R" && HOME=$T XDG_STATE_HOME=$T/state bash "$TL" "$@" >"$T/out" 2>"$T/err"); echo $?; }
gone() { [ ! -e "$L" ] && [ ! -e "$M" ] && [ ! -e "$B" ]; }
strong() { echo "it('new', () => { expect(fee).toBe(11) })" > "$R/src/new.spec.ts"; }
weak() { echo "it('new', () => {})" > "$R/src/new.spec.ts"; }
# first lock, a new test file, unlock, second lock: the new file is sealed by the second lock only
second_lock() {
  run lock --spec $SA >/dev/null; strong
  run unlock --reason 'more cases, then lock again' >/dev/null
  [ "$(run lock --spec "${1:-$SA}")" -eq 0 ] || fail "$2: second lock failed: $(cat "$T/err")"
}

# a) positive: the new file is untouched after the second lock -> finish exit 0, listed as added, no "last lock" line
second_lock $SA a
rc=$(run finish)
[ "$rc" -eq 0 ] && gone || fail "a: finish rc $rc on an untouched second lock: $(cat "$T/out" "$T/err")"
grep -qxF 'added: src/new.spec.ts' "$T/out" || fail "a: new file not listed: $(cat "$T/out")"
! grep -q 'since last lock' "$T/out" || fail "a: clean run names a last-lock change: $(cat "$T/out")"
rm -rf "$R/src/new.spec.ts" "$T/state"

# b) negative: the new test is weakened after the second lock -> finish names it, exit 1, removes nothing
second_lock $SA b
weak
[ "$(run verify)" -eq 1 ] || fail "b: verify did not fail on the weakened new test"
rc=$(run finish)
[ "$rc" -eq 1 ] || fail "b: finish rc $rc although a test sealed by the last lock was weakened: $(cat "$T/out")"
grep -qxF 'changed since last lock: src/new.spec.ts' "$T/out" || fail "b: weakened test not named: $(cat "$T/out")"
[ -f "$L" ] && [ -f "$M" ] && [ -f "$B" ] || fail "b: refused finish removed something"
rc=$(run finish --reason 'weakened on purpose for this self-test')
[ "$rc" -eq 0 ] && gone || fail "b: finish --reason rc $rc: $(cat "$T/err")"
[ "$(jq -c 'select(.action == "finish") | [.clean, .changed]' "$LOG")" = '[false,["src/new.spec.ts"]]' ] || fail "b: log line wrong: $(cat "$LOG")"
rm -rf "$R/src/new.spec.ts" "$T/state"

# c) the new test is deleted after the second lock -> named as removed
second_lock $SA c
rm "$R/src/new.spec.ts"
rc=$(run finish)
[ "$rc" -eq 1 ] && grep -qxF 'removed since last lock: src/new.spec.ts' "$T/out" || fail "c: removed test not named (rc $rc): $(cat "$T/out")"
run finish --reason 'removed on purpose for this self-test' >/dev/null; gone || fail "c: cleanup"
rm -rf "$T/state"

# d) wrong spec locked first, the right one in the second lock, then the right one changes -> named
second_lock $SB d
echo "rule B, loosened" > "$R/$SB"
rc=$(run finish)
[ "$rc" -eq 1 ] && grep -qxF "changed since last lock: $SB" "$T/out" || fail "d: change of the spec in the last lock hidden (rc $rc): $(cat "$T/out")"
echo "rule B" > "$R/$SB"
# put back -> clean; a file the first lock knows is judged by the first lock only
rc=$(run finish)
[ "$rc" -eq 0 ] && gone || fail "d: finish after the spec was put back rc $rc: $(cat "$T/out" "$T/err")"
rm -rf "$R/src/new.spec.ts" "$T/state"

# e) helper rule: a real call is blocked (also with quotes); text that only mentions the command is not
run lock >/dev/null
gh() { jq -n --arg d "$R" --arg c "$1" '{tool_name:"Bash",cwd:$d,agent_id:"a1",tool_input:{command:$c}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
for c in 'bash ~/.claude/hooks/test-lock.sh "unlock" --reason "quoted subcommand"' 'cd src; sh ../test-lock.sh finish' \
         'bash "$HOME/.claude/hooks/test-lock.sh" finish' "npm test
bash ~/.claude/hooks/test-lock.sh finish"; do
  [ "$(gh "$c")" -eq 2 ] || fail "e: helper allowed: $c"
done
for c in 'grep -n "never run test-lock.sh unlock" docs/rules.md' 'git commit -m "docs: run test-lock.sh finish at the end"' \
         'bash ~/.claude/hooks/test-lock.sh verify' 'bash ~/.claude/hooks/test-lock.sh log'; do
  [ "$(gh "$c")" -eq 0 ] || fail "e: helper blocked on text that does not run unlock or finish: $c ($(cat "$T/err"))"
done

# f) path spelling: another letter case, a symlink to a locked file, the lock file in capitals -> blocked; a source file is free
gw() { jq -n --arg d "$R" --arg f "$1" '{tool_name:"Edit",cwd:$d,tool_input:{file_path:$f}}' |
  (HOME=$T XDG_STATE_HOME=$T/state bash "$TL" guard 2>"$T/err"); echo $?; }
ln -s a.spec.ts "$R/src/link.ts"
for f in "$R/src/A.spec.ts" "$R/src/link.ts" "$R/.claude/TEST-LOCK.json"; do
  [ "$(gw "$f")" -eq 2 ] || fail "f: Edit allowed on $f"
done
[ "$(gw "$R/src/b.ts")" -eq 0 ] || fail "f: Edit on a source file blocked ($(cat "$T/err"))"
rm "$R/src/link.ts"

# g) unlock that cannot compare (lock unreadable) does not log "clean"
printf '{' > "$L"
rc=$(run unlock --reason 'lock file is broken, open it anyway')
[ "$rc" -eq 0 ] || fail "g: unlock rc $rc: $(cat "$T/err")"
[ "$(jq -c 'select(.action == "unlock") | .clean' "$LOG" | tail -1)" = false ] || fail "g: unlock logged clean for a lock it could not read: $(cat "$LOG")"

echo "PASS: 7 cases (a, b, c, d, e, f, g)"
