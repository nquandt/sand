#!/usr/bin/env bash
# Make a checkpoint commit of a repository, with no change to the branch, HEAD, index or work tree.
# Usage: snapshot.sh <repo> <session> <seq> [--remote <remote>] [--prev <commit>] [--read-tree]
#   Prints the checkpoint commit W. With --remote, pushes W to refs/sand/checkpoints/<session>/<seq>.
#   --prev: the previous checkpoint (it must be on the remote). W gets it as a parent, thus the push sends only new objects.
#   --read-tree: start the temporary index from HEAD (no stat data) instead of a copy of the index (for comparison only).
# W: tree = the work tree (tracked + untracked, not ignored); parents = HEAD (if any), I, MERGE_HEAD (if any), prev (if any)
# I: tree = the index of the user; parent = HEAD (if any)
set -euo pipefail
repo=$1 session=$2 seq=$3; shift 3
remote= prev= mode=copy
while [ $# -gt 0 ]; do
  case $1 in --remote) remote=$2; shift 2 ;; --prev) prev=$2; shift 2 ;; --read-tree) mode=read-tree; shift ;; *) echo "unknown: $1" >&2; exit 2 ;; esac
done
cd "$repo"
gitdir=$(git rev-parse --absolute-git-dir)
export GIT_AUTHOR_NAME=${GIT_AUTHOR_NAME:-sand} GIT_AUTHOR_EMAIL=${GIT_AUTHOR_EMAIL:-sand@localhost}
export GIT_COMMITTER_NAME=${GIT_COMMITTER_NAME:-sand} GIT_COMMITTER_EMAIL=${GIT_COMMITTER_EMAIL:-sand@localhost}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

head=$(git rev-parse -q --verify 'HEAD^{commit}' || true)       # empty: no commit yet
branch=$(git symbolic-ref -q HEAD || echo detached)
parents=(); [ -n "$head" ] && parents=(-p "$head")

# 1. The index tree. Use a copy of the index: "write-tree" on the real index can write its cache-tree extension.
[ -f "$gitdir/index" ] && cp "$gitdir/index" "$tmp/index"
if itree=$(GIT_INDEX_FILE="$tmp/index" git write-tree 2>/dev/null); then
  conflict=no
else
  conflict=yes                                                   # unmerged entries (a merge in progress)
  itree=$(git rev-parse -q --verify 'HEAD^{tree}' || git hash-object -t tree /dev/null)
fi
icommit=$(printf 'sand index %s/%s\n' "$session" "$seq" | git commit-tree "$itree" "${parents[@]}")

# 2. The work tree. A copy of the index keeps the stat data, thus "add -A" reads only the changed files.
if [ "$mode" = read-tree ]; then
  [ -n "$head" ] && GIT_INDEX_FILE="$tmp/work" git read-tree HEAD
else
  [ -f "$gitdir/index" ] && cp "$gitdir/index" "$tmp/work"
fi
GIT_INDEX_FILE="$tmp/work" git add -A                            # obeys .gitignore; a conflict entry becomes the file
wtree=$(GIT_INDEX_FILE="$tmp/work" git write-tree)

wparents=("${parents[@]}" -p "$icommit")
merge=$(git rev-parse -q --verify MERGE_HEAD || true)
[ -n "$merge" ] && wparents+=(-p "$merge")
[ -n "$prev" ] && wparents+=(-p "$prev")
wcommit=$(printf 'sand checkpoint %s/%s\n\nSand-Branch: %s\nSand-Base: %s\nSand-Index: %s\nSand-Index-Conflict: %s\nSand-Merge-Head: %s\nSand-Previous: %s\n' \
  "$session" "$seq" "$branch" "${head:-none}" "$icommit" "$conflict" "${merge:-none}" "${prev:-none}" | git commit-tree "$wtree" "${wparents[@]}")
echo "$wcommit"

# 3. The push. --no-verify: no pre-push hook (the Git LFS hook would call the LFS API). No local ref changes.
if [ -n "$remote" ]; then
  git push --no-verify --quiet "$remote" "$wcommit:refs/sand/checkpoints/$session/$seq" >&2
fi
