# Spike 0.6: a checkpoint on a hidden Git ref

Status: done. Date: 2026-11-24. Branch: `ui-architecture`. The scripts are in `spikes/checkpoint-ref/`.

This spike tests the checkpoint of section 10 of `docs/ui-architecture.md`.
A statement with the mark [not verified] is not a result of this spike. All other statements are results that the spike ran and saw.

## 1. The question

Can the bridge in a sandbox do these steps?

1. Make a snapshot commit of a repository. The commit has the tracked, staged, unstaged and untracked files. It does not have the ignored files.
2. Push the commit to a hidden ref, for example `refs/sand/checkpoints/<session>/<seq>`, through the Git path of the control plane.
3. Make no change to the branch, the HEAD, the index or the work tree of the user.

How long does a checkpoint take on a large repository? How much data does the push send?

## 2. The answer

Yes. A temporary index (`GIT_INDEX_FILE`) and `git commit-tree` make the checkpoint with no change to the state of the user.
The "no change" proof passed in all six cases. A fresh clone got the same files back.
The Git path of the control plane permits the push of `refs/sand/*` with no change to the code.

On the Linux kernel (a shallow clone, 97,393 files, 1.9 GB), one checkpoint takes 0.7 to 1.1 s and one push 0.2 to 0.6 s.
A checkpoint with 10 changed files sends 2.5 KB.

Two findings change the design:

- Each checkpoint must have the previous checkpoint as a parent. If not, each push from a full clone sends again all files that are new since the base commit (section 8).
- The temporary index must start as a copy of the index of the user, not from `git read-tree HEAD`. If not, Git reads all files again: 13.8 s in place of 0.8 s on the kernel (section 8).

## 3. The method

### The snapshot

The bridge runs these commands in the repository (`snapshot.sh`). `$tmp` is a temporary folder.

```
head=$(git rev-parse -q --verify 'HEAD^{commit}')            # empty: no commit yet
cp .git/index $tmp/index                                     # 1. the index tree I
itree=$(GIT_INDEX_FILE=$tmp/index git write-tree)            #    fails if a merge has a conflict: then I = the HEAD tree
icommit=$(git commit-tree $itree -p $head -m "sand index <s>/<n>")
cp .git/index $tmp/work                                      # 2. the work tree W
GIT_INDEX_FILE=$tmp/work git add -A                          #    obeys .gitignore
wtree=$(GIT_INDEX_FILE=$tmp/work git write-tree)
w=$(git commit-tree $wtree -p $head -p $icommit [-p MERGE_HEAD] [-p <previous checkpoint>] -F <message>)
git push --no-verify <remote> $w:refs/sand/checkpoints/<s>/<n>   # 3. the push
```

| Part | Content |
|---|---|
| Commit W (the checkpoint) | Tree: the work tree, with tracked and untracked files, not ignored files. Parents: HEAD (if there is one), I, MERGE_HEAD (if there is one), the previous checkpoint (if there is one). |
| Commit I (the index) | Tree: the index of the user. Parent: HEAD. Thus a restore keeps the difference between staged and unstaged changes. |
| The message of W | Trailers: `Sand-Branch`, `Sand-Base`, `Sand-Index`, `Sand-Index-Conflict`, `Sand-Merge-Head`, `Sand-Previous`. |

The rules of the method:

- Do not run `git write-tree` on the real index. It can write the cache-tree extension into `.git/index`. Use a copy.
- Do not use `git stash create`. It does not include untracked files (section 9).
- Use `git push --no-verify`. A pre-push hook (for example the hook of Git LFS) must not run.
- Push a commit ID to a full ref name. Then Git changes no local ref and no remote-tracking ref.
- Give the previous checkpoint as a parent (`--prev`). The previous checkpoint must be on the remote.

### The restore

The commands of `restore.sh`:

```
git clone --no-checkout <remote> <dest>; cd <dest>
git fetch origin refs/sand/checkpoints/<s>/<n>               # FETCH_HEAD = W
git checkout -B <branch> <Sand-Base>                         # or --detach; or "symbolic-ref HEAD" if there is no base
git read-tree -u --reset W^{tree}                            # the work tree = W (adds, changes and removes files)
git read-tree <Sand-Index>^{tree}                            # the index = I; untracked files are untracked again
```

## 4. The commands to run the spike

The containers: plain `docker run` of the image `sand-base:latest` (Git 2.43.0, user `sand`, Linux file system).
The spike did not use `sand new`. The names were `s06-cases` and `s06-bench`. The spike removed them at the end.

```
docker run -d --name s06-bench --entrypoint sleep sand-base:latest infinity
MSYS_NO_PATHCONV=1 docker cp spikes/checkpoint-ref/. s06-bench:/tmp/spike/
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/cases.sh /tmp/cases
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/bench.sh /tmp/bench synthetic
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/bench.sh /tmp/bench linux
docker rm -f s06-bench
bun spikes/checkpoint-ref/cp-push.ts            # on the host (Windows, Git 2.51), from the repository root
```

For the Git LFS case, the spike installed `git-lfs` 3.4.1 in the container as root (`apt-get install git-lfs`). The base image does not have it.

## 5. The output

`cases.sh` (extract):

```
== case: normal (staged != work tree, unstaged, untracked, ignored, deleted, mode, symlink, new staged)
  PASS normal: no change (state.sh)
  PASS normal: .git/index bytes unchanged by the snapshot
  PASS normal: remote has refs/sand/checkpoints/normal/1
  PASS normal: restored files equal (20 files)
  PASS normal: restored status equal (staged/unstaged/untracked)
  I tree (index): staged.txt = v2, W: staged.txt = v3
  ignored in W? 0
...
== result: 26 PASS, 1 FAIL
```

The one FAIL is the expected restore failure of the Git LFS case (section 9).
In this run, "files" in "restored files equal" is the number of lines: one stat line and one hash line for each file. The script now says "lines".

`cp-push.ts`:

```
PASS push of main through the proxy (the base)
PASS push of refs/sand/checkpoints/s1/1 with the login of the engineer: " * [new reference]   a33e0767... -> refs/sand/checkpoints/s1/1"
PASS the bare repository has the hidden ref, with the checkpoint commit
PASS git status of the user is the same after the checkpoint
PASS the local refs of the user are the same (no refs/sand/*, no change of a remote-tracking ref)
PASS audit records of git.push: 2 (the record has host and repository, not the ref): {"host":"github.test","repository":"org/repo.git"}
PASS ls-remote through the proxy lists the hidden ref
PASS fetch of the hidden ref through the proxy in a fresh clone gives the same tree
PASS push of refs/sand/checkpoints/s1/2 with the installation token of an identity with access write
PASS push of refs/sand/checkpoints/s1/3 with an identity with access read is refused: "... The requested URL returned error: 403"
PASS fetch of a hidden ref with an identity with access read
```

## 6. The "no change" proof

`state.sh` records these items before and after the snapshot and the push. `cases.sh` compares the two outputs with `diff`.

| Item | Command |
|---|---|
| HEAD | `git rev-parse HEAD` |
| The branch | `git symbolic-ref HEAD` |
| The status | `git status --porcelain=v2 --branch --untracked-files=all` |
| The index entries | `git ls-files -s` (a hash of the output) |
| The stash | `git stash list` |
| All local refs | `git for-each-ref` (this includes the remote-tracking refs) |
| The reflog | `git reflog show HEAD` |
| The special files | `MERGE_HEAD`, `MERGE_MSG`, `CHERRY_PICK_HEAD`, `ORIG_HEAD` |
| The work tree | A hash of all files, also the ignored files (path, type, mode, content, link target). Not `.git`. |

`git status` can refresh the stat data in `.git/index`. Thus the proof compares the index entries (`git ls-files -s`), not the bytes of the file.
As a second, stronger check, `cases.sh` takes the hash of the bytes of `.git/index` directly before and directly after the snapshot and the push, with no other Git command between.

Result: the two outputs were the same in all six cases. The bytes of `.git/index` were also the same in all six cases.

What the snapshot changes in `.git`:

- It writes new objects (loose objects) into `.git/objects`. After 6 checkpoints on the kernel: 1,055 loose objects, 4.2 MB. A later `git gc` packs them. They are not visible to the user.
- With Git LFS, `git add -A` runs the clean filter. The filter writes the LFS objects into `.git/lfs/objects` (1 file before, 3 after).

## 7. The restore result

`restore.sh` restored each checkpoint into a fresh clone. `hashfiles.sh` compared all files that are not ignored (type, mode, link target, SHA-256 of the content).

| Case | Files equal | Status equal |
|---|---|---|
| normal | Yes | Yes. Staged, unstaged and untracked are the same. |
| no commit yet | Yes | Yes |
| detached HEAD | Yes | Yes |
| merge in progress | Yes | No: the conflict stages are not restored (section 9). |
| submodule | Yes | Not compared: the submodule is not checked out (section 9). |
| Git LFS | No: the LFS content is not on the remote (section 9). | Not compared |
| synthetic, 61,001 files, checkpoint 4 | Yes | Not compared |
| Linux kernel, 98,387 files, checkpoint 4 | Yes | Not compared |

## 8. The timing

The computer: Windows 11, Docker Desktop 28.5.1, 12 CPUs, 16 GB, the Linux file system of the container. Git 2.43.0.
The remote is a local bare repository that has the base commit, as the real remote of the user has it. The page cache was warm.

The repositories:

| Repository | Files | Work tree | `.git` |
|---|---|---|---|
| Synthetic: 300 folders, 200 files of 2 KB in each | 60,001 | 236 MB | 76 MB |
| Linux kernel, `git clone --depth 1` (shallow) | 97,393 | 1.9 GB | 301 MB |

The results:

| Step | Synthetic: snapshot (s) | push (s) | pack (bytes) | Kernel: snapshot (s) | push (s) | pack (bytes) |
|---|---|---|---|---|---|---|
| 1: first checkpoint, 3 changed files, directly after the clone | 0.25 | 0.08 | 754 | 0.81 | 0.19 | 1,031 |
| 1 again, method `read-tree HEAD` (comparison) | 2.46 | - | - | 13.77 | - | - |
| `git status` (reference) | 0.22 | - | - | 0.51 | - | - |
| 2: 10 more changed files | 0.32 | 0.13 | 1,854 | 0.67 | 0.24 | 2,531 |
| 3: 1,000 new untracked files of 1.4 KB | 0.79 | 0.46 | 1,109,013 | 1.07 | 0.55 | 1,108,992 |
| 4: no change, chained to 3 | 0.35 | 0.08 | 408 | 1.01 | 0.21 | 455 |
| 5: no change, not chained (comparison) | 0.38 | 0.52 | 1,110,726 | 0.75 | 0.11 | 1,111,363 (estimate; see below) |

"Pack" is the size of `git pack-objects --revs --thin` with the remote refs as the known objects: about the data that the push sends.
The remote grew by 19.8 KB, 68.5 KB, 1.15 MB, 0.4 KB and 1.23 MB (synthetic). The remote stores small pushes as loose objects; thus the growth is larger than the pack.

Restore of checkpoint 4 (clone, fetch, checkout): 13.8 s (synthetic), 77.6 s (kernel). The clone and the checkout of 1.9 GB take most of the time.

### Finding 1: chain the checkpoints

Step 5 has the same tree as step 4. Without the previous checkpoint as a parent, the push from the full clone sent the 1,000 files again (1.1 MB; the remote grew by 1.2 MB).
The reason, from the Git documentation and source, not from a test [not verified]: `git push` gives the remote refs to `pack-objects` as known commits. Git leaves out the trees of a known commit only if that commit is a parent of a new commit (an "edge").
A sibling checkpoint is not an edge. The chained step 4 sent 408 bytes.

From the shallow kernel clone, the push of step 5 did not send the files again (the remote grew by 407 bytes). A push from a shallow repository gives `--shallow` to `pack-objects`, which leaves out the trees of all known commits.
The spike checked this: in the synthetic repository, the pack of step 5 is 1,110,726 bytes without `--shallow` and 425 bytes with `--shallow`.
Thus the "pack" value of step 5 on the kernel is an estimate without `--shallow`; the real push was small.
The bridge must not depend on this. Most user clones are full clones. Chain the checkpoints.

### Finding 2: copy the index

A copy of the index keeps the stat data of each file. Then `git add -A` reads only the files whose stat data changed.
`git read-tree HEAD` makes an index with no stat data. Then `git add -A` reads and hashes all files: 13.8 s in place of 0.8 s on the kernel.

## 9. The special cases

| Case | Result |
|---|---|
| Staged change that is different from the work tree | Kept. I has `staged.txt` = v2, W has v3. The restore gives `git status` `MM`, the same as the source. |
| A new file, staged | In I and W. Restored as staged. |
| An untracked file, also in a new folder | In W, not in I. Restored as untracked. |
| An ignored file and an ignored folder | Not in W (0 entries). The setup script of the environment must make them again. |
| A file deleted in the work tree | Not in W, still in I. The restore removes it from the work tree. Status `.D` is the same. |
| A mode change (`chmod +x`) | W has `100755`. Restored. |
| A symlink (changed target, and a new one) | W has `120000` entries. Restored with the same target. |
| No commit yet | W and I have no parent. The restore sets `HEAD` to the branch with no commit. Equal. |
| Detached HEAD | `Sand-Branch: detached`. The restore checks out the base commit detached. Equal. |
| A merge in progress, with a conflict | `git write-tree` fails on the conflict entries. I is then the HEAD tree, and `Sand-Index-Conflict: yes`. W has the file with the conflict markers. W has MERGE_HEAD as a parent, thus the remote gets that commit. The restore writes `MERGE_HEAD` again. The conflict stages (1, 2, 3) are not restored: the file shows as modified, not as a conflict. |
| A submodule with a new commit and a dirty file | W has the gitlink with the new commit of the submodule. The dirty file in the submodule is not in the checkpoint. The push does not send the commit of the submodule to the remote of the submodule. |
| A Git LFS file | W has the LFS pointer (129 bytes), not the content. The push with `--no-verify` does not run the LFS pre-push hook, thus it sends no LFS object. With the hook, a push to a remote with no LFS server fails ("batch request: missing protocol"). A normal restore fails ("smudge filter lfs failed"). With `GIT_LFS_SKIP_SMUDGE=1`, the restore gives the pointer files. |
| `git stash create` (comparison) | It does not include an untracked file (0 entries). It does not change `git stash list`. It is not sufficient. |

## 10. The Git path of the control plane

Result: the Git path permits a push to `refs/sand/*` today. No change to `src/control/git.ts` is necessary.

The code:

| Place | What it does |
|---|---|
| `src/control/git.ts:50-68` (`parseGitPath`) | Reads only the host, the repository and the operation (`info/refs`, `git-upload-pack`, `git-receive-pack`). `write` is true for `git-receive-pack`. It does not read the refs. |
| `src/control/service.ts:804-887` (`gitRequest`) | Sends the body to the Git host unchanged. It does not read the ref names in the push commands. |
| `src/control/service.ts:912-914` (`gitPolicy`) | The policy check is "push or not" for each repository (`access: write`). There is no check of a branch or a ref. |
| `src/control/agents.ts:136-138`, `test/git-app.test.ts:119` | A Git policy refuses an unknown key. The test shows that `branches` is an unknown key. |
| `src/control/service.ts:185`, `849-852` | One request body has 64 MB at most. A first checkpoint with many large untracked files can be larger. |
| `src/control/service.ts:854-859` | The audit record of a push has the host and the repository, not the refs. |

The test: `spikes/checkpoint-ref/cp-push.ts` starts `ControlPlane` with a local copy of GitHub (the setup of `test/git.test.ts`, made smaller) and the real `git` program on the two sides. It did not use a real remote or the deployed control plane.

| Credential | Push of `refs/sand/checkpoints/...` | Fetch of the hidden ref |
|---|---|---|
| The login of the engineer (device flow against the copy) | Accepted | Accepted, in a fresh clone; the tree is the same |
| The installation token of an identity with `access: write` | Accepted | - |
| The installation token of an identity with `access: read` | Refused, 403 | Accepted |

Also seen: `git ls-remote` through the proxy lists the hidden refs. Thus each client that lists all refs of the repository sees them.

What GitHub does with `refs/sand/*`: [not verified]. GitHub accepts a push to a ref outside `refs/heads` and `refs/tags`, except `refs/pull/*`. Branch rulesets apply to `refs/heads/*` and tag rulesets to `refs/tags/*`; thus they do not protect or block `refs/sand/*`.

A future branch check (`docs/git.md`, "Next steps": "Add a check of the branch for a push") must permit `refs/sand/checkpoints/*`.
If the team adds a ref check later, this is the necessary change (the spike did not make it):

- In `gitRequest`, for `git-receive-pack`, read the pkt-lines of the commands before the pack (`<old> <new> <ref>`), and apply the rule to each ref.
- Permit `refs/sand/checkpoints/<session>/*` only for the session of the sandbox token (the bridge token has the session).
- Refuse a delete or a non-fast-forward update of a ref of a different session.

## 11. The effect on the design

For section 10 of `docs/ui-architecture.md`:

- The method is the temporary index from a copy of `.git/index`, then two commits (I and W). It is not `git stash create`.
- Each checkpoint has the previous checkpoint of the session as a parent. The chain also keeps the older checkpoints reachable from the newest ref.
- The bridge pushes with `--no-verify` and a commit ID to a full ref name.
- The end event of the turn has the base commit, the checkpoint ref, the commit W and the tree of W.
- Git LFS content, the content of submodules and the conflict stages of a merge are not in a checkpoint. The UI must say this, as it says it for the ignored files.
- A checkpoint with 10 changed files costs about 1 s and 2.5 KB on a repository with 100,000 files. A checkpoint at the end of each turn is acceptable.

For the open item "where do the hidden refs go":

- The Git path of the control plane can take them to the repository of the user today, with no code change.
- In the repository of the user, the hidden refs are visible to each person with read access (`git ls-remote`), and a public repository makes them public. A checkpoint has the untracked files: these can contain secrets that the user did not commit. [not verified] GitHub secret scanning and push protection apply to these pushes.
- A store of the control plane (a bare repository for each user repository) keeps the checkpoints private. It needs a disk or a Blob store, a clean-up rule, and a fetch path for the restore. The push must then have the base commit, or the store must fetch it from the remote of the user.
- A recommendation: a store of the control plane as the default, and the repository of the user as an option for each project. This is the same choice as Entire (`--checkpoint-remote`), but with the private store as the default.

## 12. Open items

1. The location of the hidden refs: the repository of the user or a store of the control plane (section 11). A decision of the owner.
2. A clean-up rule for old checkpoint refs (for example at the end of a session, keep only the last one). [not verified] The effect of many refs on the speed of a fetch with protocol v0.
3. A push body of more than 64 MB (a first checkpoint with large untracked files). The proxy refuses it today (`MAX_GIT_BODY`).
4. [not verified] GitHub accepts `refs/sand/*` and the rulesets do not block it. Test against a real repository with the GitHub App.
5. [not verified] GitHub push protection and secret scanning on a checkpoint push with untracked files.
6. A ref check in the proxy (section 10), if the team adds a branch check.
7. A size limit for one untracked file, or for the total of the untracked files, before the snapshot. A build output that is not in `.gitignore` can be very large.
8. [not verified] A split index (`core.splitIndex`) or a sparse index: a copy of `.git/index` can need the shared index file. The spike did not test these.
9. [not verified] The snapshot in a sandbox made with `sand new`, with the Git settings of `~/.sand/gitconfig`. The spike used plain containers of the same image.
10. The bridge must run the snapshot when no other Git command of the agent runs, or accept a snapshot that is not consistent. The spike did not test a parallel `git` command.
