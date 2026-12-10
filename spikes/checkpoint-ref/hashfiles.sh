#!/usr/bin/env bash
# Print the files that are not ignored (tracked and untracked): type, mode, name (with the link target), then a content hash.
# Usage: hashfiles.sh <repo>     (compare the output for the source and for the restored clone)
# A file that is deleted in the work tree gives no line. A submodule gives a "directory" line.
set -uo pipefail
cd "$1"
list=$(mktemp); trap 'rm -f "$list"' EXIT
git ls-files -z -co --exclude-standard | LC_ALL=C sort -zu > "$list"
xargs -0 -r stat -c '%F %a %N' < "$list" 2>/dev/null
xargs -0 -r sha256sum < "$list" 2>/dev/null     # follows a symlink; a directory gives no line
true
