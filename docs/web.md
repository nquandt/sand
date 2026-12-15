# The connection program and the web app

This document tells you how a client opens a terminal in a sandbox.
There are two clients: the `sand` CLI and the web app.
The control plane is the central record of the sandboxes.

## The paths

```
sand CLI  -- iroh -------------------------------------------> sandbox (sand-link serve)
browser   -- WebSocket --> control plane -- iroh ------------> sandbox (sand-link serve)
```

- Each sandbox has an iroh endpoint. The `sand-link` program in the sandbox owns it.
- The `sand` CLI connects directly to the sandbox. It does not use the control plane for the terminal data.
- The browser does not run iroh. The control plane makes the iroh connection for the browser.
- The CLI works with no control plane. Then there are no records and no web app.

For a Docker sandbox, the default path of `sand attach` and `sand agent` stays the Docker path.
The option `--link` selects the iroh path.
For a cloud sandbox of the service, the terminal always uses the iroh path.

## The cloud sandboxes of the service

The service makes the cloud sandboxes with its own identity (a managed identity in Azure).
The `sand` CLI and the web app are two clients of the same requests.

- An engineer needs no role on the cloud resources. The sign-in to the service is sufficient.
- A sandbox that the page makes is in `sand list` on each computer of the engineer.
- A sandbox that `sand new --backend azure` makes is in the page.
- The service keeps the reference of the cloud provider. A client gives only the ID of the sandbox.
- The service finds the sandbox from the ID of the engineer and the ID of the sandbox. Thus an engineer cannot touch the sandbox of a different engineer.

With `control.url` in its configuration, the `sand` CLI uses the service for the backend `azure`.
With no control plane, the CLI uses the Azure API directly, with the sign-in of the engineer.

| Request | Function |
|---|---|
| `POST /v1/sandboxes` | Make a cloud sandbox. Body: `{name, harness?, image?, prepare?}`. |
| `GET /v1/sandboxes/<id>` | The record, with the state that the cloud provider reports |
| `POST /v1/sandboxes/<id>/exec` | Run a command. Input and output are base64 text in JSON. |
| `PUT` and `GET /v1/sandboxes/<id>/file?path=<path>` | Write or read one file |
| `POST /v1/sandboxes/<id>/release` | Before a move: hold the queue of the chat session, wait for the turn, take the final checkpoint, and stop the agent. `{"abort": true}` releases the queue. |
| `POST /v1/sandboxes/<id>/stop` | Stop the sandbox |
| `POST /v1/sandboxes/<id>/start` | Start the sandbox. Body `{"prepare":true}`: also prepare it. |
| `DELETE /v1/sandboxes/<id>/placement` | Remove only the cloud sandbox. The record and the tokens stay. |
| `DELETE /v1/sandboxes/<id>` | Remove the cloud sandbox, revoke its tokens, and remove the record |
| `GET /v1/sandboxes/<id>/activity?after=<seq>&limit=<n>` | The activity timeline of the sandbox (preview): the rows with a sequence number above `after`, the oldest first, at most `limit` (500 at most). Answer: `{events, next}`; `next` is the `after` of the next request. |

Only an engineer can use these requests. A sandbox token cannot.

"Prepare" does the steps that the CLI does for a sandbox: the sandbox token, the setup of the agent,
the start of `sand-link`, and the allow file with the endpoint ID of the service.
The CLI prepares its sandboxes itself. The page asks the service to prepare.

`POST /v1/sandboxes/<id>/terminal` starts and prepares a cloud sandbox that does not run.

### Activity of a sandbox

The control plane writes the activity of its cloud sandboxes (slice 1 of `docs/research/notes-sandbox-activity-timeline.md`).
The chat view shows it in the pane "Activity", and the Sandboxes page under the button "Activity". Both ask for new rows every 5 s (2 s while a start runs), only while the page is in use (see "A page out of use").

A row is `{seq, at, type, data}`. The types:

- `sandbox.lifecycle`: `data` is `{action, actor, automatic?, message?}`. The actions: `create`, `start`, `stop`, `retire`
  (`automatic: true` after the hours with no activity), `recreate` (new compute), and `remove` (the compute only).
- `startup.step`: one step of a start, with `{runId, run, step, source: "control", state, ms?, message?, lines?}`.
  `run` is `create`, `start`, or `recreate`; the rows of one start have one `runId`. `state` is `started`, then `done` or `failed`.
  The steps: `compute`, `start`, `connect`, `network` (the wait until the sandbox resolves and reaches the control plane, at most 60 s), `azure-login`, `clone`, `mcp`, `instructions` (only with the `instructions` of a session with a new sandbox), `agent-setup`, `link`, and `bridge`.
  A step that fails with an error (the compute, the start, the token, a clone) ends the start, as before; the steps that only report a problem
  (Azure sign-in, agent setup, connection program, chat bridge) have the state `failed`, and the next steps run.

The lines of a step are the output of the step, redacted (tokens, `Authorization` values, passwords in URLs), at most 200 lines and 16 KiB:
a longer output keeps its tail. A sandbox keeps its last 2000 rows. `DELETE /v1/sandboxes/<id>` removes them with the record.
The control plane does not record `sand exec`, and a sandbox on a computer (Docker) has no rows yet.

## The connection program (`sand-link`)

The source is the Rust crate `link/`. The images have the program at `/usr/local/bin/sand-link`.

| Command | Function |
|---|---|
| `sand-link id --key <file>` | Print the endpoint ID of the key. Make the key if it is not there. |
| `sand-link serve --key <file> --allow <file> [--ssh-port <port>]` | Accept terminals and stream operations from the endpoints in the allow file. |
| `sand-link connect --key <file> <endpoint>` | Connect standard input and output to one terminal stream. |
| `sand-link bridge --key <file>` | Open a local TCP port. Each TCP connection becomes one terminal stream. |
| `sand-link ssh --key <file> <endpoint>` | Connect standard input and output to the SSH service of the sandbox (the ProxyCommand of `sand code`). |
| `sand-link get --key <file> <endpoint> <path in sandbox> <local path>` | Copy a file or a folder from the sandbox. |
| `sand-link put --key <file> <endpoint> <local path> <path in sandbox>` | Copy a file or a folder to the sandbox. |

There are two ALPNs. One connection has one ALPN.

- `sand/terminal/1`: one terminal for each bi-directional stream (see "The frames"). This protocol does not change in 0.7.0.
- `sand/stream/1`: one operation for each bi-directional stream (see "The stream protocol").

The program uses the public n0 relays now.

In the sandbox, the script `sand-link-start` starts the SSH service and `serve` if they do not run, and prints the endpoint ID.
The files are in `~/.sand`: `link-key`, `link-allow`, `link.log`, and the folder `ssh`.
`link.log` has one line for each stream operation (`sand-link: get: ended`). It has no file data.

### The frames

One frame is 1 byte of type, 4 bytes of length (big-endian), then the data. The maximum data size is 1 MiB.

| Direction | Type | Data |
|---|---|---|
| To the sandbox | `s` | JSON: `{argv, cwd?, env?, cols?, rows?}`. This is the first frame. |
| To the sandbox | `d` | Terminal input |
| To the sandbox | `w` | New size: columns (u16), rows (u16) |
| From the sandbox | `d` | Terminal output |
| From the sandbox | `x` | Exit code (u32). This is the last frame. |
| From the sandbox | `e` | Error text. This is the last frame. |

### The stream protocol

The ALPN is `sand/stream/1`. Each bi-directional stream is one operation. The source is `link/src/stream.rs`.

1. The client sends the request: 4 bytes of length (big-endian), then JSON. The maximum is 64 KiB.
2. The sandbox sends the reply in the same format: `{"ok":true,...}` or `{"ok":false,"error":"..."}`. After an error reply, the stream ends.
3. Then the payload: bytes with no encoding and no frames.

| Request | Payload |
|---|---|
| `{"op":"ssh"}` | The bytes go to and from the SSH service on `127.0.0.1`. The sandbox sets the port (`--ssh-port`), not the client. Each direction half-closes on its own. |
| `{"op":"get","path":P}` | The reply has `kind` (`file` or `dir`) and `name`. The sandbox sends P as a tar stream. The end of the stream (FIN) is the success. A reset with code 1 is a failure. |
| `{"op":"put","path":P,"name":N,"kind":K}` | The client sends a tar stream with the top entry N, then FIN. The sandbox then sends a second reply: `{"ok":true,"path","bytes","entries","skipped"}` or an error. |

Rules:

- There is no other operation. An unknown operation gets an error reply. There is no forward to a host or port that the client gives.
- QUIC flow control gives the backpressure. Each side reads and writes in parts, thus the memory does not increase with the size of the copy.
  A copy of 1 GiB used less than 30 MB on each side (see "What the local test shows").
- Reset codes: 1 = the payload did not complete, 2 = the client stopped the operation.
- A copy writes to a stage (`.sand-cp-<pid>-<time>`) in the destination folder, then renames the stage. A copy that does not complete removes the stage and does not change the destination.
  A folder does not replace or merge into a folder that is there. A file replaces a file.
- The extract refuses absolute paths, `..`, and paths through a link. On the computer of the engineer, links and special files are not written (`skipped` counts them).
- After a lost connection, the sandbox removes the stage when the QUIC idle timeout ends. In the local test, this was less than 4 minutes.

## The SSH service (`sand code`)

- The image (recipe 5) has `openssh-server` and no host key. `sand-link-start` makes the host key `~/.sand/ssh/host_ed25519` on the first start.
  The key is on the `/state` volume, thus it stays after stop and start.
- `sshd` runs as the user `sand` on `127.0.0.1:2222`. It has no port on the network of the container, and no public port.
- Only keys in `~/.sand/ssh/authorized_keys`. No password, no keyboard-interactive, no root, no agent forward, no X11, no tunnel device.
  `AllowTcpForwarding local` and `PermitOpen` to loopback only: VS Code can open its server port in the sandbox. A forward to a different host gets "administratively prohibited". A remote forward is refused.
- `sand code <name>` does these steps:
  1. It makes the key `<SAND_HOME>/ssh/id_ed25519` if it is not there. The private key does not leave the computer.
  2. It adds the public key to `authorized_keys` in the sandbox, and reads the public host key of the sandbox through the control path of the backend (owner-checked).
  3. It writes the host key into `<SAND_HOME>/ssh/known_hosts` with the alias `sand-<sandbox ID>`. If the key changed, it prints a warning.
  4. It writes the block `Host sand-<name>` into `<SAND_HOME>/ssh/config`, with `StrictHostKeyChecking yes` and `ProxyCommand sand ssh-proxy <name> --sand-home <SAND_HOME>`.
  5. It starts `code --remote ssh-remote+sand-<name> <folder>`, unless `--no-open`.
- sand does not change `~/.ssh/config`. The engineer does one of these one time:
  add `Include "<SAND_HOME>/ssh/config"` at the top of `~/.ssh/config`, or set the VS Code setting `remote.SSH.configFile` to that file.
- `sand ssh-proxy` never starts a sandbox. A stopped sandbox gives the error `bad_state`.

## Security

- The key of an endpoint is its identity. A sandbox accepts only the endpoint IDs in its allow file.
- The CLI writes two IDs into the allow file: the ID of the computer of the engineer, and the ID of the control plane.
- A sandbox closes the connection of an endpoint that is not in the allow file (close code 1, `refused`). It sends no frame.
- The sandbox reads the allow file again for each new stream, and each 15 seconds for each open connection.
  When an endpoint is not in the file now, the sandbox closes its connection (close code 3, `revoked`).
- The key of a computer is `<SAND_HOME>/link-key`. Do not copy this file to a different computer.
- The control plane opens a terminal only for the engineer who owns the record of the sandbox.
- The CLI adds the endpoint and the SSH key through the backend (Docker, or the control plane with its owner check and pilot admission). There is no other way to get into the allow file or `authorized_keys`.
- The SSH client key, `known_hosts` and `config` are in `<SAND_HOME>/ssh`. No secret is in a command argument or in a log.

### Offboarding and revocation

To remove the access of a computer or a person:

1. Remove the access of the person to the control plane (the users of its Entra app). Then the control plane refuses their requests, also `exec`, thus the CLI cannot add an endpoint or a key again [not verified].
2. Stop or delete their sandboxes. A stopped sandbox has no open connection.
3. To keep a sandbox but remove one computer: remove its endpoint ID from `~/.sand/link-allow` and its key from `~/.sand/ssh/authorized_keys` in the sandbox.

Limits:

- An open connection stays until the next check of the allow file: 15 seconds at most. The local test showed 15 seconds.
- An open SSH session goes through the link, thus it closes with the link. An SSH key in `authorized_keys` alone gives no access: `sshd` has no port outside the sandbox.
- The allow file entries do not expire. The control plane does not remove them when a person leaves. Step 2 or 3 is necessary.
- The control plane endpoint is in the allow file, thus it can open the stream protocol. The control plane can already run commands in the sandbox, thus this gives it no new access.

## User management page

When `/v1/me` reports `admin: true`, the web header shows **Users**. The page accepts an email display label and Entra object-ID UUID, lists enabled/disabled users, and provides label editing and admission toggles. No directory lookup is performed. Non-admin users do not see the navigation, and the service independently rejects non-admin API calls. See [control-plane.md](control-plane.md#user-administration) for administrator bootstrap, persistent overrides, and active-session revocation limits.


## The records of the sandboxes

The CLI sends a record to the control plane after `new`, `agent`, `stop`, `start`, `suspend`, and `move`.
A failure of this step is a warning, not an error.

| Request | Who | Function |
|---|---|---|
| `GET /v1/link` | Engineer | The endpoint ID of the control plane |
| `GET /v1/sandboxes` | Engineer | The records of the engineer, `terminals` (true if the service can open terminals), and `cloud` (the backend, the image, and the location of the cloud sandboxes, or null) |
| `PUT /v1/sandboxes/<id>` | Engineer, or the sandbox | Make or change a record. Fields that are not in the request stay. |
| `POST /v1/sandboxes/<id>/terminal` | Engineer | Get a ticket for a terminal |
| `DELETE /v1/sandboxes/<id>` | Engineer | Revoke the tokens of the sandbox and remove its record |

A record has: `name`, `backend`, `location`, `state`, `endpoint`, `command` (the command of the agent session).
A sandbox token can change only `endpoint` and `state` of its own record.

### Sandbox states

The field `state` of a cloud sandbox gives its exact state.

| State | Meaning | Exec, file request, terminal |
|---|---|---|
| `creating` | The control plane makes the sandbox. | Refused until the compute runs |
| `starting` | A start is in progress (on this copy of the control plane, or the backend reports it). | Waits for the start |
| `running` | The sandbox runs. | Runs |
| `idle` | Azure stopped the sandbox after a time with no activity. The person did not stop it (`cloud.desired` is `running`). | Resumes the sandbox, then runs |
| `stopping` | A stop is in progress. | Refused |
| `stopped` | The person (or a service for the person) stopped the sandbox. | Refused with 409 "start it first". A terminal or a chat prompt starts it. |
| `suspended` | The sandbox is paused (Docker only). | Resumes the sandbox |
| `retired` | The sandbox has no compute. A start makes new compute from the saved state. | Refused |
| `moving` | The sandbox moves to a different backend. | Refused |
| `failed` | The backend reports a failure. | Refused, with the state of the backend |
| `lost` | The backend does not have the sandbox. | Refused |
| `unknown` | The backend reports a state that sand does not know. Sand never reads it as stopped. | Refused, with the state of the backend |

The record keeps the state that the person asked for in `cloud.desired`: a create and a start set `running`, a stop sets `stopped`.
A record from before this field has no `cloud.desired`; the control plane does not resume it until the next start.
The control plane runs one start or stop of a sandbox at a time: a second start waits for the first.
The Azure start reads the state again after the sandbox runs, because Azure can stop it again at that time (its idle stop).
For the engine of the `sand` CLI, `idle` is running, because the control plane resumes the sandbox at the next exec.
The CLI and the control plane must have the same `major.minor` version (see `docs/stable-surface.md`).

## The terminal of the web app

1. The page sends `POST /v1/sandboxes/<id>/terminal` with the token of the engineer.
2. The service gives a sealed ticket. The ticket is good for one sandbox and for 60 seconds.
3. The page opens the WebSocket `GET /v1/sandboxes/<id>/terminal?ticket=<ticket>`.
4. The page sends the start message. The service opens the iroh stream to the sandbox.

The ticket is necessary because a browser cannot send an `Authorization` header with a WebSocket.
The service writes the audit event `terminal.open` for each ticket.

While a terminal is open, the service sends a small request to a cloud sandbox each 4 minutes.
The cloud provider stops a sandbox that gets no request for 15 minutes, and it does not count the data of a terminal.
The `sand` CLI does the same for `attach` and `agent`.

| Direction | Message | Content |
|---|---|---|
| Page to service | Text | `{"type":"start","command":"agent"\|"shell","cols":N,"rows":N}` |
| Page to service | Text | `{"type":"resize","cols":N,"rows":N}` |
| Page to service | Binary | Terminal input |
| Service to page | Binary | Terminal output |
| Service to page | Text | `{"type":"exit","code":N}` or `{"type":"error","message":"..."}` |

The command `agent` uses the `command` field of the record. The command `shell` is `bash -l`.
The directory is `/workspace`.

## The web app

The Sand app is in `apps/sand-web` (React, built with Vite). It uses `packages/client-core` for the API client and `packages/ui-session` for session views and the shared app skeleton. The control plane serves it under `/app/`; `/` redirects to `/app/` with the query.

The Sand web app uses the shared `@sand/ui-session`: the responsive `AppFrame`, `AppSettingsFrame`, loading/empty/error states, session-chat UI, repository picker, theme and app-update controls. The app owns its routes, API adapter and PWA manifest. It has no service worker.

`@sand/ui-session/components/app-frame.tsx` provides the same frame to each web app: a navigation rail at widths of at least 1024 px, a session-list pane beside an open session on desktop, and no global rail on phones. Phone pages use the shared `PageHeader` for titles and back navigation; the frame and pages preserve safe-area padding. Each app supplies its own navigation items and routes.

In standalone mode on iOS, the shared frame places content below the status-bar/notch inset and inside the landscape side insets. The document stays fixed; pages scroll within contained inner regions, and the frame applies the bottom inset once. The full-screen sheet keeps its own safe-area insets.

`AppMenu` orders theme choices, Settings, app version/build and Reload app, then Sign out when the app provides it. `SettingsPageFrame` renders Theme, The app, and Account in that order before app-specific sections. Another app can reuse the shared `SessionListPane` on its landing page; Sand keeps its existing session and project/status grouping behavior.

- `/` is the sessions list. `/s/$id` opens a session; `/s/$id/terminal` opens its terminal.
- On desktop, opening chat sessions adds tabs above the workspace. An inactive tab can be opened side by side; tabs and the split selection persist in browser storage.
- `/sandboxes` is a separate sandbox-management page. It lists the engineer's sandboxes and provides Start, Stop and Delete for cloud sandboxes and for the sandboxes of an online computer (the local agent, [docs/host-agent.md](host-agent.md)). `/sandboxes/$id/terminal` opens a shell or agent terminal.
- `/new` is the preview prompt-first flow. Choose a new cloud sandbox, a new Docker sandbox on an online computer (after `sand host enable` on that computer; with repositories and refs as for a cloud sandbox; only a computer whose agent has the release of the control plane; the page shows a notice that such a sandbox has open network access: the internet, the local network of the computer and the services on the computer), or an existing sandbox, repositories, harness, model and approval mode. New sessions default to **Auto**; choose **Ask** to require approval cards for tool calls.
- Repository selection on `/new` uses `GET /v1/repositories`; it shows repositories available through the person's Git login, newest push first, up to 300. A GitHub App login shows only installed repositories. Each selected repository has a ref field (a branch, a tag or a commit ID; empty is the default branch). A typed URL or key that is not in the list (also an Azure DevOps address `https://dev.azure.com/<org>/<project>/_git/<repo>` of a configured organization) is checked with `GET /v1/repositories/check`; **Start** waits until it is reachable, and the page says why it is not (no host, no login, no access). Sand clones selected repositories before starting the agent; failed clones appear as error notices and do not block the session.
- A sandbox with OMP gets its chat session when the service makes it. After a restart, the service starts its bridge again. A session menu has **Open a shell on the sandbox**.
- A chat session that stays in “Starting” for 30 seconds offers **Start the agent again**; it calls `POST /v1/sessions/{id}/bridge`.
- The shared composer keeps the approval selector visible on phones. Switching a running OMP session to **Auto** automatically approves a waiting tool card; questions from the agent remain visible. A disconnected bridge applies the selected mode when it starts again.
- The CLI accepts `sand new --approval auto|ask` with a control-plane OMP harness; without `--prompt` it creates the initial chat, and with `--prompt` it starts the first turn. `sand session mode <name> auto|ask` changes the existing chat session of a sandbox; `sand agent --approval auto|ask` selects the native startup mode for a terminal session.
- The terminal uses xterm.js, a key bar and a text box. Enter sends on a computer; on a phone, Enter makes a new line and **Send** sends the text.
- Settings at `/settings` has **Logins**, **Users** (administrators), **Services**, **Computers**, **The sand CLI**, and **The app**. Service grants are managed in **Settings → Services**. **Settings → Computers** lists the computers of the local agent as Online or Offline, with **Revoke**, and the same notice of the network access of a sandbox on a computer ([docs/host-agent.md](host-agent.md), section 8.1); a revoke stops the agent of the computer and its sandboxes at once. A computer whose agent has another release shows **Run sand update** (run `sand update`, then `sand host enable`, on that computer).
- The web app has a new-build bar, and app settings show version/build details. **Reload app** clears caches without signing the person out. The shared controls are `packages/ui-session/src/components/web-update-bar.tsx` and `packages/ui-session/src/components/app-settings.tsx`.
- Sand's manifest lets a person install the app as a PWA. `index.html` is `no-cache`; hashed assets are `immutable`.

The web app keeps `icon.svg` for SVG tab icons and ships `favicon-32.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, and `icon-maskable-512.png` in `apps/sand-web/public/`; the manifest lists the SVG, both any-purpose PNG sizes, and the maskable PNG. To rerender from the existing SVG artwork, use sand-web's existing Playwright dependency: `bun x playwright install chromium` once if its browser is missing, then `bun apps/sand-web/scripts/render-app-icons.mjs` (also writes `.screens/icons.png`).


The web app signs in with Entra (authorization code with PKCE). It keeps the tokens in `localStorage`.

### The data layer

The web app reads and writes through TanStack Query (`@tanstack/react-query`), with the setup of the Footing web app: one `QueryClient` (`apps/sand-web/src/data/query-client.ts`), `staleTime` 30 s, a load again on window focus, one retry.

- Keys and reads: `packages/ui-session/src/lib/query-keys.ts` (one root for each resource) and `lib/queries.ts` (the `queryOptions` factories). Writes: `lib/mutations.ts`. No view calls the API outside a query or a mutation, except the terminal WebSocket, the streams and the sign-out.
- A page shows cached data at once and loads it again in the background when it is stale. The route loaders call `ensureQueryData`; a hover or a focus of a link loads the page first (`defaultPreload: "intent"`). A loading state shows only after 300 ms. The large pages (session, terminal, new chat, sandboxes, settings, docs) are their own chunks.
- The transcript of a session is its cached snapshot. The page subscribes after the `lastSeq` of the cached snapshot; each stream event goes into the cached snapshot and into the rows of the cached session lists. Thus a second visit of a session shows at once and gets only the new events. A `resync` frame loads the snapshot again.
- The commands update the cache at once where it is safe (archive, mark read, delete sandbox, revoke computer, revoke service, answer request, cancel a queued prompt), put the old values back on an error, and invalidate the keys that they change. A prompt, a model change and the approval mode wait for the stream.
- The cache is kept in IndexedDB (`@tanstack/react-query-persist-client`, an async storage persister over `idb-keyval`; `apps/sand-web/src/data/persist.ts`). The buster is the app version and the `oid` of the person; the cache is dropped after 24 h and at the sign-out. Only successful queries with a listed root are kept (`data/persist-rules.ts`): never the logins, the Teams settings, the users, the search, the repository checks, the activity rows, or a mutation (a device code or a download ticket comes only from a mutation). No response that the cache keeps has a token. A snapshot from IndexedDB shows at once and loads again once, because the client needs a full load for the state of its stream.

### A page out of use

The control plane scales to zero (`minReplicas` 0). An open stream is an open request, and the ingress counts it, so a page that keeps a stream open keeps a replica up. A forgotten tab or app window must not do that.

A page is out of use when it is hidden (`document.visibilityState` is `hidden`: another tab, a minimized window, a phone with the screen off), or when it is visible and has no input (pointer, key, wheel, touch, focus) for 15 minutes. The gate is `packages/client-core/src/page-activity.ts`; the browser binding is `packages/ui-session/src/lib/page-activity.ts`.

| While the page is out of use | When it is in use again |
|---|---|
| The session list stream (`/v1/stream`) and the session stream are closed. | They connect at once. The session stream sends `Last-Event-ID`, so no event is lost; the list loads again. |
| The polls of the Sandboxes page and of the activity of a sandbox stop. | They load at once, then poll as before. |
| The new-build check does not run. | It checks (at most once a minute). |
| A terminal stays open for 5 minutes, then the page closes it. | It connects again. A shell starts new; the agent continues in the sandbox. |

A visible page with no input shows "Updates paused"; any input continues. An idle page does not only slow its polls: its streams would still keep a replica up. The device-code wait of a login (Settings, Logins) keeps polling while the page is hidden, because the person completes the login in another tab; it ends with the login or its ticket.

While the page is in use, the streams stay open. Each sends a `heartbeat` frame every 15 s inside the open request; a heartbeat is not a new request.

### The scroll with a finger

The terminal page does the scroll of the terminal for a touch screen. The text follows the finger, and it continues for a short time after the finger goes up.
For a full-screen program, the page sends the wheel (if the program uses the mouse) or the arrow keys.

### Two devices on one agent session

An agent session has one pseudo terminal, and a pseudo terminal has one size.
The size is the size of the device that the engineer used last: the device that connected last or that sent input last.
A different device shows the same screen at that size. When the engineer types on it, the session gets the size of that device.
The session keeper (`sand-session`) does this. Answers of the terminal to questions of the program do not count as input.

## Configuration of the service

| Variable | Function |
|---|---|
| `SAND_LINK_KEY` | The secret key of the endpoint of the service (64 hexadecimal characters). Keep it in the secret store. |
| `SAND_LINK_KEY_FILE` | A file with the key, as an alternative. The program makes the file if it is not there. |
| `SAND_WEB_CLIENT_ID` | The client ID of the app registration for the page. Not set: the service has no web app. |
| `SAND_AZURE_SUBSCRIPTION`, `SAND_AZURE_RESOURCE_GROUP`, `SAND_AZURE_GROUP`, `SAND_AZURE_REGION` | The sandbox group for the cloud sandboxes. Not set: the service makes no cloud sandboxes. |
| `SAND_AZURE_IMAGE` | The disk image of a cloud sandbox with no image in the request. Default: `sand-base`. |
| `SAND_PUBLIC_URL` | The address that a sandbox uses for the service. Default: the address of the request. |

The identity of the service must have the role "Container Apps SandboxGroup Data Owner" on the sandbox group.
The deploy script gives the role with the option `--sandbox-group <name>`.

Keep the key the same between restarts. A new key makes a new endpoint ID, and the sandboxes do not accept it
until the CLI writes the allow file again.

The app registration of the web app must have the redirect URI `<service address>/app/` of the type "Single-page application".
The redirect URI `<service address>/` is not necessary now. If it stays, a sign-in that comes back to `/` goes to `/app/` with its answer.
The deploy script adds the two addresses.

## What the live test shows

The test used the deployed service in Azure Container Apps and a sandbox group in the same region.

- The managed identity of the service can make, start, stop, and delete sandboxes of the group.
- `POST /v1/sandboxes` with `prepare` gives a sandbox in a running state, with an endpoint, in about 2 seconds.
- The terminal of the service works: WebSocket, then iroh from the service to the sandbox, through the public relays.
- The `sand` CLI with only `control.url` works: `new --backend azure`, `list`, `exec`, `attach` (iroh), `stop`, `start`, `delete`.
- A sandbox from the page is in `sand list` of the CLI.
- Azure stops a sandbox after 15 minutes with no request, also while a terminal is in use. A terminal request starts it again in some seconds.
- With the keep-alive and the ping, a terminal with data only each 7 minutes stayed open for 22 minutes, and the sandbox stayed in the running state.
- A terminal request works after a sleep of the service.

## Local test

A test page can use the address `http://127.0.0.1:<port>/#token=<token>` to skip the sign-in.
The test suite `test/terminal.test.ts` uses a link with no network.
`cargo test` in `link/` tests the stream protocol with two endpoints and no relay.

## What the local test shows (0.7.0)

The test of 2026-11-25 used a Docker sandbox with the image `sand-base:link-streams` (recipe 5), a temporary `SAND_HOME`, and the public n0 relays. It did not use a control plane.

- `sand cp` of a folder with a binary file of 5 MB, an empty file, a file with control bytes, and an empty folder, in the two directions: the SHA-256 sums are the same.
- `sand cp` of 1 GiB: download 31 s, upload 52 s. The largest memory of `sand-link`: 28 MB in the sandbox, 29 MB on the computer.
- A stop of `sand-link` in the sandbox during a download: exit code 1, the message tells that the destination did not change, and the destination has no file.
- A stop of `sand-link` on the computer during an upload: exit code 1, the destination did not change, and the sandbox removed the stage after the idle timeout.
- `sand new --from` and `sand pull` use `put` and `get` (one line each in `link.log`). `pull` wrote `refs/sand/<name>/main`. The local HEAD, index and worktree did not change.
- `sand code <name> --no-open`, then `ssh -F <SAND_HOME>/ssh/config sand-<name>`: the command ran as `sand`. Git Bash `ssh` and the Windows `ssh.exe` both worked.
- After `sand stop` and `sand start`, the SSH connection worked with `StrictHostKeyChecking yes`, and `known_hosts` did not change.
- After a stop of `sand-link` and `sshd` in the sandbox, the next `ssh` started them again through `sand ssh-proxy`.
- A different key: `refused (code 1)`. A removal from the allow file during an SSH session: the session closed after 15 seconds.
- `ssh -W 1.1.1.1:80`: "administratively prohibited". `ssh -R`: refused. Password only: "Permission denied (publickey)".
- `sand cp`, `sand pull`, `sand code` and `sand ssh-proxy` on a stopped sandbox: error `bad_state`, and the sandbox stays stopped. With `--start`, the CLI starts it and prints that it does.
- `sand attach --link -- <command>`: the output and the exit code are correct.

Not verified:

- A VS Code Remote-SSH window [not verified]. Only the owner can confirm it in the editor.
- An Azure sandbox with recipe 5, and the browser terminal of the deployed service with this version [not verified]. The image is not in the registry.
- A new container on the same `/state` volume keeps the host key [not verified]. The key is on the volume, but the test restarted the same container.

## Not done

- A cloud sandbox from the page has no default model for the agent.
- The web app clones repositories only into a new cloud sandbox, from GitHub or a configured Azure DevOps organization. (It can move a sandbox to another backend: the menu of a session.)
- A request to run a command is limited by the timeout of the ingress (about 4 minutes).
- The archive of a workspace goes through one request when the image has no stream protocol (recipe 4 or older). With recipe 5, `new --from` and `pull` use the stream protocol.
- A view of structured content for a phone (not a terminal).
- Our own iroh relay.
