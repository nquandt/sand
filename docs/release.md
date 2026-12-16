# Releases and updates

Status: the release build, the release channel, `sand install`, and `sand update` are built.
The section "Not built" lists the parts of the plan that are open.

## The principle

The control plane is the release channel of an organization.
The team that operates the control plane selects a version when it deploys.
Each CLI then gets that same version from the control plane, with the sign-in that the engineer already has.
An engineer makes no token and selects no version.

## Make a release

1. Change `version` in `package.json`. In `CHANGELOG.md`, change `## Unreleased` to `## <version>`. Rename `docs/upgrades/unreleased.md` to `docs/upgrades/<version>.md`, and set `version` in its header. Make a new `unreleased.md` with `from: <version>` (see `docs/upgrade.md`). Commit.
2. Do the steps of `## Before the deploy` of the upgrade notes for the POC (`docs/upgrade.md`), then push the tag
   `v<version>`. The tag also deploys the POC.
3. The workflow `.github/workflows/release.yml` runs on a GitHub-hosted runner (`ubuntu-24.04`). It does these steps:
   - It makes sure that the tag is the version in `package.json`.
   - It runs the type check and the tests.
   - It runs `bun scripts/build-release.ts`.
   - It attaches the programs and `manifest.json` to a GitHub Release.
   - It deploys the control plane of the tag to the POC (`.github/workflows/deploy-poc.yml`, with `release` on). A failed
     release step skips the deploy. See `docs/deploy-github-actions.md`. The service image of a tag is
     `sand-control:<version>` in Sand's registry (a deploy of a commit with no release tag uses the commit as the image tag).

`bun scripts/build-release.ts` writes the folder `dist/release/<version>`:

| File | Target |
|---|---|
| `sand-linux-x64`, `sand-linux-arm64` | Linux |
| `sand-darwin-x64`, `sand-darwin-arm64` | macOS |
| `sand-windows-x64.exe` | Windows |
| `sand-bridge-linux-x64` | The chat bridge for sandboxes (in `manifest.json` as `bridge`, with `minImage`). `--no-bridge` skips it. |
| `sand-bridge.js` | The same bridge as a JavaScript bundle for the Bun of the image (in `manifest.json` as `bridge.bundle`, with `minImage`). `--no-bridge` skips it. |
| `manifest.json` | The version, the commit, and the SHA-256 and the size of each program |

The build is a cross build: one computer makes all five programs. It does not need Docker. If target-native packages are missing, the script installs the lockfile's optional platform packages with `bun install --frozen-lockfile --os '*' --cpu '*'`.
Each program includes Bun and the pinned OMP native addons needed for provider login. x64 builds retain both CPU variants where the package provides them. The OMP loader extracts the selected addon to its versioned native cache on first use; clients need no separate addon download. Program sizes vary by target (approximately 117–206 MB in the POC build).

## Deploy a release

To move a deployment to a newer version, follow `docs/upgrade.md`. It uses the upgrade notes in `docs/upgrades/`.

`bun scripts/deploy-control.ts` has the step "Release". It copies the programs of the version of the checkout
to the Blob container `releases` of the control plane, in the folder `<version>`.

- The programs come from the GitHub Release `v<version>`, if it exists.
- If it does not exist, the computer of the deployer builds them.
- `--release-dir <folder>` gives a folder with the programs. `--no-release` skips the step.

The container has no public access and the storage account has no keys.
The deployer and the identity of the service have the role "Storage Blob Data Contributor" on the account.
The storage account is the one of the store (SQLite with Litestream).

## What the service gives

| Path | Sign-in | Answer |
|---|---|---|
| `GET /v1/version` | No | The version of the service, its API version, and what it needs from the other products (`requires`, README "Compatibility"). |
| `GET /v1/release` | Entra | The manifest of the version of the service. |
| `GET /v1/release/<target>` | Entra, or a ticket | The program for one target. The header `x-sand-sha256` has its SHA-256. |
| `GET /bridge/v1/program` | Sandbox token | The chat bridge of the release: `version`, `sha256`, `size`, `minImage`, `bundle` (`sha256`, `size`, `minImage`) when the release has it, and `omp` (`version`, `sha256`, `size`) when the tool store has the pinned OMP. 404: the release has neither. |
| `GET /bridge/v1/program/file` | Sandbox token | The bytes of the bridge. `sand-bridge-start` downloads it (docs/sandbox-updates-and-names.md, part 1). |
| `GET /bridge/v1/program/bundle` | Sandbox token | The bytes of the bridge bundle (`sand-bridge.js`). `sand-bridge-start` of recipe 47 downloads it in place of the compiled bridge. |
| `GET /bridge/v1/omp/file` | Sandbox token | The bytes of the pinned OMP from the tool store. `sand-bridge-start` downloads it through `/bridge/*`, which the egress proxy always passes. |
| `POST /v1/release/<target>/ticket` | Entra | A download ticket for that program. It is good for 10 minutes. |
| `GET /v1/setup` | No | The `control` and `entra` values for the `config.json` of a new CLI. They are public IDs. |

A terminal command (`curl`) and a browser download cannot send the Entra token. Thus the page gets a ticket,
and the address `GET /v1/release/<target>?ticket=<ticket>` needs no other sign-in.
The ticket is sealed with the key of the service and is for one target only. The service keeps no memory of it.

The service gives only the release of its own version.
A CLI that is too old for the service (status 426 on the other paths) can use the release paths. That is how it gets the new version.

Settings of the service: `SAND_RELEASE_ACCOUNT` and `SAND_RELEASE_CONTAINER` (Blob Storage), or `SAND_RELEASE_DIR` (a folder, for tests).

### Vetted tools

The tools that sandboxes get from the control plane are pinned in the source: `OMP_RELEASE` (`src/contract/release.ts`)
has the version and the SHA-256 of the OMP that sand uses. They are not part of a release (OMP is about 290 MB). They
are in the release container at `tools/<tool>/<version>/<file>` (`toolPath`), one upload for each version:

- `scripts/deploy-control.ts` looks for the pinned version. If it is not there, the script downloads it from the
  release of the tool, checks the SHA-256 against the pin, and uploads it. Later deploys use the copy.
- To move to a new OMP: test it, then change `OMP_RELEASE` (version and SHA-256) and release. The next deploy uploads
  it one time; running sandboxes get it at their next bridge update.
- Without the pinned version in the store, sandboxes use the OMP of their image.

## The installation on a computer

```
<SAND_HOME>/bin/sand                  the loader: the command on the PATH
<SAND_HOME>/versions/<version>/sand   one complete program for each version
<SAND_HOME>/current.json              the pointer: { "schema": 1, "current": "0.2.0", "previous": "0.1.0" }
```

`SAND_HOME` is `~/.sand` by default. On Windows the programs have the ending `.exe`.

The loader is a `sand` program. At its start it reads the pointer and starts the program of the current version
with the same arguments. An update does not change the loader. Thus an update replaces no file that runs.

### The first installation

An engineer needs only the address of the control plane and a work account. The steps for the engineer are in `docs/guide.md`.

1. The engineer opens the page of the control plane and signs in.
2. The section "The sand CLI" of Settings gives one terminal command for the system of the engineer.
3. The command downloads the program with a ticket, and then it runs `<program> install --control <address> --path`.

`install` does these steps:

- It copies the program to its version folder, makes the loader, and writes the pointer. This needs no control plane.
- `--control <address>`: it reads `GET /v1/setup` of that address and writes the `control` and `entra` values to `config.json`.
- `--path`: it puts `<SAND_HOME>/bin` on the `PATH` of new terminals.
  On Windows it changes the `Path` variable of the user account. On other systems it adds one line to the start file of the shell
  (`.zshrc`, `.bashrc`, `.bash_profile` on macOS, or `.profile`). With the `fish` shell it gives a hint only.

A download with `curl` gets no "downloaded from the internet" mark from the browser.
Thus the SmartScreen prompt of Windows and the quarantine of macOS do not apply to the command. The link "Download only the program" on the page does get that mark.

A team that has no web app can give the program file to the engineer (for example from the GitHub Release).
The engineer then runs `<program> install --control <address> --path`.

### An update

| Command | What it does | Exit code |
|---|---|---|
| `sand update --check` | Tells if the control plane has a different version. It needs no sign-in. | 0 the same, 10 different |
| `sand update` | Gets the version of the control plane and makes it the current version. | 0 |
| `sand update --rollback` | Makes the version from before the update the current version. | 0 |

`sand update` does these steps:

1. It asks the control plane for the manifest.
2. If the computer does not have that version, it downloads the program into the version folder with a temporary name.
3. It compares the size and the SHA-256 with the manifest.
4. It starts the new program one time and reads its version.
5. It gives the program its name, and then it changes the pointer.
6. It deletes the versions that are not the current one and not the one before it.

If step 3 or step 4 fails, the installed version does not change.

There is no automatic update. The CLI writes a note when the control plane is newer, and the engineer decides when.

A CLI that runs from a Git checkout is different: its `sand update` does `git fetch`, then `git merge --ff-only` of the upstream branch, and `bun install --frozen-lockfile`.

## The compatibility window

- The operator sets the accepted CLI floor with `SAND_MIN_CLIENT`; by default the control plane accepts all CLI versions. It does not enforce a two-minor-version window.
- The sequence of a deploy is: control plane first, then the engineers update. The control plane must thus accept the older CLI for that time.
- A change of the database format must let the previous version of the control plane read the data (a rollback of one version must be possible).
- The pointer file and the folder layout are stable (see `docs/stable-surface.md`): an old loader must start a new program.

## The base image

- A change in `images/base`, in `src/bridge/main.ts` or `src/proxy/proxy.ts` (or a file that they import), or in `link/` needs a new recipe: the deploy rebuilds the `sand-base` disk only when `IMAGE_VERSION` changes. `test/base-recipe.test.ts` fails until you increase `IMAGE_VERSION` and add the line it gives to `images/base/recipe.lock`.
- A sandbox keeps the image that it started with. `sand list` shows `(old)` for an older recipe.
- A cloud sandbox moves to the disk image of the deploy at a safe point (a roll: final checkpoint, new compute,
  restore), unless it was made with its own image or has a hold. `sand roll <name>` does it now, `sand roll <name>
  --hold` stops it (`docs/sandbox-updates-and-names.md`, part 2). A Docker sandbox does not roll: its image is on the
  computer of the person.
- To test a new recipe on Azure before everyone gets it, see "Test a new disk image before everyone gets it" in
  `docs/deploy-new-tenant.md`.

## Not built

- A built program cannot build the base image for Docker (`sand image build` needs the repository). From 0.42.0, `sand new` pulls it from GHCR (docs/upgrade.md).
- A package for `winget`, `brew`, or the software center of an organization.
- An update of the loader. The loader is small and its job does not change, thus this can wait.
- `sand-link` on the computer of the engineer. It is in preview and is not part of the release.
  `sand attach --link`, `sand cp` and `sand code` need it. In 0.7.0, the engineer builds it (`cargo build --release` in `link/`)
  or gets the file from the team, and puts it on the `PATH`, for example in `~/.sand/bin` (the installation puts that folder on the `PATH`).
  The variable `SAND_LINK_PROGRAM` can also give the path. A `sand` program that is not installed also finds it in its own folder.
  A build of `sand-link` for Windows and macOS on a Linux runner is not tested (candidate: `cargo zigbuild`).
  A later release can add it to the manifest and to `sand update`.

## What is not known

- If the work computers permit a program that downloads a new program (application control).
  If they do not, the software center is the channel, and `sand update --check` only tells the engineer the version.
- If the programs must have a signature (Windows Authenticode, macOS notarization). The Linux runner cannot do the macOS one.
- If the macOS programs from the cross build start on a Mac. Nobody tested them on a Mac.
