#!/usr/bin/env bash
# Prepares a sync branch with new upstream commits. Never touches the base branch.
#
# Env:
#   UPSTREAM_URL   upstream repo URL (required)
#   BASE_BRANCH    fork branch the PR targets (default: main)
#   UPSTREAM_BRANCH upstream branch to follow (default: main)
#   SYNC_DATE      YYYY-MM-DD used in branch/title (default: today, UTC)
#   OUTPUT_FILE    key=value results are appended here (default: $GITHUB_OUTPUT, else stdout)
#   BODY_FILE      PR description is written here (default: ./upstream-sync-body.md)
#
# Outputs: changed=true|false, conflict=true|false, branch, title.
# Clean merge   -> branch = merge commit (base + upstream), pushed to origin.
# Conflicting   -> branch = upstream tip (no conflict markers are ever committed);
#                  the PR body lists the conflicting files.
set -euo pipefail

: "${UPSTREAM_URL:?UPSTREAM_URL is required}"
BASE_BRANCH="${BASE_BRANCH:-main}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"
SYNC_DATE="${SYNC_DATE:-$(date -u +%F)}"
OUTPUT_FILE="${OUTPUT_FILE:-${GITHUB_OUTPUT:-/dev/stdout}}"
BODY_FILE="${BODY_FILE:-upstream-sync-body.md}"
BRANCH="sync/upstream-${SYNC_DATE}"

if [ "$BRANCH" = "$BASE_BRANCH" ]; then
  echo "refusing to use base branch as sync branch" >&2; exit 1
fi

emit() { echo "$1=$2" >> "$OUTPUT_FILE"; }

git fetch --quiet origin "$BASE_BRANCH"
git fetch --quiet "$UPSTREAM_URL" "$UPSTREAM_BRANCH"
upstream_sha=$(git rev-parse FETCH_HEAD)
base_sha=$(git rev-parse "origin/$BASE_BRANCH")

# Nothing to do when upstream tip is already part of the base branch.
if git merge-base --is-ancestor "$upstream_sha" "$base_sha"; then
  emit changed false
  exit 0
fi

new_commits=$(git rev-list --count "$base_sha..$upstream_sha")
log=$(git log --no-merges --format='- %h %s' "$base_sha..$upstream_sha" | head -50)

set +e
merge_out=$(git merge-tree --write-tree --name-only "$base_sha" "$upstream_sha")
merge_rc=$?
set -e

export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-github-actions[bot]}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-$GIT_AUTHOR_NAME}"
export GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-$GIT_AUTHOR_EMAIL}"

if [ "$merge_rc" -eq 0 ]; then
  tree=$(echo "$merge_out" | head -1)
  head_sha=$(git commit-tree "$tree" -p "$base_sha" -p "$upstream_sha" \
    -m "sync: merge upstream/${UPSTREAM_BRANCH} (${SYNC_DATE})")
  conflict=false
elif [ "$merge_rc" -eq 1 ]; then
  # --name-only prints: tree oid, conflicted file names, blank line, informational messages
  conflict_files=$(echo "$merge_out" | awk 'NR==1{next} /^$/{exit} {print}' | sort -u)
  head_sha="$upstream_sha"
  conflict=true
else
  echo "git merge-tree failed (rc=$merge_rc): $merge_out" >&2; exit 1
fi

# Only the sync branch is ever pushed. Sync the lease with the remote state first
# (a re-run on the same day may find the branch already there, or deleted).
if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  git fetch --quiet origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"
else
  git update-ref -d "refs/remotes/origin/${BRANCH}" 2>/dev/null || true
fi
git push --force-with-lease origin "${head_sha}:refs/heads/${BRANCH}"

{
  echo "Automated sync of \`${UPSTREAM_URL}\` \`${UPSTREAM_BRANCH}\` (${new_commits} new commit(s))."
  echo
  echo "## New upstream commits"
  echo "$log"
  echo
  if [ "$conflict" = true ]; then
    echo "## ⚠️ Merge conflicts"
    echo "Merging into \`${BASE_BRANCH}\` conflicts in these files:"
    echo
    echo "$conflict_files" | sed 's/^/- `/; s/$/`/'
    echo
    echo "The branch points at the upstream tip (no conflict markers are committed)."
    echo "Resolve: \`git fetch origin && git checkout ${BRANCH} && git merge origin/${BASE_BRANCH}\`, fix the files, push."
  else
    echo "Merges cleanly into \`${BASE_BRANCH}\`."
  fi
} > "$BODY_FILE"

emit changed true
emit conflict "$conflict"
emit branch "$BRANCH"
emit title "sync: upstream ${SYNC_DATE}"
