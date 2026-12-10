# Spike 0.1: the interface of the OMP chat adapter

Status: done. Date: 2026-11-25. OMP version: 18.22.2. Branch: `ui-architecture`.

The mark [not verified] shows a statement that the spike did not run and see. All other statements come from the recordings in `spikes/omp-interface/recordings/`.

## 1. The question

The OMP chat adapter of section 8 of `docs/ui-architecture.md` must speak to OMP through one interface. OMP has three:

| Interface | Command | Protocol |
| --- | --- | --- |
| ACP | `omp acp` | Agent Client Protocol, JSON-RPC 2.0 on stdio |
| RPC with UI | `omp --mode rpc-ui` | The OMP JSON-lines protocol on stdio, with the tool UI |
| RPC | `omp --mode rpc` | The same protocol, with no tool UI |

Which interface does the adapter use?

## 2. The method

1. Make one local Docker sandbox, `s01-omp`, with the harness `omp`. The sandbox uses the gateway files that sand writes. No `/login`, no API key.
2. Copy the drivers into the sandbox. Run each driver one time with the model `anthropic/claude-haiku-4-5` and `--approval-mode always-ask`.
   The default approval mode of OMP is `yolo`. With `yolo`, OMP sends no approvals.
3. Each driver runs the same script:
   - Set the model and the thinking level.
   - Turn 1: a to-do list, `ls -la`, an edit of `notes.txt`, and a question with the `ask` tool.
   - Turn 2: one subagent with the `task` tool.
   - Turn 3: a steer during `sleep 8`. The steer text: "Also include the word BANANA in your final reply."
   - Turn 4: an interrupt during `sleep 60`. Count the end events.
   - Kill the process with SIGKILL. Start a new process. Resume the session. Ask "Which color did I choose?".
   - ACP only: kill again, start a third process, and send `session/load`.
4. The driver answers each approval with "allow once", and each question with "blue". It records each message in the two directions.
5. Read the OMP sources at tag `v18.22.2` (`docs/rpc.md`, `docs/approval-mode.md`, `modes/acp/acp-agent.ts`, `modes/acp/acp-event-mapper.ts`) to find the method names.

## 3. The commands

```sh
bun run sand new s01-omp --harness omp
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun rpc-ui-driver.ts /state/spike/rpc-ui-session.jsonl rpc-ui'
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun rpc-ui-driver.ts /state/spike/rpc-session.jsonl rpc'
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun acp-driver.ts /state/spike/acp-session.jsonl'
bun run sand delete s01-omp
```

The process arguments:

```
omp --mode rpc-ui --model anthropic/claude-haiku-4-5 --smol <same> --slow <same> \
    --approval-mode always-ask --session-dir /state/spike/rpc-ui-sessions --no-title
omp acp --model anthropic/claude-haiku-4-5 --smol <same> --slow <same> --approval-mode always-ask
```

`spikes/omp-interface/README.md` has the full steps.

## 4. The output

Short extracts. `...` shows a part that is removed.

### RPC with UI

The process is ready:

```json
{"type":"ready","protocolVersion":1,"supportedProtocolVersions":[1,2],"maxFrameBytes":1048576,...}
```

An approval. It is a generic select. It has no `toolCallId`. It comes after `tool_execution_start` of the same tool:

```json
{"type":"extension_ui_request","id":"15db8eb30b009a5b","method":"select","title":"Allow tool: bash\nCommand: ls -la","options":["Approve","Approve bash for this session","Deny"]}
{"type":"extension_ui_response","id":"15db8eb30b009a5b","value":"Approve"}
```

A question. It is also a select. It comes before `tool_execution_start` of the `ask` tool. The result of the tool has the answers:

```json
{"type":"extension_ui_request","method":"select","title":"Which color do you prefer?","options":["Red","Blue","Other (type your own)"],...}
{"type":"tool_execution_end","toolName":"ask","result":{"details":{"answers":[{"name":"color","question":"Which color do you prefer?","answer":"Blue"}]}},"isError":false}
```

A to-do list. It is in the result of the `todo` tool. There is no special event:

```json
{"op":"init","phases":[{"name":"Tasks","tasks":[{"content":"run ls","status":"in_progress"},{"content":"edit notes.txt","status":"pending"},...]}],"storage":"session"}
```

A subagent. The lifecycle frame connects the subagent id to the tool call of the parent. Each child event has only the subagent id:

```json
{"type":"subagent_lifecycle","payload":{"id":"CivilHorse","agent":"task","parentToolCallId":"toolu_0168Jmmszknf46EkMx3RS8Bx","detached":true,"status":"started","sessionFile":"/state/spike/rpc-ui-sessions/.../CivilHorse.jsonl","index":0}}
{"type":"subagent_event","payload":{"id":"CivilHorse","event":{"type":"tool_execution_start",...}}}
{"type":"subagent_lifecycle","payload":{"id":"CivilHorse",...,"status":"completed",...}}
```

The child events of the subagent in turn 2: `agent_start` 1, `turn_start` 2, `message_start` 4, `message_update` 52, `message_end` 4, `tool_execution_start` 1, `tool_execution_end` 1, `turn_end` 2, `agent_end` 1.
The `task` tool returns immediately ("detached"). The model then calls the `wait` tool to get the result.

A steer:

```json
{"id":"c12","type":"steer","message":"Also include the word BANANA in your final reply."}
{"type":"queue_update","steering":["Also include the word BANANA in your final reply."],"followUp":[],"liveSteered":0}
{"type":"response","id":"c12","command":"steer","success":true}
{"type":"tool_execution_end","toolName":"bash","result":{"content":[{"type":"text","text":"Backgrounded early to handle an incoming message; the command keeps running. ..."}]}}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"Also include the word BANANA ..."}],"steering":true,...}}
```

The final answer: "The command completed and output "first" after 8 seconds, like a BANANA ripening."

An interrupt. The frames after `abort`, without `message_update`:

```
send abort
recv tool_execution_update, tool_execution_end (bash, "Command aborted"), message_start/message_end (toolResult)
recv turn_end, turn_start, message_start/message_end (empty assistant message), turn_end
recv agent_end
recv response abort success
recv prompt_result {"id":"c13","status":"aborted","sessionSettled":true}
recv session_settled
```

The end events: `turn_end` 2, `agent_end` 1, `prompt_result` 1, `session_settled` 1. The open tool call gets its end.

Usage. Each model call has a `usage` in `message_end`. `get_session_stats` gives the totals and the context use:

```json
{"input":10,"output":258,"cacheRead":0,"cacheWrite":9819,"totalTokens":10087,"cost":{...,"total":0.020938}}
{"command":"get_session_stats","data":{...,"tokens":{"input":74,"output":1231,"reasoning":0,"cacheRead":85676,"cacheWrite":11665,"total":98646},"cost":0.0381266,"contextUsage":{"tokens":11673,"contextWindow":200000,"percent":5.8365}}}
```

Each prompt gets two replies: a `response` immediately, and one `prompt_result` at the end:

```json
{"type":"prompt_result","id":"c7","agentInvoked":true,"status":"completed","sessionSettled":true}
```

Resume. Process 2 started with `--resume <sessionFile>` after a SIGKILL (exit code 137). `get_state` gave the same `sessionId`. `get_messages` gave 34 messages. The answer to "Which color did I choose?" was "Blue.".

Models. `get_available_models` gave 85 models. `set_model {provider, modelId}` returned the model. `get_available_thinking_levels` gave `["off","minimal","low","medium","high","xhigh"]`. `set_thinking_level` sent `thinking_level_changed`. `get_state` gives the model with `contextWindow`, `maxTokens`, and the thinking efforts.

### RPC

`omp --mode rpc` behaved as `rpc-ui` for all items except the question. The approvals came as the same `select` requests.
The model did not call the `ask` tool. It wrote the question as text ("Which color do you prefer: red or blue?"). Thus no answer was recorded. After the resume, the answer was "Neither.".

### ACP

`initialize`:

```json
{"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true,"sse":true},"promptCapabilities":{"embeddedContext":true,"image":true},"sessionCapabilities":{"list":{},"fork":{},"resume":{},"close":{}}},"_meta":{"steering":{"supported":true}}}
```

`session/new` gave three config options: `mode` (2 values: `default`, `plan`), `model` (85 values), `thinking` (7 values: `off`, `auto`, `minimal`, ...). `session/set_config_option` for `model` and `thinking` worked. Two `config_option_update` came.

Text and tools:

```json
{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"I"},"messageId":"48b9937f-..."}
{"sessionUpdate":"tool_call","toolCallId":"toolu_01Ng1HRW9FMS2j6dkRKXDmy6","name":"bash","title":"$ ls -la","kind":"execute","status":"pending","rawInput":{"command":"ls -la"}}
{"sessionUpdate":"tool_call_update","toolCallId":"toolu_01Ng1HRW9FMS2j6dkRKXDmy6","status":"completed","rawOutput":{"content":[{"type":"text","text":"total 12\n..."}],"details":{...}}}
```

The approval for `bash` is a typed request with the tool call. It comes before `tool_call`:

```json
{"method":"session/request_permission","params":{"toolCall":{"toolCallId":"toolu_01KfNy3K82HsNdR5ZiSCd8N8","title":"sleep 8; echo first","kind":"execute",...},"options":[{"optionId":"allow_once","kind":"allow_once"},{"optionId":"allow_always",...},{"optionId":"reject_once",...},{"optionId":"reject_always",...}]}}
```

The approvals for `edit` and `task` are form elicitations with no tool call:

```json
{"method":"elicitation/create","params":{"mode":"form","message":"Allow tool: edit\nFile: notes.txt","requestedSchema":{"type":"object","properties":{"value":{"type":"string","enum":["Approve","Approve edit for this session","Deny"]}},"required":["value"]}}}
```

The question is also a form elicitation:

```json
{"method":"elicitation/create","params":{"mode":"form","message":"Fill in the form","requestedSchema":{"properties":{"color":{"type":"string","title":"Which color do you prefer?","oneOf":[{"const":"red","title":"Red"},{"const":"blue","title":"Blue"}],"default":"red"},"color__other":{"type":"string",...}}}}}
```

The to-do list is a `plan` update:

```json
{"sessionUpdate":"plan","entries":[{"content":"run ls","priority":"medium","status":"completed"},{"content":"edit notes.txt","priority":"medium","status":"in_progress"},...]}
```

A subagent. There is no special update. The `task` tool call gets many `tool_call_update` frames with the status `in_progress`. The progress is in `rawOutput.details.progress`:

```json
{"index":0,"id":"SystematicPigeon","agent":"task","status":"pending","recentTools":[],"recentOutput":[],"toolCount":0,"tokens":0,"cost":0,...}
```

The tool calls of the child do not come as `tool_call` frames. The tool calls of process 1 were: todo, bash, todo, read, edit, todo, ask, todo, task, wait, bash, wait, wait, bash. All are of the parent.

A steer:

```json
{"method":"_session/steering","params":{"sessionId":"...","prompt":[{"type":"text","text":"Also include the word BANANA in your final reply."}]}}
{"result":{"outcome":"injected","queue":"steering"}}
```

The final answer: "The command finished and printed "first" after 8 seconds, like a BANANA ripening."

An interrupt. `session/cancel` is a notification. The only end event was the reply to `session/prompt`:

```json
{"result":{"stopReason":"cancelled","usage":{"inputTokens":10,"outputTokens":141,"totalTokens":13475,"cachedReadTokens":12931,"cachedWriteTokens":393}}}
```

The `bash` tool call (`toolu_01TdmHafPhH2TXgxSqfQYm5b`) got `pending` and `in_progress`, and then no update in 6 seconds. It stayed open.
After `session/load` in process 3, the replay showed the same tool call with `"status":"failed"` and "Command aborted".

Usage. Each reply to `session/prompt` has the usage of the turn. `usage_update` has the context size and the use:

```json
{"stopReason":"end_turn","usage":{"inputTokens":26,"outputTokens":562,"totalTokens":37057,"cachedReadTokens":35596,"cachedWriteTokens":873}}
{"sessionUpdate":"usage_update","size":200000,"used":12515,"cost":{"amount":0.037321,"currency":"USD"}}
```

`_omp/usage {}` gave `{"reports":[]}`.

Resume. Process 2 (after a SIGKILL, exit code 137):

```json
{"method":"session/list","params":{"cwd":"/workspace/demo-acp"}}
{"result":{"sessions":[{"sessionId":"01a21106-14d7-713f-88c1-103fc62345d8","cwd":"/workspace/demo-acp","updatedAt":"2026-11-25T04:46:31.303Z","_meta":{"messageCount":2,"size":53462}}]}}
{"method":"session/resume","params":{"sessionId":"01a21106-...","cwd":"/workspace/demo-acp","mcpServers":[]}}
```

`session/resume` returned the config options and sent no history. The answer to "Which color did I choose?" was "Blue.".

Process 3: `session/load` replayed 60 messages before its reply: `user_message_chunk` 6, `agent_message_chunk` 5, `agent_thought_chunk` 16, `tool_call` 14, `tool_call_update` 14, `plan` 4. The replay has the final state of each tool call, not each progress frame.

## 5. The feature table

Works: the spike ran it and saw the result. Partial: it works with a gap (see the note). No: the spike saw that it does not work.

| Feature | `omp --mode rpc-ui` | `omp --mode rpc` | `omp acp` |
| --- | --- | --- | --- |
| Prompt | Works. `prompt`, then `response` and one `prompt_result`. | Works. | Works. `session/prompt`; the reply is the end. |
| Text deltas | Works. `message_update` with `text_delta` and `thinking_delta`, with `messageId`. | Works. | Works. `agent_message_chunk`, `agent_thought_chunk`, with `messageId`. |
| Tool call with output | Works. `tool_execution_start/update/end` with `args` and `result`. The edit result has `diff`. | Works. | Works. `tool_call`, `tool_call_update` with `kind`, `rawInput`, `rawOutput`. |
| Approval | Partial. A generic `select` with no `toolCallId`. The adapter must connect it to the last `tool_execution_start`. | Partial. As `rpc-ui`. | Partial. `bash`: typed `session/request_permission` with the tool call. `edit`, `task`: `elicitation/create` with no tool call. |
| Question | Works. A `select` (or `ask`, [not verified]); the answers are in the tool result. | No. The model did not call `ask`. | Works. `elicitation/create` form with `oneOf`. No tool call link. |
| To-do list | Partial. Only in the result of the `todo` tool (`phases[].tasks[]`). | Partial. As `rpc-ui`. | Works. `plan` with `entries`. |
| Subagent | Works. `subagent_lifecycle` (`id`, `parentToolCallId`, `status`, `sessionFile`), `subagent_progress`, `subagent_event` (the full child event stream). | Works. As `rpc-ui`. | Partial. Only progress in `rawOutput.details.progress` of the `task` tool call. No child events. |
| Interrupt: exactly one end | Works. One `agent_end`, one `prompt_result` `aborted`. The open tool call ends with "Command aborted". | Works. The same end events as `rpc-ui`. | Partial. One reply `cancelled`. The open tool call stays open. |
| Steer | Works. `steer`, `queue_update`, a user message with `steering: true`. | Works. | Works. `_session/steering` gives `injected`. An OMP extension, not standard ACP. |
| Usage: tokens of each turn | Partial. For each model call in `message_end`. The adapter adds them for the turn. | Partial. As `rpc-ui`. | Works. `usage` in the reply to `session/prompt`. |
| Usage: context size | Works. `get_session_stats` `contextUsage`; `get_state` `contextWindow`. | Works. | Works. `usage_update` `size`, `used`, `cost`. |
| Resume after a process restart | Works. `--resume <sessionFile>`; same `sessionId`; 34 messages from `get_messages`. | Works. Same `sessionId`; 32 messages. | Works. `session/list`, `session/resume`. `session/load` replays the history. |
| Model list and set | Works. `get_available_models` (85), `set_model`. Thinking: `get_available_thinking_levels`, `set_thinking_level`. | Works. | Works. `configOptions` `model` (85), `thinking` (7), `mode` (2); `session/set_config_option`. |

## 6. The answer

Use `omp --mode rpc-ui`.

The reasons:

1. It gives the subagent tree. `subagent_lifecycle` connects each subagent to the tool call of the parent, and `subagent_event` gives all child events. ACP gives only a progress summary.
2. An interrupt closes the open tool call and gives exactly one `prompt_result`. With ACP, the adapter must close the open tool calls itself.
3. All approvals and questions come through one channel (`extension_ui_request`). With ACP, they come through two channels (`session/request_permission` and `elicitation/create`).
4. `--mode rpc` is not sufficient. With no tool UI, the model did not use the `ask` tool.

The costs of `rpc-ui`:

- The approval has no tool call id. The adapter connects it to the tool call by order.
- The usage is for each model call. The adapter adds the calls of one turn.
- The to-do list is only in the result of the `todo` tool.
- The protocol is OMP-specific. ACP is a standard, but OMP adds its own extensions to it (`_session/steering`, `_omp/*`, `elicitation/create`).

ACP stays a good option for a later generic adapter (Copilot, Cursor). For OMP, it loses the subagent tree.

## 7. The effect on the adapter interface (section 8)

The spike found these gaps in `AdapterEvent`, `Capability`, and `Item`.

| # | Type | Gap | Proposed change |
| --- | --- | --- | --- |
| 1 | `AgentRequest` | An approval or a question can come with no tool call id. | `toolCallItemId` is optional. The adapter sets it when it can find the tool call. |
| 2 | `AgentRequest` | OMP sends generic selects ("Approve", "Approve bash for this session", "Deny") and forms. | Add a kind `choice` with `title`, `options[]`, and `allowOther`. Map "for this session" to a decision `allow_session`. |
| 3 | `Item` `subagent` | It has no link to the tool call that started it, no agent name, and no native handle. | Add `parentItemId` (the tool call item), `agent`, `native?` (the session file). The child items point to the subagent item with `parentItemId`. |
| 4 | `Item` `subagent` | A subagent can run "detached". The parent tool call ends before the subagent. | The status of the subagent item is separate from the status of its tool call. |
| 5 | `Item` `todo` | OMP groups tasks in phases. ACP has a priority. | Add `group?: string` to each entry. Keep `priority` out. |
| 6 | `Item` | Background jobs (`bg_1`) and the `wait` tool. A bash command can continue after its tool call ends. | Add a kind `background_job` with `id`, `label`, `status`, and `parentItemId`. [proposal] |
| 7 | `usage` | The adapter must say if the numbers are for one model call or for the turn. ACP `inputTokens` does not include the cache. | Add `scope: "call" \| "turn" \| "session"`, `cacheReadTokens`, and `cacheWriteTokens`. |
| 8 | `turn.completed` | OMP sends `session_settled` after `prompt_result`. [not verified] `prompt_result` with `sessionSettled: false` while background work runs. The spike saw only `true`. | Add a `session.settled` event, or a field `settled` on the end event. |
| 9 | `turn.canceled` | ACP leaves tool calls open. | No change to the type. The rule in section 7 ("closes open tool calls first") is necessary. Add a test for it. |
| 10 | `Capability` | Missing values. | Add `prompt.queue` (follow-up during a turn), `subagent.events` (full child events) versus `subagent` (summary only), `config.thinking`, `background_jobs`. |
| 11 | `configure` | Thinking levels differ for each model. | `SessionConfigState` lists the values for `model`, `mode`, and `thinking`. |

## 8. Open items

1. [not verified] A resume in a new sandbox (a move). The spike tested a resume in the same sandbox after a process restart.
2. [not verified] The `ask` method of `extension_ui_request` (several questions in one request). The spike saw only `select` for the question.
3. [not verified] The approval answer "Approve bash for this session" and "Deny". The driver sent only "Approve".
4. [not verified] `set_event_filter` with `messageUpdates: "delta"` to make the frames smaller. The recordings are 2 MB to 3 MB for five turns.
5. [not verified] `subagent_event` frames for an approval in a child. Does the approval of a child come as an `extension_ui_request` of the parent?
6. [not verified] `steer_subagent` and `cancel_subagent`.
7. [not verified] Compaction events. The turns were too short.
8. [not verified] Images in a prompt.
9. [not verified] Plan mode (ACP `mode` `plan`, and the plan approval in `rpc-ui`).
10. [not verified] Why ACP uses `session/request_permission` for `bash` and `elicitation/create` for `edit` and `task`.
11. The driver connects the approval to the tool call by order. Two tool calls in parallel can make this wrong. The adapter needs a rule for this case.
