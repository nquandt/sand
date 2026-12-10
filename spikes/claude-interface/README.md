# Spike 0.2: claude-interface

Throwaway code for spike 0.2 of `docs/ui-plan.md`. The result is in `docs/research/spike-claude-interface.md`.

There is one driver for each interface. Each driver runs the same session and writes a recording (`recordings/`).

| File | Interface |
| --- | --- |
| `cli-driver.ts` | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` |
| `sdk-driver.ts` | `@anthropic-ai/claude-agent-sdk` `query()` with streaming input and `pathToClaudeCodeExecutable` |
| `acp-driver.ts` | `@agentclientprotocol/claude-agent-acp` (ACP v1, raw JSON-RPC over stdio) |
| `common.ts` | The prompts, the recorder, and the answer to the question |
| `setup.sh` | Makes `/workspace/demo-cli`, `/workspace/demo-sdk`, `/workspace/demo-acp` in the sandbox |

## How to run

From the repository root on the host:

```sh
bun run sand new s02-claude --harness claude
tar cf - -C spikes/claude-interface . --exclude=recordings | docker exec -i sand-s02-claude-g1 bash -c 'mkdir -p ~/spike && cd ~/spike && tar xf - && bun install && bash setup.sh'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && bun cli-driver.ts /workspace/demo-cli cli.jsonl'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && bun sdk-driver.ts /workspace/demo-sdk sdk.jsonl'
docker exec sand-s02-claude-g1 bash -lc '. ~/.sand/claude.env; cd ~/spike && ACP_RUNTIME=bun bun acp-driver.ts /workspace/demo-acp acp.jsonl'
bun run sand delete s02-claude
```

The image has Bun and no Node. All three drivers and the ACP adapter ran with Bun. `recordings/README.md` tells what each recording contains.
Run one driver at a time: the SDK and ACP drivers stop all `claude` processes after the kill of process 1.
`SPIKE_MODEL` sets the model (default `claude-haiku-4-5`). `STEER_PRIORITY` sets the priority of the steer message in the CLI driver (default `next`).
The recordings contain session IDs and tool IDs. Before you commit a new recording, remove the host name of the control plane, tokens, and account IDs.
