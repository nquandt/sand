#!/usr/bin/env bash
# Print the state of the user in a repository: the "no change" proof compares two outputs.
# Usage: state.sh <repo>
# Note: "git status" can refresh the stat data in .git/index. Thus this compares the index entries
# (git ls-files -s), not the bytes of .git/index. index.sh gives the bytes, for a separate check.
set -uo pipefail
cd "$1"
gitdir=$(git rev-parse --absolute-git-dir)
echo "## rev-parse HEAD";   git rev-parse -q --verify HEAD || echo "(no commit)"
echo "## symbolic-ref";     git symbolic-ref -q HEAD || echo "(detached)"
echo "## status v2";        git status --porcelain=v2 --branch --untracked-files=all
echo "## ls-files -s";      git ls-files -s | sha256sum
echo "## stash list";       git stash list
echo "## local refs";       git for-each-ref --format='%(refname) %(objectname)'
echo "## reflog HEAD";      git reflog show --format='%H %gs' HEAD 2>/dev/null || echo "(none)"
echo "## special files";    for f in MERGE_HEAD MERGE_MSG CHERRY_PICK_HEAD ORIG_HEAD; do [ -e "$gitdir/$f" ] && echo "$f $(sha256sum < "$gitdir/$f")"; done; true
echo "## work tree (all files, also ignored; not .git)"
find . -path ./.git -prune -o \( -type f -o -type l \) -printf '%p %y %m\n' | LC_ALL=C sort | sha256sum
find . -path ./.git -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum
find . -path ./.git -prune -o -type l -printf '%p -> %l\n' | LC_ALL=C sort | sha256sum
