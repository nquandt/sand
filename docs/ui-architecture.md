# The architecture of the sand UI

Status: this is a design history, not a current implementation inventory. The web apps share a responsive shell and session UI in `@sand/ui-session`; app routes and adapters live in `apps/sand-web` and in each other web app, with shared sign-in/session code in `@sand/client-core`. See [web](web.md) and [monorepo](monorepo.md). Later API and page sketches remain proposals unless marked implemented.

The build sequence is in `docs/ui-plan.md`. The research that supports it is in `docs/research/`.

This document uses three marks:

- **[decided]**: the owner made this decision.
- **[proposal]**: the design that this document recommends. A spike or a review can change it.
- **[not verified]**: a statement that no person or agent tested. Do a test before you rely on it.

## 1. The problem

A developer has agent sessions in many places: Docker on a workstation, Azure cloud sandboxes, and later
other backends (AKS with Agent Substrate, AWS Nitro Sandboxes).
The products on the market show the sessions of one computer, one network, or one vendor cloud.
The research found no product that lists sessions across backends that the customer selects, with a neutral move between them
(see `docs/research/ui-fork-or-build.md`).

The sand UI solves that problem. One web application shows all the sessions of a person.
The person talks to an agent in a chat view, answers its questions, and moves a session between backends.

## 2. Decisions

| # | Decision | Mark |
| --- | --- | --- |
| 1 | Sand has its own UI. It is not a fork of Paseo or of a different product. | [decided] |
| 2 | Sand does not use the Paseo daemon. Sand has its own bridge and its own harness adapters. | [decided] |
| 3 | The team reads the source code of other products to learn. The team does not copy code with an AGPL license. | [decided] |
| 4 | The first client is a web application for a desktop browser and a mobile browser. | [decided] |
| 5 | Desktop and mobile applications come later. They use the same API. | [decided] |
| 6 | The new web application replaces `src/web/index.html` fully. Nothing in that file is a constraint. | [decided] |
| 7 | The first release is a simple chat UI. Schedules and the software factory belong to a separate service. | [decided] |
| 8 | The UI is the same for each harness. It hides a feature that a harness does not have. | [decided] |
| 9 | No credential of a person or a model provider is in a sandbox. | [decided] |
| 10 | Sand keeps sessions owner-scoped; shared project membership and participants are not implemented in Sand. Sand's Users admin page is implemented; a service can keep its own project roles. | [implemented] |
| 11 | The control plane holds the session record, event log and transcript; the sandbox is a runtime that can go away. | [implemented] |
| 12 | The front-end framework is React 19 (section 12). | [decided] 2026-11-25 |
| 13 | sand provides the sandbox/session primitives; a separate service can add a project/work layer. | [decided] |
| 14 | The control plane keeps the transcript of each session after its sandbox goes away. A person can open and search old sessions. Agents can search them later (section 6, "Session history, search, and capture"). | [decided] 2026-11-25 |
| 15 | The local agent of sand (section 10, "The local agent on a workstation") runs as a service of the user, not as a system daemon. It needs no administrator rights. The user turns it on. It connects with iroh. | [decided] 2026-11-25 |

## 3. What the UI is not

- It is not a scheduler or software factory. A separate service can add a project layer on top of the API.
- It is not a harness. Sand does not write an agent loop.
- It is not a configuration page for MCP servers. A later MCP gateway does that work.
- It is not a live migration tool. A move is: pause, copy, resume.
- It is not an IDE. A diff view and a terminal view are sufficient for the first releases.

## 4. Words

Use these words in the code, the API, and the UI. Do not use "workspace" or "space".

| Word | Meaning |
| --- | --- |
| Project | A goal with zero or more repositories and one or more sessions. Each person has one personal project that sand makes. |
| Session | One conversation with one agent. It has a transcript and a state. It stays when its sandbox goes away. |
| Sandbox | The runtime where the agent runs. A session has zero or one active sandbox. |
| Backend | The place that makes sandboxes: `docker` on a named computer, `azure`, and later others. |
| Environment | The image and the settings that a sandbox starts from. |
| Repository | A Git repository that a session uses. A session can use more than one. |
| Harness | The agent program: OMP, Claude Code, Copilot CLI, Cursor CLI. |
| Bridge | The sand program in the sandbox that connects the harness to the control plane. |
| Adapter | The part of the bridge that speaks to one harness. |
| Prompt | One message from a person (or a service) to the agent. It waits in a queue. |
| Turn | The work of the agent for one prompt, from the start to one end event. |
| Event | One record in the append-only log of a session. It has a sequence number. |
| Item | One thing in the transcript: a message, a tool call, a to-do list, a subagent. |
| Request | A question from the agent that a person must answer: an approval, a question, a plan approval. |
| Checkpoint | A copy of the state of the repositories and the harness session at the end of a turn. |

## 5. The layers

```
 web application      CLI      services, bots       later: desktop and mobile shells
        |               |             |                      |
        +---------------+------+------+----------------------+
                               |   HTTPS: POST commands, SSE stream (Entra token)
                     +---------v----------+
                     |   control plane    |   sessions, prompts, events, items, requests,
                     |   (truth)          |   checkpoints, usage, audit
                     +---------^----------+
                               |   the bridge connects OUT (sandbox token of one generation)
        +----------------------+----------------------+
        |                      |                      |
  Docker sandbox         Azure sandbox          later backend
  +-------------+        +-------------+
  | sand-bridge |        | sand-bridge |
  |   adapter   |        |   adapter   |
  |   harness   |        |   harness   |
  +-------------+        +-------------+
```

The rules of the layers [proposal]:

- The control plane is the only source of truth. A client reads the session from the control plane, not from the sandbox.
- The bridge connects out to the control plane. The control plane does not connect in to a sandbox.
  Thus a backend needs only outbound HTTPS, and a workstation behind a firewall can host a session.
- A request from a bridge starts a control plane that has zero copies. The scale to zero stays.
- A client does not know the harness. It reads a list of capabilities and shows only the controls that apply.
- The CLI, the services, and the web application use the same paths. There is no private path for the web application.

## 6. The object model

The control plane adds these tables [proposal]. The names are final only after phase 1.
The store is SQLite (with Litestream). The PostgreSQL option was removed.

```
projects(id, tenant_id, name, kind,            -- kind: personal | shared
         owner_user_id, created_at, archived_at)

sessions(id, project_id, title, owner_user_id, visibility,
         mode,                                  -- chat | terminal
         source,                                -- bridge | capture (section 6)
         harness, status, status_version, attention,
         current_sandbox_id NULL, backend,
         capabilities JSON, native JSON,        -- native: opaque handle of the harness session
         payer, agent_identity NULL,
         last_seq, created_at, updated_at, archived_at NULL)

session_repositories(session_id, position, repo, base_branch, branch, base_sha, head_sha)
session_participants(session_id, principal, role, joined_at, last_read_seq)

prompts(id, session_id, author, source, content, attachments JSON, intent,   -- queue | steer
        client_request_id, status, error, created_at, started_at, completed_at)
        UNIQUE(session_id, client_request_id)
        UNIQUE(session_id) WHERE status = 'processing'

events(session_id, seq, id, type, item_id NULL, prompt_id NULL, actor, data JSON, created_at,
       PRIMARY KEY(session_id, seq))            -- append only

items(session_id, item_id, kind, prompt_id, first_seq, last_seq, data JSON,
      PRIMARY KEY(session_id, item_id))         -- latest state of each transcript item

requests(id, session_id, prompt_id, kind, payload JSON,
         status, resolved_by, resolution JSON, created_at, resolved_at)

checkpoints(id, session_id, turn_seq, repo, base_sha, ref, native_blob, created_at)
command_receipts(session_id, client_request_id, result JSON, created_at)
deadlines(session_id, kind, due_at)
```

The existing `sandboxes` table gets three columns: `session_id`, `generation`, and `bridge_token_hash`.

The reasons:

- **`events` and `items` are separate.** The log gives replay. The projection gives a fast snapshot. One reducer makes the two.
- **The two unique indexes on `prompts`** make a retry safe and permit only one turn at a time. The database enforces the rule.
- **`attention` and `last_read_seq`** make the session list one query across all backends.
- **`generation` and `bridge_token_hash`** stop the old sandbox after a move. Its bridge gets the status 410.
- **Fields for many participants are there from the first day**: `project_id`, `visibility`, `session_participants`, `author`, `actor`, `resolved_by`, `payer`, `agent_identity`.
  The first release enforces "owner only". A later release changes the checks, not the tables.
- **The personal project** is automatic. A person who wants one repository and some sessions never sees the word "project".
  A session can go from the personal project to a shared project. It cannot go back.

### Status and attention

The control plane calculates the two values. A client and a bridge do not set them.

| `status` | Meaning |
| --- | --- |
| `starting` | The sandbox or the bridge is not ready. |
| `idle` | No turn runs. The queue is empty. |
| `running` | A turn runs. |
| `paused` | The session has no sandbox. A prompt starts one. |
| `moving` | A move is in progress. |
| `failed` | The last turn or the runtime failed. |
| `archived` | The session is read-only. |

| `attention` | Meaning |
| --- | --- |
| `none` | Nothing to do. |
| `approval` | A request for an approval is open. |
| `input` | A question is open. |
| `review` | A turn ended and the owner did not read it. |
| `error` | A failure needs a person. |

The session list shows four groups: Waiting (approval, input), In progress, Review, and Idle.
Each row shows the backend. This list is the main page of the application.

### Session modes

- A `terminal` session is what sand has today: a sandbox with `sand-session` and a terminal.
  The control plane makes a `terminal` session record for each existing sandbox. Thus the list is complete on the first day.
- A `chat` session has a bridge and an event log.
- The first releases do not show one harness process in the two modes at the same time. [proposal]
  A chat session can open a second shell in its sandbox as a terminal view.

Phase 1 makes the `terminal` sessions from the sandbox records. The key is `native_key = sandbox:<sandbox ID>`.
Before each list (`GET /v1/sessions` and the start of `GET /v1/stream`), the control plane compares the sessions with the records:
a new record gets a session, a changed state changes the status (`running` gives `idle`, `lost` gives `failed`, the other states give `paused`),
and a removed record archives its session. The history stays.
A change of a record between two lists shows in the list stream only at the next list. [limitation of the preview]

### Session history, search, and capture

The owner decided that a person can look back at sessions that do not run now (decision 14). [proposal] for the design below.

**History.** The `events` and `items` tables are the history. The control plane does not delete them when a sandbox stops.
An ended session has the status `paused` or `archived`. The UI opens it read-only, and a person can resume it (section 10).
No second store is necessary for the first release. The store is SQLite, as for the other tables.

**Search.** The control plane keeps a text index of the items:

- SQLite: an FTS5 table `item_text(session_id, item_id, kind, text)`. The reducer writes it in the same transaction as `items`.
- The index holds the text of messages, the commands and paths of tool calls, and the start of each tool output. It does not hold full tool output.
- `GET /v1/search?q=&project=&harness=&before=` gives the matching items with a snippet. It applies the same read access as `GET /v1/sessions/{id}`.
- The CLI gets `sand sessions search` as the first client. An agent can call the same command.
- A tool that a harness calls directly (a skill, or one MCP tool of sand) comes later and needs a decision of the owner. It is not an MCP gateway.
- Embeddings and semantic search come later. The text index comes first because it needs no model provider.

**Capture of sessions outside the bridge.** A person also runs a harness with no bridge: on the workstation, or in a `terminal` session.
These sessions go into the same history:

- A session record has a `source` column: `bridge` (the bridge sends the events live) or `capture` (a capture client sends them after the work).
- `sand capture` reads the native session files of a harness. Spike 0.3 found the files: OMP `~/.omp/agent/sessions/<dir>/*.jsonl`, Claude Code `~/.claude/projects/<dir>/<id>.jsonl`.
- It converts the records into adapter events with the same code that the chat adapter uses. Thus each harness has one converter for the live interface and the native file. [not verified] that one converter is sufficient for the two inputs.
- It sends them with `POST /v1/sessions/import` in parts. The key of a part is the harness, the native session ID, and the byte offset. A repeat of a part changes nothing.
- It finds the project from the Git remote of the work folder.
- Triggers: a hook of the harness at the end of a turn (for example the Claude Code `Stop` hook), or `sand capture --watch`. [not verified] OMP has a similar hook.
- In a sandbox, the capture client uses the control path of the proxy, as the bridge does. No credential goes into the sandbox.
- A captured session can resume in a sandbox with the native files (spike 0.3). This gives a move from the workstation to the cloud. [not verified]

**Risks.** Transcripts contain secrets. Search makes this risk larger, because one query reads many sessions.
Open item 10 (retention and read access) must have a decision before search covers a shared project.
The capture client removes known secret formats before it sends a part. [not verified] how complete this removal is.

**Other products.** The owner named Pi durable sessions, DeltaDB, entire.io, and SQLite as examples. The team did not yet compare them. [not verified]
The control plane tables are the source of truth. A later export can send the history to one of these products.

## 7. The bridge

`sand-bridge` is a TypeScript program that `bun build --compile` makes into one binary. It is in the base image (a new recipe number).
It starts the harness through an adapter, and it holds the connection to the control plane.

### The connection [proposal]

```
The transport: SSE and POST (see "The connection and credentials outside" below)
  Authorization: Bearer <sandbox token of this generation>
  401, 403, 404, 410: the bridge stops.  Other failures: try again after 2 s to 15 s.
  Except 401 egress_ticket_replaced (the egress rules of the sandbox changed and its egress still sent the
  ticket before them; docs/agent-identity.md): connect again, spool kept, for at most the reconnect window.

bridge -> control plane
  hello          {harness, harnessVersion, capabilities, native?, resumeFromBridgeSeq}
  boot           {phase, status}
  heartbeat      {}                               each 30 s; stale after 90 s
  event          {bridgeSeq, promptId?, event}    durable
  draft          {promptId, itemId, text}         not durable; the full text until now
  command.result {commandId, ok, error?}

control plane -> bridge
  welcome        {ackedBridgeSeq}
  ack            {bridgeSeq}                      cumulative
  prompt.start   {commandId, promptId, content, attachments, author}
  prompt.steer   {commandId, promptId, content}   only with the capability
  turn.interrupt {commandId}
  request.resolve{commandId, requestId, resolution}
  configure      {commandId, model?, mode?, thinking?}  the values come from SessionConfigState
  checkpoint     {commandId}
  shutdown       {commandId, reason}
```

The rules:

- The bridge gives each durable event a `bridgeSeq` and writes it to a spool file in `/state/sand/bridge`.
  It removes an event from the spool only after the `ack`. After a new connection, it sends all events after `ackedBridgeSeq`.
- The control plane gives the session sequence number (`seq`). The bridge does not.
- The text of the agent goes as `draft` frames while it grows. The log gets one event with the full text at the end.
  This keeps the log small.
- The bridge sends exactly one end event for each turn, on each path. It closes open tool calls and open requests first.
  The adapter must close open tool calls itself. `omp acp` does not close a tool call after `session/cancel`. `omp --mode rpc-ui` closes it (spike 0.1).
- An approval can come with no tool call ID (OMP). The adapter connects the approval to the last tool call that started.
  If it cannot find the tool call, the request has no tool call. Two tool calls that run in parallel break this rule. That case needs a decision.
- The bridge token is valid for one sandbox generation and only for `/bridge/*`.
- After `hello`, the control plane sends the prompt in progress again if the turn did not start. Thus the bridge must ignore a `prompt.start` with a `promptId` that it knows, and send `command.result` with `ok: true`. (Phase 1, tested with the fake bridge.)
- The control plane writes the user message of each prompt (`u_<promptId>`) when the prompt starts. The store drops a `user_message` item from the bridge that has the `promptId` of a prompt of this session. A user message with no known prompt stays, for example a prompt that a person typed in a terminal. (Phase 1, tested with the three recorded files.)
- The store does not write `item.text.delta` events to the log. The text goes as `draft` frames, and the full text comes in one `item.upsert`.

### The connection and "credentials outside"

A sandbox with the credentials outside can use only some paths of the control plane.
Add `/bridge/*` to the egress policy of a cloud sandbox and to the rules of the Docker proxy container.

Spike 0.5 (`docs/research/spike-bridge-transport.md`) tested the Docker proxy container:

- An SSE stream goes through the control path of the proxy with no buffer. It stayed open for 300 seconds. The proxy added the token.
- A POST with a body of 20 KB goes through. The proxy reads the full body before it sends it.
- A WebSocket does not go through. The proxy sends the control path with `fetch` and removes the `Upgrade` header.

Thus the first transport of the bridge is two HTTP connections, not a WebSocket:

```
GET  /bridge/v1/sessions/{sessionId}/commands      SSE: control plane -> bridge (welcome, ack, commands)
POST /bridge/v1/sessions/{sessionId}/events        bridge -> control plane (hello, boot, heartbeat, event, draft, command.result)
```

The messages stay as the list above shows. A POST can carry a batch of messages. The answer of a POST carries the `ack`.
A WebSocket can come later, if the proxy gets an Upgrade passthrough on the control path. [not verified]
[not verified] The Azure egress policy with `Partial` and `Full` inspection, and the ingress of Azure Container Apps. Spikes 0.4 and 0.5 are prepared, but did not run.

### The cloud sandbox must stay awake

Azure stops a sandbox after 15 minutes with no request. A turn can be longer than that.
[not verified] It is not known whether the outbound connection of the bridge counts as a request.
Phase 0 tests this. If it does not count, the control plane sends a request to the sandbox while a turn runs.

## 8. The harness adapter

One adapter for each harness. The interface [proposal]:

```ts
interface HarnessAdapter {
  readonly harness: string;                       // "omp" | "claude" | ...
  start(opts: StartOptions): Promise<StartResult>;
  send(cmd: AdapterCommand): Promise<void>;       // rejects if the capability is absent
  onEvent(listener: (e: AdapterEvent) => void): () => void;
  stop(): Promise<void>;                          // stops the process; keeps the native session
  exportNative?(): Promise<NativeExport>;         // for a checkpoint and a move
  importNative?(data: NativeExport): Promise<NativeHandle>;
}

interface StartOptions {
  cwd: string;
  resume?: NativeHandle;
  model?: string; mode?: string; thinking?: string;
  systemPromptAppend?: string;
  env?: Record<string, string>;
}
interface StartResult { capabilities: Capability[]; native: NativeHandle; config: SessionConfigState }
interface NativeHandle { harness: string; version: 1; data: unknown }   // opaque to the control plane

type AdapterCommand =
  | { type: "prompt"; promptId: string; delivery: "queue" | "steer"; text: string; images?: ImageRef[] }
  | { type: "interrupt" }
  | { type: "request.answer"; requestId: string; decision: RequestDecision }
  | { type: "configure"; model?: string; mode?: string; thinking?: string };

type Capability =
  | "prompt.image" | "prompt.steer" | "prompt.command"
  | "session.resume" | "session.replay" | "session.configure"
  | "permission" | "question" | "plan.approval"
  | "todo" | "subagent" | "usage.tokens" | "usage.context" | "compaction"
  | "prompt.queue" | "subagent.events" | "config.thinking" | "background_jobs";
```

`exportNative` and `importNative` carry these files (spike 0.3, `docs/research/spike-native-resume.md`):

- OMP: the tar file of `omp session pack <session file>`. It has the `.jsonl` file, the artifacts, `blobs/`, `changes.jsonl`, and a manifest.
  `importNative` runs `omp session unpack <tar> --cwd <work folder>`. The adapter then starts with `--resume <id>`.
- Claude Code: `~/.claude/projects/<folder>/<id>.jsonl` and `~/.claude/tasks/<id>/`. The adapter then starts with `--resume <id>`.
  Do not use `--continue`: it finds only the sessions of the current folder.
- Both: the session ID. Do not carry the gateway files, `~/.claude.json`, the OMP databases, or the native code. Sand writes the gateway files for each sandbox.
- A session with three turns was 0.7 MB to 1.6 MB. One long command output can add more than 1 MB.

This is a new interface in the bridge. The existing `HarnessAdapter` in `src/harness/registry.ts` (name, title, `sessionArgv`, `loginHint`, `turn`) stays for `terminal` sessions.
Give the new interface a different name in the code (for example `ChatAdapter`) to prevent confusion.

### The events of an adapter

```ts
type AdapterEvent =
  | { type: "turn.started";   turnId: string; origin: "prompt" | "agent"; promptId?: string }
  | { type: "turn.completed"; turnId: string; stopReason: "end" | "max_tokens" | "refusal" | "other" }
  | { type: "turn.failed";    turnId: string; message: string; code?: string }
  | { type: "turn.canceled";  turnId: string }
  | { type: "item.text.delta"; itemId: string; kind: "assistant" | "reasoning"; text: string }
  | { type: "item.upsert";     item: Item }
  | { type: "request.opened";  request: AgentRequest }
  | { type: "request.closed";  requestId: string; outcome: "allowed" | "denied" | "answered" | "canceled" }
  | { type: "usage"; scope: "call" | "turn" | "session"; model?: string; inputTokens?: number; outputTokens?: number;
      cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number; contextUsed?: number; contextSize?: number }
  | { type: "session.settled" }                                         // no background work runs
  | { type: "config.changed"; config: SessionConfigState }
  | { type: "native.changed"; native: NativeHandle }
  | { type: "git.state"; repo: string; branch: string; headSha: string; dirty: boolean }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "runtime.exited"; code: number | null; message?: string };

type Item =
  | { kind: "user_message"; id: string; text: string }                 // the control plane adds the author
  | { kind: "assistant_message" | "reasoning"; id: string; text: string }
  | { kind: "tool_call"; id: string; name: string; status: "running" | "completed" | "failed" | "canceled";
      detail: ToolDetail; error?: string; parentItemId?: string }
  | { kind: "todo"; id: string; entries: { text: string; group?: string; status: "pending" | "in_progress" | "completed" }[] }
  | { kind: "subagent"; id: string; agent?: string; title?: string; parentItemId?: string; native?: NativeHandle;
      status: "running" | "completed" | "failed" | "canceled" }
  | { kind: "background_job"; id: string; label: string; parentItemId?: string;            // [proposal]
      status: "running" | "completed" | "failed" | "canceled" }
  | { kind: "compaction"; id: string; status: "running" | "completed" };

interface AgentRequest {
  id: string;
  toolCallItemId?: string;        // optional: OMP sends an approval with no tool call ID
  kind: "permission" | "question" | "choice" | "plan";
  title: string;
  options?: string[];             // for "choice"
  allowOther?: boolean;           // for "choice": a free text answer is permitted
  questions?: { id: string; header?: string; text: string; options: string[]; multiSelect: boolean }[];  // for "question"
}
type RequestDecision =
  | { type: "allow_once" } | { type: "allow_session" } | { type: "deny"; message?: string }
  | { type: "answer"; values: string[][] };   // one list of values for each question

interface SessionConfigState {
  model?: string; mode?: string; thinking?: string;
  models: { id: string; label: string; resolved?: string; effortLevels?: string[] }[];   // configure accepts an alias or the full ID
  modes?: string[]; thinkingLevels?: string[];
}

type ToolDetail =
  | { type: "shell";  command: string; cwd?: string; output?: string; exitCode?: number }
  | { type: "read";   path: string }
  | { type: "edit";   path: string; diff?: string }
  | { type: "write";  path: string }
  | { type: "search"; query: string; resultCount?: number }
  | { type: "fetch";  url: string }
  | { type: "other";  title?: string; input?: unknown; output?: unknown };
```

The bridge changes `item.text.delta` events into `draft` frames and one `item.upsert` at the end.
An item with the kind `subagent` has child items that point to it with `parentItemId`.
The status of a subagent is separate from the status of the tool call that started it. A subagent can continue after that tool call ends.
A `usage` event with the scope `call` gives the tokens of one model call (OMP `rpc-ui`). The reducer adds them up for the turn.
With the scope `turn` (ACP), `inputTokens` does not include the cache.
Claude Code: the scope `turn` comes from `result.usage`, and the scope `session` comes from the context usage.
The session totals of the web panel (`packages/client-core/src/usage.ts`) add the `call` and `turn` events of the full log; the snapshot has the fold up to `lastSeq` (`usage`), and the client adds the stream events after it. A `session` event with tokens (OMP `get_session_stats`) is used only when the log has no `call` or `turn` event. `inputTokens` of an event is the uncached input; the panel shows the input with the cache reads and cache writes, and the cache reads apart. The requests of GitHub Copilot (a subscription) count 0 USD, as in `sand usage`.

The notes for Claude Code (spike 0.2):

- `turn.started` has `origin: "agent"` for a turn that Claude Code starts itself, when a subagent or a background task ends.
  The adapter must not treat the end of that turn as the end of a user turn.
- A suggestion "for the session" in a permission request becomes `allow_session`. The adapter does not offer rules that write to the settings files.
- Claude Code has no to-do event. The adapter makes the list from the TaskCreate and TaskUpdate tool calls, and sends the full `todo` item after each call.
- `subagent`: `parentItemId` is the Agent tool call, `agent` is `subagent_type`, and `native` holds `task_id`.
- `background_job`: only when `is_backgrounded` is `true`. A Bash command in the foreground is also a task in Claude Code.
- A steer uses the priority `next`. The priority `now` stopped the turn and gave two results for one prompt.
The full definition, with the reasons, is in `docs/research/source-study-paseo-adapters-and-acp.md`.

### ACP or the native interface

The Agent Client Protocol (ACP) is a stdio protocol between a client and an agent.
`omp acp`, `copilot --acp --stdio`, and Cursor `agent acp` speak it. Claude Code needs the adapter `claude-agent-acp`.

One ACP adapter could serve four harnesses. But Paseo uses ACP only for Copilot and Cursor.
For Claude Code and OMP it uses the native interfaces (the Claude Agent SDK, and `omp --mode rpc-ui`), because ACP gave no subagents, no structured questions, no compaction events, and no token counts for each turn.

The decision comes from a spike for each harness in phase 0, not from this document.
The spike measures: prompt, tool call, approval, question, subagent, resume after a process restart, cancel, usage.

Spike 0.1 (`docs/research/spike-omp-interface.md`) chose `omp --mode rpc-ui` for OMP.
ACP in OMP gives no child events of a subagent, sends approvals through two channels, and leaves a tool call open after a cancel.
`omp --mode rpc` is not sufficient: with no tool UI, the model does not use the `ask` tool.
The adapter must start OMP with `--approval-mode always-ask`. The default mode `yolo` sends no approvals.
The adapter interface changed only as the types above show (`AgentRequest`, `usage.scope`, `subagent`, `background_job`).

Spike 0.2 (`docs/research/spike-claude-interface.md`) chose the Claude Agent SDK `query()` for Claude Code,
with `pathToClaudeCodeExecutable` set to the Claude Code binary of the image. The fallback is
`claude -p --input-format stream-json --output-format stream-json`. The two gave the same events.
`claude-agent-acp` is not sufficient: the to-do tools were absent, each subagent ran async (the turn ended before the child), it gives only model aliases, and it is 756 MB.
[not verified] The license of the SDK permits sand to put the SDK into the `sand-bridge` binary. If not, the adapter uses `stream-json`.

### Gaps in the adapter events

The converters of OMP and Claude Code (phase 1) found these gaps in the events of this section. They are not changed yet. [proposal: change them in phase 2]

- `assistant_message` and `reasoning` have no `parentItemId`. The text of a subagent cannot go under its subagent item.
- A tool call has no delta event for its output (`item.output.delta`). A long command shows its output only at the end.
- Each question of a `question` request needs its own `allowOther`.
- The `diff` of an `edit` detail needs a format field: the line format of OMP or a unified diff.
- OMP cannot take the `message` of a `deny` answer.
- The usage of a subagent needs a mark, so that the total does not count it two times.
- No field offers `allow_session` or the `permission_suggestions` of Claude Code.
- No field holds the text of a plan.
- The `read` detail has no output and no line range.

## 9. The client API (proposal, not a live route inventory)

The paths are under the existing prefix `/v1`. All paths need an Entra token in the `Authorization` header. [proposal]

```
GET    /v1/sessions?group=&backend=&project=&sandbox=  list, optionally filter to one sandbox; owner/via scope still applies
POST   /v1/sessions                                  {project?, repos, harness, backend, environment?, prompt?, approvalMode?: "auto"|"ask" (default "auto")}
GET    /v1/sessions/{id}                             snapshot: session, queue, open requests, last N items, lastSeq, usage (totals up to lastSeq)
PATCH  /v1/sessions/{id}                             title, archive, project
GET    /v1/sessions/{id}/items?before=&limit=        older items
GET    /v1/sessions/{id}/items/{itemId}              the full output of one tool call
POST   /v1/sessions/{id}/prompts                     {clientRequestId, content, attachments?, intent}
DELETE /v1/sessions/{id}/prompts/{promptId}          cancel a prompt in the queue
GET    /v1/sessions/{id}/prompts/{promptId}/wait?timeout=<s> long-poll until its turn ends (max 25 seconds)
POST   /v1/sessions/{id}/interrupt                   {clientRequestId}
POST   /v1/sessions/{id}/requests/{requestId}        {clientRequestId, resolution}
POST   /v1/sessions/{id}/configure                   {clientRequestId, model?, mode?, thinking?}
POST   /v1/sessions/{id}/approval-mode               {clientRequestId, approvalMode: "auto"|"ask"}
POST   /v1/sessions/{id}/pause | /resume             {clientRequestId}
POST   /v1/sessions/{id}/move                        {clientRequestId, targetBackend}
POST   /v1/sessions/{id}/read                        {seq}

POST   /v1/sessions/import                           {harness, nativeSessionId, offset, events[], repo?, cwd?} from `sand capture`
GET    /v1/search?q=&project=&harness=&before=       items that match, with a snippet (section 6)

GET    /v1/sessions/{id}/stream                      text/event-stream; Last-Event-ID: <seq> or ?after=<seq>
GET    /v1/stream                                    thin events for the list: session.changed {id, statusVersion}

GET    /v1/projects    POST /v1/projects    ...      later
GET    /v1/backends                                  the backends that this person can use, with their state
```
`GET /v1/sessions/{id}` returns `config.approvalMode` and `config.approvalStatus`; the session stream emits each pending/applied/rejected change as `config.choice`. Selecting `auto` allows any open tool-approval request; agent questions remain requests for the person. If the bridge is disconnected, the mode stays pending and applies at the next bridge start.

The rules of the stream:

- A durable event has `id: <seq>` and `event: <type>`. A `draft` frame has no id and a client does not get it again.
- The server sends `event: heartbeat` each 15 seconds.
- The server sends `event: resync` when the gap is too large. The client then gets the snapshot again.
- The server sends `event: auth.expiring` and closes the stream when the token expires. The client gets a new token and connects with its cursor.
- The server sends `event: server.restart` when it gets SIGTERM.
- A client ignores an event type that it does not know, and it still moves its cursor.

The rules of the commands:

- Each POST has a `clientRequestId`. The control plane keeps the result in `command_receipts`. A repeat gets the same result.
- A client never sends a command again because a stream connected again.

The browser reads the stream with `fetch` and a `ReadableStream`, because `EventSource` cannot send an `Authorization` header.
The existing terminal keeps its WebSocket with a ticket.

[not verified] The ingress of Azure Container Apps can buffer an SSE stream, and it has a request limit of 240 seconds.
Phase 0 tests this. If SSE does not work, the client uses a WebSocket with a ticket and the same frames.

**One copy of the control plane.** The control plane sends events to the streams from its memory.
This is correct only with one copy, which is the rule today (one writer for SQLite).
A later release with more copies needs routing by session (or another fan-out).

## 10. Checkpoint, pause, resume, and move

A checkpoint is the base of pause, resume, and move. [proposal]

- At the end of each turn, the bridge makes a snapshot commit for each repository. It uses a temporary index (`GIT_INDEX_FILE`)
  that starts as a copy of `.git/index`, then `git add -A`, `git write-tree`, and `git commit-tree`.
  The commit includes tracked, staged, unstaged, and untracked files. It does not include ignored files.
  It does not change the branch, HEAD, the index, or the work tree of the user. Spike 0.6 verified this (`docs/research/spike-checkpoint-ref.md`).
  Do not start the temporary index with `git read-tree HEAD`: Git then hashes all files again (13.8 s compared with 0.8 s on a repository of 97,000 files).
- Each checkpoint has two commits: I (the index of the user) and W (the work tree). The parents of W are HEAD, I, MERGE_HEAD (if there is one), and the previous checkpoint of the session.
  The previous checkpoint must be a parent. If not, each push sends again all files that are new since the base commit.
- The bridge pushes W with `git push --no-verify` to a hidden ref for each checkpoint, for example `refs/sand/checkpoints/<session>/<seq>`.
  The push uses the Git path of the control plane, as each Git operation does. The Git path permits this ref today, with no code change (spike 0.6).
  `--no-verify` is necessary: the pre-push hook of Git LFS made the push fail.
- On a repository of 97,000 files, a checkpoint with 10 changed files took about 0.7 s, and the push about 0.2 s and 2.5 KB.
- The bridge sends the native session files of the harness to the control plane (`exportNative`).
- The end event of the turn has the base commit, the checkpoint ref, and the tree of W.
- The setup script of the environment makes the ignored state again (dependencies, build output).
- A checkpoint does not include: ignored files, the content of Git LFS files (only the pointer), the changes in a submodule (only its commit),
  and the conflict stages of a merge. The UI says this before a move.

Where the hidden refs go is an open item: the repository of the user, or a store that the control plane holds.
The repository of the user works today. But each person with read access sees the refs, and a checkpoint can contain untracked files with secrets.
The recommendation of spike 0.6: a store of the control plane as the default, and the repository of the user as an option for each project.
Entire pushes to the remote of the user by default; some companies will not accept that. See `docs/research/source-study-deltadb-delta-entire.md`.

**Pause**: the control plane sends `checkpoint`, then stops the sandbox. The session stays in the list with the status `paused`.

**Resume**: a prompt to a paused session starts a new sandbox generation, restores the checkpoint, and starts the harness with `resume`.

**Move**: pause, then resume on a different backend. The UI says what a move does not carry:
running processes, ignored files, open ports, shell history, and a turn in progress.

- Cloud to cloud and Docker to cloud: the control plane can do the full move.
- Cloud to Docker: the control plane cannot start a container on a workstation.
  The `sand` CLI on the workstation does that step. The UI shows the command. The local agent (`docs/host-agent.md`) can make a new Docker sandbox on the workstation, but a move to it is not built.
- A workstation that is off shows its sessions as "not reachable", with the last state that the control plane has.

### The local agent on a workstation

Today the `sand` CLI makes and starts the Docker sandboxes. The web UI can only use a Docker sandbox that runs and has a `sand-link` endpoint (`sand agent <name>`).
The local agent lets the UI make, start, stop, and delete Docker sandboxes with no CLI command. It is built as a preview: the design of the build is `docs/host-agent.md`. A move to or from a workstation is not built.

- [decided] The agent runs as a service of the user: a scheduled task at sign-in on Windows, a launchd agent on macOS, `systemd --user` on Linux.
  It needs no administrator rights. The user turns it on (for example `sand host enable`) and off. A computer with no agent works as it does today.
- [decided] The connection uses iroh, as `sand-link` does in a sandbox. The agent is an iroh endpoint with its own protocol (ALPN, for example `sand/host/1`),
  and the control plane connects to it with its `Link` client. The workstation needs no open port: iroh connects directly where it can, else through a relay.
  - [decided] 2026-12-13, the build: the control plane and the agent use the iroh library (`@number0/iroh`), not the `Link` client. `sand-link` dials only `sand/terminal/1`, and it is not in the release of `sand` for computers. The reasons are in `docs/host-agent.md`, section 3.1.
  The agent allows only the endpoint of the control plane, as the allow file of `sand-link` does.
  The control plane shows the Docker backend of the workstation as "online" while it can reach the endpoint.
  - [not verified] iroh works on a company network that blocks UDP. The relay then carries the traffic over HTTPS.
  - [decided] 2026-11-25: all iroh tools (`sand-link` and the local agent) use the public relays of n0 for now. The traffic is encrypted end to end, thus a relay cannot read it. A relay of our own is a later decision.
- [decided] The agent accepts only a fixed list of operations: make a sandbox from an allowed image, start, stop, delete, and start `sand agent`.
  It accepts no Docker arguments, no mounts, and no commands from the control plane. Thus a person who controls the control plane cannot run any program on the workstation.
- [decided] Each workstation has its own identity. The person signs in with Entra one time to register the workstation, and the agent gets a token for that workstation only.
  There is no personal login and no manual PAT on the workstation. The person can revoke a workstation in Settings.
- [decided] Local sandboxes continue to work with no control plane (DEC-6 in `docs/requirements.md`). The agent only adds the start from the web.

Until an agent of the person is online, the UI shows the CLI command for a Docker sandbox that does not run.

OMP and Claude Code resume from session files that were copied to a new sandbox with a different host name and a different user ID.
Spike 0.3 tested this (`docs/research/spike-native-resume.md`). `sand move` restores the session from its last checkpoint (`docs/session-state.md`, section 5); it copies no archive.

- The work folder must be at the same path, or the adapter must use `omp session unpack --cwd` (OMP) or `--resume <id>` (Claude Code).
- The checkpoint must carry the workspace changes and the session files of the same turn, as one unit.
  An agent that resumes without its workspace changes says that it made them. It finds the problem only when it looks at the files.
- A resume does not carry running processes, background jobs, or the `eval` state of OMP. The first prompt after a resume tells the agent this. [proposal]
- A turn in progress is lost. OMP `--restore` can continue it, but only in a terminal. [not verified] A restore through `omp --mode rpc-ui`.

## 11. Identity, access, and the admin surface: current state and proposal

- A person signs in with Entra, as today. The web application uses the PKCE flow in the browser.
- Sand session records and transcripts are owner-scoped. Project membership and shared work belong to a service; a service still sees each person only through their own Sand sessions.
- The earlier proposal for a team agent with a separate identity is not implemented. A service that starts work for a person uses its app-only Sand token with `x-sand-on-behalf-of`; there is no project-level inference account.
- Service callers are implemented when configured through `SAND_SERVICES`; delegated and app-only modes are restricted to explicit routes. See `docs/service-callers.md`.

**The original admin-surface proposal** was a second surface on the same API, not a second service. The current Sand admin UI is **Settings → Users** and uses configured administrators with delegated user authentication.

- The proposal put paths under `/v1/admin` and required API-side authorization. Current routes enforce the configured admin-user list; they do not use the proposed Entra app role.
- The proposal included CLI commands `sand admin sessions`, `sand admin sandboxes`, `sand admin revoke`, and `sand admin audit`; those commands are not implemented.
- The admin page is now implemented in Sand Settings.

## 12. The web application

The old page has been removed. The Sand app is served under `/app/`; both apps use the shared `@sand/ui-session` shell. See [web](web.md) for current behavior and routes.

### Original package and page proposal (historical; not current workspace layout)

Proposed at the time:

- Three packages in the repository:
  - `contracts`: zod schemas of the REST bodies, the stream events, and the bridge messages. The control plane, the bridge, the CLI, and the client use it.
  - `client-runtime`: the stream connection with reconnect, the transcript reducer, the command queue with `clientRequestId`. It has no UI code.
  - `web`: the application.
- The application is a single-page application that the control plane serves as static files. It has a build step.
  It has no server of its own. The control plane is the API.
- It is a PWA, so a person can install it on a phone.
- It has its own transcript store. It does not use a chat hook that makes one request for each message (for example `useChat`),
  because a sand session is long, has many clients, and belongs to the server.
- It makes a list of long transcripts virtual, and it gets the full output of a tool call only on demand.
- It works on a phone screen first: one column, the list and the chat as separate pages.

The current packages and apps are listed in [docs/monorepo.md](monorepo.md); current routes are in [docs/web.md](web.md).

The framework is React 19 [decided 2026-11-25]. The table below shows the options that the team compared.

| Option | For | Against |
| --- | --- | --- |
| React 19 + Vite | The most ready parts for this work: shadcn AI components (message, tool, approval, queue, plan) as source files, Streamdown, `@pierre/diffs`, assistant-ui, TanStack Router, Query, and Virtual. T3 Code, Jean, and Open-Inspect all use React, so their code is a direct reference. Agents write it well. | The largest runtime. Stream text needs care to prevent slow renders. |
| Solid 2 | Fine-grained updates fit a stream of small changes. Small bundle. | Version 2 is new. Fewer ready parts; the team writes the chat parts itself. |
| Svelte 5 | Small bundle, simple code. | Fewer ready parts for agent chat and diffs. |
| Vue 3 | Mature. | No clear gain here; fewer agent chat parts than React. |
| GPUI | Very fast native UI in Rust, from the makers of Zed. | It does not meet decision 4: a phone browser must work first. [not verified] its web target is not ready for production. The team writes TypeScript; the bridge and the control plane are TypeScript. |
| Solid 2 (measured in spike 0.7) | The fastest in spike 0.7. The initial JS is 64.7 KB gzip. | Version 2.0.0 was released on 2026-11-17. No virtual list for variable heights, no Markdown component, no shadcn. The team writes these parts. |

The stack is React 19 + Vite + TanStack Router, Query, and Virtual + Tailwind 4 + shadcn [decided 2026-11-25], with no Streamdown.
The reason is time: the parts exist as source files that the team owns, and three reference products use the same stack.
`client-runtime` has no framework code, so a later change of the framework replaces only `web`.
GPUI is an option for a later native desktop application on the same API, if the team wants one. It is not the first client.

Spike 0.7 (`docs/research/spike-web-stack.md`) measured a chat view with 5,000 items in a desktop browser and in a phone emulation (not a real phone):

- The transcript does not use Streamdown. Streamdown adds about 125 KB gzip to the initial JS and makes the render slower:
  at a 4x CPU throttle, the first render took 1,121 ms with Streamdown and 744 ms without it.
- The transcript uses a Markdown renderer with a cache for each block (`remend` + `marked` + DOMPurify). This renderer is in `client-runtime` and has no framework code.
- With this renderer, React met all targets of spike 0.7 on the desktop and in the 4x phone emulation, except the scroll stress test at 4x (p95 40 ms, target 33 ms).
- Solid 2 was faster by a small margin (scroll at 4x: 0.4 % slow frames, compared with 2.1 %). Solid 2 is new, and its parts do not exist yet.
- If a real phone shows that the scroll is not smooth, the team measures the Solid view of spike 0.7 on the same phone.
- The diff view is `@pierre/diffs` (Apache-2.0). It loads only when a person opens a diff: about 205 KB gzip for the first diff.

The owner selected React on 2026-11-25. A design prototype with mock data is on the branch `ui-mock` (folder `web/`) so that the owner can judge the look before phase 3.

### Later shells

- Phone: the installed PWA first. Capacitor around the same bundle when push notifications or a store entry are necessary.
- Desktop: the browser first. Electron or Tauri around the same bundle later, or a native GPUI client on the same API.
- Do not start a second UI in React Native.

[not verified] The original MSAL.js test plan is superseded: the apps use the shared Entra sign-in code, not MSAL.js. Token renewal in an installed PWA still needs device verification.

### The proposed pages of the first release (historical; see current routes in `docs/web.md`)

1. **Sessions**: the list in four groups, with the backend, the repository, the harness, and the unread mark for each row. A filter for the backend and the project.
2. **New session**: repository, backend, harness, environment, first prompt.
3. **Session**: the transcript, the composer (queue or steer), open requests at the top, the status, the buttons Interrupt, Pause, and Move.
4. **Terminal**: the xterm.js view of a `terminal` session, or of a second shell in a `chat` session.
5. **Settings**: the account, the backends that the person can use, the sign-out.

## 13. What stays, and what changes

| Part | Result |
| --- | --- |
| The control plane (`src/control/`) | Stays. It gets the session tables, the `/v1/sessions` paths, the streams, and the `/bridge` path. |
| The store (SQLite + Litestream) | Stays. New tables. The event log makes the database larger; measure it in phase 1. |
| Sandbox tokens | Stay. A bridge token is a sandbox token with one generation and one path scope. |
| Credentials outside the sandbox | Stay. `/bridge/*` goes into the egress rules. |
| `sand-session` and the terminal | Stay for `terminal` sessions and for the second shell. |
| `sand-link` (iroh) | Stays for the terminal from a workstation. The chat path does not use it. |
| `sand send`, `sand wait`, `sand result` (preview) | Later they become clients of the session API. The folder `/state/home/.sand/turns` goes away then. |
| `sand move` | A restore from the last checkpoint of the chat session (`docs/session-state.md`, section 5). The archive move is removed. |
| `src/web/index.html` | The new application replaces it. |
| `src/harness/registry.ts` | Stays for terminal sessions. The chat adapters are new, in the bridge. |
| The base image | New recipe number: it gets `sand-bridge`. |
| `docs/stable-surface.md` | All new parts start as "preview". |

## 14. What the team learned from other products

| Product | What sand takes | What sand does not take |
| --- | --- | --- |
| Paseo (Apache-2.0) | The shape of the adapter interface, the capability list, the tool call types, the native command sets of Claude Code and OMP. | The daemon, the one-owner model, the timeline in memory. |
| Open-Inspect (MIT) | The prompt queue with two unique indexes, the bridge that connects out, the heartbeat, the Git credential helper, author = person and committer = bot. | The event table that it updates in place; the one database for each session. |
| T3 Code (MIT) | Commands with receipts, snapshot + replay after a sequence number, the packages `contracts` and `client-runtime`. | A second UI in React Native. |
| Jean (Apache-2.0) | The list groups Waiting, In progress, Review, Idle; many servers in one list. | A status that the client calculates. |
| Hoplite (closed) | The author on each message, steer or queue, SSE with a cursor, `draft` frames, roles. | Nothing from code; only public documents. |
| Entire (CLI is MIT) | A checkpoint for each turn on a hidden ref; one ref for each checkpoint. | Transcripts pushed to the remote of the user by default. |
| Delta and DeltaDB (closed; the plugin is AGPL) | The idea: the conversation and the code state belong together. | CRDTs; any code. |
| Warp Oz, Claude Code on the web | The words and the limits of a hand-off between a local and a cloud runtime. | A hand-off that only one vendor cloud supports. |

## 15. Open items

Phase 0 of `docs/ui-plan.md` tests the items with the mark [not verified]. The other items need a decision of the owner.

1. [not verified] SSE through the ingress of Azure Container Apps: buffer, and the limit of 240 seconds. Spike 0.4 is prepared and waits for the approval of the owner.
2. A WebSocket from the bridge. Docker proxy container: done in spike 0.5. A WebSocket fails; SSE and POST work. The bridge uses SSE and POST (section 7).
   [not verified] The ingress and the Azure egress policy. The spikes are prepared and wait for the approval of the owner.
3. [not verified] The outbound connection of the bridge keeps a cloud sandbox awake. Prepared in spike 0.5; waits for the approval of the owner.
4. `omp acp` compared with `omp --mode rpc-ui`: done in spike 0.1. The result is `rpc-ui`.
   `claude-agent-acp` compared with the Claude Agent SDK and `stream-json`: done in spike 0.2. The result is the SDK, with `stream-json` as the fallback.
5. Resume of OMP after a process restart in the same sandbox: done in spike 0.1.
   Resume of OMP and Claude Code from session files in a new sandbox: done in spike 0.3. Still open, all [not verified]:
   the use of the OMP `blobs/` and `changes.jsonl`; subagents, `file-history/`, and the permission mode after a resume;
   a smaller Claude Code export without the `api-request` records; an export of only the new bytes of the `.jsonl` file.
6. [not verified] MSAL.js in an installed PWA. Spike 0.8 is prepared as a test plan for one phone and the desktop browsers of the owner. It runs before phase 3, step 4.
7. The license of `@pierre/diffs`: Apache-2.0, done in spike 0.7. The npm field and the LICENSE.md file in the source repository agree.
8. The framework of the web application: React 19 without Streamdown, decided on 2026-11-25. [not verified] The scroll on a real phone.
9. Where the checkpoint refs go: the repository of the user, or a store of the control plane. Spike 0.6 recommends the store of the control plane as the default.
10. How long the control plane keeps events and transcripts, and who can read them. Transcripts can contain secrets. Search (section 6) makes this item more important.
11. The policy for a team agent with many participants (section 11).
12. The identity of a service caller.
13. The local agent of sand on a workstation (section 10). Decided: a service of the user, an iroh connection, a fixed list of operations, an identity for each workstation, and no change for the CLI path. The iroh tools use the public relays for now. Open: the details of the design (plan phase 3b, step 1), and later a relay of our own.
14. A clean-up rule for old checkpoint refs, and a size limit for untracked files before a snapshot. The Git path refuses a request body of more than 64 MB.
15. [not verified] GitHub accepts a push to `refs/sand/*`, and rulesets and push protection do not block it. Test this with a real repository and the GitHub App.
16. If the Git path gets a branch check for a push, it must permit `refs/sand/checkpoints/<session>/*` only for the session of the bridge token.
17. [not verified] The license of the Claude Agent SDK lets sand put the SDK into `sand-bridge` and give the binary to customers. This needs a legal review.
18. [not verified] An install of the SDK with no optional packages (about 750 MB) runs with `pathToClaudeCodeExecutable`.
19. A tool that lets an agent search old transcripts from in a harness: a skill that calls `sand sessions search`, or one MCP tool of sand. The owner decides.
20. [not verified] Compare Pi durable sessions, DeltaDB, and entire.io with the history in the control plane tables.
21. [not verified] Each harness has one converter for its live interface and its native session file (`sand capture`).
