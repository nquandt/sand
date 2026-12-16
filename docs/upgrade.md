# Upgrade a deployment

This document tells a person or an agent how to move a deployed control plane from one version to a newer version.
For a first deploy, use `docs/deploy-new-tenant.md`. For the release build, use `docs/release.md`.

## The files

| File | What it has |
|---|---|
| `CHANGELOG.md` | What changed in each version, for the engineers and the operators. |
| `docs/upgrades/<version>.md` | The upgrade note of one version: what an operator must do to go from the version before it to this version. |
| `docs/upgrades/unreleased.md` | The upgrade note of the changes that have no version yet. The release renames it. |

Each version from 0.6.0 has an upgrade note. `test/upgrade-notes.test.ts` makes sure of this.

## The format of an upgrade note

An upgrade note starts with a header between two `---` lines. Each line has one key and one value.

| Key | Values | Meaning |
|---|---|---|
| `version` | `<x.y.z>` or `unreleased` | The version of this note. |
| `from` | `<x.y.z>` | The version before it. An upgrade goes through each note in sequence. Do not skip a note. |
| `deploy` | `same-flags`, `new-flags` | `new-flags`: the deploy command or the profile must change before the deploy. |
| `image-recipe` | a number | The base image recipe of this version. When it increases, build and push the base image again. |
| `database` | `none`, `additive`, `changes` | `additive`: new tables or columns only, and the version before can still read the data. `changes`: read the note before you start. |
| `rollback` | `yes`, `no` | `yes`: a deploy of the version before is possible after this upgrade. |
| `cli` | `any`, `update` | `update`: the engineers must run `sand update` after the deploy. |

The body has these sections, in this sequence:

1. `## Before the deploy`: the changes to the profile, the settings, the identities file, or Azure.
2. `## The deploy`: the deploy command, if it is not the usual command.
3. `## After the deploy`: the base image, the CLI, the sandboxes, and the engineers.
4. `## Checks`: what shows that the upgrade is correct.
5. `## Rollback`: how to go back, and what is lost.

A section with nothing to do contains the line "Nothing.".

## The procedure

WARNING: Get the approval of the owner before step 6. A deploy changes the service that the engineers use. An agent must not do step 6 or a later step with no approval in the conversation.

CAUTION: Never run `aca sandbox list -o json` (or `show`) in a log, a ticket or the output of an agent: it prints the egress policies, with their tickets and relay tokens. Use `--query` with fields that hold no secret, for example `aca sandbox list --query "[].{name:name, state:properties.state}" -o table`.

CAUTION: Do not change the prefix in the profile. A prefix change makes a new Key Vault and a new storage account, and the stored logins then cannot be opened.

1. Find the version that runs.

   ```
   curl https://<control plane host>/v1/version
   ```

   The answer has `version`, `api`, `minClient`, `image`, and (0.18.1 and later) `requires`.

2. Find the target version. Use a tag `v<x.y.z>`. Do not deploy a branch or a commit that has no tag, except for a test deployment.

3. Make a list of the upgrade notes. Start with the note whose `from` is the version that runs. Stop with the note of the target version.
   If a note is missing, stop. Tell the owner.

4. Read each note in the list, in sequence. Collect:
   - each change to the profile or to the flags (`deploy: new-flags`);
   - the highest `image-recipe`;
   - each note with `database: changes` or `rollback: no`;
   - each note with `cli: update`.

5. Prepare. Do not change Azure in this step.
   - Make a clean checkout of the target tag: `git status --short` shows nothing. The deploy script does not build the service image: CI pushes `sand-control:<version>` for the tag (the job `image` of `deploy-poc.yml`), or add `--build local` to build it with the local `docker buildx`.
   - Change the deployment profile (`--config`) for each note with `deploy: new-flags`. The profile is outside the repository. It holds the values of the tenant.
   - Make sure that the profile has all the flags of the last deploy. A deploy replaces the settings of the service. A flag that is absent removes its setting (see section 3 of `docs/deploy-new-tenant.md`).
   - Run the type check and the tests on the checkout: `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`.
   - See what the deploy would change on the service app: `bun scripts/deploy-control.ts --config <profile> --plan`
     (with the flags of the deploy, for example `--skip-entra`). It changes nothing and prints each setting of the app as
     same, changed, added or removed, with no secret value, and ends with `plan: N changes`. A setting that you did not
     expect to change or to go away is a flag that the profile is missing (section "See what a deploy would change" of
     `docs/deploy-new-tenant.md`).
   - Make a backup of the store ([Backup and restore of the store](#backup-and-restore-of-the-store)). Keep it until
     the target version has run without a problem.

6. Ask the owner for the approval. Give these items:
   - the version that runs and the target version;
   - the list of the notes, and each item of step 4;
   - the profile changes, with no secret values;
   - the output of `--plan` (it has no secret values);
   - the rollback plan.

7. Deploy the control plane from the checkout of the target tag. For the POC, the push of the tag deploys it
   (`docs/deploy-github-actions.md`): do steps 5 and 6 before you push the tag. To deploy a tag again by hand, run the
   workflow on the tag: `gh workflow run deploy-poc.yml --repo <owner>/sand --ref v<version>` (the environment `poc`
   accepts only tags).

   ```
   bun scripts/deploy-control.ts --config <profile>
   ```

   A deploy takes approximately 12 minutes. During the deploy, the old revision and the new revision run together. The blob lease selects the one writer.

8. Do the steps of `## After the deploy` of each note, in sequence. The usual steps are:
   - If the image recipe increased: make the cloud disk image again (`--base-image-if-needed`, section 4 of
     `docs/deploy-new-tenant.md`), and build the base image for local Docker sandboxes again
     ([`sand image build`](#the-base-image-of-local-docker-sandboxes-sand-image-build)).
   - If a note has `cli: update`: tell the engineers to run `sand update`.

9. Do the checks:
   - `GET /healthz` returns HTTP 200 and reports `sessionStoreReady`; after startup, it is `true` for the writer.
   - `GET /v1/version` gives the target version.
   - `sand update --check` on a computer of an engineer gives exit code 10, and `sand update` then gives the target version.
   - Each `## Checks` section of the notes.

10. Record the result: the date, the old and the new version, and each check with its result. Record a failed check also.

## The base image of local Docker sandboxes (`sand image build`)

A local Docker sandbox (`--backend docker`, the default of `sand new` on a computer) runs the image `sand-base:latest`.

From 0.42.0, `sand new` and `sand move` to Docker (with no `--image`) keep this image current. When `sand-base:latest`
is missing, or its label `sand.image.version` is lower than the recipe of the CLI, they pull
`ghcr.io/nquandt/sand-base:recipe-<recipe>` (the image that the deploy pushes, public) and tag it `sand-base:latest`.
This occurs once for each recipe. A local image of the same recipe or a newer one stays. If the pull fails, the old
local image stays (a warning); with no local image, the command fails. `SAND_BASE_IMAGE_REMOTE=<registry>/<repository>`
pulls from another repository; an empty value turns the pull off (`src/cli/base-image.ts`).

`sand image build` builds the image from the source. A cloud sandbox does not use this image: the deploy makes its disk image from the source
(`--base-image` or `--base-image-if-needed`, section 4 of `docs/deploy-new-tenant.md`).

`sand image build` needs a checkout of the repository: a built `sand` program has no `images/` folder. Run it from a
clean checkout of the target tag, so that the image has the recipe of that version:

```
git checkout v<version>
bun install --frozen-lockfile
bun run sand image build                       # the tag sand-base:latest
bun run sand image build --image <name>:<tag>  # another tag
```

The command runs `docker build --file images/base/Dockerfile --build-arg SAND_IMAGE_VERSION=<recipe> --tag <image> .`
at the root of the checkout (`src/cli/main.ts`). `<recipe>` is `IMAGE_VERSION` of `src/version.ts`. `SAND_DOCKER`
selects another Docker command (default `docker`). It needs Docker with Linux containers (x86-64). The build takes
some minutes; it downloads from Docker Hub, the Microsoft package repository and GitHub.

To give the image to engineers who do not build it, push it to a registry that they can read, with the recipe in the
tag, and let them pull it and tag it `sand-base:latest` (or give it with `--image`):

```
docker tag sand-base:latest ghcr.io/<owner>/sand-base:<recipe>
docker login ghcr.io
docker push ghcr.io/<owner>/sand-base:<recipe>
# on the computer of an engineer:
docker pull ghcr.io/<owner>/sand-base:<recipe>
docker tag ghcr.io/<owner>/sand-base:<recipe> sand-base:latest
```

A sandbox that exists keeps its image. A sandbox made after the pull gets the new recipe.

## Backup and restore of the store

Status: written from the code and `infra/control.bicep` on 2026-12-09. **Not run in a tenant.** Test the backup and the
restore in a test deployment before you depend on them.

### What the state of a deployment is

| Part | Where | What a loss means |
|---|---|---|
| The database (SQLite) | `/data/control.db` in the container (an `EmptyDir` disk: a new replica starts empty), copied by Litestream to the storage account `<storage>` (output `storageName` of the Bicep), container `sqlite`, path `control/` (`ltx/` files, and the blobs `leader.lock` and `leader.wanted` of the writer lease) | All records: users, sealed provider logins, sandbox records, sessions and transcripts, grants, audit. |
| The seal key | Key Vault secret `seal-key` | The stored logins cannot be opened. The deploy makes it only when it is not there. |
| The session files | Container `sessions` of `<storage>` | The session state outside the sandboxes (`docs/session-state.md`). |
| The `sand` programs | Container `releases` of `<storage>` | Nothing: the deploy uploads them again. |
| The profile and the identities file | Outside the repository (the owner keeps them) | The next deploy removes the settings that are not in them. |
| The sandboxes and their disk images | The sandbox group | Not in a backup. A restore of the database does not change them. |
| The service images | GitHub Container Registry (`ghcr.io/<owner>`) | The images stay there; no step deletes old tags. |

The storage account has no blob versioning and no soft delete (`infra/control.bicep`): a deleted or replaced blob is
gone. Keep backups outside the path `sqlite/control/`.

Litestream keeps history for a short time only. `packages/handoff/src/azure.ts` writes the Litestream configuration
with a snapshot each hour and a retention of 24 hours: older files are compacted and deleted. Thus the live replica
can go back at most about 24 hours, and it is not a backup.

### Is a copy of the replica container enough for a rollback over several versions?

No, not alone.

- The database schema is additive (no schema version, `CREATE TABLE IF NOT EXISTS` and `ADD COLUMN` at each start,
  `src/control/store.ts` and `src/control/sessions/schema.ts`). Each upgrade note after 0.10.0 has `database: additive`
  (or `none`) and `rollback: yes`: an older version ignores the new tables and columns. Thus the usual rollback over
  several versions needs **no** restore: deploy the older tag with the profile of that version, against the live
  database, and do the `## Rollback` steps of each note between the two versions, newest first. Some notes say what an
  older version does not enforce (for example 0.23.0: the session limits and the sandbox policy).
- A restore of a copy is for a damaged or lost database. It loses each write after the copy: logins made after it,
  sandbox records (the sandboxes made after it stay in the sandbox group with no record: delete them by hand), sessions,
  grants and audit rows.
- A copy of the container is consistent only when no writer runs: Litestream compacts and deletes `ltx/` files while
  the service runs. A copy made while the service runs can miss files. Make the backup as a SQLite file instead (below).
- The copy needs the same `seal-key`. Without it, the restored logins cannot be opened.
- The copy needs the `sessions` container of the same time for the session state outside the sandboxes.
- The older image must still be in the registry (`ghcr.io/<owner>`), or build it from the older tag with
  `--build local`. A tag from before 0.23.2 (0.23.1 and older) was built in Azure with `az acr build`; that no longer runs.

### Make a backup

Before each upgrade, and on a schedule that the owner sets. The sign-in needs a data role on the storage account
("Storage Blob Data Reader" or more; the deployer has "Storage Blob Data Contributor") and "Key Vault Secrets User" to
read the seal key. The account has no keys: use `--auth-mode login`.

1. The database, as one SQLite file. Use Litestream 0.5.18 (the version of `images/control/Dockerfile`). Litestream
   signs in with the Azure CLI sign-in (the default credential of Azure). The restore makes a consistent file at the
   newest position of the replica, also while the service runs:

   ```
   litestream restore -o control-<date>-<version>.db abs://<storage>@sqlite/control
   sqlite3 control-<date>-<version>.db "PRAGMA integrity_check;"   # prints ok
   ```

2. The session files:

   ```
   az storage blob download-batch --auth-mode login --account-name <storage> -s sessions -d sessions-<date>
   ```

3. The seal key: a person with access keeps a protected copy, or relies on the Key Vault (soft delete, 7 days;
   `az keyvault secret backup` gives a file that only a vault of the same subscription and geography can restore).
   Never print the value.

4. The profile and the identities file of the version that runs.

Keep the files where only the operators can read them: the database holds sealed logins and the audit record.

### Restore the database from a backup

WARNING: Get the approval of the owner. A restore replaces the data of each engineer.

1. Stop the service, so that no writer runs:

   ```
   az containerapp revision list -n <prefix>-control -g <resource group> --query "[?properties.active].name" -o tsv
   az containerapp revision deactivate -n <prefix>-control -g <resource group> --revision <revision>
   ```

2. Keep the current replica, then delete its `ltx/` files (keep `leader.lock`: it holds the epoch of the lease):

   ```
   az storage blob download-batch --auth-mode login --account-name <storage> -s sqlite --pattern 'control/*' -d replica-before-restore-<date>
   az storage blob delete-batch --auth-mode login --account-name <storage> -s sqlite --pattern 'control/ltx/*'
   ```

3. Write the backup file into the replica. Litestream sends the whole file at its first sync; stop it (Ctrl+C, it
   syncs again at the stop) when the log shows the first sync:

   ```
   litestream replicate control-<date>-<version>.db abs://<storage>@sqlite/control
   ```

4. If the backup is of another version, check out the tag of that version and deploy it with the profile of that
   version. Else start the revision again:

   ```
   az containerapp revision activate -n <prefix>-control -g <resource group> --revision <revision>
   ```

   The new writer restores the file from the replica at its start (`litestream restore -if-replica-exists
   -integrity-check quick`, `packages/handoff/src/azure.ts`).

5. If the session files must go back too: `az storage blob upload-batch --auth-mode login --account-name <storage> -d sessions -s sessions-<date> --overwrite`.

6. Do the checks of the procedure (step 9), and `sand list` for an engineer. List the sandboxes of the sandbox group
   and delete the sandboxes that have no record.

## Rollback

Deploy the version before from a clean checkout of its tag, with the profile of that version. A rollback over several
versions needs no restore of the store when each note has `rollback: yes` (see
[Backup and restore of the store](#is-a-copy-of-the-replica-container-enough-for-a-rollback-over-several-versions)).

- The compatibility window (`docs/release.md`) says that the version before can read the data of a new version, unless a note has `rollback: no`.
- A rollback does not change the base image. A sandbox on a newer recipe can stay. The note tells if the older control plane cannot use it.
- The engineers run `sand update` again. Their CLI then gets the version of the control plane.

## For the author of a change

- Add the change to `## Unreleased` in `CHANGELOG.md`, in the same commit as the code.
- If an operator must do something for the change, add it to `docs/upgrades/unreleased.md`, and update its header.
- At a release, rename `docs/upgrades/unreleased.md` to `docs/upgrades/<version>.md`, change `version` in its header, and make a new `unreleased.md` with `from: <version>`.
