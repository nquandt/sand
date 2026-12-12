# Turns: use a sandbox as a subagent

Status: preview. The commands and the JSON fields can change.

A turn is one prompt that the agent in a sandbox processes with no terminal.
A program (for example a parent agent, a script, or a service) can give work to a sandbox and get the result back.

## The commands

| Command | What it does | Exit code |
|---|---|---|
| `sand new <name> --harness omp --from <path> --prompt "<prompt>" [--model <provider/model>] [--max-time <time>]` | Makes the sandbox and sends its first prompt. With a control plane, it is visible in the sandbox chat session. | 0 |
| `sand send <name> [<prompt>] [--model <provider/model>] [--max-time <time>] [--wait] [--through-input] [--steer | --interrupt] [--json]` | Queues a prompt in the shared chat session when the control plane and harness have a session bridge; otherwise uses the legacy in-sandbox turn path. No prompt reads standard input. `--steer` and `--interrupt` change the delivery (see below). | 0; `--wait` returns the result's code; 2 for `--steer` with `--interrupt` |
| `sand wait <name> [--timeout <time>] [--through-input] [--json]` | Waits for the latest prompt sent by `sand send`. `--timeout` takes seconds or a duration (`ms`, `s`, `m`, `h`, `d`). | 0 done, 1 failed or lost, 4 needs input, 124 timeout, 2 bad `--timeout` |
| `sand result <name> [--json] [--turn <n>]` | Shows the prompt's final answer, model, usage when reported, status, and uncommitted files. `--turn` applies only to the legacy path. | 0 done, 1 failed, 3 running, 4 needs input |
| `sand requests <name> [--all] [--json]` | Lists open requests for the sandbox's chat session. `--all` adds answered requests from the latest prompt that has an answer. | 0 |
| `sand answer <name> <request ID> <answer>...` | Answers a question or approves a tool request. Use `--json <file|->` for a `RequestDecision` or `{ "fields": ... }`. | 0 answered, 1 not open or refused, 2 invalid answer |
| `sand escalate <name> <request ID> [--note <text>]` | Gives an open request of a `parent` session to the owner. The request stays open; the first answer (yours or the owner's) wins. Prints one line for your own thread. | 0 escalated, 1 not open or refused, 2 bad arguments |

With a control plane and the `omp` session bridge, the web UI shows the same prompt and live stream as `sand chat`. Prompts queue in the session; `sand send` prints the session ID and prompt ID, and notes when another prompt is running. JSON output includes these IDs.

By default `sand send` queues the prompt: it runs after the turn that runs now and after the prompts queued before it. Two options change this; they exclude each other and need the chat session (not the legacy turn path):

- `--steer` sends the prompt into the running turn. The agent reads it at its next tool boundary, as `/steer` in `sand chat` does. With no running turn, or with a harness that cannot steer, it is a normal prompt.
- `--interrupt` stops the running turn (the session interrupt, as `/interrupt` in `sand chat`), then queues the prompt, thus it is the next turn. Prompts that were queued before it still go first. With no running turn, it is a normal prompt.

JSON output gives `delivery` (`queue`, `steer`, or `interrupt`); with `--interrupt` it also gives `interrupted`.
`--through-input` keeps the prior wait behavior: print each newly opened request once on standard error and wait for the prompt to end. Without it, `sand wait` and `sand send --wait` return immediately on an open request with exit code 4. `sand result` also reports `needs_input` with exit code 4.

For `sand answer`, use `allow`, `allow-session`, or `deny [--message <text>]` for a permission request. A request with one question accepts one value; multiple questions accept `<question ID>=<value>` pairs, where a repeated key adds a value to a multi-select question. Forms accept `<field name>=<value>` pairs. `--json <file>` reads a `RequestDecision` or a fields object; `-` reads standard input.

The wait JSON for a request has `status: "needs_input"`, `promptStatus`, `parked`, and `requests`. Each request includes its ID, kind, title, questions or form, and an `answer` command.

`parked: true` means the owner parked the session while it waited for questions (`POST /v1/sessions/<id>/park`,
[elicitation.md](elicitation.md), section 3.5): the harness stopped and the cloud sandbox stopped, but the prompt stays
`running` (`processing`) and the requests stay open. Answer as usual: the answer starts the sandbox, and a new omp
process continues the prompt with the answer. The resume takes the start time of the sandbox (minutes).

The questions of the agent follow the question route of the chat session ([elicitation.md](elicitation.md), section
3.4). `sand new --prompt` and a `sand send` that makes the session set `parent`: you (the caller) get them first with
exit code 4 of `sand wait`, and the owner may also answer. A request that is still open after 30 minutes escalates to
the owner (`--escalate-after <time>` changes the time); `sand escalate` does it at once. `--questions human` gives
them to the owner only. `--questions off` removes the `ask` tool of omp at its next start and tells the agent to
decide, or to stop and report what it needs; it does not go with `--approval ask`. An explicit `--questions` on
`sand send` also changes the route of a session that exists.

`--model <provider/model>` selects the session model through the same configuration path as the web model selector; the session API has no per-prompt model field. `--max-time <time>` is enforced by the waiting CLI: after the prompt starts and the time elapses, the CLI re-reads the prompt and current queue before sending a session interrupt. It keeps polling until the prompt is terminal or the `sand wait` timeout ends (the timeout wins even after the interrupt). A completion or failure that wins the race keeps its server status; an interrupt that reaches the harness reports `max time`, while a bridge loss reports `bridge_lost`. Keep `sand wait` or `sand send --wait` running for the limit to be enforced. Durations accept `ms`, `s`, `m`, `h`, and `d`. Each command accepts `--json`.

## A full flow

```
sand new task1 --harness omp --from ./my-repo --prompt "Correct the test that fails in src/a.test.ts."
sand wait task1 --timeout 1800
sand result task1 --json
sand send task1 --wait "Now add a test for the empty input."
sand pull task1
sand delete task1
```

## The result

```json
{
  "sessionId": "ses_...",
  "promptId": "prm_...",
  "status": "done",
  "promptStatus": "completed",
  "text": "The final assistant answer of the prompt's turn.",
  "model": "anthropic/claude-opus-5-5",
  "usage": { "input": 6, "output": 138, "cost": 0.0088 },
  "error": null,
  "uncommitted": [{ "dir": "/workspace/my-repo", "files": [" M src/a.ts", "?? src/b.ts"] }]
}
```

For the session path, `status` is `running`, `done`, `failed`, or `needs_input`; `promptStatus` preserves the API status. A canceled or interrupted prompt reports `failed` to keep the command exit codes stable. `needs_input` is CLI output, not a session status. `error` gives the failure or interruption reason. The legacy turn path may also report `lost` when its sandbox process disappeared without an exit code.

`usage` and `model` are null when the bridge did not report them. `uncommitted` contains `git status --porcelain` lines for each repository under `/workspace`. Use `sand pull` to get the work, with the commits, as a Git ref.

## How it works

- With a control plane and an `omp` session bridge, `sand send` queues a prompt in the sandbox's chat session. The web UI and CLI show the same durable prompt events and streamed drafts.
- The control plane serializes execution but accepts more than one queued prompt. `sand send` warns when a prompt is already running.
- `sand wait` long-polls the prompt-specific route in calls of at most 25 seconds, and asks for no more time than the `--timeout` has left. The control plane caps a wait at 25 seconds and answers with the current status at the cap. A 502, 503, or 504 answer or a network failure is tried again after 1, 2, 4, then 10 seconds, until the timeout ends; the CLI prints a warning for each retry. A 409 `no_bridge` from the max-time interrupt is handled, then the CLI polls for and reports the terminal status. A 401 answer (the Entra access token expired during a long wait) is tried again one time with a new token; the CLI also renews the token shortly before it expires. Other errors end the command with one line on standard error and exit 1.
- The CLI long-polls with `until=input`; the control plane answers when a request opens, and the CLI returns with exit 4. A CLI that omits `until=input` gets the existing long-poll behavior, so an older client does not spin while a request stays open. `--through-input` consumes those request responses and prints each ID once on standard error.
- `GET /v1/sessions/<id>/requests?status=open` lists open requests; the answer route rejects a decision that does not match the request with `400 invalid_answer`. Answers made while the bridge is disconnected are replayed after hello only to the same harness process, not to a replacement process.
- The CLI stores the latest session ID and prompt ID in one atomic file per sandbox under `~/.sand/session-prompts/<sandboxId>.json`; corrupt state is an error, not a fallback.
- If a prompt stays queued without a connected bridge, `sand wait` warns after 60 seconds and reports `lost` (exit 1) after 5 minutes. For a processing prompt, the control plane scans every 5 seconds and retries bridge start every 15 seconds; if no bridge connects within 5 minutes, or a replacement harness process takes over, it interrupts the prompt with reason `bridge_lost`. A bridge-less interrupt marks the prompt terminal; if the same harness reconnects later, the control plane sends a delayed `turn.interrupt` before dispatching another prompt. The wait response includes bridge connectivity and session runtime state.
- Without a control plane or without a harness session bridge, the legacy turn command runs in the sandbox. Its files are under `/state/home/.sand/turns/<n>`.

## Limits

- The legacy turn path requires a harness adapter with a `turn` implementation in `src/harness/registry.ts`; `--turn <n>` is available only there.
- `--max-time` is not a server deadline. For a deadline that the control plane enforces, create the session with `limits.timeoutSeconds` (docs/control-plane.md, "Session deadline and turn limit"). It is checked only while `sand wait` or `sand send --wait` is running; on expiry, that client sends the supported session interrupt. A stopped waiting client cannot enforce the limit.
- The session path uses the normal session interrupt for cancellation. A canceled or interrupted prompt exits as failed; it can still be inspected in the web transcript. When bridge recovery expires, the wait status is `interrupted`, the prompt remains `canceled`, and `prompt.error` / `result.error` contain `bridge_lost`.
