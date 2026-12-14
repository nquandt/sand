# Session state outside the sandbox

Status: parts A, B, C, D1 and D2 are built (section 7). Section 5 lists the steps of the move that are not built yet.

## 1. Decision

The work of a session is durable. Its compute is replaceable. Sand keeps the state of a session outside the
sandbox while the agent works. Then one operation, **restore into new compute**, handles all of these cases:

- the sandbox crashed or its disk is gone;
- the owner moves the work between cloud and local Docker;
- the owner continues work after Sand retired the compute.

`sand move` is a restore (built). The tar archive path (`src/backends/archive.ts`, `GET/PUT /v1/sandboxes/<id>/state`)
is removed. Sand does not repair the archive export (issue #81): the restore path replaces it.

The direction is "disposable compute, durable work". Section 6 of this document lists its design points and maps
them to the parts below.

## 2. What Sand keeps

| State | How Sand keeps it | Part |
| --- | --- | --- |
| Sand transcript, prompts, queue, approvals | Control-plane database (exists today) | — |
| Native harness files (OMP session `.jsonl`, its artifact folder) | The bridge mirrors them to the session file store as the agent works | A |
| Git content: commits, unpushed refs, HEAD, index, worktree, untracked files that Git does not ignore | A Git bundle and a record (HEAD, branch, WIP commit, index, remotes) for each repository, in the session file store. Never a ref in the repository or on GitHub | B |
| Ignored files that are not rebuildable ("kept extras") | The persistence policy (section 4), in the session file store. Never in Git | B |
| Caches and build output | Not kept. The recipe setup makes them again | — |
| Credentials and tokens | Never kept. The destination gets new, brokered access | — |
| Reproduction manifest: image digest, recipe version, harness version, repository roots | The checkpoint record | B, C |

### Store

The session file store (`src/control/session-files.ts`) is private Blob storage of the control plane, apart from
all sandbox disks. The managed identity of the service signs in; the account has no keys. A service on one
computer can use a folder (`SAND_SESSION_FILES_DIR`); that state is then "saved on this computer only".

Keys have an area:

- `native/<path>`: a native file that only grows (the `.jsonl` session files). Each file is an append blob. A
  write at a wrong offset gets a conflict with the size of the store. A retry is thus safe.
- `objects/<sha256>`: a file that can change in place, and each workspace bundle. The object never changes after
  the write. A changed file is a new object. The first part of an object has `&total=<size>`: if the store has the
  object with this size, the control plane answers 200 and writes nothing. Thus a retry never truncates an object
  that an older checkpoint names.
- `sealed/<sha256>`: a secret workspace file (section 4), at most 1 MiB, in one part. The hash is of the plain
  content; the control plane checks it, then seals the content (AES-GCM, `SAND_SEAL_KEY`, with the owner, the
  session, and the hash as the authenticated data) before the write. Without a seal key, the answer is 501 and
  the checkpoint reports the file as `no_seal_key`.

Only the session's current sandbox can write (the bridge route checks `current_sandbox_id` and the owner). After a
move, the old sandbox cannot write.

## 3. Checkpoints

A mirrored byte is not yet a saved state. A **checkpoint** is the commit point:

1. The bridge waits for a settled boundary: the end of a turn (completed, failed, or canceled), or, in a long turn,
   a point with no tool in progress at least 5 minutes after the start of the turn or the last checkpoint. The
   bridge also takes one at `checkpoint` (command) and at its stop. E8a: the `park` command takes one while the
   `ask` tool calls of the parked questions still run, the one exception to "no tool in progress"
   ([elicitation.md](elicitation.md), section 3.5); any other running tool call refuses the park.
2. The bridge syncs the native mirror and walks `/workspace` (section 4). For each repository it makes the WIP
   commit and the bundle (below). It uploads each object and sealed file that the store does not have.
3. The bridge sends the manifest (`POST /bridge/v1/sessions/{id}/checkpoints`): for each native file its size,
   for each other file its object hash, the repository records, the excluded-file report, the rebuildable folders,
   and the last Sand event number (`bridgeSeq`) that the native state includes.
4. The control plane checks that it has the events until `bridgeSeq` (else 409 `events_pending`; the bridge waits
   and sends again), and that the store has each file of the manifest with its size (else 409 `missing_files`
   with the keys; the bridge forgets its known keys and sends all files at the next checkpoint). Then it stores
   the manifest, sets the "Saved at" time of the session, and appends a `session.saved` event, in one
   transaction. Only then is the checkpoint durable. The control plane keeps the last 20 checkpoints of a session.

The owner reads the checkpoints with `GET /v1/sessions/{id}/checkpoints`.

**Git snapshot.** The bridge never changes the repository: no ref, no index write, no object in its object folder,
no hook. It copies the index to a temporary file, adds the working tree there (`add -A`, without secret files and
nested repositories), writes the tree to a temporary object folder, and makes the WIP commit with HEAD as the
parent. The bundle has the branches, the tags, and the WIP commit as `refs/sand/wip`, without the history that the
remote-tracking refs have. A temporary Git folder with a copy of the refs makes the bundle. The record also has
the object of `.git/index` (staged changes and conflict stages), the remotes without credentials, and the
remote-tracking refs. If HEAD, the refs, the tree, and the index did not change, the bridge uses the last record
again. A repository in a repository has its own record.

A `.jsonl` file only grows. Thus "the first N bytes" of the append blob is a fixed view, and a later append does
not change an older checkpoint. Garbage collection removes only objects that no kept manifest names.

The UI shows "Saved at <time>" from the last checkpoint. A Sand transcript update is not a workspace save.

## 4. Persistence policy for files outside Git

Sand does not treat `.gitignore` as "disposable". Each ignored file is in one class:

| Class | Default | Restore |
| --- | --- | --- |
| Rebuildable | Known caches and build output: `node_modules`, `.venv`, `__pycache__`, `target`, `.gradle`, `.next`, `.nuxt`, `dist`, `build`, `.cache`, and the tool caches (`REBUILDABLE` in `src/bridge/checkpoint.ts`). The checkpoint lists the skipped folders | The recipe setup makes them again |
| Kept | All other ignored files up to the size limits, and all of `/workspace/.sand/keep` | Restored |
| Secret | `.env*`, key and credential file patterns in the workspace (`isSecretName`), at most 1 MiB each | Kept, with no question. The control plane seals them with its seal key (`SAND_SEAL_KEY`) before the store, and opens them only for a restore into a sandbox of the same owner |
| Too large | Over 20 MiB for one file (no limit in `.sand/keep`), over 500 MiB for all kept files, or a secret file over 1 MiB | Not uploaded; in the report with the reason |

A crash can come at any time, thus no class depends on a question to the owner. Each checkpoint has a report of the
too-large files. The restore note lists them. Sand never drops an unclassified file and reports success.

Sand's own credentials are never workspace files and never go into a checkpoint: the token file
(`/state/home/.sand/token`), the harness logins, and the Git credentials. The destination gets new, brokered
access.

**Crash exposure.** A crash loses the changes after the last checkpoint. To keep this interval short, the bridge
takes a checkpoint at each turn end, and also during a long turn at the first point with no tool in progress after
an interval (default: 5 minutes). The bridge keeps the hashes of the files and the objects that the store has
(`/state/sand-bridge/checkpoint.json`), thus a checkpoint only sends the changed files. The restore note gives the
checkpoint time.

## 5. Restore, move, and recovery

**Restore (PR C, built).** A new bridge with a new spool asks the control plane for the restore plan
(`GET /bridge/v1/sessions/{id}/restore`) before the harness starts. The plan has the last checkpoint, the native
session, and the tool calls after the checkpoint (the events table keeps the `bridgeSeq` of each bridge event). With a
checkpoint, the bridge (`src/bridge/restore.ts`):

1. For each repository, parents first: makes the repository if the folder has none, adds the remotes, fetches the
   remote-tracking commits that the bundle needs, fetches the bundle, sets the branches, the tags, and HEAD, writes
   the working tree of the WIP commit, then writes the index. The staged commit (`refs/sand/staged` in the bundle)
   holds the blobs that the index names. If the index fails, the index becomes the staged commit, or HEAD, with a note.
2. Writes the kept files with their modes, and the sealed files. `GET /bridge/v1/sessions/{id}/files?key=` gives the
   bytes; the control plane opens a sealed file only for the current sandbox of the same owner.
3. Writes the native files to their paths in the home folder. An append file gets only the bytes of the checkpoint.
   The mirror then puts these files under the key prefix `native/<checkpoint ID>/`, thus bytes after the checkpoint
   in the old key never mix with the new bytes.

The agent gets a note before the text of the next prompt, one time: the checkpoint time, the tool calls after the
checkpoint ("outcome unknown"), the files that the checkpoint did not keep, the folders to build again, a different
image recipe (the manifest has the recipe of `/etc/sand-image`), and each part that the restore could not put back. The
session also gets a `notice` event. Sand never runs an interrupted tool again by itself. The restore never stops at one
failure; the note names the failure.

**Lost sandbox (PR D).** A lost sandbox makes the session "Saved; no compute". Queued prompts stay in the queue.
The next prompt, **Continue**, `sand agent`, or `sand code` restores from the last checkpoint. The restore note
names the events after the checkpoint that the agent does not have.

**Move (PR D1, built).** `sand move <name> --to <backend> [--interrupt]` does these steps:

1. The CLI calls `POST /v1/sandboxes/{id}/release`. The control plane sets the chat session to `moving`: new
   prompts wait in the queue. It waits for the turn to end (default 600 s). `--interrupt` interrupts the turn, with a
   notice. A turn that does not end in time stops the move (409 `turn_running`), and the queue continues.
2. The control plane sends `checkpoint` to the bridge and waits for the result. If it fails, the queue continues
   in the source (409 `checkpoint_failed`).
3. The control plane sends `shutdown` (reason `move`): the harness and the bridge stop.
4. The engine makes a new, empty placement on the target backend (recipe 15 or newer), then stops the source. The
   stop is the fence: the source can no longer run tools or write. The sandbox ID stays the same, thus
   `current_sandbox_id` does not change. The source stays as the rollback copy.
5. The CLI gives the target its token and the address of the control plane, then starts the bridge. The new bridge
   has an empty spool: it restores the last checkpoint. Its `hello` with a new harness process releases the queue
   one time.

A failure at step 4 releases the queue and starts the bridge in the source again. `sand move --abort` does the same
for a move that stopped between the steps. A session with no checkpoint, or a sandbox with no chat session, cannot
move: the CLI refuses it, because the target would not have the workspace.

Not built yet: step 2 of the design (stop all writers in the source, not only the agent), a durable move operation
with an ID, and a move from the web UI. A rollback (`sand move --rollback`) gives the source its data from before
the move; the work after the move stays only in the control plane.

Several clients and, later, several people use one session. Thus a move
and a restore are durable operations with an ID in the control plane: a second request gets the same operation.
Progress, "Saved at", and the restore note go to all clients as session events.

`sand stop` keeps its meaning. **Retire compute — keep work** (PR D2, built) removes the compute after a checkpoint.
A purge that removes the kept state is a separate, explicit operation. Archive does not remove kept state.

**Retirement and lost compute (PR D2, built).** For a cloud sandbox of the control plane:

- `sand retire <name> [--interrupt]` (`POST /v1/sandboxes/{id}/retire`) does steps 1 to 3 of the move, then removes
  the compute. The record keeps its placement with the state `retired`. The session becomes idle with the notice
  "Saved at ...; no compute". With no checkpoint, the retirement stops (409 `no_checkpoint`) and the compute stays.
- A prompt for a session whose sandbox is `retired` or `lost` (the compute is gone outside Sand) makes new compute
  with the same sandbox ID, name, identity, and generation, and the current cloud image. The control plane prepares
  it, and the bridge restores the last checkpoint. `sand start <name>` of a retired sandbox does the same. The
  prompts wait in the queue until the bridge connects. Lost compute with no checkpoint gets an empty workspace, with
  an error notice.
- The record keeps the parts of the spec that the person chose (`cloud.spec`): the environment, sealed with
  `SAND_SEAL_KEY` for this sandbox of this person, the limits, the egress policy, the project, the labels, and the
  image if the person gave one. The new compute gets them again; with no image in the spec, it gets the current cloud
  image. The sandbox API does not show `cloud.spec`. A record from before this change has no spec: the new compute
  gets the defaults.
- `sand delete` still removes the record and archives the chat session.
- **Automatic retirement.** Every 15 minutes the control plane (the writer) retires each cloud sandbox with no
  activity for 48 hours (`SAND_AUTO_RETIRE_HOURS`; `0` turns it off). Activity is an event of the chat session (a
  prompt, a turn, a notice), a prompt in the queue or in progress, or an open terminal (`sand code`, `sand attach`,
  `sand agent`: its keep-alive). The retirement is the same as `sand retire` with no `--interrupt`, and the notice
  names the time of the last activity. A sandbox whose chat session has no checkpoint, or that has no chat session,
  is not retired automatically. A sandbox with `sand keep` is not retired automatically. A local (Docker) sandbox is never retired automatically: the control plane cannot remove
  compute on a person's computer. An archived sandbox is retired too, 48 hours after its archive or its last activity;
  its chat session stays archived and comes back with new compute after a restore (or `sand start`). The audit entry `sandbox.retire` has `automatic: true` and `idleSince`. With no
  `SAND_PUBLIC_URL`, the sweep waits for the first request after a start of the service (it needs the address).
  `sand keep <name>` (`PUT /v1/sandboxes/{id}/keep` with `{"keep": true}`) excludes a sandbox, for example one that
  runs a service; `sand keep <name> --off` (`false`) removes the exclusion. The audit entry is `sandbox.keep`.
- `sand roll <name> [--interrupt]` (`POST /v1/sandboxes/{id}/roll`) retires the sandbox and makes new compute on the
  current image at once. The control plane does the same by itself when the bridge reports an older image recipe and
  no turn runs (docs/sandbox-updates-and-names.md, part 2). `sand roll <name> --hold` stops that for one sandbox.

## 6. Design points

| Design point | Decision |
| --- | --- |
| One certified harness: OMP | Yes. Only OMP has the chat bridge. Checkpoints and restore cover OMP only. Terminal-only harnesses keep today's behavior |
| Durable work record outside the sandbox, independent storage | Yes: the session file store and checkpoint records (sections 2, 3) |
| Native state is authoritative for the harness; no transcript replay | Yes: the native mirror, native resume, matching `bridge_seq` cursor |
| Upload and verify, then commit the manifest | Yes (section 3) |
| Incremental, streamed transfer, not one archive in one request | Yes: 8 MiB parts, append blobs, incremental bundles |
| Persistence policy: retained, rebuildable, secret, excluded | Yes (section 4), with one difference: Sand keeps secret workspace files (`.env*`) sealed, with no question. A question cannot help after a crash, and the owner decided that Sand manages these files (2026-11-30) |
| Exceptional Git state (conflicts, submodules, LFS) | PR B keeps conflict stages through the index in the bundle state. Submodule and LFS work blocks a planned move until supported |
| One-action move, drain, all-writer consistency, fence the source | Yes (section 5) |
| Interrupted tools: "outcome unknown", no silent replay | Yes (section 5) |
| Retire compute keeps work; purge is separate | Yes. Archive keeps state; purge is a later operation with a retention warning |
| Image retention: a digest alone is not enough | PR C stores the digest; image retention for the retention period is a follow-up for the registry cleanup |
| AHP facade, OMP Collab, AHP terminal clients | Not in this work. A later evaluation against the same session authority |
| One install, workstation service, browser move to this computer | Not in this work. The workstation agent is decided, not built |
| SSH Include setup for `sand code` | Not in this work |
| Three sign-ins (Sand, Git, model provider) | Not in this work; matches the current token rules |
| Temporal, Pi Durable | Not used |
| Acceptance scenarios | The test plan for PRs C and D: delete-and-reconstruct, move both ways while active, crash at each boundary, interrupted tool with an external effect |

## 7. Parts

- **A. Native mirror (built).** Session file store (Blob or folder), the bridge upload route, the bridge mirror of
  the OMP session files, spool `adopt` for a new spool in a new sandbox.
- **B. Checkpoints (built).** Checkpoint records, the workspace bundles, the persistence policy and its report, "Saved at"
  in the UI.
- **C. Restore (built).** The restore plan and file routes, the restore in a new bridge, the restore note, the image
  recipe in the manifest, the staged commit in the bundle.
- **D1. Move (built).** The release route, the move as a restore, and removal of the archive path.
- **D2. Lost sandbox and retirement (built).** "Saved; no compute", new compute on the next prompt or on a start,
  `sand retire`, and the automatic retirement after 48 hours with no activity.
