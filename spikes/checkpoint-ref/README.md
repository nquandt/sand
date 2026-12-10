# Spike 0.6: checkpoint-ref

The result is in `docs/research/spike-checkpoint-ref.md`.

| File | What it does |
|---|---|
| `snapshot.sh <repo> <session> <seq> [--remote R] [--prev C]` | Makes the checkpoint commit (temporary index) and pushes it to `refs/sand/checkpoints/<session>/<seq>`. |
| `restore.sh <remote> <session> <seq> <dest>` | Clones, fetches the hidden ref, sets HEAD, index and work tree. |
| `state.sh <repo>` | Prints the state of the user (the "no change" proof). |
| `hashfiles.sh <repo>` | Prints type, mode and hash of each file that is not ignored. |
| `cases.sh <folder>` | The special cases (Linux, in a container). |
| `bench.sh <folder> synthetic\|linux` | The timing (Linux, in a container; `linux` clones the kernel with `--depth 1`). |
| `cp-push.ts` | The push of a hidden ref through the Git path of the control plane, with a local copy of GitHub. |

Run (from the repository root, Git Bash):

```
docker run -d --name s06-bench --entrypoint sleep sand-base:latest infinity
MSYS_NO_PATHCONV=1 docker cp spikes/checkpoint-ref/. s06-bench:/tmp/spike/
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/cases.sh /tmp/cases
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/bench.sh /tmp/bench synthetic
MSYS_NO_PATHCONV=1 docker exec s06-bench bash /tmp/spike/bench.sh /tmp/bench linux
docker rm -f s06-bench
bun spikes/checkpoint-ref/cp-push.ts
```

For the Git LFS case, install `git-lfs` in the container first (`docker exec -u root s06-bench bash -c 'apt-get update && apt-get install -y git-lfs'`).
