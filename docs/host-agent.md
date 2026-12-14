# The local agent: Docker sandboxes on your computer, from the web

Status: **built** (preview), not released. This is phase 3b of `docs/ui-plan.md`. The decisions of the design are in
`docs/ui-architecture.md`, section 10, "The local agent on a workstation". This file is the design of the build, and
it says what is built and what is not.

The **local agent** is a program on the computer of a person. It is not the **agent host** of `docs/agent-host.md`
(a service, for example Agent Plane, that owns sandboxes of an agent identity). The command is `sand host`, and in
this file "the agent" is always the local agent. A **computer** is a computer that a person registered with
`sand host enable`.

## 1. Goal

A person turns on the agent on a computer one time. Then, from the web app on any device, the person can:

- see the computer and if the control plane can reach it ("online"),
- make a Docker sandbox on the computer with a new chat session, and use the chat at once,
- start the sandbox again when the session gets a prompt and the sandbox is stopped,
- revoke the computer in Settings. The agent stops at once.

No command on the computer is necessary after `sand host enable`. Local sandboxes keep working with no control
plane (DEC-6 in `docs/requirements.md`): the agent only adds the remote start.

## 2. The parts

| Part | Where | What it does |
| --- | --- | --- |
| The protocol | `src/host/protocol.ts` | The ALPN `sand/host/1`, the frames, the operations and the strict schema of their arguments. |
| The control plane | `src/control/computers.ts`, `src/control/service.ts`, `src/control/store.ts` | The records of the computers, the token of a computer, the API, the audit, and the dial to the agent. |
| The agent | `src/host/agent.ts`, `src/host/ops.ts` | The iroh endpoint, the check of the caller and of each operation, and the operations on the local Docker engine. |
| The service install | `src/host/service.ts` | The text of the scheduled task (Windows), the launchd agent (macOS) and the `systemd --user` unit (Linux), and the commands that install and remove them. |
| The CLI | `src/cli/host.ts` | `sand host enable`, `disable`, `status` and `run`. |
| The web app | `apps/sand-web/src/components/computers.tsx`, `apps/sand-web/src/routes/new.tsx` | The list of computers with revoke in Settings, and "New Docker sandbox on <computer>". |

## 3. The connection

```text
web app ──HTTPS──> control plane ──iroh, ALPN sand/host/1──> agent ──Docker API──> sandbox
                         ^                                      │
                         └──────────────HTTPS (computer token)──┘
```

- The control plane dials the agent. The agent opens no port: iroh connects directly where it can, else through a
  relay. All iroh tools use the public relays of n0 for now (`docs/ui-architecture.md`, section 10). The traffic
  is encrypted end to end.
- The agent accepts a connection only from the host endpoint of the control plane (section 4.2). It closes each
  other connection before it reads a byte.
- The agent calls the control plane over HTTPS with the token of the computer (section 4.3): the heartbeat, and the
  calls that `sand new` also makes for a sandbox (the record, the sandbox token, the settings).

### 3.1 Why the agent uses the iroh library, not sand-link

`docs/ui-architecture.md` said that the control plane connects "with its `Link` client". The build does not:

- The `Link` client of the control plane (`src/control/link.ts`) runs `sand-link bridge`, and the bridge dials only
  the terminal protocol `sand/terminal/1`. A new protocol in `sand-link` changes `link/`, and a change in `link/`
  makes a new base image recipe (`test/base-recipe.test.ts`).
- `sand-link` is not in the release of `sand` for computers. The iroh library `@number0/iroh` is a dependency of
  sand already (the platform status endpoint, `src/vendor/platform-status.ts`), and `bun build --compile` puts its
  native part into the program.

Thus the control plane and the agent both use `@number0/iroh` for `sand/host/1`. The sandboxes keep `sand-link`
with no change: the chat bridge and the terminals of a sandbox on a computer use `sand/terminal/1` as before.

Limit: n0 gives no build of `@number0/iroh` for macOS on Intel. `sand host enable` on that platform stops with a
clear error. The other release targets (Windows x64, macOS arm64, Linux x64 and arm64) have it.

### 3.2 The frames

One operation is one bidirectional QUIC stream on the connection:

1. The control plane opens the stream, writes the request as UTF-8 JSON, and finishes its side of the stream.
2. The agent reads to the end (at most 64 KiB), does the operation, writes the reply as UTF-8 JSON, and finishes.

```json
{ "v": 1, "computer": "cmp_0123456789abcdef0123", "op": "create", "args": { "sandboxId": "sbx_0123456789abcdef0123", "name": "fix-login", "harness": "omp" } }
```

```json
{ "v": 1, "ok": true, "result": { "sandboxId": "sbx_0123456789abcdef0123", "state": "running", "endpoint": "<64 hex>" } }
{ "v": 1, "ok": false, "error": { "code": "refused", "message": "the operation \"exec\" is not in the list" } }
```

Each request names the computer (`computer`, the ID of section 4.1). The agent refuses a request for a different
computer (`refused`). An endpoint ID is public (it is in the log of the agent): the ID in the request makes sure that
the control plane acts for the registration of this computer.

A request that is not JSON, that has a different `v`, no `computer`, an unknown `op`, or an argument that is not in
the schema of the operation gets the error code `refused`. The agent does nothing for it. A request or reply over
64 KiB fails.

### 3.3 The operations

The list is fixed in the agent. The control plane cannot add to it. Each schema is strict: an unknown field is
refused. There is no field for a Docker argument, a mount, an environment variable, a port, a command, a size or an
egress rule. The repositories, the instructions and the labels of `create` are typed data, with the checks of
`sand new`; the agent does fixed steps with them.

| Operation | Arguments | Result | What the agent does |
| --- | --- | --- | --- |
| `ping` | none (`{}`) | `{ version, platform, docker: "ok" \| "unavailable", sandboxes }` | Nothing. The control plane uses it for "online". |
| `create` | `sandboxId` (`sbx_` and 20 hexadecimal characters), `name` (the sandbox name rule), `harness` (a known chat harness), `image`, `repos`, `instructions`, `labels` (all optional) | `{ sandboxId, state, endpoint }` | Makes a Docker sandbox with the given ID, as `sand new` does: the container, then what `agent` does, the instructions, the clones. |
| `start` | `sandboxId` | `{ sandboxId, state }` | Starts a stopped sandbox. |
| `stop` | `sandboxId` | `{ sandboxId, state }` | Stops the sandbox. The disk stays. |
| `delete` | `sandboxId` | `{ sandboxId, state: "deleted" }` | Deletes the sandbox and its disk. A `create` of that ID that runs now stops at its next step and deletes its container. |
| `agent` | `sandboxId` | `{ sandboxId, state, endpoint }` | What `sand agent` does before its session: the token and the settings of the sandbox, the MCP settings, and `sand-link` with the endpoints of this computer and of the control plane. The sandbox must be running (`bad_state`). |
| `revoked` | none | `{}` | The answer comes first. Then the agent does the steps of a revoke (section 4.5) and stops with exit code 0. |

- `image`: only an image of the list of the agent. The list is `sand-base:latest` (the default) and the images that
  the person gave with `sand host enable --image <image>,<image>` on the computer. The control plane cannot change the list.
  An image that is not in the list is refused.
- `start`, `stop`, `delete` and `agent` act only on a sandbox that the agent made: its spec has the label
  `sand.computer` with the ID of this computer. A sandbox of `sand new` on the same computer is "not found" for the
  agent. The control plane cannot touch it.
- The agent makes at most 10 sandboxes that are not deleted (`MAX_SANDBOXES`). The count includes each `create` that
  runs now. A `create` over that is refused (`conflict`).
- `create` refuses (`conflict`) an ID that has a Docker volume or container on the computer without the label
  `sand.computer` with the ID of this computer. Docker uses a volume that is there already, and the control plane
  chooses the ID. Thus, with no check, a `create` with the ID of a sandbox of `sand new` (for example, a sandbox of a
  different `SAND_HOME`) gives its workspace to the new sandbox.
- The sandbox gets fixed settings of the agent, never of the control plane: at most 2 CPUs, 4096 MB of memory and
  4096 processes (`HOST_LIMITS`, `HOST_PIDS`; `sand new` gives no limit on Docker), egress `open` (section 8), the
  credentials mode of the control plane address, and the default feeds. The limit of processes stops a fork bomb.
  4096 is more than a build with parallel jobs uses (a `make -j`, `bun install` or `dotnet build` uses some hundreds),
  and less than the limit of the computer. The disk has no limit (section 8).
- The Docker broker is off in a sandbox of the agent: the sandbox has no Docker API. The broker makes containers on
  the engine of the computer with their own limits, and there is no limit on their number (section 8). The person
  turns it on with `sand host enable --docker`. The control plane cannot turn it on.
- `create` with `repos`: at most 10 repositories in the format of `sand new --repo` (`checkRepoSpecs`). The agent asks
  `GET /v1/repositories/check` for each (the Git host, the login, the list of the deployment) before the container,
  then clones each with the commands of `sand new` (`cloneSteps`: a fixed shell text, each field one argument) through
  the Git proxy. A failed clone fails the `create`.
- `create` with `instructions` (at most 32 KiB): the agent writes them into the instruction files of the harnesses, as
  the session API does for a cloud sandbox.
- `create` with `labels`: the label rules of the session API (`CallerLabels`: no `sand.` key). The agent adds
  `sand.computer` itself, last.
- A `create` that fails after the container (the connect, a clone, the record) deletes the container. The control
  plane dials `delete` after a create with no answer: the agent marks the create, and the create deletes its
  container at its next step.
- The agent gives the MCP settings of the sandbox no environment of the computer (an empty environment): a value
  in the environment of the person does not go into a sandbox that the control plane asked for.
- After `create`, `start` and `stop`, the agent writes the record of the sandbox (`PUT /v1/sandboxes/<id>`) with its
  state and, after `create` and `agent`, its `sand-link` endpoint (the key of `sand-link` stays in the container, thus
  the endpoint stays the same after a stop and a start).
- The agent serves at most 16 connections at the same time; it refuses one more. A connection that sends no request
  in 30 seconds, or does not close in 30 seconds after the answer, is closed.
- The error codes: `refused` (not in the list, or wrong arguments), `not_found`, `conflict`, `bad_state`,
  `unavailable` (no Docker engine), `backend` (an error of Docker or of the control plane).

## 4. The identity of a computer

### 4.1 The records

The control plane keeps the computers in the table `computers` and the sandboxes of each computer in
`computer_sandboxes` (`src/control/store.ts`).

| Field | Meaning |
| --- | --- |
| `id` | `cmp_` and 20 hexadecimal characters. |
| `user_id` | The person who registered it. Only this person sees and uses it. |
| `name` | A name for people, 1 to 64 characters. The default is the host name of the computer. |
| `endpoint` | The iroh endpoint ID of the agent (64 hexadecimal characters). The control plane dials only this ID. |
| `token_hash` | The SHA-256 of the computer token. The token is not kept. |
| `platform`, `version` | From the agent, for the list. |
| `created_at`, `last_seen_at`, `revoked_at` | Times. A revoked row stays for the audit. |

A row of `computer_sandboxes` has `computer_id`, `user_id` and `sandbox_id`. The control plane adds it before it
dials `create`.

### 4.2 The keys

- The agent makes its own iroh secret key at `sand host enable` and keeps it in `~/.sand/host/key` (mode 0600; on
  Windows an ACL of the person only, section 4.3). Its endpoint ID goes into the record of the computer.
- The control plane has a separate iroh endpoint for `sand/host/1`: the **host endpoint**. Its secret key is
  HMAC-SHA256 of the link key (`SAND_LINK_KEY` or the file of `SAND_LINK_KEY_FILE`) with the text `sand/host/1`
  (`hostKey` in `src/host/protocol.ts`). The reasons:
  - No new secret and no new setting for the operator. The ID stays the same after a restart and on each copy.
  - Not the link key itself: one key on two endpoints in one process would fight for the same relay connection.
  A control plane with no link key has no terminals and no computers: `POST /v1/computers` answers `501`.
- `POST /v1/computers` gives the agent the ID of the host endpoint (`controlEndpoint`). The agent keeps it in
  `~/.sand/host/computer.json` and accepts only that ID. The heartbeat gives it again, thus a new link key reaches
  the agent within a minute.

### 4.3 The token of a computer

- `cpt_` and 32 random bytes as base64url. The control plane gives it one time, in the answer of the registration,
  and keeps only its hash. The agent keeps it in `~/.sand/host/token`: mode 0600, and on Windows an ACL with only
  the person (`icacls <file> /inheritance:r /grant:r <DOMAIN\user>:F`, before the token goes into the file). Thus a
  `SAND_HOME` outside the profile is safe too.
- The token is good only on these paths. Each other path gets `403`:

  | Path | Why |
  | --- | --- |
  | `POST /v1/computers/self/hello` | The heartbeat. |
  | `DELETE /v1/computers/self` | `sand host disable`. |
  | `GET /v1/link`, `GET /v1/logins` | What `sand new` reads before it connects a sandbox. |
  | `GET /v1/repositories/check` | The clone address of a repository of `create` (as for `sand new --repo`). |
  | `GET` and `PUT /v1/sandboxes/<id>`, `POST /v1/sandboxes/<id>/token`, `GET /v1/sandboxes/<id>/feeds` | Only for a sandbox in `computer_sandboxes` of this computer that has a record. After a delete, the token gets nothing for it. |

- The control plane takes a request with a computer token as a request of the person, after these checks. The
  `PUT /v1/sandboxes/<id>` of the agent can set only `state`, `endpoint` and `credentials`; the backend is `docker`
  and the location is the name of the computer. It sets the `sand-link` endpoint one time: a change to a different
  endpoint gets `409`, thus a stolen token cannot send the chat of a session to a different endpoint. The `PUT` writes
  the audit record `computer.sandbox` with the computer ID.
- A computer token is not an Entra token, and it is not a sandbox token. It cannot list sessions, read a
  transcript, make a login, change a setting, or start a sandbox.

### 4.4 The registration: `sand host enable`

1. `sand host enable [--name <name>] [--image <image>,<image>] [--docker] [--accept-network-reach]` needs the sign-in of the person (`sand signin`), a
   running Docker engine, and the iroh library for the platform. The address of the control plane must be `https`
   (`http` only to this computer: the name `localhost`, an IPv4 address in `127.0.0.0/8`, or `[::1]`. A name such as
   `127.example.com` is not an address of this computer and must be `https`). macOS with Intel is refused with the reason
   (section 3.1). Note: the chat bridge in a sandbox uses the address of the control plane as it is. In a container,
   `localhost` and `127.0.0.1` are the container. Thus a control plane at `http://localhost` is good for the
   registration and the operations of the agent, but the bridge of a sandbox cannot connect to it, and no chat
   session starts. Use an `https` address that the containers reach.
2. It shows the network reach of a sandbox of the agent (section 8.1) and the limits, and asks the person to accept.
   In a terminal it asks `[y/N]`. With no terminal (a script), it needs `--accept-network-reach`. With no acceptance
   it registers nothing and stops with an error. It writes the time of the acceptance in `computer.json`
   (`networkReachAccepted`); a second `enable` shows the text again but does not ask again. `sand host run` does not
   start without an acceptance in `computer.json`.
3. It makes the key, gets a challenge (`POST /v1/computers/challenge`: sealed by the control plane, good for 5
   minutes, for this person only), and signs the text `sand/host/1 register\n<challenge>\n<endpoint>` with the key
   (Ed25519: the endpoint ID is the public key). Then it calls `POST /v1/computers` with the Entra token of the
   person: `{ name, endpoint, platform, version, challenge, signature }`. The answer is
   `201 { computer, token, controlEndpoint }`. The audit record is `computer.register`.
   - The proof of the key: the control plane refuses a challenge of a different person or an old one (`403`, `400`),
     and a signature that is not that of the key of the endpoint (`403`). Thus a person cannot register the endpoint
     of a computer of a different person.
   - An endpoint is in at most one computer that is not revoked, of all persons (a unique index; `409`).
   - A person has at most 20 computers that are not revoked (`409`).
4. It writes `~/.sand/host/computer.json` (the computer ID, the control plane URL, `controlEndpoint`, the images, the
   acceptance, `docker`) and the token.
5. It installs the service of the person (section 6) and starts it. On Linux it prints a note: the service runs
   while the person is signed in; `loginctl enable-linger <user>` runs it at boot with no sign-in (section 6).

A second `sand host enable` on a computer with a good token keeps the registration and installs the service again.
With a revoked token, or a computer that the control plane does not know (section 4.5), it registers again with a new
ID. With a control plane at a different address, it revokes the
old registration with its token first (`DELETE /v1/computers/self` at the old address), then registers. If that
revoke fails, it says that the old registration stays, and the person revokes it in Settings of that web app.

### 4.5 The revoke

- In Settings, "Revoke" on a computer calls `DELETE /v1/computers/<id>` (the person only; never a computer token or a
  service). The control plane:
  1. sets `revoked_at`. From now on, each request with the token gets `401`, and the control plane dials the computer
     no more;
  2. revokes the sandbox tokens of the sandboxes of the computer: a token that the agent (or a person with a stolen
     computer token) got stops at once;
  3. writes the audit record `computer.revoke`;
  4. dials `revoked` one time. An agent that is online answers, then does the steps of a revoke (below).
- The heartbeat and `DELETE /v1/computers/self` come before the version check of the control plane: an agent of an
  older release gets `401` after a revoke, not `426`. Thus it stops also after an update of the control plane.
- An agent that was offline gets `401` at its next heartbeat (at its start, then each 60 seconds). The body of the
  `401` has the error code `computer_revoked`.
- The agent does the steps of a revoke only after the answer to `revoked`, or after a `401` with the error code
  `computer_revoked`. A different `401` (for example, from a proxy in front of the control plane, or with no error
  code of sand) does not delete files. The agent writes it to its log, refuses each operation (`unavailable`), and
  tries again at the next heartbeat. After a good heartbeat it accepts operations again.
- A `401` with the error code `computer_unknown`: the control plane has no record of the computer (for example, after
  the loss of its database). The agent stops each sandbox of the agent that runs, keeps its key and its files, writes
  to its log that the person must run `sand host enable` again, and stops with exit code 0. The service stays. A new
  `sand host enable` registers the same key again with a new ID.
- The steps of a revoke in the agent:
  1. it stops each sandbox of the agent that runs (their sandbox tokens are revoked already). A sandbox of
     `sand new` stays on;
  2. it removes its service with no stop of itself: Windows deletes the scheduled task, Linux disables the unit
     (`systemctl --user disable`, no `--now`), macOS deletes only the file of the launchd agent (a `bootout` stops
     the agent itself). Then the file of the service goes;
  3. it deletes its files: the token, `computer.json` and the key in `~/.sand/host`;
  4. it stops with exit code 0. The services do not start a program again after exit code 0 (section 6), and the
     next sign-in does not start it.
  A new `sand host enable` makes a new key and a new registration.
- The sandboxes on the computer stay, stopped. They are local sandboxes now: `sand list` on the computer shows
  them, and the person can start, use or delete them with the CLI.
- `sand host disable` removes the service, stops each sandbox of the agent that runs (as step 1 of a revoke), revokes
  the computer with its own token (`DELETE /v1/computers/self`), and deletes the files. The disks of the sandboxes
  stay: they are local sandboxes now. A failed revoke (for example, no network) does not stop the `disable`: the
  person can revoke the computer in Settings.

## 5. Online and offline

- `GET /v1/computers` gives the computers of the person that are not revoked. For each, the control plane dials
  `ping`, at most 5 seconds. "online" is true when the last ping succeeded. The result of a ping is kept for 20
  seconds, thus a page that asks often does not dial each time (`ComputerStatus` in `src/control/computers.ts`).
- The agent sends a heartbeat (`POST /v1/computers/self/hello`) at its start and then each 60 seconds. It sets
  `last_seen_at`, `version` and `platform`, and the answer gives `controlEndpoint` again. The heartbeat is not the online state: the control plane must be able to dial the
  agent, and an outbound HTTPS request does not show that.
- The web app shows each computer in Settings, "Computers", as "Online" or "Offline" (with the time of
  `last_seen_at`), and in Settings, "Backends", as a Docker backend "online" or "offline". The New session page
  lists only the online computers.
- Until a computer is online, the New session page shows the CLI command (`sand new`, `sand agent`), as before.
- A sandbox of an offline computer: the session shows it, but a prompt cannot start it, and the session fails with
  the error of the dial. "Start" and "Stop" on the Sandboxes page answer `502` with the error.
- The control plane and the agent must have the same release ("major.minor"), as the CLI must. The list gives
  `outdated: true` for a computer whose agent has a different release, and a new sandbox on it gets `400` with the
  text "run `sand update`, then `sand host enable`, on the computer" (the service then runs the new program). The
  other paths of the agent get `426` until then.

## 6. The service of the person

`sand host enable` installs the agent as a service of the person. It needs no administrator rights. The program is
the `sand` program that ran `sand host enable` (with the source checkout: `bun` and the path of `main.ts`), with
the arguments `host run`, and `--sand-home <folder>` when `SAND_HOME` is set. Before it listens, the agent waits
until its iroh endpoint is online (a relay connection), and sends the first heartbeat. The agent writes its log to `~/.sand/host/host.log` (at most 1 MiB; then it starts the file
again).

| Platform | What | Start | Restart |
| --- | --- | --- | --- |
| Windows | A scheduled task `sand host` of the person (`schtasks /Create /XML` of `~/.sand/host/task.xml`), trigger: sign-in of the person, "run only when the person is signed in". The action is `conhost.exe --headless <sand> host run`, thus no window opens. | `schtasks /Run` at enable, then at each sign-in. | `RestartOnFailure`: 3 times, 1 minute apart. Exit code 0 is not a failure. |
| macOS | A launchd agent `~/Library/LaunchAgents/dev.sand.host.plist`, `RunAtLoad`. | `launchctl bootstrap gui/<uid>`. | `KeepAlive` with `SuccessfulExit` false: only after a failure. |
| Linux | A unit `~/.config/systemd/user/sand-host.service`, `WantedBy=default.target`. No `After=network-online.target`: a user unit cannot wait for a system target; the agent waits for its relay. | `systemctl --user enable`, then `restart`. | `Restart=on-failure`, 10 seconds; at most 5 starts in 10 minutes (`StartLimitIntervalSec=600`, `StartLimitBurst=5`). |

- `sand host disable` stops and removes the task, the agent or the unit. On Windows `schtasks /End` ends
  `conhost.exe`, not its child, the agent. Thus on Windows the agent checks its parent process each 2 seconds and
  stops when the parent has ended (`watchParent`, `test/host-agent.test.ts`). Without this check, the agent ran on
  after `sand host disable`, and `schtasks /Run` started a second agent with the same key.
- After a revoke the agent removes its service itself (section 4.5).
- On macOS and Linux, the plist and the unit get the `PATH` of the person at `sand host enable`: launchd and
  systemd give a short `PATH`, and the agent needs the `docker` program. In `ExecStart=` a `$` becomes `$$`
  (systemd expands variables there); in `Environment=` it stays (systemd does not expand it there).
- On Linux, a user unit runs while the person is signed in. To run it with no sign-in, the person runs
  `loginctl enable-linger <user>` (an administrator step; sand does not do it). `sand host enable` prints this note
  on Linux.
- The tests check the text of the task, the plist and the unit (`test/host-service.test.ts`).

## 7. The web flow

1. The New session page lists the online computers of `GET /v1/computers` in "Where": "New Docker sandbox on
   <name>".
2. The page sends `POST /v1/sessions` with `backend: "docker"` and
   `sandbox: { new: { name?, computer: "<id>", labels?, image? } }`. `image` must be an image of the list of the
   agent (section 3.3); no `image`: the first image of the list (`sand-base:latest`). The agent refuses an image that is
   not in its list, and the session becomes failed. The web app sends no image. `repos` and `instructions` are as for a new cloud
   sandbox: the control plane does the same checks (the Git host, the login, the list of the deployment), makes the
   selection grants of the repositories, and gives the repositories, the instructions and the labels to the agent as
   typed fields of `create`. `mcp`, `policy`, `from` and `feeds` are refused with a computer (`400`; section 10).
3. The control plane makes the session at once (with the notice "Making the sandbox <name>."), then, outside the
   request:
   - writes the record of the sandbox (state `creating`, the location is the name of the computer) and the row of
     `computer_sandboxes`;
   - dials `create`. The agent makes the sandbox, connects it (the token and the settings), waits until the pkarr
     relay of n0 (`https://dns.iroh.link/pkarr`) has the address record of the `sand-link` endpoint (at most 20 s),
     writes the instructions, clones the repositories, gives the record its `sand-link` endpoint
     (`PUT /v1/sandboxes/<id>`), and answers. The wait is necessary: `sand-link-start` gives the endpoint ID before
     `sand-link` publishes its record (in the test: 0.5 s to 1.7 s), and a dial before the record fails with "No
     addressing information available". A DNS resolver can also keep the negative answer of an early query. The
     check is an HTTPS request, not a DNS query, thus it puts no negative answer into a DNS cache. `agent` does the
     same wait (`src/host/record.ts`, `test/host-record.test.ts`);
   - starts the chat bridge through `sand-link`, as `startBridge` does for a sandbox of `sand agent`. The first
     prompt starts when the bridge connects.
   A failure shows in the transcript, and the session becomes failed. After a failure with no answer (the time-out
   of 5 minutes, or `backend`), the control plane dials `delete`: a create that still runs on the computer then
   removes its container when it ends.
4. A prompt to a session whose computer sandbox is stopped: the control plane dials `start`, then `agent`, then
   starts the bridge.
5. "Start", "Stop" and "Delete" of the sandbox on the Sandboxes page dial `start` (then `agent`), `stop` and
   `delete`. A failed dial answers `502`, and a failed delete keeps the record. "Not found" from the agent is a
   success only when the record is not `creating`. The sandbox of a revoked computer is a local sandbox (section
   4.5): "Delete" removes only the record. A delete also removes the row of `computer_sandboxes`.
6. A park of the session (E8a, `docs/elicitation.md`, section 3.5) stops the sandbox through the agent (`stop`), as
   for a cloud sandbox. The answer starts it again (`start`, then `agent`), and the new bridge continues the prompt.

## 8. The threat model

The agent trusts the control plane less than the person does. The design question is: what can a person who
controls the control plane (or its host endpoint key) do on the computer?

A control plane that is compromised **can**:

- make sandboxes on the computer from an image of the list of the agent, at most 10, each with at most 2 CPUs,
  4096 MB of memory and 4096 processes (section 3.3). Thus at most 20 CPUs and 40 GB of memory in total. The disk has
  no limit: a sandbox can fill the disk of the Docker engine (its workspace and state volumes, and the layer of the
  container). Docker has no size limit for a volume on the default local driver;
- with `sand host enable --docker` only: make containers on the engine of the computer through the Docker broker of
  a sandbox. Each container gets the limits of the broker (2 CPUs, 4096 MB, 2048 processes), but there is no limit
  on their number. Thus the person who turns on `--docker` accepts that a control plane can use all CPU and memory of
  the computer. Without `--docker` (the default) a sandbox of the agent has no Docker API;
- start, stop and delete the sandboxes that the agent made. A delete loses their workspaces;
- give these sandboxes a token and settings, clone into them the repositories that the person can read, write their
  instructions, and run commands in them through `sand-link`. The control plane can do this for each sandbox that
  has its endpoint in the allow list already (each `sand agent` sandbox);
- through such a sandbox, reach the network as the sandbox can (below);
- see the platform, the version of sand, the Docker state and the number of sandboxes of the agent.

It **cannot**:

- run a program on the computer outside a sandbox;
- give Docker arguments, mounts, environment variables, ports, a privileged mode, a size, an egress rule, or an image
  outside the list. The agent makes each sandbox with the same code as `sand new` (`Engine.create`, the Docker
  backend): the same container settings and the same policy of the Docker broker in the sandbox (no privileged
  container, no path of the computer, the limits of the sandbox);
- touch a sandbox that `sand new` made on the computer;
- read a file of the person on the computer, or the Entra sign-in of the person. The agent has no Entra token;
- get the environment variables of the computer into a sandbox: the agent gives the MCP settings an empty
  environment (section 3.3);
- change the list of images or the list of operations;
- act on a computer of a different person: a registration needs the proof of the key of the agent (section 4.4),
  each request names the computer (section 3.2), the agent accepts only the host endpoint, and the token of a
  computer is good only for the sandboxes of that computer.

### 8.1 The network of a sandbox of the agent

The egress of a sandbox of the agent is `open`, as for `sand new` on Docker. Thus the sandbox (and its harness, and a
control plane through `sand-link`) reaches:

- the internet;
- the local network of the computer (private addresses: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, and
  link-local addresses);
- the services that listen on the computer: on Docker Desktop through `host.docker.internal`, and on Linux through
  the address of the Docker bridge (for a service that listens on all addresses).

Why not `allow-list` or `deny`: with these modes the Docker network of the sandbox is internal, and the egress proxy
is the only way out (`docs/docker-design.md`). `sand-link` (the chat bridge and the terminals) does not use the
proxy: it needs the DNS of n0 (`dns.iroh.link`) and the n0 relays directly, thus no chat session can connect. A fix
is `sand-link` through the proxy, a change of `link/` and a new recipe of the base image (section 10). The Docker
backend has no mode that refuses only the private and link-local addresses, and the agent does not change the
firewall of the computer. Thus `open` is the strictest mode that works now. A person who runs the agent on a
computer with services in the local network must know this. Thus `sand host enable` shows this list and the limits,
and registers the computer only after the person accepts (section 4.4). The web app shows a short notice in Settings,
"Computers", and where the person chooses a computer for a new sandbox.

### 8.2 A stolen token

A person who steals the token of a computer from its disk can act as the agent on the paths of section 4.3: get a
sandbox token for a sandbox of that computer that has a record (and thus use the logins of the person through the
gateway, as the sandbox can). The token cannot set a different `sand-link` endpoint on a record (`409`), thus it
cannot get the prompts of a session. The person stops this with a revoke in Settings: the computer token and the
sandbox tokens of the computer stop at once (section 4.5). A delete of a sandbox revokes its tokens too.

A sandbox token is good on the paths of a sandbox while it is not revoked, also with no record of the sandbox (the
control plane checks the token, not the record). A computer token gets no token for a sandbox with no record, and
the revoke of the computer and the delete of the sandbox end the tokens that it got.

The key of the agent alone gives nothing: the control plane dials the agent, and the agent calls with the token.
The key does not register a computer without the sign-in of the person.

## 9. The audit

| Action | When | Detail |
| --- | --- | --- |
| `computer.register` | `POST /v1/computers` | `computerId`, `name`, `platform` |
| `computer.revoke` | `DELETE /v1/computers/<id>` or `/self` | `computerId`, `by` (`person` or `computer`) |
| `computer.op` | Each dial of `create`, `start`, `stop`, `delete`, `agent`, `revoked` (not `ping`) | `computerId`, `op`, `sandboxId`, `ok`, `error` |
| `computer.sandbox` | Each `PUT /v1/sandboxes/<id>` with a computer token | `computerId`, `sandboxId`, `state` |

## 10. Not built

- A move to or from a computer. The UI keeps the CLI command for a move to Docker.
- The control of a sandbox that `sand new` made. Only the sandboxes of the agent are in its list.
- MCP servers, a policy, feeds and a start from another sandbox (`from`) for a new sandbox on a computer (`400`).
  MCP servers: the MCP settings of the sandbox would come from the control plane and run commands in the sandbox
  with the logins of the person; `sand new --mcp` reads them on the computer, not from the control plane. A policy
  and `from`: they are cloud features (the egress rules of the control plane, a copy of a cloud workspace). Feeds:
  the sandbox of the agent gets the default feeds of the computer.
- A size or an egress mode for a sandbox of the agent, from the computer or from the control plane (section 3.3).
- A limit of the disk of a sandbox of the agent (section 8). The Docker local volume driver has no size limit; a
  limit needs a volume driver with quotas or a file system quota on the computer.
- Limits of the Docker broker for a sandbox of the agent with `--docker`: a maximum number of containers per sandbox
  and a total CPU and memory budget. The broker is in the base image (`src/docker-broker/`), thus this is a new
  recipe of the base image. Until then `--docker` is an opt-in of the person (section 8).
- An egress other than `open` for a sandbox of the agent: `sand-link` through the egress proxy (section 8.1).
- The local agent on macOS with Intel (no build of the iroh library). `sand host enable` stops with this reason.
- A control plane on Windows for the sandboxes of the agent. On Windows a `sand-link bridge` that runs for some time
  finds the address of a new endpoint for the first dials only. Then each dial fails with "No addressing information
  available", also when the pkarr relay of n0 has the record. A `sand-link bridge` on Linux finds each address, and
  a new `sand-link` process on Windows finds it too. The probable cause is the DNS resolver of iroh on Windows: it
  reads the DNS servers of each adapter, also `fec0:0:0:ffff::1` to `::3`, which do not answer. Run a local control
  plane on Linux (a container or WSL).
- An own relay. All iroh tools use the public relays of n0 for now.
- A test of iroh through a company network that blocks UDP (`docs/ui-architecture.md`, section 10, "not verified").
