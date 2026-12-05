#!/usr/bin/env bash
# Dry run of scripts/upstream-sync.sh against local fake upstream/origin repos.
# Usage: bash scripts/upstream-sync.test.sh
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/upstream-sync.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: expected '$3' got '$2'"; fail=1; fi; }

g() { git -c init.defaultBranch=main "$@"; }
g init -q "$T/up"; cd "$T/up"
echo a > a.txt; echo b > b.txt; git add .; git commit -qm init
g clone -q --bare "$T/up" "$T/origin.git"
g clone -q "$T/origin.git" "$T/work"; cd "$T/work"
run() { # prints outputs file content
  rm -f "$T/out" "$T/body.md"
  OUTPUT_FILE="$T/out" BODY_FILE="$T/body.md" UPSTREAM_URL="$T/up" SYNC_DATE=2026-01-02 bash "$SCRIPT" >/dev/null
  cat "$T/out"
}
main_sha() { git --git-dir="$T/origin.git" rev-parse main; }

# 1) no new commits -> no PR, no branch
before=$(main_sha)
check "no-new-commits: changed=false" "$(run)" "changed=false"
check "no-new-commits: no sync branch" "$(git --git-dir="$T/origin.git" branch --list 'sync/*')" ""

# 2) fork-only commit is not "new upstream commits"
echo fork > fork.txt; git add .; git commit -qm fork; git push -q origin main
before=$(main_sha)
check "fork-ahead: changed=false" "$(run)" "changed=false"

# 3) upstream gets a non-conflicting commit -> clean sync branch, main untouched
(cd "$T/up" && echo c > c.txt && git add . && git commit -qm "up: add c")
out=$(run)
check "clean: changed" "$(echo "$out" | grep -c '^changed=true')" 1
check "clean: conflict=false" "$(echo "$out" | grep '^conflict=')" "conflict=false"
check "clean: branch" "$(echo "$out" | grep '^branch=')" "branch=sync/upstream-2026-01-02"
check "clean: title" "$(echo "$out" | grep '^title=')" "title=sync: upstream 2026-01-02"
check "clean: branch has c.txt and fork.txt" "$(git --git-dir="$T/origin.git" ls-tree -r --name-only sync/upstream-2026-01-02 | grep -cE '^(c|fork).txt$')" 2
check "clean: main untouched" "$(main_sha)" "$before"
git --git-dir="$T/origin.git" branch -D sync/upstream-2026-01-02 -q

# 4) conflict -> branch at upstream tip, body lists files, main untouched
echo fork-change > a.txt; git commit -qam "fork edits a"; git push -q origin main
(cd "$T/up" && echo up-change > a.txt && git commit -qam "up edits a")
before=$(main_sha)
out=$(run)
check "conflict: conflict=true" "$(echo "$out" | grep '^conflict=')" "conflict=true"
check "conflict: body lists a.txt" "$(grep -c '^- `a.txt`$' "$T/body.md")" 1
check "conflict: no markers in branch" "$(git --git-dir="$T/origin.git" grep -c '<<<<<<<' sync/upstream-2026-01-02 || true)" ""
check "conflict: main untouched" "$(main_sha)" "$before"

# 6) re-run on the same day keeps a pushed manual resolution
git fetch -q origin; rm -rf "$T/res"; g clone -q "$T/origin.git" "$T/res"
(cd "$T/res" && git checkout -q sync/upstream-2026-01-02 && git merge -q origin/main -X ours -m "resolve" && git push -q origin HEAD:sync/upstream-2026-01-02)
resolved=$(git --git-dir="$T/origin.git" rev-parse sync/upstream-2026-01-02)
out=$(run)
check "rerun: resolution kept" "$(git --git-dir="$T/origin.git" rev-parse sync/upstream-2026-01-02)" "$resolved"
check "rerun: resolved branch reports conflict=false" "$(echo "$out" | grep '^conflict=')" "conflict=false"
# upstream moves on: merged on top of the resolution, never replacing it
(cd "$T/up" && echo d > d.txt && git add . && git commit -qm "up: add d")
run >/dev/null
check "rerun: resolution is ancestor of new tip" "$(git --git-dir="$T/origin.git" merge-base --is-ancestor "$resolved" sync/upstream-2026-01-02 && echo yes)" "yes"
check "rerun: new upstream commit included" "$(git --git-dir="$T/origin.git" ls-tree -r --name-only sync/upstream-2026-01-02 | grep -c '^d.txt$')" 1
git --git-dir="$T/origin.git" branch -D sync/upstream-2026-01-02 -q

# 7) bounded report under pipefail: many commits with long subjects, many conflicting files
long=$(printf 'x%.0s' $(seq 1 300))
for i in $(seq 1 75); do (cd "$T/up" && echo "$i" > "n$i.txt" && git add . && git commit -qm "$long $i"); done
out=$(run)
check "many-commits: changed=true" "$(echo "$out" | grep -c '^changed=true')" 1
check "many-commits: log capped at 50" "$(grep -c '^- [0-9a-f]\{7,\} ' "$T/body.md")" 50
check "many-commits: subjects truncated" "$(awk '/^- / && length>130' "$T/body.md" | wc -l | tr -d ' ')" 0
git --git-dir="$T/origin.git" branch -D sync/upstream-2026-01-02 -q
for i in $(seq 1 1200); do echo fork > "$T/work/k$i.txt"; done
(cd "$T/work" && git add . && git commit -qm "fork many" && git push -q origin main)
for i in $(seq 1 1200); do echo up > "$T/up/k$i.txt"; done
(cd "$T/up" && git add . && git commit -qm "up many")
out=$(run)
check "many-conflicts: conflict=true" "$(echo "$out" | grep '^conflict=')" "conflict=true"
check "many-conflicts: branch created" "$(git --git-dir="$T/origin.git" branch --list 'sync/*' | wc -l | tr -d ' ')" 1
check "many-conflicts: file list capped" "$(grep -c '^- `' "$T/body.md")" 100
check "many-conflicts: overflow noted" "$(grep -c 'and [0-9]* more' "$T/body.md")" 1

# 5) base branch can never be pushed to
set +e
BASE_BRANCH=sync/upstream-2026-01-02 OUTPUT_FILE=/dev/null BODY_FILE="$T/b" UPSTREAM_URL="$T/up" SYNC_DATE=2026-01-02 bash "$SCRIPT" >/dev/null 2>&1
rc=$?; set -e
check "base==sync branch refused" "$([ $rc -ne 0 ] && echo refused)" "refused"

exit $fail
