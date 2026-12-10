#!/usr/bin/env bash
# Restore a checkpoint into a fresh clone.
# Usage: restore.sh <remote> <session> <seq> <dest>
# Result: HEAD = the base commit (on the branch of the checkpoint), index = the index tree I,
# work tree = the work tree W. Untracked files of the checkpoint are untracked again.
set -euo pipefail
remote=$1 session=$2 seq=$3 dest=$4
git clone --quiet --no-checkout "$remote" "$dest"
cd "$dest"
git fetch --quiet origin "refs/sand/checkpoints/$session/$seq"
w=$(git rev-parse FETCH_HEAD)
trailer() { git log -1 --format=%B "$w" | sed -n "s/^$1: //p"; }
base=$(trailer Sand-Base) branch=$(trailer Sand-Branch) merge=$(trailer Sand-Merge-Head) i=$(trailer Sand-Index)
case "$branch" in
  refs/heads/*) if [ "$base" = none ]; then git symbolic-ref HEAD "$branch"; git read-tree --empty
                else git checkout --quiet -B "${branch#refs/heads/}" "$base"; fi ;;
  *)            git checkout --quiet --detach "$base" ;;
esac
git read-tree -u --reset "$w^{tree}"     # the work tree = W (adds, changes, removes files)
git read-tree "$i^{tree}"                # the index = I, with no change to the work tree
[ "$merge" != none ] && git rev-parse "$merge" > "$(git rev-parse --git-dir)/MERGE_HEAD"
git update-index -q --refresh >/dev/null || true
echo "restored $w into $dest"
