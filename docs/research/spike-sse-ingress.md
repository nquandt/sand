# Spike 0.4: an SSE stream through the ingress of Azure Container Apps

Status: prepared. It did not run. It needs the approval of the owner, because it deploys a temporary Container App.
Date: 2026-11-24. Branch: `ui-architecture`.

## 1. The question

The control plane runs as a Container App. The client API sends the session events as SSE (section 9 of `docs/ui-architecture.md`).

1. Does an SSE stream go through the ingress with no buffer?
2. Does it stay open for more than 240 seconds, with a heartbeat each 15 seconds?
3. When does the ingress close a stream that sends no bytes?
4. Does a WebSocket go through the ingress for 300 seconds?

## 2. The method

The script `spikes/sse-ingress/run-azure.sh` does these steps:

1. It makes the Container App `sand-spike-sse` in the Container Apps environment that the owner gives.
   The app uses the public image `oven/bun:1.3.14`. The test server `spikes/bridge-transport/server.ts` goes in as base64 in an environment variable.
   No registry gets a new image. The app has one replica and external ingress on port 8080.
2. It runs `spikes/bridge-transport/client.ts` on the workstation. Four tests run at the same time:
   - SSE for 300 s, a tick each second, a heartbeat each 15 s.
   - SSE for 600 s, a tick each 10 s, a heartbeat each 15 s.
   - SSE for 600 s with no tick and no heartbeat. The close time shows the idle timeout of the ingress.
   - WebSocket for 300 s, with a tick and an echo each second.
3. It sends POST requests of 20 KB for 30 s.
4. It writes the result lines to `spikes/sse-ingress/out/results.jsonl` (Git ignores this folder). It replaces the host of the app with `<app-host>`.
5. It deletes the app. With `SPIKE_KEEP=1`, the app stays for spike 0.5. Then delete it by hand after spike 0.5.

## 3. The commands

```sh
az login
SPIKE_RG=<resource group> SPIKE_ENV=<Container Apps environment> bash spikes/sse-ingress/run-azure.sh
```

The script needs `az` with the `containerapp` extension, and `bun`. The values of the tenant go only in the environment variables. Do not write them into the repository.

## 4. The output

None. The spike did not run.

## 5. The answer

None. [not verified]
