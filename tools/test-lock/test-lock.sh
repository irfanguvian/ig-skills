#!/usr/bin/env bash
# test-lock.sh — seal tests during implementation. The agent may open the seal, but every opening is logged
# and finish compares with the first lock of the run, so a change to an old test cannot be hidden.
#   lock    write <repo>/.claude/test-lock.json: sha256 of tests, snapshot baselines, .learning/specs, plus the
#           record $STATE/<sha256 of repo root>.json (a deleted lock shows up) and, if none, the baseline <same>.base.json
#           --check "<cmd>": run <cmd> (bash -c, repo root) first; non-zero = lock NOT written
#           --spec <file> (repeatable): lock only these .learning/specs files, not all of them (lock "specs")
#   verify  recompute vs the lock: changed/removed = exit 1, added only = exit 0. Fails closed: no record,
#           lock missing or different from its record, empty or corrupt lock = exit 1
#   unlock --reason "<why>"     open the seal to change a test: delete lock and record, keep the baseline, log it
#   finish [--reason "<why>"]   end the run: compare with the baseline; a changed or removed test needs --reason.
#                               Deletes lock, record and baseline, logs it
#   log     this repo's openings from $STATE/openings.log, oldest first
#   guard   PreToolUse hook. stdin = hook JSON. exit 2 = block the tool call. Helpers cannot unlock or finish
# Needs: git, jq, shasum, cmp. Bash 3.2 safe. STATE = ${XDG_STATE_HOME:-$HOME/.local/state}/test-lock

LOCK=.claude/test-lock.json
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/test-lock
LOGF=$STATE/openings.log
SEALED='This file is in the test lock. New test: write a new file. It must change: test-lock.sh unlock --reason "<why>", change it, lock again. An old test looks wrong: stop and ask the user.'
NO_DIFF='{"removed":[],"added":[],"changed":[]}'

die() { echo "test-lock: $*" >&2; exit 1; }
block() { echo "test-lock: $*" >&2; exit 2; }

# $1 = path relative to repo root. Patterns match at any depth (monorepos).
is_locked() {
  case "/$1" in
    *.spec.ts|*.spec.tsx|*.test.ts|*.test.tsx|*.e2e-spec.ts|*/e2e/*|*-snapshots/*|*/__snapshots__/*|*/.learning/specs/*|*/tests/*.rs) return 0 ;;
  esac
  return 1
}

# "sha  path" lines. Tests: git tracked + untracked, not ignored. Specs: .learning is gitignored, so find.
# .learning sits in the main checkout ($common), also when run from a linked worktree.
# $1 = spec scope: "all", or .learning/specs/... paths one per line (a missing one is left out -> "removed:").
hashes() {
  local files=() specs=() p
  cd "$top" || exit 1
  while IFS= read -r p; do
    is_locked "$p" && [ -f "$p" ] && files+=("$p")
  done < <(git ls-files -co --exclude-standard)
  [ ${#files[@]} -gt 0 ] && shasum -a 256 "${files[@]}"
  cd "$common" || exit 1
  if [ "$1" = all ]; then
    [ -d .learning/specs ] && find .learning/specs -type f -name '*.md' -exec shasum -a 256 {} +
  else
    while IFS= read -r p; do [ -f "$p" ] && specs+=("$p"); done <<<"$1"
    [ ${#specs[@]} -gt 0 ] && shasum -a 256 "${specs[@]}"
  fi
  return 0
}

# $1 = --spec arg: absolute, relative to here, or .learning/specs/... of the main checkout.
# Prints .learning/specs/<rest> of the real file; symlinks and anything outside that folder are refused.
spec_path() {
  local f=$1 base d
  case $f in /*) ;; .learning/specs/*) f="$common/$f" ;; *) f="$PWD/$f" ;; esac
  base=$(cd -P "$common/.learning/specs" 2>/dev/null && pwd -P) || die "no .learning/specs folder in $common"
  case $f in *\\*|*$'\n'*) die "--spec $1: backslash or newline in the path" ;; esac
  [ -f "$f" ] || die "--spec $1: no such file"
  [[ $f == *.md && ! -L $f ]] || die "--spec $1: not a .md file (symlinks refused)"
  d=$(cd -P "${f%/*}/" && pwd -P) || die "--spec $1: cannot resolve its folder"
  [[ $d/ == "$base"/* ]] || die "--spec $1: not under $common/.learning/specs"
  echo ".learning/specs${d#"$base"}/${f##*/}"
}

# $1 = a lock file (lock, record or baseline). 0 = "files" is a non-empty object
files_ok() { jq -e '.files | type == "object" and length > 0' "$1" >/dev/null 2>&1; }
# no "specs" key = lock from an older test-lock = all specs
specs_ok() {
  jq -e 'if has("specs") then .specs else "all" end
    | . == "all" or (type == "array" and length > 0 and all(.[]; type == "string" and startswith(".learning/specs/")
      and endswith(".md") and (test("\n|(^|/)\\.\\.?(/|$)") | not)))' "$1" >/dev/null 2>&1
}
# 0 = every listed spec got a hash (to_json drops lines shasum escaped, or a file it could not read)
specs_hashed() { jq -e '(.specs // "all") == "all" or ((.specs - (.files | keys)) | length == 0)' "$1" >/dev/null 2>&1; }
specs_label() { jq -r '"specs: " + (if (.specs // "all") == "all" then "all" else .specs | join(", ") end)' "$1"; }

to_json() { jq -Rn '[inputs | capture("^(?<h>[0-9a-f]{64})  (?<p>.+)$") | {(.p): .h}] | add // {}'; }

# $1 = a readable lock file. Prints {"removed":[..],"added":[..],"changed":[..]}: files now vs that lock, in its spec scope.
diff_json() {
  local scope
  scope=$(jq -r 'if has("specs") and .specs != "all" then .specs[] else "all" end' "$1") || return 1
  jq -cn --slurpfile old "$1" --slurpfile new <(hashes "$scope" | to_json) '
    $old[0].files as $o | $new[0] as $n
    | {removed: [$o | keys[] | select($n[.] == null)],
       added: [$n | keys[] | select($o[.] == null)],
       changed: [$o | keys[] | select($n[.] != null and $n[.] != $o[.])]}'
}

# --reason "<why>" -> $reason with outer spaces trimmed; reason_ok = 10+ characters
read_reason() {
  reason=
  while [ $# -gt 0 ]; do
    case "$1" in
      --reason) reason=${2:-}; shift; [ $# -gt 0 ] && shift ;;
      *) die "unknown arg: $1" ;;
    esac
  done
  reason=${reason#"${reason%%[![:space:]]*}"}
  reason=${reason%"${reason##*[![:space:]]}"}
}
reason_ok() { [ ${#reason} -ge 10 ]; }

# $1 = unlock|finish, $2 = clean (true|false), $3 = diff_json object. Appends one JSON line; jq escapes the reason.
log_line() {
  mkdir -p "$STATE" && chmod 700 "$STATE" &&
    jq -cn --arg at "$(date -u +%FT%TZ)" --arg repo "$top" --arg a "$1" --arg r "$reason" --argjson c "$2" --argjson d "$3" \
      '{at: $at, repo: $repo, action: $a, reason: $r, clean: $c, changed: $d.changed, removed: $d.removed, added: $d.added}' >> "$LOGF" ||
    die "log write failed ($LOGF). Nothing removed."
}

lock() {
  local check= out rc n p specs=() scope
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) [ -n "${2:-}" ] || die "--check needs a command"; check=$2; shift 2 ;;
      --spec) [ -n "${2:-}" ] || die "--spec needs a file"; p=$(spec_path "$2") || exit 1; specs+=("$p"); shift 2 ;;
      *) die "unknown lock arg: $1" ;;
    esac
  done
  [ -f "$lockf" ] && die "already locked ($lockf). Run is over: test-lock.sh finish. A test must change: test-lock.sh unlock --reason \"<why>\"."
  [ -f "$record" ] && die "already locked (record $record, lock file gone). Run test-lock.sh finish, or unlock --reason \"<why>\"."
  if [ -n "$check" ]; then
    out=$(cd "$top" && bash -c "$check" 2>&1); rc=$?
    [ $rc -eq 0 ] || { echo "test-lock: check failed (exit $rc), lock NOT written" >&2; printf '%s\n' "$out" | tail -n 20 >&2; exit 1; }
  else
    echo "test-lock: no --check given (lint/typecheck not verified)" >&2
  fi
  if [ ${#specs[@]} -gt 0 ]; then
    scope=$(printf '%s\n' "${specs[@]}")
  else
    scope=all
    echo "test-lock: no --spec given: locking ALL .learning/specs (another ticket's spec edit will fail verify)" >&2
  fi
  # ponytail: re-test after a slow check; ms window to the write stays, O_EXCL write if parallel locks ever race
  [ -f "$lockf" ] && die "locked by another run while check ran ($lockf). Lock NOT written."
  mkdir -p "$top/.claude"
  hashes "$scope" | to_json | jq --arg at "$(date -u +%FT%TZ)" --arg s "$scope" \
    '{lockedAt: $at, specs: (if $s == "all" then $s else $s | split("\n") | unique end), files: .}' > "$lockf" || { rm -f "$lockf"; die "write failed"; }
  n=$(jq '.files | length' "$lockf")
  [ "$n" -gt 0 ] 2>/dev/null || { rm -f "$lockf"; die "nothing to lock: no test, snapshot or spec file found. Lock NOT written."; }
  specs_hashed "$lockf" || { rm -f "$lockf"; die "a --spec file could not be hashed. Lock NOT written."; }
  mkdir -p "$STATE" && chmod 700 "$STATE" && cp "$lockf" "$record" || { rm -f "$lockf" "$record"; die "record write failed ($record). Lock NOT written."; }
  # the baseline is the first lock of the run: a relock after unlock keeps it, finish removes it
  if [ -f "$base" ]; then echo "test-lock: baseline kept from the first lock ($(jq -r '.lockedAt // "?"' "$base" 2>/dev/null), $(specs_label "$base" 2>/dev/null)): finish compares with it" >&2
  else cp "$lockf" "$base" || { rm -f "$lockf" "$record"; die "baseline write failed ($base). Lock NOT written."; }; fi
  local ex; ex=$(git rev-parse --path-format=absolute --git-path info/exclude)
  mkdir -p "${ex%/*}"
  grep -qxF "$LOCK" "$ex" 2>/dev/null || echo "$LOCK" >> "$ex"
  echo "locked: $n files ($(specs_label "$lockf")) -> $lockf"
}

verify() {
  local d
  if [ -f "$record" ]; then
    [ -f "$lockf" ] || die "lock file deleted ($lockf) but its record exists ($record). Close it: test-lock.sh finish, and put its output in the report."
    cmp -s "$lockf" "$record" || die "lock file changed: it differs from its record ($record). Close it: test-lock.sh finish, and put its output in the report."
  else
    [ -f "$lockf" ] || die "no lock at $lockf"
    die "no record for this lock ($record): run test-lock.sh finish, then lock again."
  fi
  files_ok "$lockf" || die "lock is empty or corrupt ($lockf), cannot verify. Close it: test-lock.sh finish, and put its output in the report."
  specs_ok "$lockf" || die "lock specs list is corrupt ($lockf), cannot verify. Close it: test-lock.sh finish, and put its output in the report."
  specs_hashed "$lockf" || die "a locked spec has no hash in the lock ($lockf), cannot verify. Close it: test-lock.sh finish, and put its output in the report."
  d=$(diff_json "$lockf") || die "compare failed, cannot verify"
  jq -r '(.removed[] | "removed: \(.)"), (.added[] | "added: \(.)"), (.changed[] | "changed: \(.)")' <<<"$d"
  jq -e '.changed + .removed | length == 0' <<<"$d" >/dev/null || exit 1
  echo "ok: $(jq '.files | length' "$lockf") locked files unchanged ($(specs_label "$lockf"))"
}

unlock() {
  local d clean=true
  read_reason "$@"
  reason_ok || die "unlock needs --reason \"<why>\" (10+ characters). Nothing removed."
  [ -f "$lockf" ] || [ -f "$record" ] || die "no lock to unlock ($lockf)"
  if [ -f "$lockf" ] && files_ok "$lockf" && specs_ok "$lockf" && specs_hashed "$lockf" && d=$(diff_json "$lockf"); then
    jq -e '.changed + .removed | length == 0' <<<"$d" >/dev/null || clean=false
  else
    d=$NO_DIFF; clean=false
  fi
  log_line unlock "$clean" "$d"
  rm -f "$lockf" "$record" && echo "unlocked: $lockf (baseline kept: finish compares with it)"
}

finish() {
  local ref last d d2 known='{}' clean=true
  read_reason "$@"
  for ref in "$base" "$record" "$lockf" ""; do [ -f "$ref" ] && break; done
  [ -n "$ref" ] || die "no lock to finish ($lockf)"
  if files_ok "$ref" && specs_ok "$ref" && specs_hashed "$ref" && d=$(diff_json "$ref"); then
    jq -r '(.changed[] | "changed since first lock: \(.)"), (.removed[] | "removed since first lock: \(.)"), (.added[] | "added: \(.)")' <<<"$d"
    jq -e '.changed + .removed | length == 0' <<<"$d" >/dev/null || clean=false
    known=$(jq -c .files "$ref")
  else
    d=$NO_DIFF; clean=false
    echo "test-lock: the first lock ($ref) cannot be read as a lock, so a change cannot be ruled out" >&2
  fi
  # a file sealed only by a later lock (new test, other spec) is not in the first lock: the last lock judges it
  for last in "$lockf" "$record" ""; do [ -f "$last" ] && break; done
  if [ -n "$last" ] && ! cmp -s "$last" "$ref"; then
    if files_ok "$last" && specs_ok "$last" && specs_hashed "$last" && d2=$(diff_json "$last"); then
      d2=$(jq -cn --argjson k "$known" --argjson b "$d2" '{changed: [$b.changed[] | select($k[.] == null)], removed: [$b.removed[] | select($k[.] == null)]}')
      jq -r '(.changed[] | "changed since last lock: \(.)"), (.removed[] | "removed since last lock: \(.)")' <<<"$d2"
      jq -e '.changed + .removed | length == 0' <<<"$d2" >/dev/null || clean=false
      d=$(jq -cn --argjson a "$d" --argjson b "$d2" '$a | .changed += $b.changed | .removed += $b.removed | .added -= ($b.changed + $b.removed)')
    else
      clean=false
      echo "test-lock: the last lock ($last) cannot be read as a lock, so a change cannot be ruled out" >&2
    fi
  fi
  if [ $clean = true ]; then
    echo "ok: $(jq '.files | length' "$ref") locked files unchanged since first lock ($(specs_label "$ref"))"
  else
    reason_ok || die "tests changed or removed since first lock. Put them back, or finish --reason \"<why>\" (10+ characters). Nothing removed."
  fi
  log_line finish "$clean" "$d"
  rm -f "$lockf" "$record" "$base" && echo "finished: $lockf"
}

log() {
  [ -f "$LOGF" ] || return 0
  jq -Rr --arg r "$top" 'fromjson? | select(.repo == $r)
    | "\(.at) \(.action) \(if .clean then "clean" else "changed" end) added=\(.added | length) changed=\(.changed | length) removed=\(.removed | length) reason: \(.reason // "" | tostring | gsub("[[:cntrl:]]"; " "))"' "$LOGF"
}

# Walk up from $1 to the dir holding the lock. Pure bash, no git: runs on every Edit/Write.
lock_root() {
  local d=$1
  while [ -n "$d" ]; do
    [ -f "$d/$LOCK" ] && { echo "$d"; return 0; }
    d=${d%/*}
  done
  return 1
}

# $1 = path under .learning/specs. Prints .learning/specs/<rest> of its real folder; fails on a symlink or ../
spec_key() {
  local f=$1 d
  [ -L "$f" ] && return 1
  d=$(cd -P "${f%/*}/" 2>/dev/null && pwd -P) && f="$d/${f##*/}"
  case "/$f/" in */../*|*/./*) return 1 ;; esac
  [[ $f == */.learning/specs/* ]] || return 1
  echo ".learning/specs/${f#*/.learning/specs/}"
}

guard() {
  local in p tool caller cwd f d s t start root key rc cmd re nl=$'\n'
  # a real call: at the start of a command, optional bash/sh, optional quotes
  re="(^|[;&|(${nl}])[[:space:]]*((ba)?sh[[:space:]]+)?[^[:space:];&|]*test-lock\\.sh[\"']?[[:space:]]+[\"']?(unlock|finish)"
  in=$(cat)
  # runs on every Bash call: no jq unless the input names test-lock or a file
  case $in in *test-lock*|*'"file_path"'*) ;; *) exit 0 ;; esac
  # jq missing or bad JSON: fail closed only for calls that name the lock, .claude, the record dir or a test file
  # tab is IFS whitespace (empty fields collapse): tool and caller are never empty
  p=$(jq -r '[.tool_name // "-", (if (.agent_id // "") != "" then "helper" else "main" end), (.cwd // "" | if . == "" then "/" else . end), .tool_input.file_path // ""] | @tsv' <<<"$in" 2>/dev/null) || {
    case $in in *test-lock*|*.claude*|*.local/state*|*"$STATE"*|*.spec.ts*|*.test.ts*|*.e2e-spec.ts*|*e2e/*|*snapshots/*|*.learning/specs*|*/tests/*.rs*) echo "test-lock: cannot read the hook input (jq missing or bad JSON). Install jq." >&2; exit 2 ;; esac
    exit 0
  }
  IFS=$'\t' read -r tool caller cwd f <<<"$p"
  case "$tool" in
    Bash)
      [ "$caller" = helper ] || exit 0
      cmd=$(jq -r '.tool_input.command // ""' <<<"$in")
      [[ $cmd =~ $re ]] && block "a helper cannot open the test lock (unlock, finish). Report back to the main session; it decides." ;;
    Edit|Write|MultiEdit)
      shopt -s nocasematch
      [[ $f == /* ]] || f="$cwd/$f"
      d=$(cd -P "${f%/*}/" 2>/dev/null && pwd -P) && f="$d/${f##*/}"
      # a symlink to a locked file is that file (specs: spec_key refuses a symlink itself)
      if [[ $f != */.learning/specs/* ]] && [ -L "$f" ]; then
        t=$(readlink "$f"); [[ $t == /* ]] || t="${f%/*}/$t"
        d=$(cd -P "${t%/*}/" 2>/dev/null && pwd -P) && f="$d/${t##*/}"
      fi
      case "$f/" in */../*|*/./*) block "cannot resolve $f (its folder is missing). Use a plain path." ;; esac
      s=$(cd -P "$STATE" 2>/dev/null && pwd -P) || s=$STATE
      [[ $f == "$STATE"/* || $f == "$s"/* ]] && block "$f is test-lock state (record, baseline or log). Only test-lock.sh writes it."
      [[ $f == */$LOCK ]] && block "the lock file is written by test-lock.sh only."
      d=$(cd -P "$cwd" 2>/dev/null && pwd -P) && cwd=$d
      for start in "${f%/*}" "$cwd"; do
        root=$(lock_root "$start") || continue
        if [[ $f == */.learning/specs/* ]]; then key=$(spec_key "$f") || block "$SEALED"
        elif [[ $f == "$root"/* ]]; then key=${f#"$root"/}
        else continue; fi
        jq -e --arg k "$key" '.files | keys | any(ascii_downcase == ($k | ascii_downcase))' "$root/$LOCK" >/dev/null 2>&1; rc=$?
        [ $rc -eq 0 ] && block "$SEALED"
        # unreadable lock: fail closed for test-like paths only, so other edits in the repo go on
        [ $rc -eq 1 ] || { is_locked "$key" && block "cannot read the lock ($root/$LOCK). Run test-lock.sh finish."; }
      done ;;
  esac
  exit 0
}

case "${1:-}" in
  guard) guard ;;
  lock|verify|unlock|finish|log)
    top=$(git rev-parse --show-toplevel 2>/dev/null) || die "not a git repo. Run from the repo."
    common=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
    lockf="$top/$LOCK"
    id=$(printf %s "$top" | shasum -a 256 | cut -c1-64)
    record="$STATE/$id.json"
    base="$STATE/$id.base.json"
    "$@" ;;
  *) echo "usage: test-lock.sh lock [--check \"<cmd>\"] [--spec <file>]...|verify|unlock --reason \"<why>\"|finish [--reason \"<why>\"]|log|guard" >&2; exit 1 ;;
esac
