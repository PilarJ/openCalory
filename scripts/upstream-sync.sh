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
# Existing branch (re-run) -> never replaced; upstream is merged on top when it moved.
# Conflicting   -> branch = upstream tip (no conflict markers are ever committed);
#                  the PR body lists the conflicting files.
# conflict=true whenever the branch lacks the upstream tip (new upstream commits collide
# with it, e.g. after a manual resolution or a rewritten upstream history) or does not merge cleanly into the base branch.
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
# `git log -n` / `sed` instead of `| head`: an early-exiting reader kills the writer
# with SIGPIPE (exit 141) under pipefail.
log=$(git log --no-merges -n 50 --format='- %h %s' "$base_sha..$upstream_sha" | cut -c1-120)

export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-github-actions[bot]}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-$GIT_AUTHOR_NAME}"
export GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-$GIT_AUTHOR_EMAIL}"

# merge_tree <a> <b>: sets merge_rc, merge_tree_oid and merge_files (conflicted names).
# --name-only prints: tree oid, conflicted file names, blank line, informational messages.
merge_tree() {
  local out
  set +e; out=$(git merge-tree --write-tree --name-only "$1" "$2"); merge_rc=$?; set -e
  if [ "$merge_rc" -gt 1 ]; then
    echo "git merge-tree failed (rc=$merge_rc): $out" >&2; exit 1
  fi
  merge_tree_oid=$(printf '%s\n' "$out" | sed -n 1p)
  merge_files=$(printf '%s\n' "$out" | awk 'NR==1{next} /^$/{done=1} !done{print}' | sort -u)
}

# A sync branch that already exists on origin may carry a manual conflict resolution:
# keep it and only add upstream commits on top, never replace it.
remote_sha=""
if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  git fetch --quiet origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"
  remote_sha=$(git rev-parse "refs/remotes/origin/${BRANCH}")
fi

if [ -n "$remote_sha" ]; then
  head_sha="$remote_sha"
  if ! git merge-base --is-ancestor "$upstream_sha" "$remote_sha"; then
    merge_tree "$remote_sha" "$upstream_sha"
    if [ "$merge_rc" -eq 0 ]; then
      head_sha=$(git commit-tree "$merge_tree_oid" -p "$remote_sha" -p "$upstream_sha" \
        -m "sync: merge upstream/${UPSTREAM_BRANCH} (${SYNC_DATE})")
    fi
  fi
else
  merge_tree "$base_sha" "$upstream_sha"
  if [ "$merge_rc" -eq 0 ]; then
    head_sha=$(git commit-tree "$merge_tree_oid" -p "$base_sha" -p "$upstream_sha" \
      -m "sync: merge upstream/${UPSTREAM_BRANCH} (${SYNC_DATE})")
  else
    head_sha="$upstream_sha"
  fi
fi

# conflict=false only when the branch as it will stand holds the upstream tip AND merges
# cleanly into the base branch. Checked on the final head, so every path above (fresh merge,
# fresh conflict, re-run on an existing/resolved branch, nothing new) is covered.
conflict=false; conflict_files=""; missing_upstream=false
if ! git merge-base --is-ancestor "$upstream_sha" "$head_sha"; then
  # New upstream commits collide with the branch (e.g. a manual resolution): not merged.
  missing_upstream=true; conflict=true
  merge_tree "$head_sha" "$upstream_sha"; conflict_files="$merge_files"
fi
merge_tree "$base_sha" "$head_sha"
if [ "$merge_rc" -ne 0 ]; then
  conflict=true
  conflict_files=$(printf '%s\n%s\n' "$conflict_files" "$merge_files" | sed '/^$/d' | sort -u)
fi

# Only the sync branch is ever pushed, without force: an existing branch is only fast-forwarded.
if [ "$head_sha" != "$remote_sha" ]; then
  git push origin "${head_sha}:refs/heads/${BRANCH}"
fi

{
  echo "Automated sync of \`${UPSTREAM_URL}\` \`${UPSTREAM_BRANCH}\` (${new_commits} new commit(s))."
  echo
  echo "## New upstream commits"
  echo "$log"
  echo
  echo "Sync commit to review: \`${head_sha}\`. Review this exact commit before any CI run is authorized (see README)."
  echo
  if [ "$conflict" = true ]; then
    echo "## ⚠️ Merge conflicts"
    if [ "$missing_upstream" = true ]; then
      echo "Upstream commits up to \`${upstream_sha}\` are not on the branch yet: they conflict with it (the branch may carry manual edits, or upstream history may have been rewritten)."
      echo "Merge them: \`git fetch ${UPSTREAM_URL} ${UPSTREAM_BRANCH} && git checkout ${BRANCH} && git merge FETCH_HEAD\`, fix the files, push."
      echo
    fi
    echo "Conflicting files (with upstream and/or \`${BASE_BRANCH}\`):"
    echo
    echo "$conflict_files" | sed -n '1,100p' | sed 's/^/- `/; s/$/`/'
    total_files=$(printf '%s\n' "$conflict_files" | wc -l | tr -d ' ')
    if [ "$total_files" -gt 100 ]; then echo "- ... and $((total_files - 100)) more"; fi
    echo
    if [ "$missing_upstream" = true ]; then
      echo "The branch holds no conflict markers (the newer upstream commits are not merged yet)."
    else
      echo "The branch holds no conflict markers (it holds the upstream tip)."
    fi
    echo "Resolve: \`git fetch origin && git checkout ${BRANCH} && git merge origin/${BASE_BRANCH}\`, fix the files, push."
  else
    echo "Merges cleanly into \`${BASE_BRANCH}\`."
  fi
} > "$BODY_FILE"

emit changed true
emit conflict "$conflict"
emit branch "$BRANCH"
emit title "sync: upstream ${SYNC_DATE}"
