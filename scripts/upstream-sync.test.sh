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

# 5) base branch can never be pushed to
set +e
BASE_BRANCH=sync/upstream-2026-01-02 OUTPUT_FILE=/dev/null BODY_FILE="$T/b" UPSTREAM_URL="$T/up" SYNC_DATE=2026-01-02 bash "$SCRIPT" >/dev/null 2>&1
rc=$?; set -e
check "base==sync branch refused" "$([ $rc -ne 0 ] && echo refused)" "refused"

exit $fail
