# Updates of running sandboxes, and names (design)

Status: direction accepted on 2026-12-07. Slices 1 to 6 are built (see "Built" and "Slices"). The boundary in
part 3 is platform ADR 0011 ("Sand is for sandboxes").

The problem: a fix in the bridge (for example sand#195, the OMP `ask` form) is in the base image. A sandbox gets it
only on a new image recipe, and a running sandbox never gets it. And a person cannot start fresh with the same name.

## 1. The bridge and the harness update without a new image

The parts that change most are not part of the operating system:

| Part | Today | Proposed |
|---|---|---|
| `sand-bridge` (the link between the harness and Sand) | compiled into the image | from the control plane at each bridge start |
| The harness scripts (`sand-harness-omp`, `sand-harness-claude`) | in the image | in the bridge (the bridge writes them) |
| The OMP binary | in the image, fixed version and checksum | version and checksum from the control plane; download through the egress proxy |
| The OS, tools, egress proxy, `sand-link`, Docker CLI | in the image | in the image (no change) |

How:

1. The release puts `sand-bridge` (linux-x64) and its SHA-256 in the release store, as it does for the CLI files
   (`src/control/release.ts`).
2. `sand-bridge-start` asks the control plane for the bridge of its version (`GET /bridge/v1/program`, with the
   sandbox token). It checks the SHA-256, keeps the file in `/state/sand/programs/<version>/`, and starts it.
3. If the download fails, or the bridge needs a newer recipe (`minImage` in the answer), it starts the bridge of the
   image. A sandbox always starts.
4. The answer also names the OMP version and checksum. The bridge downloads that OMP into the same cache, else it
   uses the OMP of the image.

The rule for the bridge: it must work on each image recipe from `minImage`. A test checks the bridge against the
oldest recipe it supports (the image scripts and paths it uses).

## 2. Running sandboxes update at a safe point (a roll)

The parts exist: `release` waits for the turn end (or interrupts), takes the final checkpoint and stops the harness;
a restore in new compute continues the session; prompts wait in the queue (docs/session-state.md, section 5). New
compute after a retirement uses the image of the current deploy, unless the sandbox was made with an explicit image
(`createSandbox`, the kept spec).

Two kinds of update:

| Update | What changes | How |
|---|---|---|
| Bridge or OMP (part 1) | the programs in `/state` | at a turn end, stop the harness and the bridge, start them again: the new bridge resumes the session file. Seconds. |
| Image recipe | the compute | retire at a safe point; the next start or the next prompt makes new compute on the current image and restores. |

The control plane decides:

1. After a deploy, each sandbox whose bridge version or recipe is older than the deploy gets **update due**.
2. An idle sandbox (no turn) updates at once. A stopped or retired sandbox updates at its next start, with no step
   from the person.
3. A busy sandbox updates at its next turn end. A queued prompt then runs after the update.
4. A turn that runs longer than a limit (default 30 minutes after the mark) updates at the next point with no tool in
   progress (the same point that the checkpoints use).
5. A person can hold an update for a sandbox (`sand update hold`), and can update at once (`sand update now`).

The web shows "update due" and "updating" on the sandbox, and a short note in the transcript after the update (the
old and new versions).

## 3. Names and labels (ADR 0011)

Sand has no project. A name is a label for people; the sandbox ID is the identity.

1. **The name is not unique.** `POST /v1/sandboxes` and a new chat with a name in use make a new sandbox; there is no
   409. The automatic name gets no `-2`.
2. **A name selects the newest live sandbox.** `sand chat platform`, `sand attach platform` and the other commands
   that take a name use the newest sandbox with that name that is not deleted, and print a note when there are more
   than one. An ID (or a unique ID prefix) selects any sandbox.
3. **Start fresh:** `sand new platform --fresh` and "Start fresh" in the web make a new sandbox with the name,
   the repositories, the size, the egress and the labels of the newest one, with an empty workspace and a new session.
   The old sandbox stays; the automatic retirement removes its compute later.
4. **Sandbox labels:** the same rules as session labels (`LabelMap`, the reserved prefix `sand.`). Set at create, and
   changed with `PATCH /v1/sandboxes/{id}` (`labels`). `GET /v1/sandboxes?label=k=v` filters. Sand stores them in the
   control plane, shows them, and never interprets them. The backend labels of today (`spec.labels`) become these
   labels.
5. **The old `spec.project` (`sand.project`)** is a grouping in Sand. It becomes a label (`project=...` with no
   meaning to Sand), and the field is deprecated.
6. **The Sandboxes view** filters on the name, the labels, the repository and the status. A name that more than one
   sandbox has shows a short ID and the start time.

## Slices

1. The bridge from the control plane (part 1, the bridge only), with the fallback to the image.
2. The bridge restart at a turn end, and "update due" for the bridge version (part 2, first row).
3. The roll for a new image recipe (part 2, second row), hold and now.
4. Names that are not unique, the selection of the newest, start fresh (part 3, items 1 to 3). **Done.**
5. Sandbox labels and the filters in the API, the CLI and the web (part 3, items 4 to 6). **Done.** See
   [control-plane.md](control-plane.md), "Sandbox labels and names".
   - A name selects the newest sandbox by its create time. The CLI cannot see if a cloud sandbox is live without a
     call, so "newest" is the newest record, also when it is stopped or retired.
   - `sand delete` with a name that more than one sandbox has is refused (the safest choice); the ID deletes one.
   - Start fresh does not copy the environment, the agent identity, the MCP servers and the instructions.
6. OMP from the control plane (part 1, the OMP row).

## Built

Slices 1 and 2:

- `scripts/build-release.ts` builds `sand-bridge-linux-x64` with the version in the program
  (`process.env.SAND_BRIDGE_VERSION`), and writes `bridge` (file, SHA-256, size, `minImage`) in `manifest.json`.
  `BRIDGE_MIN_IMAGE` (`src/contract/release.ts`) is 17: the first recipe with the new start script.
- `GET /bridge/v1/program` and `GET /bridge/v1/program/file` (sandbox token only).
- 0.43.0: the bridge is also a JavaScript bundle, `sand-bridge.js` (about 0.1 MB, `bridge.bundle` in `manifest.json`,
  `GET /bridge/v1/program/bundle`). `sand-bridge-start` of recipe 47 prefers it and runs it on the Bun of the image
  (`BRIDGE_BUNDLE_MIN_IMAGE` 45: the first recipe with Bun 1.4.5). The compiled bridge (about 100 MB) stays for older
  images and as the fallback. `SAND_BRIDGE_COMPILED=1` always uses the compiled bridge.
- `sand-bridge-start` (recipe 17): download, SHA-256 check, cache in `/state/sand/programs/<version>` (else
  `~/.sand/programs`), the three newest versions stay. Each failure starts the bridge of the image.
  `SAND_BRIDGE_FROM_IMAGE=1` always uses the bridge of the image.
- `hello` has `bridgeVersion` (a release bridge only) and `image`.
- The update (`SessionApi.updateBridge`): the check is in `dispatch`, the one point where the next prompt starts.
  Thus an idle bridge updates when it connects, and a busy one at its turn end, before the next queued prompt. The
  session is "moving" for the update (the queue waits); the hello of the new harness process releases it. A failure
  releases the queue and tries again after one hour. The 30-minute limit for a long turn (part 2, item 4) and
  hold/now (item 5) come with slice 3.

Slice 3:

- The check is in `dispatch` too, before the bridge update: the bridge reports a recipe older than `IMAGE_VERSION`,
  and the service says that the sandbox can roll (`rollDue`: a cloud sandbox with compute, no image of its own, no
  hold). `rollSandbox` retires the sandbox (final checkpoint) and makes new compute with the kept spec
  (`recreateSandbox`); the new bridge restores the session and releases the queue.
- `sand roll <name> [--interrupt]` (`POST /v1/sandboxes/{id}/roll`): now. `sand roll <name> --hold` / `--allow`
  (`PUT /v1/sandboxes/{id}/roll`): the record field `cloud.holdRoll`. The design named this `sand update hold/now`;
  `sand update` updates the CLI, thus the command is `sand roll`.
- A guard: new compute that still reports the old recipe (the image of the deploy is not pushed) stops the rolls of
  that session until the control plane restarts. Each try waits one hour after the last.
- Not built: the 30-minute limit for a long turn (part 2, item 4). An update in a turn needs a restart of the harness
  between two tools, and the turn then ends; a busy session updates at its turn end. A stopped sandbox gets the new
  image at its next start only if it was retired; a stopped sandbox with compute keeps its image until it rolls.
  Docker sandboxes do not roll: their image is on the computer of the person.

Slice 6:

- `OMP_RELEASE` (`src/contract/release.ts`) pins the vetted OMP (version and SHA-256). The deploy uploads each pinned
  version one time to the tool store (`tools/omp/<version>/omp-linux-x64` in the release container, docs/release.md,
  "Vetted tools"); it is not part of a release. The control plane gives it at `GET /bridge/v1/omp/file`: the egress
  proxy always passes `/bridge/*`, thus a sandbox with egress "deny" gets it. The design said "download through the
  egress proxy" from GitHub; that fails with egress "deny" or "allow-list", and each deployment would need GitHub in
  its egress. Other harnesses later use the same pattern: a pin in the source, one upload for each version.
- `sand-bridge-start` downloads it into `/state/sand/programs/omp-<version>/omp`, checks the SHA-256, gives it to the
  bridge (`SAND_BRIDGE_OMP`), and links it as `/state/sand/programs/current-omp`. `sand-harness-omp` (the terminal)
  uses the link. Each failure uses the OMP of the image and removes the link.
- A new OMP comes with a new release, thus a new bridge version: the bridge update (slice 2) restarts the harness
  with it. The harness version is in the hello (`harnessVersion`), as before.

Decided: the bridge of the image sends `image` but no `bridgeVersion`. An image bridge on recipe 17 or newer thus
updates to the release bridge at its first safe point.

Slices 4 and 5: see [control-plane.md](control-plane.md), "Sandbox labels and names", and the CLI reference.

## Open items

1. The bridge restart keeps the session file of OMP. A turn end is safe; a test must show that no event is lost or
   repeated (the event numbers continue, as after a move).
2. The Claude harness: the same restart, with its session ID.
3. Local sandboxes (the Docker backend): where the bridge comes from (the control plane, or the CLI on the computer).
