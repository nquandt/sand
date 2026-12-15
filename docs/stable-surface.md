# The stable surface

This document lists the parts of `sand` that an engineer or a script can rely on.
The team can change all other parts with no notice.

## The rules

- A stable part does not change its meaning in a minor version or a patch version.
- A stable part that the team removes stays for a minimum of one minor version with a warning.
- A part with the mark "preview" can change or go away in any version.
- A part that this document does not list is internal.

## Versions

| Number | Where it is | When it changes |
| --- | --- | --- |
| `sand` version (for example `0.37.0`) | `package.json`; `sand version`; the header `x-sand-version` of the control plane | Each release. The CLI and the control plane come from one commit. |
| API number (`1`) | The path prefix `/v1`; `GET /v1/version` | A change that breaks a client gets a new prefix (`/v2`). |
| Base image recipe (for example `40`) | The file `/etc/sand-image` in the image; the column `IMAGE` of `sand list` | A change of the image that the CLI or the control plane relies on. |
| `config.json` format (`1`) | The key `schema` in the file | A change that an older `sand` cannot read. |
| Catalog format (`1`) | `PRAGMA user_version` of `catalog.db` | A change that an older `sand` cannot read or write correctly. |

The CLI and the control plane must have the same `major.minor` version; the patch number can be different.
The control plane refuses a CLI of a different version with the status 426 and the instruction `Run "sand update"`, and the CLI refuses a control plane of a different version with the same instruction.
`sand update` installs the version of the control plane, also an older one.
The control plane also has a setting for the oldest CLI that it accepts (`SAND_MIN_CLIENT`).
A CLI that reads a newer `config.json` or catalog stops with the same instruction.

While the version is `0.x`, a minor version can remove a stable part after one minor version with a warning.
From `1.0.0`, a removal needs a new major version.

## Stable: commands

`sand new`, `sand agent`, `sand attach`, `sand detach`, `sand exec`, `sand list`, `sand show`,
`sand stop`, `sand start`, `sand delete`, `sand pull`, `sand signin`, `sand signout`, `sand login`,
`sand config`, `sand usage`, `sand services [list]`, `sand services grant`, `sand services revoke`, `sand version`, `sand update` (with `--check` and `--rollback`), `sand install` (with `--control` and `--path`), `sand config control`.

The options that `sand --help` shows for these commands are stable.
The exit code is `0` for success, `1` for a failure, and `2` for incorrect use.
Errors go to the standard error output in the form `sand: <code>: <message>`.

## Stable: JSON output

With `--json`, the commands write JSON to the standard output.
New fields can appear in any version. A script must ignore the fields that it does not know.

These fields of a sandbox record are stable: `id`, `name`, `state`, `spec.backend`, `spec.image`,
`spec.harness`, `imageVersion`, `gateway`, `createdAt`, `updatedAt`.
The values of `state` are: `creating`, `running`, `suspended`, `stopped`, `moving`, `failed`.
A later version can add a state.

## Stable: files and environment

- `~/.sand/config.json` and its keys: `schema`, `omp.defaultModels`, `control`, `entra`, `azure`, `profile`, `profiles` (see `docs/mcp.md`). Sand ignores keys that it does not know.
- The environment variables that `sand --help` shows.
- All other files in `~/.sand` are internal. Do not read or change them.

## Stable: in a sandbox

- `/workspace/<folder name>`: the repositories.
- `/state`: the data that stays when the sandbox stops or moves. The home folder is `/state/home`.
- The user `sand` with `sudo`.
- `/etc/sand-image`: the recipe number of the image.

The programs `sand-session`, `sand-link`, `sand-harness-*`, and the files in `/state/sand` are internal.

## Stable: the control plane

- `GET /healthz`, `GET /ready`, `GET /v1/version` (no sign-in).
- The error body: `{ "error": { "code": "...", "message": "..." } }`.
- The request header `x-sand-client: sand/<version>` and the response header `x-sand-version`.
- `GET /v1/release` and `GET /v1/release/<target>` (Entra sign-in), and the format of the release manifest (`schema` 1).
- `GET /v1/setup` (no sign-in): `{ control: { clientId, tenantId, scope }, entra: { clientId, tenantId } }`. The field `scope` is an addition: an older CLI ignores it and uses `sand.use`.
- `POST /v1/release/<target>/ticket` and `GET /v1/release/<target>?ticket=<ticket>`: the download of the first installation.

## Stable: the installation

- The folder layout in `SAND_HOME`: `bin/sand`, `versions/<version>/sand`, and `current.json`.
- The pointer file `current.json` (`schema` 1): `current` and `previous`.
- The variable `SAND_LOADED`: the loader sets it for the program that it starts.

An old loader must start a new program. See `docs/release.md`.

The other `/v1` paths are for the `sand` CLI and the web page only.
They are not a public API until an OpenAPI document exists for them.

## Fixed rules and settings

A fixed rule is in the code. No setting, profile key, or flag changes it. A setting is a value that an operator or an engineer can change.

### Fixed rules

| Rule | Where the code applies it |
| --- | --- |
| An agent gets no GitHub token. The Git proxy of the control plane adds the token outside the sandbox. | `src/control/git.ts` |
| A push to the default branch or a protected branch fails. The agent pushes another branch and opens a pull request. | `src/control/git.ts` |
| Sand has no GitHub API path. The agent does GitHub API work with the tools of the MCP gateway, and the gateway applies its rules. The hint and the skills in the sandbox say so. | `src/client/handoff.ts` |
| The control plane does not start with no `SAND_ALLOWED_USERS`, or with an empty list, `*`, or a value that is not a UUID. | `src/control/service.ts`, `scripts/deployment-config.ts` |
| The credentials mode and the identity of a sandbox do not change. Make a new sandbox, or move it. | `src/control/service.ts` |
| A sandbox has one tracked agent session. The chat and the TUI are two views of it. | `src/control/sessions/api.ts` |
| A Docker egress mode other than `open` needs the credentials outside, and an image with the egress support (recipe 11). | `src/backends/docker.ts` |
| A move to an image of an older recipe fails, and the source stays in control. | `src/engine/engine.ts` |
| A deploy profile has no credentials. A profile with an unknown key fails. | `scripts/deployment-config.ts` |

### Settings of the operator

The operator sets these in the deploy profile. The deploy script gives them to the control plane as environment variables. `docs/control-plane.md` and `docs/deploy-new-tenant.md` tell the details.

| Area | Profile key or variable | Default |
| --- | --- | --- |
| Who can use the control plane | `allowedUsers` (`SAND_ALLOWED_USERS`), `adminUsers` (`SAND_ADMIN_USERS`) | Necessary. No administrators. |
| The oldest CLI that the control plane accepts | `SAND_MIN_CLIENT` | All versions. |
| Service callers | `services` (`SAND_SERVICES`), `personClients`, `webOrigins`, `SAND_SERVICE_IMAGES`, `SAND_SERVICE_GRANT_DAYS` | No services. 90 days. |
| Cloud sandboxes | `sandboxGroup`, `sandboxResourceGroup`, `sandboxRegion`, `sandboxImage` | No cloud sandboxes. `sand-base`. |
| Agent identities and Git | `identities` (`SAND_IDENTITIES`), `githubAppId`, `githubAppKey`, `githubClientId` | No identities. No GitHub App. |
| The store | `store` (`sqlite` only; `postgres` fails since the PostgreSQL store was removed), `syncInterval`, `minReplicas` | SQLite with Litestream, scale to zero. |
| Package feeds | `feeds` (`SAND_FEEDS`), `feedsIdentity` | No feeds. |
| Docker on Azure | `dockerRelay`, `relayAddressSpace`, `buildkitMirror`, `SAND_DOCKER_HOSTS` | The exec tunnel, no mirror, Docker hosts on. |
| The base image and the disk image | `baseImage`, `baseImageIfNeeded`, `stageImage`, `diskIdentity` (obsolete, no effect) | Off: the deploy makes no image. With `baseImage`, the platform builds the disk image from the source; the sandbox group needs no identity. With `baseImageIfNeeded`, the same only when the newest disk image has an older recipe or there is none. With `stageImage`, only a disk image under that test name, and no other step (the service and its settings do not change). |

### Settings of the engineer

| Setting | Where | Default |
| --- | --- | --- |
| The credentials of a Docker sandbox | No setting: the mode follows the control plane address. The option `sand new --credentials outside\|inside` was removed in 0.12.0 and gives an error. | `outside` with a control plane at an `https://` address; `inside` with no control plane or an `http://` one (`defaultLocalCredentials` in `src/cli/usage.ts`). A move from the cloud gives `outside`. |
| The approval mode of a session | The session setting `Auto` or `Ask` | `auto` |
| The image and harness of a sandbox | `sand new --image`, `--harness` | `sand-base:latest` for Docker, `sand-base` for the cloud. |
| The models of the harness | `omp.defaultModels` in `~/.sand/config.json` | The defaults of the harness. |
| The control plane of the CLI | `sand config control`, `sand install --control` | No control plane. |

### Open decisions


## Preview

- `sand move` and the rollback copy.
- `sand send`, `sand wait`, `sand result`, `sand new --prompt`, and the folder `/state/home/.sand/turns` (see `docs/turns.md`).
- `sand suspend`.
- The option `--link` and the program `sand-link` on the computer of the engineer.
- `sand cp`, `sand code`, `sand ssh-proxy`, and the option `--start` of `sand cp`, `sand code` and `sand pull`.
- The stream protocol `sand/stream/1` of `sand-link` (see `docs/web.md`).
- The folder `~/.sand/ssh` (`config`, `known_hosts`, `id_ed25519`) and the SSH host names `sand-<name>`. The `Include` of `~/.sand/ssh/config` is for the engineer to add.
- The SSH service in the sandbox (`127.0.0.1:2222`, `~/.sand/ssh` in the home folder of the sandbox).
- The web page of the control plane.
- The `claude` harness. It is disabled: a new sandbox or a new agent cannot select it. A sandbox that has it keeps it.
- Agent identities: `sand identities`, `GET /v1/identities`, `GET /identity/token`,
  the variable `SAND_IDENTITIES`, and the file `~/.sand/azure.env` in the sandbox (see `docs/agent-identity.md`).
- Credentials outside the sandbox: the placeholder `outside`, the field `credentialsOutside` of a sandbox record,
  the path `/azure/forward`, the placeholder token of `GET /identity/token`, the egress policy of a cloud sandbox,
  the option `sand agent --new-token`, and the field `fresh` of a token request (see `docs/agent-identity.md`).
- A Docker sandbox with the credentials outside: the mode follows the control plane address (the option `sand new --credentials` was removed in 0.12.0), the field `credentials`
  of a sandbox record request, the field `credentialsProxy` of a sandbox record, the fields `proxy` and `held` of a token request
  and the answer `rules: "local"`, the headers `X-Sand-Original-Host` and `X-Sand-Original-Target`, the proxy container, its network name `sand-proxy` with the control path,
  and the file `/usr/local/share/ca-certificates/sand-proxy.crt` (see `docs/agent-identity.md`).
- Installation tokens of the GitHub App: the field `git` of an identity in `SAND_IDENTITIES`, the variables `SAND_GITHUB_APP_ID`,
  `SAND_GITHUB_APP_KEY` and `SAND_GITHUB_API`, and the fields `credential`, `identity` and `app` of the audit record `git.push` (see `docs/git.md`).
- More than one GitHub App for a host: the table `gitApps` in `SAND_IDENTITIES`, and the field `app` of a Git policy (see "More than one App" in `docs/git.md`).
- The session API: `/v1/sessions` and its paths, `GET /v1/stream`, `GET /v1/search`, `POST /v1/sessions/import`, the bridge path `/bridge/v1`,
  the session tables of the control plane, and `sand sessions` (list, show, search) (see `docs/ui-architecture.md`).
- `sand chat` and the service-caller/grant API (`GET /v1/services`, `PUT`/`DELETE /v1/services/<appId>/grant`) are preview surfaces.
- The activity timeline of a sandbox: `GET /v1/sandboxes/<id>/activity`, its row types, and the table `sandbox_activity` (see "Activity of a sandbox" in `docs/web.md`).
- `GET /v1/repositories/check` is an internal integration route for services; it is not a public API.
- Docker in a sandbox: the broker and its refusals (`sand:` messages), the builder `sand` and its container
  `sand-builder`, the local registry of the sandbox, the build secret `sand-ca`, and the Docker host of a cloud
  sandbox (see `docs/docker-design.md`).
- Package feeds: `SAND_FEEDS` and its entries, `sand feeds`, `GET /v1/sandboxes/<id>/feeds`, the route
  `/feeds/forward`, and the deprecated selection (`--feed`, `--no-default-feeds`, the profile key `feeds`) (see
  `docs/package-feeds.md`).
- The local agent: `sand host`, the protocol `sand/host/1`, `/v1/computers` and its paths, the computer token
  (`cpt_`), the label `sand.computer`, and the field `computer` of a new sandbox of a session (see `docs/host-agent.md`).
- The `fake` backend (for tests only).

## Internal

- The format of the move archive, the session keeper protocol, and the gateway paths.
- The names and labels of the containers and the Azure resources.
- The database of the control plane.
