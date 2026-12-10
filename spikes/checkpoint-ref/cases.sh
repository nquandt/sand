#!/usr/bin/env bash
# The special cases: for each, the "no change" proof and the restore check.
# Usage: cases.sh <work folder>    (Linux; needs git; git-lfs is optional)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=${1:-/tmp/s06-cases}; rm -rf "$root"; mkdir -p "$root"; cd "$root"
export GIT_AUTHOR_NAME=u GIT_AUTHOR_EMAIL=u@localhost GIT_COMMITTER_NAME=u GIT_COMMITTER_EMAIL=u@localhost
git config --global init.defaultBranch main
git config --global protocol.file.allow always       # for the local submodule
git config --global advice.detachedHead false
pass=0 fail=0
ok()  { echo "  PASS $1"; pass=$((pass+1)); }
bad() { echo "  FAIL $1"; fail=$((fail+1)); }

# check <repo> <session> [--no-restore-status]
check() {
  local repo=$1 s=$2 bare="$root/$2.git" seq=1
  git init -q --bare "$bare"
  if git -C "$repo" rev-parse -q --verify HEAD >/dev/null; then
    git -C "$repo" push -q --no-verify "$bare" "$(git -C "$repo" rev-parse HEAD):refs/heads/main"   # the remote has the base, as a real remote
    git -C "$repo" for-each-ref --format='%(refname)' refs/heads | while read -r r; do git -C "$repo" push -q --no-verify "$bare" "$r:$r" 2>/dev/null; done
  fi
  "$here/state.sh" "$repo" > "$root/$s.before"
  local ib; ib=$(sha256sum < "$repo/.git/index" 2>/dev/null || echo none)
  local w; w=$("$here/snapshot.sh" "$repo" "$s" "$seq" --remote "$bare") || { bad "$s: snapshot failed"; return; }
  local ia; ia=$(sha256sum < "$repo/.git/index" 2>/dev/null || echo none)
  "$here/state.sh" "$repo" > "$root/$s.after"
  if diff -u "$root/$s.before" "$root/$s.after"; then ok "$s: no change (state.sh)"; else bad "$s: state changed"; fi
  [ "$ib" = "$ia" ] && ok "$s: .git/index bytes unchanged by the snapshot" || bad "$s: .git/index bytes changed"
  [ "$(git -C "$bare" rev-parse "refs/sand/checkpoints/$s/$seq")" = "$w" ] && ok "$s: remote has refs/sand/checkpoints/$s/$seq" || bad "$s: ref missing"
  "$here/restore.sh" "$bare" "$s" "$seq" "$root/$s.restored" >/dev/null 2>"$root/$s.restore.err" || { bad "$s: restore failed: $(tail -1 "$root/$s.restore.err")"; return; }
  "$here/hashfiles.sh" "$repo" > "$root/$s.files.src"; "$here/hashfiles.sh" "$root/$s.restored" > "$root/$s.files.dst"
  if diff -u "$root/$s.files.src" "$root/$s.files.dst"; then ok "$s: restored files equal ($(wc -l < "$root/$s.files.src") lines: one stat line and one hash line for each file)"; else bad "$s: restored files differ"; fi
  if [ "${3:-}" != --no-restore-status ]; then
    git -C "$repo" status --porcelain=v2 -uall > "$root/$s.status.src"; git -C "$root/$s.restored" status --porcelain=v2 -uall > "$root/$s.status.dst"
    if diff -u "$root/$s.status.src" "$root/$s.status.dst"; then ok "$s: restored status equal (staged/unstaged/untracked)"; else bad "$s: restored status differs"; fi
  fi
}

echo "== case: normal (staged != work tree, unstaged, untracked, ignored, deleted, mode, symlink, new staged)"
r=$root/normal; git init -q "$r"; cd "$r"
printf 'ignored.log\nbuild/\n' > .gitignore
echo v1 > staged.txt; echo a > unstaged.txt; echo d > deleted.txt; echo m > mode.sh; echo t > target.txt; ln -s target.txt link
git add -A; git commit -qm base
echo v2 > staged.txt; git add staged.txt; echo v3 > staged.txt          # index v2, work tree v3
echo b > unstaged.txt                                                   # unstaged
echo new > newstaged.txt; git add newstaged.txt                         # new file, staged
echo u > untracked.txt; mkdir -p dir/sub; echo u2 > dir/sub/deep.txt    # untracked
echo i > ignored.log; mkdir build; echo o > build/out.bin               # ignored
rm deleted.txt                                                          # deleted in the work tree
chmod +x mode.sh                                                        # mode change
rm link; ln -s untracked.txt link                                       # symlink target change
ln -s staged.txt newlink                                                # new symlink, untracked
check "$r" normal
w=$(git -C "$root/normal.git" rev-parse refs/sand/checkpoints/normal/1)
echo "  W tree:"; git -C "$r" ls-tree -r "$w" | sed 's/^/    /'
echo "  I tree (index): staged.txt = $(git -C "$r" show "$w^2:staged.txt"), W: staged.txt = $(git -C "$r" show "$w:staged.txt")"
echo "  ignored in W? $(git -C "$r" ls-tree -r --name-only "$w" | grep -cE '^(ignored.log|build/)' || true)"

echo "== case: no commit yet"
r=$root/unborn; git init -q "$r"; cd "$r"; echo a > a.txt; git add a.txt; echo b > b.txt
check "$r" unborn

echo "== case: detached HEAD"
r=$root/detached; git init -q "$r"; cd "$r"; echo a > a.txt; git add -A; git commit -qm one; echo a2 > a.txt; git commit -qam two
git checkout -q --detach HEAD~1; echo x > x.txt; echo changed > a.txt
check "$r" detached

echo "== case: merge in progress (a conflict)"
r=$root/merge; git init -q "$r"; cd "$r"; echo base > c.txt; git add -A; git commit -qm base
git checkout -qb other; echo theirs > c.txt; git commit -qam theirs; git checkout -q main; echo ours > c.txt; git commit -qam ours
git merge other >/dev/null 2>&1; echo "  git ls-files -s c.txt (stages):"; git ls-files -s c.txt | sed 's/^/    /'
check "$r" merge --no-restore-status
w=$(git -C "$root/merge.git" rev-parse refs/sand/checkpoints/merge/1)
echo "  W parents: $(git -C "$r" log -1 --format=%P "$w" | wc -w); trailers:"; git -C "$r" log -1 --format=%B "$w" | grep Sand- | sed 's/^/    /'
echo "  restored MERGE_HEAD: $(cat "$root/merge.restored/.git/MERGE_HEAD" 2>/dev/null || echo none); restored status:"; git -C "$root/merge.restored" status --porcelain=v2 | sed 's/^/    /'

echo "== case: submodule (new commit in the submodule, not committed in the parent)"
lib=$root/lib; git init -q "$lib"; (cd "$lib"; echo l > l.txt; git add -A; git commit -qm lib)
r=$root/super; git init -q "$r"; cd "$r"; git submodule -q add "$lib" lib; git commit -qm "add lib"
(cd lib; echo l2 > l.txt; git commit -qam lib2; echo dirty > l.txt)
check "$r" super --no-restore-status
w=$(git -C "$root/super.git" rev-parse refs/sand/checkpoints/super/1)
echo "  gitlink in W: $(git -C "$r" ls-tree "$w" lib)"; echo "  submodule HEAD: $(git -C "$r/lib" rev-parse HEAD) (its dirty file is not in the checkpoint)"

if git lfs version >/dev/null 2>&1; then
  echo "== case: Git LFS file"
  r=$root/lfs; git init -q "$r"; cd "$r"; git lfs install --local >/dev/null; git lfs track '*.bin' >/dev/null
  head -c 100000 /dev/urandom > big.bin; git add -A; git commit -qm lfs; head -c 100000 /dev/urandom > big.bin; head -c 5000 /dev/urandom > new.bin
  lb=$(find .git/lfs/objects -type f | wc -l)
  echo "  first: restore with smudge (the LFS objects are not on the remote: expect FAIL)"
  check "$r" lfs
  echo "  .git/lfs/objects of the user: $lb files before, $(find .git/lfs/objects -type f | wc -l) after (the clean filter of 'add -A' writes them)"
  w=$(git -C "$root/lfs.git" rev-parse refs/sand/checkpoints/lfs/1)
  echo "  new.bin in W: $(git -C "$r" cat-file -s "$w:new.bin") bytes (a pointer); pre-push hook: $(test -x .git/hooks/pre-push && echo present || echo none)"
  echo "  LFS objects in the remote: $(find "$root/lfs.git" -path '*lfs/objects*' -type f | wc -l)"
  echo "  then: restore with GIT_LFS_SKIP_SMUDGE=1"
  GIT_LFS_SKIP_SMUDGE=1 "$here/restore.sh" "$root/lfs.git" lfs 1 "$root/lfs.restored2" >/dev/null 2>&1 && echo "  restore: done"
  echo "  restored new.bin: $(stat -c %s "$root/lfs.restored2/new.bin") bytes (the pointer, not the 5000 bytes)"
else
  echo "== case: Git LFS: git-lfs is not installed; skipped"
fi

echo "== stash create (for comparison): does it include untracked files?"
r=$root/stash; git init -q "$r"; cd "$r"; echo a > a.txt; git add -A; git commit -qm a; echo b > a.txt; echo u > untracked.txt
s=$(git stash create); echo "  stash create: $s; untracked.txt in it: $(git ls-tree -r --name-only "$s" | grep -c untracked || true)"
echo "  stash list after: '$(git stash list)'"

echo "== result: $pass PASS, $fail FAIL"
