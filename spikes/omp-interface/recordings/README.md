# Recordings of spike 0.1

OMP 18.22.2 in a local Docker sandbox, on 2026-11-25 (UTC). Model: `anthropic/claude-haiku-4-5`. Approval mode: `always-ask`.

| File | Interface | Processes |
| --- | --- | --- |
| `rpc-ui-session.jsonl` | `omp --mode rpc-ui` | 1: four turns. 2: `--resume <sessionFile>` after a SIGKILL, one turn. |
| `rpc-session.jsonl` | `omp --mode rpc` | The same script as `rpc-ui`. |
| `acp-session.jsonl` | `omp acp` | 1: four turns. 2: `session/resume` after a SIGKILL, one turn. 3: `session/load` after a SIGKILL (replay only). |

The four turns of process 1:

1. A to-do list, `ls -la`, an edit of `notes.txt`, and a question (the `ask` tool).
2. One subagent (the `task` tool).
3. A steer during `sleep 8`.
4. An interrupt during `sleep 60`.

## The format

One JSON object on each line:

```json
{"ts":"2026-11-25T04:45:44.702Z","dir":"recv","proc":1,"msg":{"type":"prompt_result","id":"c13","agentInvoked":true,"status":"aborted","sessionSettled":true}}
```

| Field | Meaning |
| --- | --- |
| `ts` | The time of the driver, ISO 8601, UTC. |
| `dir` | `send`: driver to `omp`. `recv`: `omp` to driver. `note`: a step or a result of the driver. `stderr`: a line on the standard error of `omp`. |
| `proc` | The number of the `omp` process (1, 2, or 3). |
| `msg` | The message, not changed, except the redaction. |

## Redaction

`lib.ts` changes each line before it writes it: the control plane host becomes `<control-host>`, `sbt_...` becomes `<sandbox-token>`, `Bearer` values, `apiKey`, `authorization`, and `token` values become `<redacted>`, and e-mail addresses become `<email>`.

The files are large because `message_update` frames contain the full partial message. `set_event_filter` can make them smaller. The spike did not use it.

Count the message kinds with `bun ../summarize.ts <file>`.
