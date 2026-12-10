#!/usr/bin/env bash
# Spike 0.2: make one small Git repository for each driver in the sandbox.
set -euo pipefail
for d in cli sdk acp; do
  rm -rf "/workspace/demo-$d"
  mkdir -p "/workspace/demo-$d"
  cd "/workspace/demo-$d"
  printf 'hello\nline two\nline three\n' > notes.txt
  git init -q && git add . && git -c user.email=spike@example.invalid -c user.name=spike commit -qm init
done
echo ready
