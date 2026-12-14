# The build plan of the sand UI

Status: original plan approved on 2026-11-24/25, not a current status report. The phase results below are snapshots from their review dates. The implementation now includes the Sand web app, cloud-session creation, repository selection, session model selection and the shared `@sand/ui-session` app skeleton; see [web](web.md) and [monorepo](monorepo.md).

The plan described owner-approval gates for spikes and later phases. The design is in `docs/ui-architecture.md`.

## The rules of the work

- Do the phases in sequence. A phase is complete only when its "done" list is true and a person or an agent saw each item work.
- Do not write "works" for a thing that no one ran. Use the mark [not verified].
- Write each result into the documents in the same change as the code. Another person must be able to do each step again.
- Each new part starts as "preview" in `docs/stable-surface.md`.
- Do not put a credential of a person or a model provider in a sandbox. Do not put a value of a tenant in the repository.
- Do not add workflow logic of a software factory (schedules, pipelines). That belongs to a separate service.
- Do not copy code with an AGPL license. Give the license notice for other copied code.
- Keep `bun test` and `bun run typecheck` correct after each step.
- Write the documents in Simplified Technical English, as the other files in `docs/`.
- Commit after each step that you verified. Do not add attribution lines. Do not open a pull request unless the owner asks.
- A deployment to Azure, a new image in a registry, or a new release needs the approval of the owner first.

## Phase 0: spikes and decisions

The goal: remove the unknown items before the team writes product code.
Each spike is small code in `spikes/<name>/` that the team can delete, and a result file `docs/research/spike-<name>.md`.
The result file gives: the question, the method, the commands, the output, and the answer.
The spikes are independent. Different agents can do them at the same time.

| # | Spike | Question | Needs |
| --- | --- | --- | --- |
| 0.1 | `omp-interface` | Which interface does the OMP adapter use: `omp acp` or `omp --mode rpc-ui`? | Docker |
| 0.2 | `claude-interface` | Which interface does the Claude Code adapter use: `claude-agent-acp`, the Claude Agent SDK, or `stream-json`? | Docker |
| 0.3 | `native-resume` | Can OMP and Claude Code resume from session files that were copied to a new sandbox? Which files are necessary? | Docker |
| 0.4 | `sse-ingress` | Does an SSE stream go through the ingress of Azure Container Apps with no buffer, for more than 240 seconds, with a heartbeat of 15 seconds? | Azure; owner approval |
| 0.5 | `bridge-transport` | Does a WebSocket from a sandbox reach the control plane through the Azure egress policy and through the Docker proxy container? Does it keep a cloud sandbox awake for more than 15 minutes? | Azure; owner approval |
| 0.6 | `checkpoint-ref` | Can a snapshot commit with untracked files go to a hidden ref through the Git path of the control plane, with no change to the branch or the index of the user? How long does it take on a large repository? | Docker |
| 0.7 | `web-stack` | Which framework? Build one chat view with a recorded event stream of 5,000 items in the recommended stack (React 19) and, if the result is not clear, in one alternative (Solid 2). Measure the bundle size and the render time on a phone. Confirm the license of `@pierre/diffs`. | A browser |
| 0.8 | `pwa-entra` | Does MSAL.js renew a token in an installed PWA on iOS and Android? | A phone; owner |

For 0.1 and 0.2, measure each of these for each interface: prompt, text deltas, tool call with output, approval,
question, to-do list, subagent, interrupt, steer, usage, resume after a process restart, and model selection.
Record the events of one real session to a file. Phase 2 and phase 3 use these files as test data.

Done:

- Each spike has a result file with an answer, or with the reason why it has no answer.
- `docs/ui-architecture.md` has no [not verified] mark for the items 1 to 7 of its section 15, or the mark has a note with the result.
- The owner made the framework decision (section 12 of `docs/ui-architecture.md`) with the result of 0.7.
- The owner approved phase 1.

## Phase 1: the session store and the API

The goal: the control plane holds sessions and serves them, with no real sandbox.

1. Add the package `contracts`: zod schemas of the REST bodies, the stream events, the bridge messages, and the adapter events.
2. Add the tables of section 6 of the architecture, with a migration for SQLite and for Postgres.
3. Add the reducer that makes `items`, `status`, and `attention` from events. Test it with the recorded files of phase 0.
4. Add the `/v1/sessions` paths and the two SSE streams (section 9), with `command_receipts`.
5. Add the `/bridge/v1` path with `hello`, `welcome`, `event`, `ack`, `draft`, and the commands (section 7).
6. Add a fake bridge for tests: it plays a recorded file through the real bridge protocol.
7. Make a `terminal` session record for each existing sandbox, and make the personal project of each user.
8. Add `sand sessions` (list, show) to the CLI as the first client.
9. Add the `source` column and the text index of the items (section 6 of the architecture, "Session history, search, and capture"), with `GET /v1/search` and `sand sessions search`.
10. Add `POST /v1/sessions/import`. Test it with the recorded files of phase 0.

Done:

- A test starts the control plane, connects the fake bridge, sends a prompt with `curl`, and reads the full turn from the stream.
- A test stops the stream in the middle and connects again with `Last-Event-ID`. No event is lost and no event comes twice.
- A test sends the same `clientRequestId` twice. One prompt is in the queue.
- A test stops the fake bridge in the middle of a turn and starts it again. The transcript is complete.
- A second user gets the status 404 for the session of the first user.
- The size of the database after a session of 1,000 tool calls is in the documents, with and without the text index (see "Results of phase 1").
- A test imports a recorded file two times. The session has each item one time, and `GET /v1/search` finds a word from it.
- A session whose sandbox stopped stays in the list, and its full transcript loads.

### Results of phase 1

All the steps are done on the branch `ui-architecture`. The tests run on SQLite. The tests of the session store and the terminal sync also ran on Postgres 17 in a local container.

- `test/session-api.test.ts`: a full turn through the fake bridge and the stream, `Last-Event-ID`, `resync`, the same `clientRequestId`, an approval, drafts,
  a bridge restart with a spool, a prompt that waits for the bridge, access (404 for a second user), the list stream, archive, import two times and search,
  and the `terminal` sessions of the sandbox records.
- `test/session-replay.test.ts`: the three recorded files (OMP `rpc-ui`, the Claude Agent SDK, and Claude Code `stream-json`) go through the client API and the fake bridge,
  with steers, approvals, interrupts, and one bridge restart in each file. The items of the store are equal to the items that the reducer makes from the log, and search finds a word.
- `test/cli-sessions.test.ts`: `sand sessions` list, show, and search against a control plane in the test process.
- The size of the SQLite store after one session of 1,000 tool calls (`bun scripts/session-size.ts`; 2,103 events, after `VACUUM`):

  | Output of each tool call | With the text index | Without the text index |
  |---|---|---|
  | 2,000 bytes | 12.62 MB | 8.65 MB |
  | 200 bytes | 2.25 MB | 1.84 MB |

  The log keeps each version of an item (`running`, then `completed` with the output), and `items` keeps the last version. Thus the output is in the file two times, and three times with the text index.
  [proposal] A later step can keep the output of a tool call only in `items`, or cut it at a limit.

Not tested in phase 1: a real sandbox, a real network, and a stream through a proxy. Phase 2 and the spikes test these.

## Phase 2: the bridge and the first adapter

The goal: a real OMP session in Docker and in Azure, through the API of phase 1.

1. Add `sand-bridge` (TypeScript, `bun build --compile`): the connection, the spool, the adapter host.
2. Add the OMP chat adapter with the interface that spike 0.1 selected.
3. Add the bridge to the base image. Increase the recipe number. Add `/bridge/*` to the egress rules for the two credential modes.
4. Add the start path: `POST /v1/sessions` with `mode: chat` makes the sandbox and starts the bridge.
   For a Docker backend, the CLI on the workstation does this step (`sand new --chat`, name not final).
5. Add the keep-alive for a cloud sandbox while a turn runs, if spike 0.5 found that it is necessary.

Done:

- A chat session with OMP runs a turn with a tool call in Docker, and one in Azure, with the credentials outside.
- An approval request stops the turn until `POST .../requests/{id}` answers it.
- `interrupt` stops a turn, and the session gets exactly one end event.
- The bridge loses its connection for 60 seconds in a turn. The transcript is complete after it connects again.
- The control plane scales to zero while a session is idle. A prompt starts it again and the turn runs.
- A turn of 20 minutes completes in Azure.

### Results of phase 2 (Docker part)

Historical phase-2 snapshot: at that review, Azure items and step 5 had not started. The current repository includes the Azure backend, session API and bridge; see [web](web.md) and [control-plane](control-plane.md).

- `src/bridge`: `sand-bridge` with the SSE and POST connection, the spool (`spool.jsonl` and `state.json` in `/state/sand/bridge/<session>`), and the OMP chat adapter (`omp --mode rpc-ui`).
  The OMP converter keeps a process number in the spool. Thus the item IDs of a new omp process do not collide with the IDs of the last process.
- `test/bridge.test.ts` runs the real bridge and the real adapter against a control plane in the test process, with a fake omp (`test/fake-omp.ts`). These items pass:
  - A turn with a tool call stops at the approval until `POST .../requests/{id}` answers it. A denied tool call fails the tool call, and the turn ends.
  - `interrupt` gives exactly one end event (`turn.canceled`).
  - The network fails for 5.5 seconds in a turn, and the turn ends in that time. The transcript is complete after the new connection. The test does not use 60 seconds.
  - The harness stops in a turn: the turn fails with `process_exited`. The next prompt starts omp again with `--resume <session file>`.
  - The bridge starts again: it keeps its numbers and ignores a `prompt.start` that it knows.
  - A session binds only to a sandbox of the caller, on the same backend (`sandboxId` in `POST /v1/sessions`).
- The egress proxy sends `/bridge/*` to the control plane with the sandbox token. `test/proxy.test.ts` shows that the SSE command stream goes through the proxy with no buffer.
- The base image recipe 6 has `/usr/local/bin/sand-bridge` and `sand-bridge-start`. A local build ran. No image went to a registry.
- `test/bridge-docker.test.ts` (off by default, `SAND_BRIDGE_DOCKER_IMAGE=<local image>`) ran with the local image:
  the bridge in the container connected to a control plane on the host, the real omp 18.22.2 started and gave its native session, and a prompt gave one end event.
  The end event was `turn.failed` with "this service has no model gateway", because the test control plane has no gateway and no provider login.
- `sand chat <name>` makes a chat session on a sandbox and starts its bridge. `sand start` starts the bridges again. [not verified] No run against a control plane with a sign-in.
- A real model turn ran on 2026-11-25 with a split setup. The POC control plane has the provider logins but no session API yet, thus:
  1. `sand new rt1 --backend docker --image <local recipe 6 image>` and `sand chat rt1` against the POC wrote the POC gateway into `models.yml` of the sandbox. Then `sand chat` stopped with "no such path", as expected.
  2. `SAND_BRIDGE_DOCKER_CONTAINER=<container> bun test test/bridge-docker.test.ts` changed only the token file of the bridge to a local test control plane.
  3. Result: `turn.completed` with the answer "Hello.". A second prompt ran a `bash` tool call in the sandbox, and the answer had the output (`sand-ok-42`).
  4. `sand delete rt1` removed the sandbox.
  The approval of a tool call did not occur, because omp approves tools automatically in its default mode.

Open items:

- The real omp stops before `ready` when `models.yml` has no provider. The bridge then waits for the first prompt to try again. `sand chat` needs a login of one provider at least.
- An approval of omp has no tool call ID. Decision of the owner: match on the content, else use the sequence. The converter takes the open call of the same tool whose argument text is in the approval text. With no match, it takes the oldest call that has no open request. With no free call, the approval has no link. `test/convert-omp.test.ts` tests this. [not verified] with a real omp, because no recording has parallel approvals.
- The credentials-outside mode in Docker is tested only in parts (the proxy rule and the proxy stream). A full run with the proxy container is not done.

## Phase 3: the web application

The goal: a person uses the chat from a desktop browser and a phone browser. The new application replaces `src/web/index.html`.

0. A design prototype with mock data comes first (branch `ui-mock`, folder `web/`). The owner judges the look before the team connects the real API.
1. Add the package `client-runtime`: the stream connection with reconnect, the reducer, the command queue. Test it with no browser.
2. Add the package `web` with the framework of the phase 0 decision, a build step, and the static files that the control plane serves.
3. Build the pages of section 12: Sessions, New session, Session, Terminal, Settings.
4. Add the Entra sign-in (PKCE) and the PWA manifest.
5. Remove `src/web/index.html` when the new application does all that the old page does. Update `docs/web.md`.

Done:

- A person signs in, sees Docker sessions and Azure sessions in one list, and opens one.
- A person sends a prompt from a phone, locks the phone, and opens it again after some minutes. The transcript is correct with no reload.
- A person answers an approval request and a question. A second browser of the same person shows the answer at once.
- The terminal of a `terminal` session works as it did in the old page.
- A session of 5,000 items scrolls with no visible delay on a middle-range phone.
- A Playwright test does the flow: sign in (test identity), new session with the fake bridge, prompt, approval, result.

Status of the steps:

- Steps 1 and 2: `HttpApi` (`web/src/runtime/http.ts`) implements `SandApi`. `test/web-client.test.ts` runs it against a control plane in the test process. The control plane serves the build under `/app/`.
- Step 3, New session: the page shows the sandboxes of the person. A person selects a sandbox that has an endpoint and no chat session.
  The page sends `sandboxId` and `startBridge: true`. The control plane runs `sand-bridge-start` in the sandbox through `sand-link` (`src/control/sandbox-exec.ts`).
  When the start fails, the page shows the message and a button that calls `POST /v1/sessions/{id}/bridge`.
  - `test/bridge-start.test.ts` and `test/web-client.test.ts` test this with a fake link. The page ran in a browser with the mock API.
  - The failure view of the page [not verified] in a browser. A start through a real `sand-link` [not verified].
- A sandbox has one chat session at a time (the index `sessions_chat_sandbox`). A second chat session gives 409. The terminal session of a sandbox does not count.
- Step 4, the sign-in: the web app signs in with Entra (authorization code with PKCE, with a redirect to `/app/`), as the old page does.
  `GET /v1/config` gives the Entra values. The tokens are in the local storage. A 401 answer starts a new sign-in, one time in two minutes at most.
  - `test/web-signin.test.ts` tests the flow with a fake token endpoint.
  - A local control plane with test IDs ran in a browser: `/app/` went to the authorize page of Entra with the correct client, redirect address, scope, and S256 challenge.
    An error answer showed the sign-in error page. A local test token in the address opened the app, and the list showed the 401 error.
  - A sign-in with a real Entra account [not verified]: it needs the redirect address `/app/` in a registration, which is a change in a tenant.
  - The sign-in in an installed PWA on a phone [not verified]: spike 0.8 (`docs/research/spike-pwa-entra.md`). The owner does this test.
- Step 5, the old page: the new app has all the functions of the old page (`src/web/index.html`). The old page is removed. `/` gives a redirect (302) to `/app/`, with the query.

The functions of the old page in the new app:

| Function of the old page | API of the control plane | The new app | Tests |
|---|---|---|---|
| The terminal of a sandbox | `POST /v1/sandboxes/{id}/terminal`, then a WebSocket | The Terminal page: xterm.js, the key bar, the text box, the touch scroll. "Agent session" and "Shell" on the Sandboxes page, "Open a shell on the sandbox" in the menu of a session. | `test/web-sandboxes.test.ts` (WebSocket from Bun, fake link). A browser with the mock. A real WebSocket from a browser [not verified]. |
| Make a cloud sandbox | `POST /v1/sandboxes` | The Sandboxes page, "New cloud sandbox". | `test/web-sandboxes.test.ts`. A browser with the mock. |
| Start, stop, and delete a cloud sandbox | `POST /v1/sandboxes/{id}/start`, `/stop`, `DELETE /v1/sandboxes/{id}` | The buttons on the Sandboxes page. | `test/web-sandboxes.test.ts`. A browser with the mock. |
| The sign-in to a model provider (device code) | `POST /v1/logins/{provider}/start`, `/poll` | Settings, "Logins": the address, the code, a copy button, then the poll. | `test/web-sandboxes.test.ts` (fake provider). A browser with the mock. A real device login [not verified]. |
| The admission of users (administrators) | `GET /v1/admin/users`, `PUT /v1/admin/users/{id}` | Settings, "Users" (only for an administrator). | `test/web-sandboxes.test.ts`. A browser with the mock. |
| The download of the CLI | `GET /v1/release`, `POST /v1/release/{target}/ticket` | Settings, "The sand CLI": the install command for the target of the computer. | `test/web-sandboxes.test.ts`. A browser with the mock. The target on Android [not verified]: the page uses the first target. |
| The install hint of the PWA | none | Settings, "The app". | A browser with the mock. `beforeinstallprompt` in a real browser [not verified]. |

Limits of the preview:

Historical limits of the first preview snapshot, not a current feature list:
- That snapshot lacked usage and repository, environment and harness fields. The current session contract carries usage and repository data.
- Session API `pause`, `resume` and `move` are still unsupported; the separate sandbox-level move operation is implemented.
- Model selection is supported by the session API; the control plane applies a selected model before a prompt.
- The original note identified the inline theme script as a possible future Content Security Policy conflict; verify the current bundle before enforcing a policy.

## Phase 3c: one agent for each sandbox

The owner decided this on 2026-11-25. A sandbox has one agent. The control plane tracks its session and its transcript. The web chat and a terminal UI are two live clients of the same bridge process, as in Claude Code Remote Control. The harness behind the bridge can change (omp in rpc mode, ACP, Claude Code, and others). The clients do not change.

Before, the button "Agent session" opened the omp terminal UI that `sand-session` starts at the boot of the sandbox. That was a second agent with its own session, and the control plane did not track it.

The owner rejected a "flip" between the omp terminal UI and the chat. The omp terminal UI cannot attach to a running process in rpc mode.

1. Fix the start of the bridge through sand-link. Done in `dc8446a`: the start ignores SIGHUP, the script checks the bridge, and the web app has the button "Start the agent again".
2. Do not start the omp terminal UI at the boot of the sandbox. The web terminal gives a shell only. The button "Agent session" goes away. Done: the service records no omp terminal command, and the button shows only for a sandbox with an agent command and no chat session (Claude Code has no chat adapter yet).
3. A new sandbox gets its chat session when the control plane makes the sandbox, and the control plane starts its bridge. Done: `prepare` calls `SessionApi.ensureChat` after "new" and "start" (`test/one-agent.test.ts`). The Docker sandboxes of the CLI do not change yet.
4. Make `sand chat <sandbox>` the terminal client of that session: live events, prompts, the queue, the requests (approvals), and interrupt. It uses the same session API as the web app. It does not read the harness name to make a decision. Done (preview): `src/cli/chat.ts` uses `HttpApi` of the web runtime. A line is a prompt; `/steer`, `/interrupt`, `/queue`, `/cancel`, `/allow`, `/always`, `/deny`, `/answer`, and `/start` are the commands, and `//` sends a text that starts with "/". `test/chat-client.test.ts` runs it against an in-process control plane.
   - Verified on the POC (0.8.0 + `56751bc`) on 2026-11-26 with a disposable sandbox: a prompt from `sand chat` gave the answer live, and `sand sessions show` had the same transcript. [not verified] The web chat and `sand chat` open at the same time on the POC.
   - The client writes lines. It has no full-screen layout yet.
5. Later: themes for the terminal client. Read how the omp terminal UI makes themes. Do not copy code with a license that is not compatible.

6. `sand agent <sandbox>` opens the terminal client of step 4 on the chat session of the sandbox. Before, it opened a raw terminal to the omp terminal UI. The control plane passed only the bytes of the screen and did not track that agent. The owner agreed on 2026-11-26. Done (preview): for a harness with a chat adapter (omp) and a control plane, `sand agent` is `sand chat`. Claude Code keeps its terminal UI until it has a chat adapter. With no control plane, omp keeps its terminal UI, and the CLI shows a warning.
   - Correction: the first text of this step also named `sand attach`. `sand attach` opens a shell, not the agent, thus it does not change. The web terminal also gives a shell.

Done:

- The web chat and `sand chat` show the same session at the same time. A prompt from one shows live in the other. Interrupt works from both.
- No omp terminal UI process runs in a new sandbox.
- A bridge that does not start shows an error in the web app, and the person can start it again.

## Phase 3d: start with a chat

Status: the owner approved it on 2026-11-26. The default of "Where" is "New cloud sandbox". A prompt for a stopped sandbox always starts it.

The owner's request: a person opens the web app and types a prompt at once. Today the person makes a sandbox first, then fills the form "New session" (sandbox, repositories, harness, environment, project, first prompt). The owner rejects the form.

The proposal:

1. "New chat" opens an empty chat page with the text box ready. No form.
2. Above the text box, a row of small selectors, as the model selector does:
   - Where: "New cloud sandbox" (the default), a device (a Docker host of phase 3b), or an existing sandbox.
   - Repository: none (the default) or one or more repositories.
   - Harness and model: the defaults of the person.
3. The first prompt makes all of it. The control plane makes the sandbox, its chat session, and its bridge, and puts the prompt in the queue. The page shows the session at once, with the status lines "Making the sandbox" and "Starting the agent". The turn starts when the bridge connects.
4. The name of the sandbox comes from the prompt (some words, made unique). The person can change it later.
5. One agent for each sandbox: "an existing sandbox" opens the chat session of that sandbox. Thus "New chat" with "New cloud sandbox" always makes a new sandbox.
6. A prompt for a stopped sandbox starts the sandbox. The chat shows "Starting the sandbox". Today the prompt waits in the queue until a person starts the sandbox (verified on the POC on 2026-11-26).
7. The Sandboxes page stays for the management: stop, start, delete, the shell terminal.

The API: `POST /v1/sessions` gets `sandbox: { new: { harness, repos } }` as a choice next to `sandboxId`. The answer comes before the sandbox exists. The status `provisioning` shows the progress.

Built (preview, 2026-11-26). The build is different from the proposal in these points:

- The API is `sandbox: { new: { name? } }`. The harness and the repositories stay the fields of the body. Only a harness with a chat adapter (omp) and the cloud backend of the service are possible.
- The progress shows as `notice` items in the transcript ("Making the sandbox X.", "Starting the sandbox X."), not as a session status. A failure adds an error notice, and the session becomes `failed`.
- "Where" has no device yet. The devices come with phase 3b.
- The name of the sandbox comes from the first four words of the prompt (`nameFromText`), with `-2`, `-3` for a unique name.

Verified with tests (`test/chat-first.test.ts`, a fake cloud backend and a fake link) and in the mock web app (desktop and phone size). The flow on the POC is [not verified].

## Phase 3e: the terminal client

Status: the owner decided on 2026-12-03. Not started.

The owner's decision: `sand agent` and `sand chat` open a full-screen terminal client. It is a third client of the chat
session, next to the web chat. It reads only the session API, as the web app does. Thus a different harness behind the
bridge gives the same client. The client is not OMP Collab, not an AHP client, and not the terminal UI of a harness:
Collab needs an interactive omp host and a relay that is not published, and an AHP client needs a second protocol in the
control plane.

### What the survey found

On 2026-12-03 the team read the source or the documents of pi, omp, opencode, OpenAI Codex, Claude Code, FreeHand,
Toad, and ahpc.

- All of them have the same layout: the transcript, and under it a dock with the composer and a status line. Most of them
  have the same keys (the table below). The client copies this layout and these keys, thus it is familiar.
- The library is `@earendil-works/pi-tui` (MIT, 3 dependencies). It has an inline mode and a full-screen mode, an editor
  (history, undo, kill ring, paste markers, autocomplete), markdown, lists, and overlays. Version 1.8.0 rendered markdown
  under Bun 1.3.14, and `bun build --compile` made linux-x64 and windows-x64 programs. [not verified] Interactive use.
- Alternatives, if pi-tui stops being sufficient:
  - OpenTUI (MIT): a Zig core, 8 native packages, and Solid.
  - `@oh-my-pi/pi-tui`: it needs Bun 1.4.4 or later and `pi-natives` 19.x. Sand pins Bun 1.3.14 and OMP 18.22.2.
- Do not copy code from Toad (AGPL-3.0).
- Full screen, not inline: an item of the session changes after it shows (`item.upsert`, `draft`). A full-screen view
  draws the changed item again. An inline view writes an item into the scrollback of the terminal one time, thus it must
  keep each item until the item is final.

### The screen

- Header row: the title of the session, the harness label, the backend, the status, and the attention.
- Transcript (scrolls, follows the end):
  - the messages of the person and of the agent (markdown);
  - reasoning, collapsed;
  - each tool call on one row; expand shows the command, the output, or the diff;
  - to-do lists, subagents, background jobs, and notices.
  - An item with `parentItemId` shows under its parent.
- Dock, from top to bottom:
  - the open request (approval or question), with its options;
  - the prompts that wait in the queue;
  - the composer;
  - the footer: model, thinking level, approval mode, context use, tokens, and the state of the connection.
- Overlays: the model picker, the session picker, the `/` command menu, and the help.

| Key | Action |
| --- | --- |
| Enter | Send. While a turn runs: put the prompt in the queue. |
| Alt+Enter | Steer: send the text into the current turn (capability `prompt.steer`). |
| Shift+Enter, Ctrl+J, `\` + Enter | New line. |
| Esc | Interrupt the turn. In an overlay: close it. |
| Ctrl+C | Clear the composer. On an empty composer, two times: exit. The agent continues. |
| Ctrl+O | Expand or collapse the tool calls. |
| Ctrl+G | Edit the prompt in `$EDITOR`. |
| Ctrl+L | Model picker. |
| Shift+Tab | Approval mode (`auto` or `ask`). |
| `/` | Commands of the client and of the harness. |
| `@` | Files of the workspace. |
| Ctrl+V | Attach the image of the clipboard. |
| PgUp, PgDn, mouse wheel | Scroll the transcript. |

### The data and the network

- The client uses `HttpApi` and `SessionStore` of `@sand/client-core`. `SessionStore` is in the memory of the client.
- The network use is the same as one web chat tab:
  - one snapshot (200 items) at connect and after `resync`;
  - one SSE stream;
  - older items only when the person scrolls up (`/items?before=`);
  - the stream of the session list only while the session picker is open.
- The client does not poll.
- A `draft` frame holds the full text so far, at most each 100 ms for each item. This is the largest part of the bytes of
  a turn, for each client. The owner decided on 2026-12-03 not to change this now. Drafts that send only the new text
  are a later option for the web app and the terminal client together.
- The client makes decisions only from `capabilities` and `config`. It does not read the harness name.

### The gaps in the contract

The web app and the terminal client get each of these in the same step.

1. **The commands of the harness.**
   - The adapter reports the list of commands. The omp converter ignores `available_commands_update` now.
   - The contract gets `config.commands: { name, description?, hint? }[]`.
   - One `/` menu shows the commands of the client and of the harness. A command of the client wins. `//<text>` sends
     a text that starts with "/". A command of the harness goes to the agent as a prompt (capability `prompt.command`).
2. **File mentions.**
   - Add `GET /v1/sessions/:id/files?q=&limit=`. The control plane sends the bridge command `files.search`.
   - The bridge searches the files of the workspace (tracked files, and untracked files that Git does not ignore). It
     keeps the list in memory and gives at most 50 paths.
   - The client sends the query after 150 ms with no key.
   - The mention is the text `@<path>` in the prompt. [not verified] omp in RPC mode reads `@<path>` as its terminal UI
     does. If it does not, the agent reads the path itself.
3. **Images in a prompt.**
   - Add `POST /v1/sessions/:id/attachments`:
     - The body is the bytes: PNG, JPEG, WebP, or GIF, with a size limit.
     - The control plane keeps the file in the `objects` area of the session files (`src/control/session-files.ts`),
       by its SHA-256.
     - The answer is `{ id, mimeType, bytes, width?, height? }`.
   - `sendPrompt` gets the attachment IDs, and the `user_message` item gets `attachments`.
   - The bridge gets the bytes from the control plane and gives them to the harness. For omp, this is the `images` field
     of `prompt`.
   - omp protocol 1 has a frame limit of 1 MiB (`maxFrameBytes`). Thus the bridge uses protocol 2 (`rpc_chunk`), or the
     client makes the image smaller first. Decide in this step.
   - The adapter reports `prompt.image` only when it gives images to the harness. The image button of the web composer
     is a mock now.
   - Web: paste, drop, and a file picker. The transcript shows a small image.
   - Terminal client:
     - Ctrl+V reads the clipboard of the computer that runs `sand`: the native helper of pi-tui on macOS, Windows, and
       Linux X11, `wl-paste` on Wayland, and PowerShell on WSL.
     - A pasted path of an image file attaches that file, and so does `/image <path>`.
     - The transcript shows a chip, for example `[image 1: screenshot.png, 340 KB]`. Images in the terminal (Kitty,
       iTerm2) are a later option.
   - The transport: the terminal client sends the image with HTTPS to the control plane, as the web app does. It does
     not use sand-link, iroh, or SSH. One limit: in an SSH session to a different computer, `sand` cannot read the
     clipboard of the computer of the person, because terminals do not send clipboard images. There the person attaches
     a file path on that computer, or uses the web app.
4. **Shell commands (`!<command>`): later.** A person who runs commands in the sandbox through the control plane is a
   new permission, thus it needs a design first. Until then, `sand attach` gives a shell.

### Where to start

The survey and its sources: `docs/research/notes-terminal-uis.md`.

| Part | Files |
| --- | --- |
| The session API and its types | `packages/client-core/src/types.ts`, `api.ts`, `http.ts` (`HttpApi`), `store.ts` (`SessionStore`) |
| The line client that the new client replaces | `src/cli/chat.ts`, `src/cli/line-editor.ts`, `src/cli/main.ts` (`chatClient`) |
| Its test, with an in-process control plane | `test/chat-client.test.ts` |
| The web composer and transcript (same features) | `packages/ui-session/src/components/composer.tsx`, `transcript.tsx`, `requests.tsx` |
| The stream on the server; drafts | `src/control/sessions/api.ts` (stream route), `src/control/sessions/hub.ts` |
| The contract (zod) | `src/contract/session.ts` |
| The bridge and the omp adapter (gaps 1 to 3) | `src/bridge/bridge.ts`, `src/bridge/omp.ts`, `src/adapters/omp/convert.ts` |
| The store for attachments (gap 3) | `src/control/session-files.ts` (area `objects`) |
| The release build (native addons in the program) | `scripts/build-release.ts`, `scripts/embed-native.ts`, `docs/release.md` |

### Steps

1. Add the client in `src/cli/tui/`:
   - the transcript, the composer, the queue, steer, interrupt, the requests, and the status;
   - `sand agent` and `sand chat` open it when standard input and standard output are terminals.
   - The line client (`src/cli/chat.ts`) stays for pipes and tests. Remove `LineEditor` when no command uses it.
2. Add the model picker, the thinking level, and the approval mode (capability `session.configure`).
3. Add a dark theme and a light theme, with the detection of the terminal background. Use the names of the colors of the
   web tokens (`packages/ui-session/src/tokens.css`).
4. Add the gaps 1, 2, and 3 above to the contract, the bridge, the omp adapter, the web app, and the terminal client.
5. Test the client in Windows Terminal, WSL, macOS Terminal and iTerm2, the terminal of VS Code, tmux, and an SSH session.
   Record the results.

Done:

- `sand agent <sandbox>` opens the full-screen client. A prompt, steer, interrupt, and an approval work from it.
- The web chat and the terminal client show the same session at the same time.
- A test runs the client against an in-process control plane, with a fake terminal.
- No code in the client reads the harness name.
- The terminals of step 5 show no broken layout after a resize.
- An image pasted in the web app and an image pasted in the terminal client reach the agent, and the agent describes it.
- The `/` menu shows the commands of omp, and `@` finds a file of the workspace, in the web app and in the terminal
  client.

## Phase 3b: the local agent of sand

The goal: a person starts and stops a Docker sandbox on a workstation from the web UI, with no CLI command (`docs/ui-architecture.md`, section 10).
This phase starts after phase 3, step 4 (the sign-in), because the registration of a workstation uses the Entra sign-in.

Status: built as a preview. The design of the build is `docs/host-agent.md`. Open: the test on a network that blocks
UDP (step 4), and a move to or from a workstation (`docs/host-agent.md`, section 10).

1. Write the design of the iroh protocol of the agent (`sand/host/1`), the operations, and the identity of a workstation. The owner approves it before the build.
2. Add `sand host enable` and `sand host disable`. They install and remove the service of the user on Windows, macOS, and Linux.
3. Add the registration of a workstation and its token in the control plane. Add the list of workstations and the revoke button to Settings.
4. Add the agent: the iroh endpoint and the fixed operations. Test it on a network that blocks UDP. Add the "online" status of the Docker backend.
5. The New session page makes a sandbox on an online workstation and starts its bridge.

Done:

- A person turns on the agent with no administrator rights, and the Docker backend of the computer shows "online" in the UI.
- A person makes a Docker sandbox from a phone. The sandbox runs on the workstation, and the chat works.
- The control plane cannot give the agent an operation that is not in the list. A test sends one and the agent refuses it.
- A revoke in Settings stops the agent at once.

## Phase 4: the second harness

The goal: prove that the UI does not depend on one harness.

1. Add the Claude Code chat adapter with the interface that spike 0.2 selected.
2. Make the UI hide each control whose capability is absent. Test with a fake adapter that has no capabilities.
3. Record what Copilot CLI and Cursor CLI need. Do not build them in this phase.

Done:

- The same UI build runs a session with OMP and a session with Claude Code. No code in `web` reads the harness name to make a decision.

## Phase 4b: capture of sessions outside the bridge

The goal: sessions that run with no bridge (on the workstation, or in a `terminal` session) go into the same history.

1. Add `sand capture`: it reads the native session files of OMP and Claude Code, converts them with the converter of the adapter, and sends them with `POST /v1/sessions/import`.
2. Add the triggers: a hook of the harness at the end of a turn, and `sand capture --watch`.
3. In a sandbox, send through the control path of the proxy. No credential goes into the sandbox.
4. Remove known secret formats before the client sends a part.

Done:

- A Claude Code session and an OMP session on the workstation show in the list and in the search, with the correct project.
- A capture from a `terminal` session in Docker and in Azure works with the credentials outside.
- A captured session resumes in a sandbox (spike 0.3) and runs a turn that knows the earlier work.

## Phase 5: checkpoint, pause, resume, and move

The goal: the session stays when the sandbox goes away, and the Move button works.

1. Add the checkpoint at the end of each turn (section 10), with the result of spikes 0.3 and 0.6.
2. Add pause and resume through the API and the UI.
3. Add move: Docker to Azure and Azure to Azure fully from the UI; Azure to Docker with the CLI step.
4. Add the list of what a move does not carry to the UI, before the person confirms.
5. Make `sand send`, `sand wait`, and `sand result` clients of the session API.

Done:

- A session runs a turn in Docker, moves to Azure, and runs a second turn that knows the first turn and sees the changed files.
- The same test passes from Azure to Docker.
- The old sandbox gets the status 410 after the move, and its bridge stops.
- A paused session that gets a prompt after one day resumes.

## Phase 6 and later

These items need a design review with the owner before work starts. The sequence is not final.

- Shared projects with many repositories; sessions that move into a project.
- Many participants in one session: roles, presence, an author on each message, the policy for a team agent.
- The admin surface: `/v1/admin`, `sand admin`, then a web page.
- Notifications (web push), then the Capacitor shell for phones.
- A desktop shell (Electron, Tauri, or a native client).
- The local agent of sand (phase 3b, `docs/host-agent.md`): a move to or from a workstation, and the clone of repositories in a new sandbox on a workstation.
- More backends (AKS with Agent Substrate, AWS Nitro Sandboxes) and more harnesses (Copilot CLI, Cursor CLI).
- An identity for a service caller, so that a service can use the session API.
- A tool that lets an agent search old transcripts from in a harness (open item 19 of the architecture).
- Links from a session to the commits and pull requests that it made, as session events. Then a search finds the session of a change, and the change of a session. The owner asked for this on 2026-11-25. Entire and DeltaDB are not necessary for it.
- Semantic search with embeddings, and an export of the history to another product.

## Risks

| Risk | What reduces it |
| --- | --- |
| ACP is not sufficient for OMP or Claude Code, and a native adapter is large (Paseo: 9,000 to 13,000 lines for each). | Spikes 0.1 and 0.2. A small first capability list. No history paging, no catalogs, no rewind in the first release. |
| The Azure ingress or the egress policy stops a stream. | Spikes 0.4 and 0.5. The messages are independent of the transport, so the fallback is a small change. |
| The event log makes the SQLite database and the Litestream copy large. | No token deltas in the log. Measure in phase 1. |
| Transcripts contain secrets. | Decide the retention and the read access (open item 10) before a shared session ships. |
| The scope grows into an IDE or a factory. | Section 3 of the architecture. The first release is the list, the chat, the requests, and the terminal. |
| Two adapters named `HarnessAdapter`. | A different name for the chat adapter (section 8). |
