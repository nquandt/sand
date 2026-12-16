# sand

`sand` is a sandbox primitive. It gives isolated compute for agent work and
for plain dev environments. A sandbox can be on the local computer (Docker)
or in the cloud (Azure Container Apps Sandboxes), and it keeps one stable ID.

The requirements are in [docs/requirements.md](docs/requirements.md).

## Current status

| Area | Status |
| --- | --- |
| Sand primitives | Local Docker and Azure sandboxes, sessions, control-plane identity and inference, Git access, CLI and web clients. |
| In a sandbox | `docker`, `docker compose` and BuildKit builds ([Docker design](docs/docker-design.md)); package feeds with no credential in the sandbox ([package feeds](docs/package-feeds.md)). |
| Sand web | Shared session UI, sandbox management, Settings → Services, app update bar and PWA manifest. |
| Services | Other systems plug in through the public HTTP API and the `SAND_SERVICES` config (see [service callers](docs/service-callers.md)). |

The Sand web app uses the responsive skeleton in `@sand/ui-session`.

## Compatibility

`GET /v1/version` (no sign-in) gives the deployed version, the API version of Sand and what this version needs from
the other products: `{ "version": "0.44.0", "api": 1, "minClient": "...", "image": 47, "requires": { "switchboard": { "version": ">=0.7.0", "api": 1 } } }`.

What Sand needs from the other products:

| Product | Lowest version | API version | What Sand uses |
| --- | --- | --- | --- |
| Switchboard | 0.7.0 | 1 | The MCP gateway (the `gateway` object of the profile): the relay to `/mcp` with Sand's token (app role `Switchboard.Relay`), the `x-sand-*` identity headers and `x-switchboard-upstream-token`. Only when the profile has a gateway. Sand does not deploy Switchboard (0.19.0 and later): deploy it from its own repository. |
| Agent Plane | none | - | Sand calls no Agent Plane API. |
| Orchestra | none | - | Sand calls no Orchestra API of its own. A `SAND_SERVICES` entry with a relay (Orchestra's `/sand-relay/mcp`) is the service's own MCP server, configured in the profile. |

The APIs that Sand offers (API version 1, the path prefix `/v1`):

| Consumer | API | Lowest consumer version | Sand version |
| --- | --- | --- | --- |
| Agent Plane | The agent host API: app role `Sand.AgentHost`, `x-sand-owner` and `x-sand-actor` ([docs/agent-host.md](docs/agent-host.md), [docs/service-callers.md](docs/service-callers.md)). `mcp` and `instructions` of `POST /v1/sessions` (the persona's MCP servers and instructions): 0.19.1 or later; an older Sand ignores them | 0.1.x | 0.18.0 or later |
| Orchestra | The session API (sessions, items, prompts, events, repositories) with a person's token or the mode `app` (app role `Sand.Service`), and the service relay ([docs/service-callers.md](docs/service-callers.md)) | 5.0.x | 0.18.0 or later |

A change that breaks one of these APIs follows the platform `docs/releases.md` (ADR 0008): the release notes name the
break and the consumers that it affects, each consumer has an open pull request, and the API version goes up.

## Release and deploy

Sand deploys alone (platform ADR 0008): everything it runs on is in the resource group `rg-sand`. Its images are in
GitHub Container Registry (`ghcr.io/<owner>`). A tag `v<version>` (the version in `package.json` and `CHANGELOG.md`) runs `release.yml`: the tests, the
GitHub Release, and the deploy to the POC (`deploy-poc.yml`), which builds the image `sand-control:<version>` and pushes it
to GitHub Container Registry. A manual
run of deploy-poc on a tag deploys that version again. See [docs/release.md](docs/release.md) and
[docs/deploy-github-actions.md](docs/deploy-github-actions.md).

## Structure

```text
src/contract/       Sand API types and the Backend interface
src/engine/         Local sandbox engine and catalog (bun:sqlite)
src/backends/       Docker, Azure, control-plane and fake backends
src/cli/            The `sand` command
src/control/        The control-plane service, sessions and APIs
packages/client-core/  Shared API client, sign-in, stream and session state
packages/ui-session/   Shared React session UI and web-app skeleton
packages/contract/     `@sand/contract`, re-exports `src/contract`
apps/sand-web/      Sand web app
test/               Engine, CLI, web, service and backend tests
```

See [docs/monorepo.md](docs/monorepo.md) for workspace and image details.

The local CLI uses `src/engine`; the control-plane service is implemented under `src/control` and has its own service path. It is not a future wrapper around the local engine.

Rule: a backend is correct only if `test/conformance.ts` passes on it.

The `docker`, `azure`, `control` (cloud sandboxes through the control plane) and `fake` backends exist. The `fake`
backend has no real compute.

Limits of the Docker backend at this time: the egress modes `deny` and `allow-list`
need a control plane at an `https://` address (the default is `open`), no disk limit,
x86-64 image only. The interactive commands are not in the automatic tests.

## Install

A platform engineer who deploys `sand` in a new tenant reads [docs/deploy-new-tenant.md](docs/deploy-new-tenant.md).

An engineer who uses `sand` reads the [user guide](docs/guide.md). The page of the control plane gives the install command.

A built program (see `docs/release.md`):

```powershell
.\sand-windows-x64.exe install --control https://<address> --path
```

`--control` writes the settings of the control plane to `config.json`. `--path` puts the folder `bin` of `SAND_HOME` on the PATH.
`sand update` gets the version of the control plane.

From this repository:

```powershell
bun install
bun link
sand image build
```

`bun link` puts the `sand` command on the PATH. `sand image build` makes the
base image `sand-base:latest`. Docker with Linux containers is necessary.

## Use

Agent session in a container:

```powershell
cd my-project
sand new fix1 --from . --harness omp
sand agent fix1
```

`--from` copies the checkout into `/workspace/<folder name>`, with the work
that is not committed. Use `--from` again for each more repository; `sand pull`
then gives one Git ref for each repository. The copy includes the work that is not
committed. Ignored files are not copied. The harness is `omp`.
With no control plane, log in to the model provider in the session the first
time. The login data stays in the `/state` volume of that sandbox. Press Ctrl-\ to detach. The
agent continues. Run `sand agent fix1` again to connect.

With a control plane and omp, `sand agent` is the same as `sand chat` (preview): a
terminal client of the chat session that the control plane tracks. The web chat shows
the same session. Type `/help` in the client. `/quit` disconnects; the agent continues.

If the key does not work in your terminal, run `sand detach fix1` in a second
terminal. The program `sand-session` in the image keeps the agent alive. It
sends all other keys to the agent with no change. A sandbox uses the image
from the time of `sand new`, thus an old sandbox does not get a new
`sand-session`.

One login for all sandboxes:

```powershell
sand login github-copilot
```

This needs the control plane (see [docs/control-plane.md](docs/control-plane.md)).
Run `sand config control https://<address>`, or put the values in `config.json`:

```json
{
  "control": { "url": "https://<address>", "clientId": "<id>", "tenantId": "<id>" },
  "entra": { "clientId": "<id of the CLI application>", "tenantId": "<id>" }
}
```

Sign in to Entra one time for each computer:

```powershell
sand signin
```

The browser opens for the sign-in. `sand signin --device` shows a code that
you type in a browser on any device. `sand` keeps the sign-in in the
credential store of the operating system and gets its Entra tokens from it.
Entra extends the sign-in at each use, thus you do not sign in again while you
use `sand`. `sand signout` removes the sign-in. The Azure CLI is not necessary.
If `config.json` has no `entra` section, `sand` gets the tokens from the Azure
CLI (`az login`).

`sand login <provider>` does the login of the provider on this computer and
gives the result to the control plane. The control plane keeps the login and
refreshes it. No sandbox gets the login. `sand login` with no provider shows
the status of each login. `sand logout <provider>` removes a login.

Git with no token in the sandbox (see [docs/git.md](docs/git.md)):

```powershell
sand login github
```

The control plane does the login with a GitHub App and keeps the token. Git in
a sandbox sends `https://github.com/...` to the Git proxy of the control plane
with the sandbox token, thus `git clone` and `git push` work and the sandbox
holds no Git token. This needs a control plane with a GitHub App client ID.

`sand new` and `sand agent` give each sandbox a sandbox token and the address
of the model gateway. OMP in the sandbox sends its model
requests to the gateway. `sand delete` revokes the token. This is the same for
local sandboxes and for Azure sandboxes.

A session that runs already does not get a new login. Stop that session
(`/exit`) and run `sand agent` again.

With no `control` values, a local sandbox works as before: log in in the
session.

`sand agent` also writes the OMP settings file in a new sandbox, thus OMP does
not show its setup steps.

Default models for OMP:

```powershell
sand config models github-copilot/gpt-6-luna anthropic/claude-opus-5-5
```

The command writes the list to `config.json` in the sand home folder
(`~/.sand`). Give one entry for each provider, in the sequence of priority.
When `sand agent` starts a session, it uses the first entry whose provider has
a login in the control plane. `sand agent fix1 --model <provider/model>` sets the model for
one start. The file holds no secrets.

Get the work back:

```powershell
sand pull fix1
git diff HEAD refs/sand/fix1/main
git merge refs/sand/fix1/main
```

`sand pull` writes the ref `refs/sand/<name>/<branch>`. It does not change the
local worktree, the index or the branches. If the sandbox has work that is not
committed, the last commit of the ref holds it. The sandbox must run: add
`--start` to start a stopped sandbox.

Files and VS Code (the image recipe 5 and `sand-link` on this computer):

```powershell
sand cp .\data fix1:data          # to /workspace/data
sand cp fix1:/tmp/out.bin .\       # from the sandbox
sand code fix1                     # VS Code Remote-SSH, through sand-link
```

`sand code` writes `~/.sand/ssh/config`. Add `Include "<that file>"` to
`~/.ssh/config` one time, or set `remote.SSH.configFile`. See [docs/guide.md](docs/guide.md).

Dev environment and life cycle:

```powershell
sand new dev1 --from .
sand attach dev1
sand exec dev1 -- git status --short
sand list
sand stop dev1
sand start dev1
sand delete dev1
```

Sandbox in Azure:

```powershell
sand new az1 --backend azure --from . --harness omp
sand agent az1
sand pull az1
sand stop az1
sand start az1
sand delete az1
```

With a control plane in `config.json` (`control.url`), the control plane makes
the cloud sandboxes with its own identity, and `sand` is a client of the
control plane. Then you need no `azure` section and no role in Azure. The web
app of the control plane can make, start, stop, and delete the same sandboxes.
See [docs/web.md](docs/web.md). The text below is for use with no control plane.

The azure backend calls the REST API of Azure Container Apps Sandboxes
directly. It does not use the `aca` program. It needs an Entra token for the
audience `https://management.azuredevcompute.io`. `sand` gets the token from
the variable `SAND_AZURE_TOKEN` or, if the variable is not set, from the
sign-in (`sand signin`, see above). Put the location in `config.json` in the sand home folder:

```json
{
  "azure": {
    "subscription": "<subscription ID>",
    "resourceGroup": "<resource group>",
    "group": "<sandbox group>",
    "region": "<region>"
  }
}
```

The variables `SAND_AZURE_SUBSCRIPTION`, `SAND_AZURE_RESOURCE_GROUP`,
`SAND_AZURE_GROUP` and `SAND_AZURE_REGION` have priority.

The image is the name or the ID of a private disk image of the sandbox group,
or the name of a public disk image (for example `ubuntu`). The default is
`sand-base`. Make that disk image one time for each sandbox group. This is a
deployment task, thus it uses the `aca` program (Azure Container Apps CLI).
The platform builds the disk image from the source of this repository (no
registry, no pull), or makes it from the public base image
`ghcr.io/<owner>/sand-base` by digest (`--base-image-ref`; the deploy-poc
workflow builds that image). Either way the sandbox group needs no managed
identity.

`bun scripts/deploy-control.ts --base-image` does this and adds the labels
`sand.recipe` and `sand.version` to the disk image (see
`docs/deploy-new-tenant.md`, section 4). `--base-image-if-needed` does it only
when the newest disk image has an older recipe; the deploy-poc workflow uses it.

Limits at this time: `/workspace` and `/state` are on the root disk, and
a delete removes them; there is no `suspend`; the egress is `open` or `deny`
(no `allow-list`). Azure stops a sandbox after 15 minutes with no activity.
`sand start` resumes it.

### Move a sandbox

```powershell
sand move fix1 --to azure
sand agent fix1
```

`sand move` moves the chat session of the sandbox to a new placement on the
other backend. The new sandbox restores the session from its last checkpoint:
the repositories, the kept files, and the omp session. The sandbox keeps its
name and its ID. Use `--image <image>` if the default image of the destination
is not correct. The move needs a control plane, a chat session with a
checkpoint, and an image of base image recipe 15 or newer.

The move is a transaction:

1. The control plane holds new prompts in the queue and waits for the turn to
   end. `--interrupt` interrupts the turn.
2. The control plane takes the final checkpoint and stops the agent.
3. `sand` makes an empty placement on the other backend and stops the source.
4. The new sandbox restores the checkpoint. The prompts in the queue then run
   in the new sandbox.

Files that the checkpoint does not keep (for example build output) do not move.
If a step fails, `sand` removes the new placement, and the session continues
in its source sandbox with no change. After a good move, the source is stopped
and stays as the rollback copy for 7 days. `sand list` shows it in the
`ROLLBACK` column.

```powershell
sand move fix1 --rollback
sand move fix1 --discard
sand move fix1 --abort
```

- `--rollback` starts the rollback copy and gives it control. The placement
  that had control becomes the rollback copy, thus no data is lost. The work
  from after the move is not in the placement that runs after a rollback. Its
  events stay in the control plane.
- `--discard` removes the rollback copy and its data.
- `--abort` repairs a sandbox that stays in the `moving` state, for example
  after the computer stopped during a move.

`sand reconcile` removes a rollback copy after its 7 days. `sand delete` and
the next `sand move` also remove it.

After a move, run `sand agent` again. The harness continues its last session,
because the session files are in `/state`.

Before a move, `sand` gives a warning for each MCP server in the settings of
OMP that uses an address of the local computer (`localhost`,
`127.0.0.1`, `host.docker.internal`). Such a server does not exist for the
sandbox on a different backend.

Limits at this time: the archive goes through the memory of this computer,
thus a very large workspace needs that much memory (tested with 150 MB); data
out of `/workspace` and `/state` does not move; the two backends must have the
tools of the same image (`tar`, `sha256sum`).

Windows PowerShell 5.1 breaks arguments that contain double quotes. Do not
put double quotes in a `sand exec` command there. Use `sand attach` instead.

## Develop

```powershell
bun test
bun run typecheck
```

The Docker tests run only if a Docker daemon with Linux containers is
available. Set `SAND_TEST_DOCKER=0` to skip them. The workspace test also
needs the base image.

The Azure tests make real sandboxes. They run only if `SAND_TEST_AZURE=1`
and the four `SAND_AZURE_*` variables are set.

The catalog is in `~/.sand`. Set `SAND_HOME` to use a different folder.
