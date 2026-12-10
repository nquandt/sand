#!/usr/bin/env bash
# Timing of checkpoints on a large repository. Linux only.
# Usage: bench.sh <work folder> linux|synthetic
#   linux:     a shallow clone (--depth 1) of the Linux kernel from github.com (public, read only).
#   synthetic: 60,000 files of 2 KB in 300 folders, made here.
# The "remote" is a local bare repository that has the base commit, as the real remote of the user has it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$1 kind=$2
export GIT_AUTHOR_NAME=u GIT_AUTHOR_EMAIL=u@localhost GIT_COMMITTER_NAME=u GIT_COMMITTER_EMAIL=u@localhost
mkdir -p "$root"; cd "$root"
bare=$root/$kind.git work=$root/$kind
now() { date +%s.%N; }
secs() { awk "BEGIN{printf \"%.2f\", $2-$1}"; }
rm -rf "$bare" "$work"
t0=$(now)
if [ "$kind" = linux ]; then
  git clone --quiet --bare --depth 1 --single-branch https://github.com/torvalds/linux.git "$bare"
else
  git init -q -b main --bare "$bare"; git init -q -b main "$work"
  awk -v root="$work" 'BEGIN{srand(1); for(d=0;d<300;d++){system("mkdir -p " root "/d" d);
    for(f=0;f<200;f++){p=root "/d" d "/f" f ".txt"; for(l=0;l<32;l++){s=""; for(c=0;c<8;c++) s=s sprintf("%08x", int(rand()*4294967295)); print s > p} close(p)}}}'
  printf 'build/\n*.o\n' > "$work/.gitignore"
  (cd "$work"; git add -A; git -c gc.auto=0 commit -qm base; git push -q "$bare" HEAD:refs/heads/main; git remote add origin "$bare")
  rm -rf "$work"
fi
git -C "$bare" config receive.shallowUpdate true
git clone --quiet "$bare" "$work"
echo "setup: $(secs "$t0" "$(now)") s; files: $(git -C "$work" ls-files | wc -l); work tree: $(du -sh --exclude=.git "$work" | cut -f1); .git: $(du -sh "$work/.git" | cut -f1)"
cd "$work"
mkdir -p build; for i in $(seq 1 50); do head -c 20000 /dev/urandom > "build/o$i.o"; done   # ignored output
base=$(git rev-parse HEAD)
files=$(git ls-files | awk 'NR%997==1' | head -40)                                          # spread over the tree

# pack <want> <have...>: the bytes of a pack that has the objects of <want> that are not in <have>.
pack() { local w=$1; shift; { echo "$w"; for h in "$@"; do echo "^$h"; done; } | git pack-objects --revs --stdout --thin -q | wc -c; }
remote_size() { du -sb "$bare/objects" | cut -f1; }
row() { printf '| %s | %s | %s | %s | %s |\n' "$@"; }

# step <seq> <label> [--prev <commit>]: snapshot, then push to origin; print a row. Sets $w.
step() {
  local seq=$1 label=$2; shift 2
  local t s r0 p prevs
  t=$(now); w=$("$here/snapshot.sh" "$work" b "$seq" "$@"); s=$(secs "$t" "$(now)")
  prevs=$(git for-each-ref --format='%(objectname)' refs/remotes/origin; git ls-remote origin 'refs/sand/*' | cut -f1)
  p=$(pack "$w" $prevs)
  r0=$(remote_size); t=$(now); git push -q --no-verify origin "$w:refs/sand/checkpoints/b/$seq"
  printf '| %s | %s | %s | %s | %s |\n' "$label" "$s" "$(secs "$t" "$(now)")" "$p" "$(( $(remote_size) - r0 ))"
}

echo; echo "| Step | Snapshot (s) | Push (s) | Pack (bytes) | Remote growth (bytes) |"; echo "|---|---|---|---|---|"
for f in $(echo "$files" | head -3); do echo "turn 1" >> "$f"; done                          # a first turn: 3 files
step 1 "1: first checkpoint, 3 changed files, right after the clone"; w1=$w
t=$(now); "$here/snapshot.sh" "$work" b 0 --read-tree >/dev/null; row "1 again, method read-tree HEAD (comparison; no push)" "$(secs "$t" "$(now)")" - - -
t=$(now); git status --porcelain >/dev/null; row "git status (reference only)" "$(secs "$t" "$(now)")" - - -
for f in $(echo "$files" | sed -n '4,13p'); do echo "turn 2 $RANDOM" >> "$f"; done          # 10 changed files
step 2 "2: 10 more changed files" --prev "$w1"; w2=$w
mkdir -p new; for i in $(seq 1 1000); do head -c 1024 /dev/urandom | base64 > "new/u$i.txt"; done   # 1,000 untracked files
step 3 "3: 1,000 new untracked files of 1.4 KB" --prev "$w2"; w3=$w
step 4 "4: no change, chained (--prev 3)" --prev "$w3"; w4=$w
step 5 "5: no change, NOT chained (comparison)"
echo; echo "restore check of checkpoint 4:"
t=$(now); "$here/restore.sh" "$bare" b 4 "$root/$kind.restored" >/dev/null 2>&1; echo "restore: $(secs "$t" "$(now)") s"
t=$(now); "$here/hashfiles.sh" "$work" > "$root/$kind.src"; "$here/hashfiles.sh" "$root/$kind.restored" > "$root/$kind.dst"; echo "hash of all files, two times: $(secs "$t" "$(now)") s"
cmp -s "$root/$kind.src" "$root/$kind.dst" && echo "restored files equal: $(( $(wc -l < "$root/$kind.src") / 2 )) files" || { echo "restored files DIFFER"; diff "$root/$kind.src" "$root/$kind.dst" | head; }
echo "loose objects in the user repository after 6 snapshots: $(git count-objects -v | sed -n 's/^count: //p') ($(git count-objects -v | sed -n 's/^size: //p') KB)"
