# Shared helpers for the native-resume spike. Source this file; do not run it.
# Run from Git Bash or Linux, from the repository root. Needs Docker, Bun, and a signed-in sand CLI.
set -euo pipefail
export MSYS_NO_PATHCONV=1

SAND="${SAND:-bun run sand}"
CODE_WORD="PELICAN-42"
Q_MEMORY='What is the code word, and which files did you change? Answer from this conversation only. Do not use tools. Be short.'

# The Docker container of a sandbox (the newest generation).
ctr() { docker ps --filter "name=^sand-$1-g" --format '{{.Names}}' | head -1; }

# Run a command in the sandbox as user sand, in /workspace.
cx() { local c; c="$(ctr "$1")"; shift; docker exec -u sand -w /workspace "$c" bash -lc "$*"; }

# Make a sandbox. Sand writes the gateway files of the sandbox (do not copy them).
mk() { $SAND new "$1" --harness "$2" >/dev/null 2>&1; echo "made $1 ($(ctr "$1"), host name $(cx "$1" hostname))"; }

rm_sbx() { for n in "$@"; do $SAND delete "$n" >/dev/null 2>&1 || true; done; }

# A small Git repository in /workspace/demo.
seed_repo() {
  cx "$1" "set -e; mkdir -p /workspace/demo && cd /workspace/demo && git init -q -b main
printf 'def add(a, b):\n    return a - b  # bug: must be a + b\n' > calc.py
printf 'Demo repository for the native-resume spike.\n' > README.md
git add -A && git -c user.email=spike@example.invalid -c user.name=spike commit -qm init"
}

# Copy absolute paths from sandbox $1 to sandbox $2 (tar keeps the owner and the mode).
copy_paths() {
  local a b rel=(); a="$(ctr "$1")"; b="$(ctr "$2")"; shift 2
  for p in "$@"; do rel+=("${p#/}"); done
  docker exec -u sand "$a" tar -C / -cf - "${rel[@]}" | docker exec -i -u sand "$b" tar -C / -xf -
}

# Copy /workspace/demo of sandbox $1 to /workspace/<name> in sandbox $2.
copy_ws_as() {
  docker exec -u sand "$(ctr "$1")" tar -C /workspace -cf - --transform "s,^demo,$3," demo \
    | docker exec -i -u sand "$(ctr "$2")" tar -C /workspace -xf -
}

# Put the workspace back to the first commit (as if the changes were not copied).
reset_ws() { cx "$1" "cd /workspace/demo && git checkout -q -- . && git clean -qfd"; }

# Sizes in bytes of all files under a folder.
sizes() { cx "$1" "du -ab $2 | sort -k2"; }

# Print PASS or FAIL: does the text $1 contain $2?
expect() { case "$1" in *"$2"*) echo "PASS: the answer contains '$2'";; *) echo "FAIL: the answer does not contain '$2'";; esac; }
