# Spike 0.1: the OMP interface

Throw-away code for spike 0.1 of `docs/ui-plan.md`. The result is in `docs/research/spike-omp-interface.md`.
The code drives `omp --mode rpc-ui`, `omp --mode rpc`, and `omp acp` through one scripted session and records each message.

| File | What it does |
| --- | --- |
| `lib.ts` | Starts an `omp` process, reads JSON lines, and records the two directions (with redaction). |
| `rpc-ui-driver.ts` | Drives `omp --mode rpc-ui` or `omp --mode rpc`. |
| `acp-driver.ts` | Drives `omp acp`. |
| `summarize.ts` | Counts the message kinds in a recording. |
| `recordings/` | The recordings. See `recordings/README.md`. |

## How to run

Run the drivers in a local Docker sandbox. The sandbox uses the gateway files that sand writes. Do not use `/login` or an API key.

```sh
cd /c/repos/sand
bun run sand new s01-omp --harness omp
export MSYS_NO_PATHCONV=1           # Git Bash only
C=sand-s01-omp-g1
docker exec -u root $C mkdir -p /state/spike/driver
for f in lib.ts rpc-ui-driver.ts acp-driver.ts; do docker cp spikes/omp-interface/$f $C:/state/spike/driver/$f; done
docker exec -u root $C chown -R sand:sand /state/spike
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun rpc-ui-driver.ts /state/spike/rpc-ui-session.jsonl rpc-ui'
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun rpc-ui-driver.ts /state/spike/rpc-session.jsonl rpc'
bun run sand exec s01-omp -- bash -lc 'cd /state/spike/driver && bun acp-driver.ts /state/spike/acp-session.jsonl'
docker cp $C:/state/spike/acp-session.jsonl spikes/omp-interface/recordings/acp-session.jsonl
bun spikes/omp-interface/summarize.ts spikes/omp-interface/recordings/acp-session.jsonl
bun run sand delete s01-omp
```

Each driver run takes approximately 1 to 2 minutes and uses the model `anthropic/claude-haiku-4-5`.
