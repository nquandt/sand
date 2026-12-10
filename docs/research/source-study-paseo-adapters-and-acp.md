# Paseo adapters and ACP: source study for the sand harness adapter layer

Date: 2026-11-24. Source: Paseo clone at commit 0a856ab (v0.17.4), read only; nothing was installed, built or run.
Paths below are relative to the Paseo repository root unless they start with `http`.
ACP facts come from `https://agentclientprotocol.com` and the vendor pages named in section 4.

Marking used in this document:

- **[code]** = read in the Paseo source.
- **[spec]** = read in the ACP specification or a vendor document (URL given).
- **[proposal]** = my recommendation for sand. Not a fact.
- **[not verified]** = I could not confirm it.

---

## 1. Normalized timeline model

Files: `packages/protocol/src/agent-types.ts` (590 lines, wire schema), `packages/server/src/server/agent/agent-sdk-types.ts` (967 lines, server superset).

### 1.1 Item kinds [code]

`AgentTimelineItem` is a union on `type`:

| type | fields |
|---|---|
| `user_message` | `text`, `messageId?`, `clientMessageId?` |
| `assistant_message` | `text`, `messageId?` |
| `reasoning` | `text` |
| `tool_call` | `callId`, `name`, `status`, `detail`, `error`, `metadata?`, `agentMessage?` |
| `todo` | `items: {text, completed, id?, status? (pending/in_progress/completed), activeForm?}[]` |
| `error` | `message` |
| `notification` | `level (info/warning/error)`, `message` |
| `compaction` | `status (loading/completed)`, `trigger? (auto/manual)`, `preTokens?` |
| `plugin` | `id`, `pluginId`, `kind`, `version`, `data` |

Things the model does not have: an author field (one user is assumed), a "plan" item (a plan is a tool detail and a permission kind), a usage item (usage travels on stream events), an MCP tool variant.

### 1.2 Tool calls [code]

Status: `running | completed | failed | canceled`. `error` is set only when failed.

`ToolCallDetail` is a union on `type`:

```ts
shell   { command, cwd?, output?, exitCode? }
read    { filePath, content?, offset?, limit? }
edit    { filePath, oldString?, newString?, unifiedDiff? }
write   { filePath, content? }
search  { query, toolName? (search|grep|glob|web_search), content?, filePaths?, webResults?, numFiles?, numMatches?, truncated? }
fetch   { url, prompt?, result?, code?, bytes?, durationMs? }
sub_agent { subAgentType?, description?, childSessionId?, log?, actions?[{index, toolName, summary?}] }
plan    { text }
plain_text { label?, text?, icon? }
worktree_setup { ... }
unknown { input, output }
```

`unknown` is the fallback: every adapter can ship before its tools are mapped. MCP tools land in `unknown` or `plain_text`.

### 1.3 Stream events around the timeline [code]

`AgentStreamEvent` (all carry `provider`): `thread_started`, `turn_started {turnId?}`, `turn_completed {usage?, turnId?, metrics?}`, `turn_failed {error, code?, diagnostic?}`, `turn_canceled {reason}`, `timeline {item, turnId?, timestamp?}`, `usage_updated`, `session_metrics_updated` (full replace), `mode_changed`, `model_changed`, `thinking_option_changed`, `options_changed`, `permission_requested`, `permission_resolved`, `attention_required {reason}`, `provider_subagent {event}`, `background_work {items|null}` (full replace).

`AgentUsage`: `inputTokens?, cachedInputTokens?, outputTokens?, totalCostUsd?, contextWindowMaxTokens?, contextWindowUsedTokens?`.

### 1.4 Streaming representation: append deltas, merged by projection [code]

Files: `packages/server/src/server/agent/agent-timeline-store.ts` (199), `timeline-projection.ts` (789), `agent-stream-coalescer.ts` (291), `docs/timeline-sync.md`.

- Built-in adapters emit **deltas**: each assistant or reasoning chunk is a `timeline` event that holds only the new text. Each event gets its own `seq`.
- The projection merges adjacent rows: assistant rows with the same turn and same (or absent) `messageId`; reasoning rows that are adjacent in the same turn. The merge is concatenation.
- Tool calls are **revisions by `callId`**: every update repeats the item; `mergeToolCallItems` keeps the latest, but an `unknown` detail never overwrites a known one and `metadata` is shallow-merged.
- Plugin items are replaced by identity `pluginId/id`.
- A projected row keeps `seqStart`, `seqEnd`, `sourceSeqRanges`, `collapsed[]`, so a client can advance its cursor past source rows it never renders.
- A coalescer batches live events in a 60 ms window (first event flushes at once; a terminal tool status flushes at once).
- Each item is size-bounded before it is stored or sent: 64 KiB for tool calls, 256 KiB for other items, largest strings cut with a truncation marker.

There is a second style in the same code base. The plugin provider contract (`packages/plugin/src/server/provider.ts`, `public-docs/plugins/providers.md`) asks providers to publish **complete snapshots with a stable item `id`**; the host computes the text suffix itself (`plugin-provider.ts`, about line 2180). So: built-in adapters send deltas, plugin adapters send snapshots by id, and the host converts.

### 1.5 Subagents and background work are side channels [code]

- `provider-subagents/store.ts` (166 lines): events `upsert {id, title?, description?, status?, toolCallId?, cwd?, subtitle?, parentSubagentId?}`, `timeline {id, item}`, `remove {id}`. Each child has its own timeline with its own epoch and seq. The link to the parent is `toolCallId` (the tool call that started it) and `parentSubagentId`.
- `background-work/index.ts`: `{id, kind, description, command?, canStop?}`, sent as a full inventory each time.

---

## 2. Provider interface

File: `packages/server/src/server/agent/agent-sdk-types.ts`, lines 725-967.

### 2.1 `AgentClient` (one per harness) [code]

`createSession(config, launchContext?, options?)`, `resumeSession(handle, overrides?, launchContext?, {purpose: "interactive" | "history"})`, `fetchCatalog()` (models and modes), `isAvailable()`. Optional: `listCommands`, `listControls`, `listImportableSessions`, `importSession`, `archiveNativeSession`, `unarchiveNativeSession`, `getDiagnostic`, `installation`, `shutdown`.

`AgentSessionConfig`: `provider, cwd, systemPrompt?, modeId?, model?, thinkingOptionId?, title?, providerOptions?, toolPolicy?, mcpServers?, internal?`.

### 2.2 `AgentSession` (one per running conversation) [code]

- Turn: `startTurn(prompt, options) -> {turnId}`, optional `steerActiveTurn(prompt, {expectedTurnId, clearPendingPermissions?}) -> {status: accepted | unavailable}`, `interrupt()` (idempotent; resolves when the foreground turn can no longer run), `close()` (release the runtime, keep the native session).
- Events: `subscribe(cb)`, `streamHistory(): AsyncGenerator<AgentStreamEvent>` (replay of provider history as normal events).
- Permissions: `getPendingPermissions()`, `respondToPermission(requestId, response) -> {followUpPrompt?} | void`.
- Settings: `getAvailableModes`, `getCurrentMode`, `setMode`, optional `setModel`, `setThinkingOption`, `applyOptions`.
- Persistence: `describePersistence() -> AgentPersistenceHandle {provider, sessionId, nativeHandle?, metadata?}`.
- Optional: `listCommands`, `revertConversation/Files/Both`, `stopBackgroundWork`, `canStopRuntime`, `tryHandleOutOfBand`.

### 2.3 Capability flags [code]

`AgentCapabilityFlags`: `supportsStreaming`, `supportsSessionPersistence`, `supportsSessionListing?`, `supportsDynamicModes`, `supportsMcpServers`, `supportsNativePaseoTools?`, `supportsReasoningStream`, `supportsToolInvocations`, `supportsRewindConversation?`, `supportsRewindFiles?`, `supportsRewindBoth?`.

The flags are part of the agent snapshot sent to the client (`AgentSnapshotPayloadSchema.capabilities`, `packages/protocol/src/messages.ts` about line 942). The UI reads them from the snapshot. Example: `packages/app/src/components/rewind/use-rewind-capabilities.ts` builds the list of rewind options from the three rewind flags, so an agent without them shows no rewind menu. Optional session methods are a second gate: the server checks that the method exists.

The plugin contract uses a better form: **capability strings that are negotiated** (`PROVIDER_CAPABILITIES` in `packages/plugin/src/server/provider.ts`): `prompt.message`, `prompt.command`, `prompt.image`, `prompt.output_schema`, `prompt.steer`, `session.persistence`, `session.list`, `session.configure`, `session.metrics`, `session.subsession`, `session.revert.conversation|files|both`, `session.archive`, `session.unarchive`, `session.can_stop_runtime`, `permission`, `permission.tool_policy`, `timeline.plugin`. The host refuses an input whose capability was not negotiated (`requireProviderCapabilities`).

### 2.4 The plugin `ProviderConnection` contract [code]

This is the part of Paseo closest to what a sand bridge needs: a message pipe, not an object with methods.

```ts
interface ProviderConnection {
  version; capabilities;
  send(input: ProviderInput): Promise<void>;
  onEvent(listener): () => void;
  close();
}
```

- Inputs: `catalog`, `sessions`, `session.open {requestId, sessionId, config, persistence?, history: "replay" | "skip"}`, `session.prompt {prompt: {clientMessageId, delivery: "auto" | "steer", input, outputSchema?, clearPendingPermissions?}}`, `session.interrupt`, `session.permission {permissionId, response}`, `session.configure`, `session.revert`, `session.close`, archive, unarchive.
- Events: `session.opened {sessionId, parentSessionId?, toolCallId?, capabilities, restoration, persistence?, title?, cwd}`, `session.ready`, `session.closed`, `session.runtime_failed`, `session.persistence`, `session.prompt_result`, `session.turn {turnId, state: started | completed | failed | canceled, error?, metrics?}`, `session.usage`, `session.metrics`, `session.config`, `session.commands`, `session.permission`, `session.permission_resolved`, `session.notice`, `timeline.item {sessionId, item, timestamp?}`, plus `request.completed` / `request.failed`.
- `ProviderPersistence {version, data}` is opaque to the host.

---

## 3. How each adapter talks to its harness

Line counts are non-test source lines under `packages/server/src/server/agent/providers/`.

| Harness | Transport [code] | Resume | Permissions | Subagents and to-dos | Size |
|---|---|---|---|---|---|
| Claude Code | `@anthropic-ai/claude-agent-sdk` `query()` with `includePartialMessages: true`; SDK starts the `claude` executable | `resume: sessionId`; `forkSession` for rewind; history read from Claude's JSONL transcript (`transcript-history.ts`) | SDK callback `canUseTool`. `ExitPlanMode` becomes kind `plan`; `AskUserQuestion` becomes kind `question` (answers go back in `updatedInput`) | Subagents by `parent_tool_use_id` / `isSidechain` (`sidechain-tracker.ts`, 456). To-dos from `TodoWrite`, `TaskCreate`, `TaskUpdate`, `TaskList` (`task-state.ts`) | 13,270 (`agent.ts` 7,567) |
| Codex | `codex app-server`, JSON-RPC over stdio | `thread/resume` | Server requests `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` | From thread items | 8,688 + 3,055 |
| OMP (oh-my-pi) | `omp --mode rpc-ui`, JSONL over stdio (`jsonl-rpc-process.ts`) | `--session <file.jsonl>`; history read from the JSONL files, including child transcripts (`history.ts`, 614) | Event `extension_ui_request`, answered with `extension_ui_response` (`rpc-ui-permission-mapper.ts` 264, `question-ui.ts` 342) | Events `subagent_lifecycle/progress/event` after `set_subagent_subscription`. To-dos from todo tool results, state `todoPhases`, `todo_reminder` | 9,005 (`agent.ts` 2,734) |
| pi | `pi --mode rpc` / `rpc-ui`, same JSONL shape | `--session` | Through extension shims in `pi/extensions/*` (ask-user, subagents, todo) | Through the same shims | 7,417 (`agent.ts` 2,987) |
| OpenCode | Starts `opencode serve --port N`; HTTP + SSE through the OpenCode SDK client | Session id on the OpenCode server | Events `permission.asked`, `question.asked` | Child sessions (`session.created`) | 5,574 + about 6,000 |
| Copilot CLI | ACP: `copilot --acp` | ACP load/resume | ACP `session/request_permission` | ACP `plan` only | 282 |
| Cursor CLI | ACP | ACP load/resume | ACP | ACP `plan` only | 104 |

Other OMP details [code]: commands `prompt` (with `streamingBehavior: steer | followUp`), `steer`, `abort`, `compact`, `get_state`, `get_messages`, `set_model`, `set_thinking_level`, `get_session_stats`, `get_available_commands`, `set_host_tools`, `branch`, `handoff`. Events `message_update`, `tool_execution_start/update/end`, `compaction_start/end`, `host_tool_call`. MCP is not native in this mode: `mcp-bridge.ts` (142) connects to MCP servers itself and offers them to OMP as host tools. Paseo does **not** use `omp acp`.

### 3.1 The thin ACP wrappers [code]

- Shared base: `providers/acp-agent.ts` (4,484 lines), classes `ACPAgentClient` / `ACPAgentSession`, on `@agentclientprotocol/sdk ^0.17.1`.
- Wrappers: `copilot-acp-agent.ts` (282), `cursor-acp-agent.ts` (104), `generic-acp-agent.ts` (211), `kimi` (93), `kiro` (99), `trae` (28).
- Plugin form: `packages/plugin/src/server/acp.ts` (188) exports `runAcpProvider({id, label, command | connector, acpOptions, transformers})`; engine in `acp-internal/connection.ts` (2,478). `AcpConnector` returns `{writable, readable}` message streams, so a custom transport is possible.

"Thin" is true per harness but the shared base is large, and each wrapper still carries vendor fixes:

- Copilot: rewrites modes, hides `autopilot`, invents an "Allow All" mode backed by config option `allow_all`.
- Cursor: `_meta` capability `parameterizedModelPicker`, extension method `cursor/list_available_models`, waits for commands that arrive late.
- `AcpOptions` workarounds: `loadReplayQuietPeriodMs`, `deferTurnOnRunningTools`, `waitForInitialCommands`, `perModelThinkingOptions`, `autoAcceptMode`.

### 3.2 What Paseo's ACP path does not give [code]

- Tool typing only by ACP `kind` (`read`, `edit`/`delete` -> edit, `search`, `execute` -> shell, `fetch`, `think`/`switch_mode` -> plain_text, else a heuristic). The tool name is `kind ?? title`.
- ACP `plan` becomes a `todo` item with text and completed only.
- `usage_update` gives context window used and size only; no token counts per turn.
- No handling of `subagent_update`, elicitation, `notice`, compaction updates (no match in the file). So: no subagent view, no structured questions, no compaction item on the ACP path.
- All stop reasons other than `cancelled` become `turn_completed` (refusal and max-tokens are not distinguished).
- Resume depends on the agent: `loadSession` (history replayed as updates) or `unstable_resumeSession`; otherwise an error.
- Client capabilities sent: `fs.readTextFile: false`, `fs.writeTextFile: false`, `terminal: true`. Paseo runs the terminals itself.

---

## 4. ACP (Agent Client Protocol) as of November 2026

All items in this section are [spec] unless marked. Base URL `https://agentclientprotocol.com`.

### 4.1 Versions

- Stable protocol version is 1. A v2 **preview** was announced 2026-11-20; it is not frozen. v2 removes `fs/*`, `terminal/*`, `session/load` and `session/set_mode`. Sources: `/protocol/v1/initialization.md`, `/announcements/acp-v2-preview.md`, `/protocol/v2/migration.md`.

### 4.2 Methods

Client to agent: `initialize`, `authenticate`, `logout`, `session/new` (cwd, mcpServers, additionalDirectories?, systemPrompt?), `session/load` (replays the whole history, then answers), `session/resume` (no replay), `session/close`, `session/delete`, `session/list` (cursor paging), `session/prompt` (returns `stopReason`: end_turn, max_tokens, max_turn_requests, refusal, cancelled; no usage), `session/cancel` (notification), `session/set_mode` (stable, to be removed), `session/set_config_option` (categories mode, model, model_config, thought_level). `session/fork` is Draft.

Agent to client: `session/update` (notification), `session/request_permission`, `fs/read_text_file`, `fs/write_text_file`, `terminal/create | output | wait_for_exit | kill | release`, `elicitation/create`, `elicitation/complete`.

### 4.3 `session/update` kinds

`user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `plan_update`, `plan_removed`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update`, `notice`, `compaction_update`, `compaction_summary_chunk`, `subagent_update`, `session_message`, `session_message_chunk`.

- Text streams as **append chunks**. Chunks carry an optional `messageId` (mandatory in v2).
- Tool call: `toolCallId`, `title`, `name?`, `kind` (read, edit, delete, move, search, execute, think, fetch, switch_mode, other), `status` (pending, in_progress, completed, failed), `content` (content block, `diff {path, oldText, newText}`, `terminal {terminalId}`, `session {sessionId}`), `locations`, `rawInput`, `rawOutput`. Updates are partial: only changed fields.
- Plan entry: `content`, `priority`, `status` (pending, in_progress, completed). The client replaces the whole plan on each update. This is ACP's to-do mechanism.
- `usage_update`: `used`, `size`, `cost {amount, currency}`.

### 4.4 Permissions

`session/request_permission` carries the tool call and `options[] {optionId, name, kind: allow_once | allow_always | reject_once | reject_always}`. The answer is `selected {optionId}` or `cancelled`. After `session/cancel`, the client must answer open requests with `cancelled`. The spec sets no timeout.

### 4.5 What ACP lacks or keeps in Draft

- Token usage per turn in the prompt response (Draft).
- `session/fork`, session status, client-set titles, archive (Draft).
- The client cannot prompt a subagent; subagents are read-only for the client.
- No rewind of files or conversation.
- No steering of a running turn as a defined method. [not verified against every RFD]
- Elicitation (questions and forms) is stable since 2026-07-24, but multi-select support is [not verified].

### 4.6 Remote transport

**stdio is the only defined transport** (`/protocol/v1/transports.md`). The Streamable HTTP and WebSocket transport is an RFD in Draft (last revised 2026-10-30; `/rfds/streamable-http-websocket-transport.md`). The v2 preview does not include a remote transport. For sand this means: ACP runs inside the sandbox between the bridge and the harness; the link from the sandbox to the control plane is sand's own.

### 4.7 Which harnesses speak ACP

| Harness | ACP | Command | Source |
|---|---|---|---|
| Copilot CLI | native (public preview; GA status [not verified]) | `copilot --acp --stdio` (also `--acp --port N`) | docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server |
| Cursor CLI | native | `agent acp` | cursor.com/docs/cli/acp |
| oh-my-pi (OMP) | native | `omp acp` | README at github.com/can1357/oh-my-pi. Coverage of protocol features [not verified] |
| Claude Code | not native; adapter | binary `claude-agent-acp` from `@agentclientprotocol/claude-agent-acp` (built on the Claude Agent SDK) | github.com/agentclientprotocol/claude-agent-acp |
| pi | not native; community adapter | `npx -y pi-acp` (starts `pi --mode rpc`; no fs/terminal delegation; MCP not wired) | github.com/svkozak/pi-acp |
| OpenCode | native | `opencode acp` | opencode.ai/docs/acp/ |
| Codex | adapter | `npx -y @agentclientprotocol/codex-acp` | package readme |

---

## 5. Client sync

Files: `docs/timeline-sync.md`, `packages/protocol/src/messages.ts`, `packages/server/src/server/agent/agent-timeline-store.ts`.

### 5.1 Two paths [code]

1. Live: `agent_stream {agentId, event, timestamp, seq?, epoch?}` (`messages.ts` about line 4616). `seq` and `epoch` are present for timeline events.
2. Authoritative: `fetch_agent_timeline_request {agentId, direction: tail | before | after, cursor? {epoch, seq}, limit?, wholeTurns?, projection?}` and its response `{epoch, reset, staleCursor, gap, window {minSeq, maxSeq, nextSeq}, startCursor, endCursor, hasOlder, hasNewer, entries, agent}` (about lines 2101 and 5158). The response also carries the agent snapshot.

### 5.2 Cursor and catch-up [code]

- Cursor = `{epoch, seq}`. `epoch` is a random UUID made each time the timeline is initialized (each load or resume of the agent). `seq` rises by one per source event.
- Subscribe: `agent.timeline.set_subscription.request {agentIds, cursors?}`. The server attaches first, then compares, and answers `current` or `behind` per agent. `current` needs no fetch.
- Gap in the live stream: the client fetches `after` its end cursor and repeats while `hasNewer` is true.
- Stale epoch, or a cursor older than the retained window: the server sets `reset` and returns the tail; the client replaces its history as one step.
- Open or resume: one tail fetch with a soft target of 40 projected items, whole turns kept together. Older history: `before` pages. Default page limit on the server is 200.
- Retries back off from 1 s to 30 s.
- Presence (heartbeat: device, visibility, focused agent) is used only to route notifications, never to decide delivery.

### 5.3 Session list and status [code]

- `fetch_agents_request {filter, sort (status_priority | created_at | updated_at | title), page {limit <= 200, cursor}, subscribe}`. After that the server pushes `agent_update {kind: upsert | remove, agent, seq?, generation?}`.
- Status is computed on the server (`agent-manager.ts`): lifecycle `initializing | idle | running | error | closed`, plus `requiresAttention`, `attentionReason (finished | error | permission)`, `attentionTimestamp`, and `pendingPermissions[]` inside the snapshot.
- Rules (about lines 5833-5843 and 6095-6135): the first pending permission raises `permission`; `running -> idle` raises `finished`; a move to `error` raises `error`, and error outranks an unread `finished`. Opening the agent clears attention. Internal and background agents never raise attention.
- A separate push `agent_attention_required {agentId, reason, timestamp, shouldNotify, notification}` drives notifications.
- Workspaces roll up to buckets `needs_input | failed | running | attention | done` (`messages.ts` about line 1427).

### 5.4 What is durable [code]

Timeline rows are memory only (`InMemoryAgentTimelineStore`). `docs/timeline-sync.md`: "Provider history is the durable transcript authority". After a daemon restart the timeline is rebuilt from the harness's own files, with a new epoch.

---

## 6. Permission and question flow

### 6.1 Shapes [code]

```ts
AgentPermissionRequest {
  id, provider, name,
  kind: "tool" | "plan" | "question" | "mode" | "other",
  title?, description?, input?, detail?: ToolCallDetail,
  suggestions?, actions?: [{ id, label, behavior: "allow" | "deny", variant?, intent? }],
  metadata?
}
AgentPermissionResponse =
  | { behavior: "allow", selectedActionId?, updatedInput?, updatedPermissions? }
  | { behavior: "deny",  selectedActionId?, message?, interrupt? }
```

A question is a permission request of kind `question`; the answers go back in `updatedInput`. A plan approval is kind `plan`; the response may return a `followUpPrompt` that starts a new turn (`permission-response.ts`).

### 6.2 Flow [code]

1. The adapter emits `permission_requested` and holds a promise.
2. The manager stores the request in `agent.pendingPermissions` (a `Map` in memory), raises `permission` attention if it is the first one, and pushes a new agent snapshot.
3. Any client answers with the request id; the manager calls `session.respondToPermission`; the adapter emits `permission_resolved`.

### 6.3 Timeouts and no client connected [code]

- **No timeout.** I found no timer on a pending permission in the ACP base or in the Claude adapter. A request waits until a user answers, the turn is interrupted, the turn fails, or a steer clears it.
- Interrupt and turn failure resolve all pending requests as deny with message "Interrupted" or "Turn failed" (`agent-manager.ts` about lines 4155, 5753, 5786). On the ACP path, interrupt answers the agent with outcome `cancelled`.
- **No client connected:** the request stays pending in the daemon, the turn stays blocked, and the attention push is sent as a notification. A client that connects later gets the request in `pendingPermissions` of the agent snapshot. Delivery does not depend on a client being present at the time of the request.
- Auto-accept modes (`bypassPermissions` for Claude, `autoAcceptMode` for ACP) answer allow without showing anything.
- If the daemon process dies, the pending request is lost with it, because the promise and the map are in memory. [code: no durable store found; behavior after restart not tested]

---

## 7. Things not to copy

For sand the control plane holds the truth, there are many users, and a session can move between sandboxes. From that:

1. **In-memory timeline with harness files as the transcript authority.** In sand the control plane log must be the authority; harness files in a sandbox are a cache that can vanish.
2. **Random epoch per process start.** It exists because the log is rebuilt on every load. With a durable log, sand needs one rising sequence per session and no epoch reset on reconnect. An epoch-like counter is still useful for one case: history rewritten by rewind or compaction.
3. **Permission state held as a promise in the adapter process.** Sand needs the pending request as a durable row in the control plane, so it survives a bridge restart and a session move, and so two users cannot both answer it.
4. **No author on messages and no identity on permission answers.** Paseo has one owner. Sand needs `userId` on user messages and on each permission decision.
5. **Agent identity as (server, agent) and storage keyed by `cwd`.** Sand's session id must be independent of the sandbox and of paths.
6. **Opaque native persistence handle that points at a local file** (OMP: the session `.jsonl` path). For a move, sand must treat the harness session file as a thing to carry or to rebuild, not as an address.
7. **Two streaming styles with conversion in the host.** Pick one.
8. **Very large native adapters** (Claude 13,270 lines, OMP 9,005). Most of that size is history import, subagent tracking, rewind, model catalogs and vendor quirks. Do not start there.
9. **Provider-formatted metric rows (`AgentMetric {label, value}`) as the only usage form.** Sand needs numbers for cost reporting per user.
10. **Capability flags as an open bag of booleans.** Prefer the negotiated string list of the plugin contract.
11. **The daemon running ACP terminals and file access for the agent.** In sand the harness already runs inside the sandbox; send `fs` and `terminal` client capabilities as false and let the harness use its own tools.

Worth copying: the `unknown` tool fallback; tool calls as revisions by `callId`; "known detail is never overwritten by unknown"; subagents as child timelines linked by `toolCallId`; questions and plans as kinds of one permission mechanism; attention computed on the server; cursor paging with `hasOlder` / `hasNewer` and whole turns; size bounds per item; the 60 ms coalescer; negotiated capabilities; the message-shaped `ProviderConnection`.

---

## Recommended adapter contract for sand

Everything in this section is **[proposal]**. It is sized for a first release with OMP and Claude Code.

### A. Layers

```
control plane (session, event log, transcript, permissions)   <- truth
      ^  sand's own link (outbound from the sandbox; batches of events with seq, commands back)
bridge process in the sandbox
      |  HarnessAdapter (TypeScript interface, below)
      +-- AcpAdapter        (default)  -> `omp acp`, `claude-agent-acp`, later `copilot --acp --stdio`, `agent acp`
      +-- native adapter    (only where ACP falls short) -> `omp --mode rpc-ui`, Claude Agent SDK
```

Reasons, tied to the facts above: ACP has stdio only (4.6), so it fits bridge-to-harness and not sandbox-to-control-plane. One ACP adapter covers four of the five target harnesses (4.7). Its gaps (3.2, 4.5) are known and can be hidden by capabilities.

Risk to check before committing: `omp acp` feature coverage and the maturity of `claude-agent-acp` are [not verified]. Run one spike per harness (prompt, tool call, permission, resume after process restart, cancel) before choosing ACP as default for both. If OMP's ACP mode is weak, use `omp --mode rpc-ui` as the OMP adapter in release one; Paseo's `providers/omp/` shows the full command and event set.

### B. Adapter interface

```ts
type Capability =
  | "prompt.image" | "prompt.steer" | "prompt.command"
  | "session.resume"            // can continue a native session after a harness restart
  | "session.replay"            // can replay native history as events
  | "session.configure"         // model, mode, thinking level
  | "permission" | "question" | "plan.approval"
  | "todo" | "subagent" | "usage.tokens" | "usage.context" | "compaction";

interface HarnessAdapter {
  readonly harness: string;                       // "omp" | "claude-code" | ...
  start(opts: StartOptions): Promise<StartResult>;
  send(cmd: AdapterCommand): Promise<void>;       // rejects if the capability is absent
  onEvent(listener: (e: AdapterEvent) => void): () => void;
  stop(): Promise<void>;                          // end the harness process, keep the native session
}

interface StartOptions {
  cwd: string;
  resume?: NativeHandle;                          // absent = new native session
  model?: string; mode?: string; thinking?: string;
  systemPromptAppend?: string;
  mcpServers?: McpServerConfig[];
  env?: Record<string, string>;
}
interface StartResult {
  capabilities: Capability[];
  native: NativeHandle;
  config: SessionConfigState;                     // models, modes, current values
}
interface NativeHandle { harness: string; version: 1; data: unknown } // opaque to the control plane

type AdapterCommand =
  | { type: "prompt"; clientMessageId: string; delivery: "queue" | "steer"; text: string; images?: ImageRef[] }
  | { type: "interrupt" }
  | { type: "permission.answer"; requestId: string; decision: PermissionDecision }
  | { type: "configure"; model?: string; mode?: string; thinking?: string };
```

Notes:

- Message shape (`send` / `onEvent`) follows Paseo's `ProviderConnection` (2.4), so the same types serve as the wire format from bridge to control plane.
- No history paging, session list, catalogs, rewind, import, archive in release one. They are the bulk of Paseo's adapter size.
- The bridge, not the adapter, assigns `seq`, buffers events while the link is down, and resends from the last sequence the control plane confirmed.

### C. Normalized events

Envelope added by the bridge: `{ sessionId, seq, time, turnId? }`.

```ts
type AdapterEvent =
  // turn lifecycle
  | { type: "turn.started";   turnId: string }
  | { type: "turn.completed"; turnId: string; stopReason: "end" | "max_tokens" | "refusal" | "other" }
  | { type: "turn.failed";    turnId: string; message: string; code?: string }
  | { type: "turn.canceled";  turnId: string }

  // items: text is appended, everything else is replaced by id
  | { type: "item.text.delta"; itemId: string; kind: "assistant" | "reasoning"; text: string }
  | { type: "item.upsert";     item: Item }

  // permissions and questions
  | { type: "permission.requested"; request: PermissionRequest }
  | { type: "permission.resolved";  requestId: string; outcome: "allowed" | "denied" | "canceled" }

  // session state
  | { type: "usage"; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number;
      costUsd?: number; contextUsed?: number; contextSize?: number }
  | { type: "config.changed"; config: SessionConfigState }
  | { type: "native.changed"; native: NativeHandle }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "runtime.exited"; code: number | null; message?: string };

type Item =
  | { kind: "user_message"; id: string; text: string; clientMessageId?: string }   // userId is added by the control plane
  | { kind: "tool_call"; id: string; name: string; status: "running" | "completed" | "failed" | "canceled";
      detail: ToolDetail; error?: string; parentItemId?: string }
  | { kind: "todo"; id: string; entries: { text: string; status: "pending" | "in_progress" | "completed" }[] }
  | { kind: "subagent"; id: string; toolCallId?: string; title?: string;
      status: "running" | "completed" | "failed" | "canceled" }
  | { kind: "compaction"; id: string; status: "running" | "completed" };

type ToolDetail =
  | { type: "shell";  command: string; cwd?: string; output?: string; exitCode?: number }
  | { type: "read";   path: string }
  | { type: "edit";   path: string; diff?: string; oldText?: string; newText?: string }
  | { type: "write";  path: string }
  | { type: "search"; query: string; resultCount?: number }
  | { type: "fetch";  url: string }
  | { type: "other";  title?: string; input?: unknown; output?: unknown };

interface PermissionRequest {
  requestId: string;
  kind: "tool" | "question" | "plan";
  title: string;
  toolCallId?: string; detail?: ToolDetail;
  options: { id: string; label: string; effect: "allow_once" | "allow_always" | "deny_once" | "deny_always" }[];
  questions?: { id: string; text: string; choices?: string[]; multi?: boolean }[];   // kind "question"
  planText?: string;                                                                  // kind "plan"
}
interface PermissionDecision { optionId?: string; answers?: Record<string, string | string[]>; message?: string }
```

Choices and their basis:

- **Text as append deltas with a stable `itemId`; all other items as full replacement by `id`.** Deltas match ACP chunks (4.3), Claude's `content_block_delta` and OMP's `message_update`, so adapters stay simple. Replacement by id matches ACP tool calls and plans and Paseo's `callId` rule (1.4). The control plane log stores events as received; a reader builds the transcript by concatenation and last-write-wins. One style, no conversion in the host.
- **The seven tool types** are ACP's `kind` list reduced to what a chat UI renders differently; `other` is Paseo's `unknown`. The reader must not let `other` overwrite a typed detail for the same id.
- **`todo` replaced as a whole** matches ACP `plan` and Paseo `todo`.
- **Subagent as an item, with child items linked by `parentItemId`**, is simpler than Paseo's separate child timelines and is enough for release one. An adapter without the `subagent` capability sends none.
- **Permission options keep ACP's four kinds**, so the ACP adapter maps one to one. Questions and plan approvals reuse the mechanism, as in Paseo.
- **Numeric usage**, not formatted rows.

### D. Rules outside the adapter

- The control plane stores each `permission.requested` as a durable pending row with a decided-by user. There is no timeout by default (same as Paseo and ACP); a policy timeout, if wanted, is a control plane decision that sends `interrupt` or a deny.
- On bridge restart or session move, the control plane marks open permission requests as canceled, because the harness-side promise is gone (6.3). The adapter must emit `permission.resolved {outcome: "canceled"}` for all open requests on interrupt.
- Session status (`running`, `needs_input`, `failed`, `done`) is computed in the control plane from turn events and pending permissions, as Paseo does in its manager (5.3).
- The control plane does not interpret `NativeHandle`. For a move between sandboxes, the adapter needs one more operation later (export and import of the native session files); it is out of scope for release one and should be named as an open question in the architecture document.

### E. Mapping for the two first harnesses (to verify in spikes)

| Need | ACP path | Native fallback seen in Paseo [code] |
|---|---|---|
| Text and reasoning deltas | `agent_message_chunk`, `agent_thought_chunk` | Claude `content_block_delta`; OMP `message_update` |
| Tool calls | `tool_call`, `tool_call_update` | Claude tool_use / tool_result blocks; OMP `tool_execution_*` |
| To-dos | `plan` | Claude `TodoWrite` and Task tools; OMP `todo_reminder`, `todoPhases` |
| Permissions | `session/request_permission` | Claude `canUseTool`; OMP `extension_ui_request` |
| Questions | `elicitation/create` (if the adapter sends it; [not verified] for both) | Claude `AskUserQuestion`; OMP `extension_ui_request` |
| Subagents | `subagent_update` (stable in spec; harness support [not verified]) | Claude `parent_tool_use_id`; OMP `subagent_*` events |
| Token usage | `usage_update` (context and cost; no per-turn tokens) | Claude result message usage; OMP `get_session_stats` |
| Resume | `session/resume` or `session/load` | Claude `resume: sessionId`; OMP `--session <file>` |
| Steer a running turn | not defined | Claude streaming input; OMP `steer` |
