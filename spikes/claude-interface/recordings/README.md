# Recordings of spike 0.2

Each file is JSON lines. One line is one message.

| Field | Value |
| --- | --- |
| `ts` | The time (ISO 8601, UTC) when the driver saw or sent the message |
| `iface` | `cli`, `sdk`, or `acp` |
| `dir` | `in`: the driver sent it to Claude Code. `out`: Claude Code sent it to the driver. `note`: a remark of the driver, or a line of stderr |
| `proc` | `1` before the kill, `2` after the resume |
| `msg` | The message, not changed (see "Redaction") |

All runs were in the sandbox `s02-claude` (Claude Code 2.1.331, Bun, no Node) on 2026-11-25.

## The files

| File | Interface | Contents |
| --- | --- | --- |
| `cli.jsonl` | `claude -p` stream-json | Model `claude-haiku-4-5`. Turn 1: to-do list (TaskCreate x3, TaskUpdate x3), Bash, Read, Edit, two approvals (Bash, Edit), AskUserQuestion, subagent (Agent tool), steer with priority `next`. Turn 2: Bash `sleep 20`, interrupt with `control_request interrupt`. `set_model sonnet`. Turn 3 (Sonnet). `get_context_usage`. `kill -9` of the CLI. Process 2 with `--resume`, turn 4. |
| `cli-run1-steer-now.jsonl` | `claude -p` stream-json | The first run, with an older prompt. Steer with priority `now`: the turn stops (`terminal_reason: aborted_streaming`) and a second result comes for one prompt. TodoWrite is absent, so the model wrote a file. The `sleep` ran in the background with no approval, so the interrupt did not stop a tool. After the resume, an empty result with `origin.kind: "task-notification"` comes before the turn. |
| `sdk.jsonl` | `@anthropic-ai/claude-agent-sdk` 0.3.332 `query()` | The same flow as `cli.jsonl`. `canUseTool` callbacks are in the file as `{"callback":"canUseTool", ...}` (out) and `{"callbackAnswer":"canUseTool", ...}` (in). `supportedModels()`, `interrupt()`, `setModel()`, `getContextUsage()`. The driver kills the Bun process (SIGKILL) and records the `claude` processes before and after. Process 2 uses `resume`. |
| `acp.jsonl` | `@agentclientprotocol/claude-agent-acp` 0.112.0, ACP v1 | Client capabilities `elicitation.form` and `subagents`. Model value `haiku` (the adapter maps it to `claude-haiku-5-5`; `claude-haiku-4-5` is not an option). Turn 1: Bash, Read, Edit, two `session/request_permission`, `elicitation/create` for the question, `_session/steering`, subagent (`subagent_update`, `session_message`, a child session). The to-do tools are absent. Turn 2: `session/cancel` during `sleep 20`. Model `sonnet` with `session/set_config_option`. Turn 3. `kill -9`. Process 2 with `session/load` (full replay), turn 4. |
| `acp-run1-no-subagents.jsonl` | The same adapter | The first ACP run. The client did not declare `subagents`, so the child tool calls come in the parent session with `_meta.claudeCode.parentToolUseId`. The interrupt did not occur (an error in the driver): turn 2 ran to the end. |

The common prompt is in `../common.ts`. After the runs of `cli.jsonl`, `sdk.jsonl` and `acp-run1-no-subagents.jsonl`, step 1 of the prompt got a hint to load TaskCreate with ToolSearch. `acp.jsonl` used the new text.

## Redaction

- The name of the environment variable of the token (in `init.account.tokenSource`) is replaced with `<token-env-var>`. The recordings had no token value.
- A search found no control plane host name, no sandbox token, no authorization header value, no e-mail address, and no account, organization, or tenant ID.
- The UUIDs in the files are session IDs, message IDs, and request IDs of the sandbox. They are not account IDs.
