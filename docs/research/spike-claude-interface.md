# Spike 0.2: the interface of the Claude Code chat adapter

Status: done. Date: 2026-11-25. Claude Code version: 2.1.331. Branch: `ui-architecture`.

The mark [not verified] shows a statement that the spike did not run and see. All other statements come from the recordings in `spikes/claude-interface/recordings/`.

## 1. The question

The Claude Code chat adapter of section 8 of `docs/ui-architecture.md` must speak to Claude Code through one interface. There are three candidates:

| Interface | Package or command | Protocol |
| --- | --- | --- |
| CLI | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` | Claude Code JSON lines on stdio, with `control_request` and `control_response` |
| SDK | `@anthropic-ai/claude-agent-sdk` 0.3.332, `query()` with `pathToClaudeCodeExecutable` | A TypeScript library. It starts the CLI and speaks the same JSON lines |
| ACP | `@agentclientprotocol/claude-agent-acp` 0.112.0 | Agent Client Protocol v1, JSON-RPC 2.0 on stdio. The adapter uses the SDK |

Which interface does the adapter use?

## 2. The method

1. Make one local Docker sandbox, `s02-claude`, with the harness `claude`. The image is Ubuntu 24.04 x86_64 with Claude Code 2.1.331 at `/usr/local/bin/claude` and Bun 1.3.14. The image has no Node.
2. The sandbox uses only `~/.sand/claude.env`, which sand writes. No `claude login`, no API key.
3. Copy the drivers into `/state/home/spike` and run `bun install`. Run each driver one time with the model `claude-haiku-4-5`. Turn 3 uses Sonnet to test the model change.
4. Each driver runs the same script (`common.ts`):
   - Turn 1: a to-do list, Bash, Read, Edit, a question with AskUserQuestion, a subagent with the Agent tool, and the to-do items set to completed. During the turn, after the first approval, the driver sends a steer: "Also: end your final line with the word BANANA."
   - Turn 2: `sleep 20` in the foreground. The driver sends an interrupt 4 seconds after the tool starts. It counts the end events.
   - Set the model to `sonnet`. Turn 3: "Reply with only the word OK." Read the context usage.
   - Kill the process with SIGKILL. Start a new process. Resume the session. Turn 4: "Which color did I pick, and which word did I ask you to put at the end of your line?"
5. The driver answers each approval with "allow once", and each question with "Blue". It records each message in the two directions.
6. Read the source of the ACP adapter (`dist/acp-agent.js`, `dist/acp-subagents.js`) to find the method names and the capabilities. Read Paseo to learn only. The spike copied no code.

## 3. The commands

```sh
bun run sand new s02-claude --harness claude
tar cf - -C spikes/claude-interface . --exclude=recordings | docker exec -i sand-s02-claude-g1 bash -c 'mkdir -p ~/spike && cd ~/spike && tar xf - && bun install && bash setup.sh'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && bun cli-driver.ts /workspace/demo-cli cli.jsonl'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && bun sdk-driver.ts /workspace/demo-sdk sdk.jsonl'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && ACP_RUNTIME=bun bun acp-driver.ts /workspace/demo-acp acp.jsonl'
bun run sand delete s02-claude
```

The process arguments:

```
claude -p --input-format stream-json --output-format stream-json --verbose \
       --include-partial-messages --permission-prompt-tool stdio --model claude-haiku-4-5
claude ... --resume <session_id>                      # process 2 of the CLI driver
query({ prompt: <async iterable>, options: { pathToClaudeCodeExecutable: "/usr/local/bin/claude",
        model: "claude-haiku-4-5", canUseTool, includePartialMessages: true } })
CLAUDE_CODE_EXECUTABLE=/usr/local/bin/claude bun node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js
```

`spikes/claude-interface/README.md` has the full steps. `spikes/claude-interface/recordings/README.md` tells what each recording contains.

## 4. The output

Short extracts. `...` shows a part that is removed.

### CLI and SDK

The SDK starts the CLI and gives the same messages. The extracts come from `cli.jsonl`. `sdk.jsonl` has the same types.

The init message. It has the tools, the model, and the permission mode. It has no e-mail address and no organization ID. `account.tokenSource` has only the name of an environment variable:

```json
{"type":"system","subtype":"init","cwd":"/workspace/demo-cli","session_id":"bd41a076-...","tools":["Task","AskUserQuestion","Bash",...,"TaskCreate","TaskGet","TaskList","TaskStop","TaskUpdate","ToolSearch",...],"model":"claude-haiku-4-5","permissionMode":"default",...}
```

A text delta. `parent_tool_use_id` is `null` in the main agent:

```json
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"..."}},"session_id":"bd41a076-...","parent_tool_use_id":null,...}
```

An approval. It has the tool use ID and suggestions for a permanent rule:

```json
{"type":"control_request","request_id":"101710cb-...","request":{"subtype":"can_use_tool","tool_name":"Edit","input":{"file_path":"/workspace/demo-cli/notes.txt","old_string":"hello","new_string":"hello world","replace_all":false},"permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}],"tool_use_id":"toolu_01HmJfSvmsNRpYrHHnzhC8Z1"}}
```

A question. It comes through the same `can_use_tool` request. The answer goes back in `updatedInput.answers`, a map from the question text to the label:

```json
{"type":"control_request","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Which color?","header":"Color","options":[{"label":"Red",...},{"label":"Blue",...}],"multiSelect":false}]},"tool_use_id":"toolu_013qq2pbPBTaFd3wScpuA6Qe","requires_user_interaction":true}}
```

A subagent. `task_started` connects the task to the Agent tool call. Each child message has `parent_tool_use_id` and `agent_id`:

```json
{"type":"system","subtype":"task_started","task_id":"abaee94bea336d530","tool_use_id":"toolu_01ULHQ3v3XXoPhG1uViBHgyz","description":"Count lines in notes.txt","subagent_type":"general-purpose","is_backgrounded":false,"spawn_depth":1,"task_type":"local_agent",...}
{"type":"assistant","message":{...,"content":[{"type":"tool_use","name":"Bash","input":{"command":"wc -l notes.txt",...}}]},"parent_tool_use_id":"toolu_01ULHQ3v3XXoPhG1uViBHgyz",...}
{"type":"system","subtype":"task_notification","task_id":"abaee94bea336d530","tool_use_id":"toolu_01ULHQ3v3XXoPhG1uViBHgyz","status":"completed","summary":"The file `notes.txt` contains **3 lines**.","usage":{"total_tokens":13176,"tool_uses":1,"duration_ms":2617}}
```

The to-do list. `TodoWrite` is not in the tool list. The model loaded `TaskCreate` with `ToolSearch` (`select:TaskCreate`) and called `TaskCreate` three times and `TaskUpdate` three times. There is no special event. The tool results are text: "Task #1 created successfully: stamp" and "Updated task #1 status".

The interrupt. A foreground Bash command is also a task (`task_type` `local_bash`):

```json
{"type":"control_request","request_id":"drv-1-2","request":{"subtype":"interrupt"}}
{"type":"system","subtype":"task_notification","task_id":"bwnvb1235","tool_use_id":"toolu_01AfpzQfnQUKpP81hUEYBFVn","status":"stopped",...}
{"type":"result","subtype":"error_during_execution","stop_reason":"tool_use","terminal_reason":"aborted_tools",...}
```

The answer to the interrupt is `{"still_queued":[]}`. Before the result, a `tool_result` with `is_error: true` and the user text "[Request interrupted by user for tool use]" come. Exactly one `result` comes for turn 2.

The model change:

```json
{"type":"control_request","request_id":"drv-1-3","request":{"subtype":"set_model","model":"sonnet"}}
{"subtype":"success","request_id":"drv-1-3","response":{"model":"claude-sonnet-5-5"}}
```

The result of a turn. `usage` is for the turn. `modelUsage` and `total_cost_usd` add up over the session:

```json
{"type":"result","subtype":"success","stop_reason":"end_turn","terminal_reason":"completed","total_cost_usd":0.0932...,"usage":{"input_tokens":76,"cache_creation_input_tokens":37552,"cache_read_input_tokens":242341,"output_tokens":2905,...},"modelUsage":{"claude-haiku-4-5":{...,"contextWindow":200000,"costUSD":...}},...}
```

`get_context_usage` gives `categories`, `totalTokens`, `maxTokens`, `percentage`, and `model`. The SDK gave 42929 of 1000000 for Sonnet, and 34218 of 200000 for `claude-haiku-4-5` after the resume.

The SDK `supportedModels()` gives one entry for each alias:

```json
{"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"],...}
```

The values: `default`, `opus`, `fable`, `sonnet`, `haiku`, `claude-haiku-4-5`. The CLI `initialize` answer gives the same list.

### ACP

`initialize` (client capabilities `elicitation.form` and `subagents`). The answer has `loadSession: true` and the session capabilities `additionalDirectories`, `close`, `delete`, `fork`, `list`, `options`, `resume`, `status`, `systemPrompt`, `title`, and `_meta.claudeCode.promptQueueing`. `authMethods` is empty. The answer does not show steering.

`session/new` gives the config options `model` (`default`, `opus`, `fable`, `sonnet`, `haiku`), `effort`, `fast`, `ultracode`, and `mode` (`default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`). The current mode is `auto`. The driver set `default`. The value `claude-haiku-4-5` is not an option. The adapter refuses a value that is not in the list ("Invalid value for config option"). The driver used `haiku`, which is `claude-haiku-5-5`.

An approval. It has the tool call:

```json
{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"toolu_01Sf1xgrDEi1KkYS7PGUJhcF","name":"Edit","status":"pending","rawInput":{...},"title":"Edit notes.txt","kind":"edit","content":[{"type":"diff","path":"/workspace/demo-acp/notes.txt","oldText":"hello","newText":"hello world"}]},...}}
```

A question. It has the tool call ID:

```json
{"jsonrpc":"2.0","id":2,"method":"elicitation/create","params":{"mode":"form","toolCallId":"toolu_014fY9WkhDUwSryp3zV2hTQP","message":"Which color?","requestedSchema":{"type":"object","properties":{"question_0":{"type":"string","title":"Color","oneOf":[{"const":"Red",...},{"const":"Blue",...}]},...}}}}
```

The answer: `{"action":"accept","content":{"question_0":"Blue"}}`.

A steer. It is an extension, not standard ACP:

```json
{"jsonrpc":"2.0","id":6,"method":"_session/steering","params":{"sessionId":"87ceed27-...","prompt":[{"type":"text","text":"Also: end your final line with the word BANANA."}]}}
{"jsonrpc":"2.0","id":6,"result":{"outcome":"injected"}}
```

A subagent. The Agent tool runs async ("Async agent launched successfully"). The child is a separate session:

```json
{"sessionUpdate":"subagent_update","sessionId":"aa05407bf3043c32c","title":"Count lines in notes.txt","description":"general-purpose","capabilities":{"cancel":{}},"state":{"state":"running"}}
{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn","usage":{"inputTokens":16,"outputTokens":1272,"cachedReadTokens":136452,"cachedWriteTokens":6063,"totalTokens":143803},...}}
{"sessionUpdate":"subagent_update","sessionId":"aa05407bf3043c32c","state":{"state":"idle","stopReason":"end_turn"}}
{"sessionUpdate":"usage_update","used":19632,"size":1000000,"cost":{"amount":0.00445...,"currency":"USD"},"_meta":{"_claude/origin":{"kind":"task-notification",...},"_claude/model":"claude-haiku-5-5"}}
```

The answer to `session/prompt` (turn 1) comes before the child is idle. After that, the parent runs one more turn with no `session/prompt`. `_claude/origin` `task-notification` marks it.

The interrupt:

```json
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"87ceed27-..."}}
{"sessionUpdate":"tool_call_update","toolCallId":"toolu_012vP1o12iAjwCLEeaMey9Mp","status":"failed","_meta":{"claudeCode":{"toolName":"Bash","nonExecutionKind":"user-rejected"}},...}
{"jsonrpc":"2.0","id":7,"result":{"stopReason":"cancelled","usage":{"inputTokens":2,"outputTokens":123,...}}}
```

`session/load` in process 2 replays the full history before its answer: user messages (also the steer), thoughts, tool calls with their last status, the subagent, and the interrupt text.

## 5. The feature table

Works: the spike ran it and saw the result. Partial: it works with a gap (see the note). No: the spike saw that it does not work.

| Feature | CLI `stream-json` | SDK `query()` | ACP `claude-agent-acp` |
| --- | --- | --- | --- |
| Prompt | Works. A `user` line on stdin. One `result` for each turn. | Works. An async iterable of user messages. | Works. `session/prompt`; the answer is the end. |
| Text deltas | Works. `stream_event` `content_block_delta` (`text_delta`, `thinking_delta`). | Works. The same messages. | Works. `agent_message_chunk`, `agent_thought_chunk`. |
| Tool call with output | Works. `tool_use` in `assistant`, `tool_result` in `user`, the same `id`. | Works. | Works. `tool_call` (empty `rawInput`), then `tool_call_update` with `rawInput`, `kind`, the diff, and `rawOutput`. |
| Approval | Works. `control_request` `can_use_tool` with `tool_use_id` and `permission_suggestions`. Read and the child `wc -l` needed no approval. | Works. The `canUseTool` callback. | Works. `session/request_permission` with the tool call. |
| Question | Works. `can_use_tool` for `AskUserQuestion`; the answer in `updatedInput.answers`. | Works. `canUseTool`. | Works. `elicitation/create` form with `toolCallId`. The client must declare `elicitation.form`. With no form support, the adapter removes AskUserQuestion (source; [not verified] in a run). |
| To-do list | Partial. No `TodoWrite`. `TaskCreate` and `TaskUpdate` (deferred tools) with text results. No special event. | Partial. As the CLI. | No. `ToolSearch` found 13 deferred tools (17 in the CLI and the SDK) and no `TaskCreate`. [not verified] The source maps `TodoWrite` and `TaskCreate` to a `plan` update. |
| Subagent | Works. `task_started` (`tool_use_id`), child messages with `parent_tool_use_id` and `agent_id`, `task_progress`, `task_updated`, `task_notification`. The Agent `tool_result` ends the parent tool call. | Works. As the CLI. | Partial. With `subagents`: `subagent_update`, `session_message`, and a child session. The Agent runs async: the parent turn ends before the child. With no `subagents`: the child tool calls come in the parent session with `_meta.claudeCode.parentToolUseId`. |
| Interrupt: exactly one end | Works. `interrupt` gives `{still_queued:[]}`, the task `stopped`, a `tool_result` error, and exactly one `result` `error_during_execution`, `terminal_reason` `aborted_tools`. | Works. `q.interrupt()`. Exactly one `result`, the same fields. | Works. `session/cancel`. The open tool call ends `failed`. Exactly one answer `cancelled`. |
| Steer | Works with priority `next`: one `result`, and the model obeyed. Priority `now` stops the turn (`aborted_streaming`) and gives two `result` for one prompt (`cli-run1-steer-now.jsonl`). | Works. Priority `next`. | Works. `_session/steering` gives `injected`. An extension; `initialize` does not show it. |
| Usage: tokens of each turn | Works. `result.usage` is for the turn. `modelUsage` and `total_cost_usd` are for the session. | Works. As the CLI. | Works. `usage` in the answer to `session/prompt`. |
| Usage: context size | Works. `get_context_usage` on request. `modelUsage.*.contextWindow`. | Works. `getContextUsage()`. | Works. `usage_update` `used`, `size`, `cost`. |
| Resume after a process restart | Works. `--resume <session_id>`; the model remembered Blue and BANANA. `total_cost_usd` starts again from 0. After a steer `now`, the resume sent an extra empty `result` (`origin.kind` `task-notification`). | Works. `resume`; the model remembered. `total_cost_usd` continued (0.083, then 0.088). The kill of Bun also stopped the `claude` process. | Works. `session/load` replays the history; the model remembered. `cost.amount` continued. |
| Model list and set | Works. `initialize` gives the list. `set_model` gives the full ID. | Works. `supportedModels()` with `resolvedModel`, `displayName`, and effort levels. `setModel()`. | Partial. Aliases only (`default`, `opus`, `fable`, `sonnet`, `haiku`). No full model ID. `session/set_config_option`. |

## 6. The licenses

| Package | Version | License | Engines |
| --- | --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` | 0.3.332 | "SEE LICENSE IN README.md". The README says: © Anthropic PBC, all rights reserved, use is subject to the Legal Agreements (https://code.claude.com/docs/en/legal-and-compliance). | `node >=18.14` |
| `@agentclientprotocol/claude-agent-acp` | 0.112.0 | Apache-2.0 (Zed Industries). It depends on the SDK, so the SDK terms also apply. | `node >=22` |
| `@agentclientprotocol/sdk` | 2.12.0 | Apache-2.0 | |
| Claude Code CLI | 2.1.331 | [not verified] The same Anthropic terms. The image of sand already contains it. | A native binary |

The SDK is not open source. The adapter can use it under the Anthropic terms. [not verified] The terms let sand put the SDK into the `sand-bridge` binary and give that binary to other people. A legal review must decide this.

## 7. The runtime needs

| Need | CLI | SDK | ACP |
| --- | --- | --- | --- |
| Runtime | None. The bridge speaks JSON lines to the binary in the image. | Bun 1.3.14 ran it. | Bun 1.3.14 ran it (`bun dist/index.js`), also below `node >=22` of `engines`. |
| Claude Code binary | `/usr/local/bin/claude` | `pathToClaudeCodeExecutable` to the binary of the image | `CLAUDE_CODE_EXECUTABLE` to the binary of the image |
| Size on disk | 0 | 5.1 MB for the SDK. `bun install` also added the optional packages `claude-agent-sdk-linux-x64` (384 MB) and `-musl` (369 MB). [not verified] An install with no optional packages works with `pathToClaudeCodeExecutable`. | 756 MB. It has its own SDK 0.3.331 and the binaries. |
| Credential | `~/.sand/claude.env` | The same | The same. `authMethods` is empty. |
| Process | One `claude` process for each session | The SDK starts one `claude` child. SIGKILL of the Bun parent also stopped the child. | The adapter starts `claude` through the SDK. `kill -9` of the adapter left no `claude` process. |

## 8. The answer

Use the Claude Agent SDK `query()` with `pathToClaudeCodeExecutable` set to the Claude Code binary of the image. It gave all features except a native to-do event. It has typed methods for the interrupt, the model, the models list, and the context usage. The CLI `stream-json` gave the same events, so it is the fallback if the SDK license does not let sand put the SDK into `sand-bridge`.

Do not use `claude-agent-acp` for Claude Code. The reasons:

1. The to-do tools were not available in the ACP session.
2. The adapter makes each subagent async. The answer to `session/prompt` comes before the child ends, and then the agent starts a turn with no prompt.
3. It gives only model aliases. The adapter cannot select `claude-haiku-4-5`.
4. It is 756 MB and has its own copy of the SDK (0.3.331, one version behind).
5. The steer is an extension that `initialize` does not show.

The costs of the SDK:

- There is no native to-do event. The adapter makes the to-do list from the inputs of `TaskCreate` and `TaskUpdate` and their results.
- A turn can start with no prompt (`origin.kind` `task-notification`). The adapter must not treat that `result` as the end of a user turn.
- `total_cost_usd` is for the process (CLI) or for the session (SDK). The spike did not find the cause of the difference.
- The steer must use priority `next`. Priority `now` stops the turn.

## 9. The effect on the adapter interface (section 8)

The text of section 8 already has most of the changes of spike 0.1. The spike found these gaps for Claude Code.

| # | Type | Gap | Proposed change |
| --- | --- | --- | --- |
| 1 | `turn.started` | Claude Code can start a turn with no prompt from the client (a subagent or a background task ends). | Add `origin: "prompt" \| "agent"` and `promptId?`. The adapter sends `origin: "agent"` for a turn with `origin.kind` `task-notification`. |
| 2 | `prompt.steer` | The CLI and the SDK have three priorities. `now` stops the turn. | The Claude adapter sends the steer with priority `next`. No change to the type. |
| 3 | `turn.canceled` | The CLI sends `result` `error_during_execution` with `terminal_reason` `aborted_tools`. ACP sends `cancelled`. | The adapter maps these to `turn.canceled`. No change to the type. |
| 4 | `Item` `todo` | Claude Code has no to-do event. The tasks come from `TaskCreate` and `TaskUpdate`, one task for each call. | No change to the type. The adapter keeps a task list for each session and sends a full `todo` item after each call. |
| 5 | `Item` `subagent` | Claude Code gives a `task_id`, the Agent `tool_use_id`, `subagent_type`, and `is_backgrounded`. | `parentItemId` is the Agent tool call. `agent` is `subagent_type`. `native` is `task_id`. The child items point to the subagent item. |
| 6 | `Item` `background_job` | A foreground Bash command is also a task (`local_bash`). | The adapter makes a `background_job` item only when `is_backgrounded` is `true`. |
| 7 | `usage` | `result.usage` is for the turn. `modelUsage` and `total_cost_usd` add up. The context size comes on request. | Add `model?` to `usage`. The adapter sends `scope: "turn"` from `result.usage`, and `scope: "session"` from `get_context_usage`. |
| 8 | `SessionConfigState` | A model has an alias, a full ID, a display name, and effort levels. | Each model entry has `id`, `label`, `resolved?`, and `effortLevels?`. `configure` accepts the alias or the full ID. |
| 9 | `AgentRequest` `question` | `AskUserQuestion` can have several questions, each with `header`, options, and `multiSelect`. | `kind: "question"` has `questions[]` with `id`, `header?`, `text`, `options[]`, `multiSelect`. The decision `answer` has one `values[]` for each question. |
| 10 | `AgentRequest` `permission` | Claude Code sends `permission_suggestions` (a rule, or a mode for the session). | The adapter maps a suggestion with `destination: "session"` to `allow_session`. It does not offer rules that write to the settings files. |
| 11 | `Capability` | Missing value for Claude. | No new value. The Claude adapter declares `prompt.steer`, `session.resume`, `session.configure`, `permission`, `question`, `todo`, `subagent`, `subagent.events`, `usage.tokens`, `usage.context`, `background_jobs`. [not verified] `prompt.queue`. |

## 10. Open items

1. [not verified] The SDK license lets sand put the SDK into `sand-bridge` and give the binary to customers. If not, use the CLI `stream-json` directly.
2. [not verified] An install of the SDK with no optional packages (no 384 MB binary) runs with `pathToClaudeCodeExecutable`.
3. [not verified] A resume in a new sandbox (a move, spike 0.3). The spike tested a resume in the same sandbox after a process restart.
4. [not verified] The cause of the difference in `total_cost_usd` after a resume (the CLI starts from 0, the SDK continues).
5. [not verified] A queued prompt during a turn (`prompt.queue`). ACP shows `promptQueueing`; the spike did not send a second prompt during a turn.
6. [not verified] Compaction events. The turns were too short.
7. [not verified] Plan mode and the plan approval (`ExitPlanMode`).
8. [not verified] The decisions "allow for the session" and "deny". The driver sent only "allow once".
9. [not verified] An approval in a subagent. In the spike, the child `wc -l` needed no approval.
10. [not verified] Images in a prompt.
11. [not verified] The to-do list in ACP. The source maps `TodoWrite` and `TaskCreate` to `plan`, but the tools were not available.
12. [not verified] A background subagent (`run_in_background`) in the CLI and the SDK. The spike saw `is_backgrounded: false`.
