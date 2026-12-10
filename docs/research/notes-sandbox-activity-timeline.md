# Notes: an activity timeline for each sandbox

Status: research. No product code. A proposal for the owner, with the decisions of the owner of 2026-12-01 (section 2).
Date: 2026-12-01. Branch: `research/activity-timeline`. Base: `main` at 17a5534 (0.11.2).

The marks: [CODE] the statement comes from the code at the given line; [PROPOSAL] a design choice of this note; [OPEN] a question for the owner; [DECIDED] a decision of the owner.

## 1. The problem

A sandbox that does only shell work (`sand new <name>` with no harness, then `sand exec <name> -- <cmd>`) has no chat session.
The web app then shows a session where nothing seems to happen. The owner wants to see in the web app how a sandbox started, and what happened in it.

The terminal view of a shell-only sandbox opened the agent terminal and failed (`apps/sand-web/src/routes/session.tsx:43`, `src/control/terminal.ts:62-63`). A separate PR fixes this. It is not part of this note.

## 2. Decisions of the owner (2026-12-01)

1. Scope: startup steps, Git events, and links to agent turns. No recording of `sand exec` output or terminal output (section 10).
2. Local Docker sandboxes are in scope (section 5, slice 6).
3. Shell-only sandboxes retire the same way as other sandboxes: after 48 h with no activity (section 11).
4. The timeline is also a pane in the chat view, not only on the sandbox page (section 8).
5. `sand new` uses the control plane `prepare`, thus one code path makes the startup steps. A later slice, not slice 1 (section 9, slice 3).
6. Limits: at most 200 lines or 16 KiB per step, and 2 000 rows per sandbox. The rows live as long as the sandbox, and go with it (section 6).
7. Local sandboxes do not auto-retire: the control plane cannot remove local compute. At most they stop; the work stays on the disk of the person (section 11).
8. The option `--credentials` is removed (separate PR, 0.12.0). A Docker sandbox with an `https://` control plane is always "outside". Thus a local sandbox with a control plane always uses the Git proxy, and its pushes always show. "inside" stays only as an internal result with no control plane or with an `http://` control plane (section 5).
9. A shell-only retire keeps the repositories and the workspace files, and loses the running processes and the shell history. The same contract as for agent sandboxes (section 11).

## 3. Scope

One timeline for each sandbox, owned by the control plane, with structured events. [DECIDED]

1. Startup: the lifecycle steps of a sandbox, with the log lines of each step, for agents and for shells. This is the first slice.
2. Git: the pushes and the refused pushes of the sandbox.
3. Agent turns: links to the chat view only. The chat view keeps the transcript.

## 4. The source of startup events

Today no driver records steps. There are three places where steps happen: [CODE]

### 4.1 Web start: `prepare` in the control plane

- `createSandbox` (`src/control/service.ts:2409-2504`) makes the compute and writes the audit row `sandbox.create`.
- With `prepare: true` (the `New chat` path of the web app), `prepare` (`service.ts:2562-2611`) then runs in order:
  `connectSandbox` (settings, tokens outside the sandbox), Azure login if the sandbox has an agent identity, `cloneInto` (`service.ts:2801`), `prepareMcp`, the OMP setup, `ensureLink` (`service.ts:2595-2599`), and `ensureChat` (bridge start, audit row `session.bridge`).
- All steps run in one HTTP request, with no progress output. A failure gives only the error text of the request.
- The steps call the backend directly (`backend.exec`, `backend.putFile`). Thus the control plane knows the name and the result of each step, and can record them with no new transport.

### 4.2 CLI start: `sand new` drives its own steps

- The CLI calls `engine.create` (`src/cli/main.ts:1224`). For a cloud sandbox this is `POST /v1/sandboxes` with no `prepare`.
- Then the CLI drives the steps itself: the copy of local repositories (`pushWorkspace`), `register` (the record in the control plane, `main.ts:665-687`, called at `main.ts:1243`), `connectSandbox` (`main.ts:1247-1251`), the Azure login, the MCP selection.
- For a cloud sandbox each step goes to the control plane as separate `/exec` and `/file` calls (`src/backends/control.ts:49-59`, `src/control/service.ts:922-951`). The control plane sees the calls, but not their meaning: a step and a keep-alive `true` (`src/backends/control.ts:99-100`) look the same.
- `connectSandbox` is shared code: the CLI (`src/client/gateway.ts:328`) and `prepare` both call it. The other steps are not shared.

### 4.3 Restore and bridge start: in the sandbox

- After a crash, a move, or a retire, the bridge in the sandbox asks for the restore plan and runs `restore` (`src/bridge/main.ts:146-147`, `src/bridge/restore.ts:1-30`). `restore` has a `log` option, and each part that fails gets a note.
- The log lines go to stderr. `sand-bridge-start` appends them to `/state/sand/bridge/<session>/bridge.log` in the sandbox (`images/base/sand-bridge-start:28`). A lost sandbox loses this log.
- The control plane gets only the session events `bridge.recovery.started` and `bridge.connected` (`src/contract/session.ts:276-280`).
- The bridge already has an authenticated channel to the control plane (the bridge stream of the session, `src/control/sessions/hub.ts:1-9`). It can send its restore lines as a new bridge event. No token goes into the sandbox for this.

### 4.4 Proposal

The control plane is the one writer of the timeline. [PROPOSAL]

| Source | How | New transport |
| --- | --- | --- |
| Control plane (`prepare`, create, start, stop, retire, recreate) | `startup.step` around each existing call; `sandbox.lifecycle` next to each existing audit call | None |
| CLI (`sand new` for a cloud sandbox) | Slice 1: none (only the create row). Slice 3: `sand new` calls `prepare` [DECIDED] | None |
| CLI (local Docker sandbox) | `POST /v1/sandboxes/<id>/activity` with its step events (`source: "cli"`) | One route |
| Bridge (restore) | A new bridge event with the restore lines; the control plane copies it to the timeline | One event type |

One code path for the steps: [PROPOSAL] move the step list of `prepare` into a shared step runner in `src/client/` (next to `connectSandbox`), with a reporter for each step. The control plane runs it for a cloud sandbox and writes the rows. The CLI runs the same runner for a local sandbox, because the control plane cannot reach the local Docker engine, and sends the rows with `POST /activity`. Thus the steps have one definition, and two places run them.

## 5. Local Docker sandboxes

A local sandbox can reach the timeline only when the CLI has a control plane (`sand config control`). With no control plane there is no timeline. [CODE]

- The record: `register` sends `PUT /v1/sandboxes/<id>` with the name, the backend, the location (the host name), the state, and the `sand-link` endpoint (`src/cli/main.ts:665-687`, `src/control/service.ts:1024`, `:2249`). Thus the control plane knows the sandbox ID, and a timeline table keyed by sandbox works for it.
- Startup steps: the CLI drives the local start (`engine.create` on the Docker backend), and the control plane sees none of it. The CLI must report the steps with `POST /activity` (section 4.4). A failure of the report is a warning, not a failure of `sand new`, as `register` does today.
- Lifecycle: `sand start` and `sand stop` of a local sandbox call `register` (`main.ts:1602-1606`), and `sand delete` calls the delete route of the control plane (`main.ts:1742-1750`). The control plane can write `sandbox.lifecycle` rows there.
- Git: a local sandbox uses the Git proxy of the control plane when `connectSandbox` runs (`main.ts:1247`): with a harness, with an agent identity, or with the credentials outside. The credentials are outside when the control plane address is HTTPS (`src/cli/usage.ts:7-14`); from 0.12.0 always, because the option `--credentials` is removed [DECIDED]. Then `gitConfig` rewrites the Git host URLs to `<control>/git` with the sandbox token (`src/client/gateway.ts:235-280`), and each push goes through `gitRequest` (`service.ts:1530`) with the actor `sandbox:<id>`. The Git events then reach the timeline as for a cloud sandbox.
- Not covered: a local sandbox with no control plane, or with an `http://` control plane (credentials "inside" as an internal result). It has no timeline, or its Git can go directly to the host, and the control plane sees no push. Acceptable: these are local test setups.

## 6. Event model and storage

One stream per sandbox, ordered by a sequence number. Small rows only. [PROPOSAL]

| Type | Fields | Writer |
| --- | --- | --- |
| `sandbox.lifecycle` | `action` (create, start, stop, retire, recreate, archive, unarchive, remove), `actor`, `automatic` | control plane |
| `startup.step` | `runId`, `step`, `source` (control, cli, bridge), `state` (started, done, failed), `ms`, `message`, `lines` | control plane, CLI, bridge |
| `git.push` / `git.push.refused` | `host`, `repository`, `branches`, `credential`, `message` | control plane |
| `session.link` | `sessionId`, `turnId`, `state` (started, completed, failed) | control plane, from session events |

Notes:

- `runId` groups the steps of one start: a create, a `sand start` after retire, a move. The page shows one group per run.
- `lines`: the log lines of the step, at most 200 lines or 16 KiB per step; the tail if longer. [DECIDED]
- `session.link`: one agent per sandbox means at most one chat session, so a link is unambiguous (`src/control/sessions/store.ts:678-683`).

Storage: [PROPOSAL]

- A new table `sandbox_activity (user_id, sandbox_id, seq, at, type, data)`, primary key `(user_id, sandbox_id, seq)`. A new table, thus no ALTER TABLE on an old database (the same pattern as `archived_sandboxes`, `src/control/sessions/schema.ts:107-112`). It works on SQLite with Litestream and on PostgreSQL (`src/control/serve.ts:54-65`).
- At most 2 000 rows per sandbox, oldest removed first. [DECIDED]
- The rows live as long as the sandbox record, also in the retired state. The delete of the sandbox (`DELETE /v1/sandboxes/<id>`, `service.ts:1026`) deletes them. [DECIDED]
- Secrets: startup lines can hold the text of a failed request. Use the existing `redact` patterns (`src/control/sessions/reducer.ts:138-158`) on `message` and `lines` before the write. Move `redact` to a shared module.

## 7. Git events

The audit rows exist today: [CODE]

- `git.push` at `src/control/service.ts:1586-1592`, before the push goes upstream.
- `git.push.refused` at `src/control/service.ts:2637`, when the push changes main, master, or the default branch (`guardPush`, `service.ts:2614-2648`).
- Both go through `audit` (`service.ts:3442-3451`). The actor is `sandbox:<id>` for a sandbox caller, but `detail` has no `sandboxId`.
- The audit table is global, with no column and no index for the sandbox (`src/control/store.ts:282-285`, `src/control/store-postgres.ts:67-69`). No route reads it: `listAudit` (`store.ts:678`) has no caller.

Proposal: [PROPOSAL]

- Add `sandboxId` to the `detail` of `git.push` and `git.push.refused` (from `caller.token.sandboxId`). The audit stays the record for security.
- Write the same event also to `sandbox_activity`. Then the page does not query the global audit table.
- Show the host, the repository, the branches (the parse of `guardPush` already gives them), and for a refused push the message that the agent got.

## 8. API and web UI shape

Routes for the owner of the sandbox, under the existing `/v1/sandboxes/<id>` area (`service.ts:900-1030`): [PROPOSAL]

| Route | Use |
| --- | --- |
| `GET /v1/sandboxes/<id>/activity?after=<seq>&limit=<n>` | A page of rows, oldest first. |
| `GET /v1/sandboxes/<id>/activity/stream?after=<seq>` | SSE: new rows. The same SSE reader as the sessions (`packages/client-core/src/sse.ts`), heartbeat each 15 s. |
| `POST /v1/sandboxes/<id>/activity` | The CLI reports the steps of a local sandbox. Only `startup.step` with `source: "cli"`, and `sandbox.lifecycle` of a local sandbox. |

The in-memory hub is correct only with one copy of the control plane (`hub.ts:1-9`). The activity stream has the same limit. [CODE]

Web UI: [DECIDED] two places, one component.

- The sandbox page `/sandboxes/<id>`: an Activity tab, the existing terminal (`apps/sand-web/src/router.tsx:31`), and a link to the chat session if there is one.
- The chat view: an "Activity" pane in the side panel of the session (`apps/sand-web/src/routes/session.tsx`, the panes of `availablePanes`). It shows the rows of the current sandbox of the session. After a move, the pane shows the new sandbox and links to the old one.
- Startup: one row per run, with the step list, the time of each step, and the lines folded. A failed step is open by default. While a start runs, the steps appear live.
- Git: one row per push, with the branches and the repository; a refused push in red with its message.
- Agent turns: a compact row with a link to the turn. In the chat pane these rows are hidden: the transcript is next to it.

## 9. Slices, small to large

1. **Startup steps of the control plane (smallest useful slice).** The table, `sandbox.lifecycle` rows next to the existing audit calls, and `startup.step` around each part of `prepare`, with redacted lines. `GET /activity`, and the Activity tab on the sandbox page with a poll each 5 s. This covers the web start of cloud agents and shells, and the start after a retire.
2. **Git events.** `sandboxId` in the audit detail of `git.push` and `git.push.refused`; copies in the timeline; rows on the page. Works for local sandboxes that use the Git proxy, with no extra work.
3. **`sand new` uses `prepare`.** The shared step runner (section 4.4); the CLI calls `prepare` for a cloud sandbox and stops driving the steps. [DECIDED]
4. **Chat pane and live rows.** The Activity pane in the chat view, the SSE stream, and `session.link` rows.
5. **Restore lines.** A bridge event with the restore lines; the timeline keeps them.
6. **Local Docker sandboxes.** `POST /activity`; the CLI runs the shared step runner for a local start and reports each step; lifecycle rows for local start, stop, and remove. This slice needs slice 3 first.

Auto-retire of shell-only sandboxes (section 11) is a separate change, not a slice of the timeline. It adds `sandbox.lifecycle` rows.

## 10. Not now: recording of `sand exec` and terminals

[DECIDED]

- The caller already has the output of `sand exec` in its terminal.
- The cost: storage outside the database (the output can be many MiB), limits that lose the middle of the output, and the risk of secrets of the person in the output (`env`, `.env` files, pasted tokens), which redaction by pattern misses.
- Live output would also need a new transport: the Azure exec answers only when the command stops (`src/backends/azure.ts:206-237`), and `sand-link` runs each command in a pseudo terminal (`link/src/main.rs:251-262`).
- A cheap option for later: one audit line per `sand exec` (command line after redaction, exit code, time, no output), from the exec route (`service.ts:922-939`). Only for calls that the CLI marks as user commands, because the same route carries the setup calls and the keep-alive `true` of the CLI.

## 11. Auto-retire of shell-only sandboxes

The owner decided: a shell-only sandbox retires as the others do, after 48 h with no activity. [DECIDED] Today it never does: [CODE]

- `idleCloudSandboxes` selects only chat sessions with a checkpoint (`src/control/sessions/store.ts:1465-1481`).
- `retireSandbox` refuses with `no_checkpoint` when the sandbox has no chat checkpoint (`service.ts:2905-2908`).
- `retireIdle` handles only cloud placements (`service.ts:2933-2960`). The control plane cannot remove the compute of a local Docker sandbox. Local sandboxes do not auto-retire: at most they stop, and the work stays on the disk of the person. [DECIDED]

What must count as activity for a shell-only sandbox: [PROPOSAL]

- An open terminal, web or CLI. The web terminal already calls `touchSandbox` (`service.ts:3086-3091`, `store.ts:1484-1491`). A CLI terminal (`sand attach --link`, `sand code`) sends a keep-alive `true` through the exec route each 4 minutes (`src/backends/control.ts:99-100`, `src/cli/main.ts:1587-1589`).
- A `sand exec`: any call of the exec route (`service.ts:922`) calls `touchSandbox`. This also counts the keep-alives and the setup calls of the CLI, which is correct: each of them means a person uses the sandbox.
- A Git push or fetch through the Git proxy (`gitRequest`, `service.ts:1530`) by the sandbox: a process in the sandbox works.
- Not activity: the control plane's own keep-alive and status calls.

The query needs a change: select terminal sessions too (`mode = 'terminal'`), or better select sandboxes, not sessions, and join `session_keepalives`.

What a retire keeps when there is no chat checkpoint: [PROPOSAL]

- Today a checkpoint belongs to a session (`session_checkpoints`, `store.ts:1298`), and only the chat bridge makes one (`src/bridge/checkpoint.ts`).
- A shell-only sandbox has a terminal session (`syncTerminals`, `store.ts:675`). It can own a workspace checkpoint: the repositories (bundle, WIP commit, index) and the files outside Git by the persistence policy (`docs/session-state.md`, section 4), with no native harness files.
- The control plane runs this checkpoint before the retire, through `sand-link` or the exec route (the checkpoint code is in the image). Then a `sand start` restores the workspace into new compute with the same restore path.
- If the checkpoint fails, the retire stops, as today. The timeline gets a `sandbox.lifecycle` row with the failure.
- Running processes, shell history, and files outside `/workspace` and the policy are lost. The retire row says so. This is the same contract as for agent sandboxes. [DECIDED]

## 12. Risks

- Startup lines can hold secrets from a failed request. Redact before the write.
- The shared step runner (slice 3) changes the start of each cloud sandbox from the CLI. A regression stops `sand new`. It needs the end-to-end test of the start.
- A checkpoint before each automatic retire of a shell-only sandbox is new work in the sandbox. A large workspace makes it slow.
- Load: with one SQLite writer, the rows must stay small and few. Startup and Git events are rare; this is low risk.

## 13. Open questions

None. The owner answered all questions on 2026-12-01 (section 2).
