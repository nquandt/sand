# Spike 0.5: the transport of the bridge

Status: the Docker part is done. The Azure part is prepared, but it did not run. It needs the approval of the owner.
Date: 2026-11-24. Branch: `ui-architecture`.

The mark [not verified] shows a statement that the spike did not run and see.

## 1. The question

The bridge in a sandbox must connect to the control plane (section 7 of `docs/ui-architecture.md`).
With the credentials outside, the bridge cannot hold a token. An egress proxy adds the token:

- Docker: the proxy container `sand-proxy` (`src/proxy/proxy.ts`). The bridge uses the control path `http://sand-proxy:3128/<path>`.
- Azure: the egress policy of the sandbox, with a `Transform` rule that sets the `Authorization` header.

The questions:

1. Does a WebSocket from the sandbox go through each proxy?
2. Does an SSE stream go through each proxy with no buffer?
3. Does a POST with a body of 20 KB go through each proxy?
4. Does an outbound connection keep a cloud sandbox awake for more than 15 minutes?

## 2. The method of the Docker part

The test is `spikes/bridge-transport/run-docker.sh`. It copies the layout of a Docker sandbox with `--credentials outside`:

1. A private Docker network `s05-net`.
2. The container `s05-server` runs `spikes/bridge-transport/server.ts`. This is the "control plane" for the test.
3. The container `s05-proxy` runs the `src/proxy/proxy.ts` of the repository, with the network alias `sand-proxy`.
   Its `rules.json` has `control: http://s05-server:8080` and one rule: the path `/bridge/*` gets `Authorization: Bearer spike-test-token`. The token is a test value.
4. Each client is a container on the same network. It runs `spikes/bridge-transport/client.ts`.

The server sends a `tick` event each second and a `heartbeat` event each 15 seconds. The client measures the lag of each event:
lag = (arrival - first arrival) - (server time - first server time). A buffer in a proxy makes a large lag.
The server reports `auth=true` only when the request has an `Authorization` header. It does not show the value.

## 3. The commands

```sh
bash spikes/bridge-transport/run-docker.sh 300   # the SSE stream through the proxy runs 300 seconds
bash spikes/bridge-transport/run-docker.sh 20    # a short run
```

The script needs Docker and the image `sand-base:latest`. It removes its containers and its network at the end.

## 4. The output (Docker)

The run of 300 seconds:

| Test | Result |
| --- | --- |
| SSE through the control path of the proxy, 300 s | 299 events, 19 heartbeats, `end` received, max lag 14 ms, p95 lag 1 ms, `auth=true` |
| SSE direct to the server (reference) | max lag 15 ms |
| WebSocket through the control path of the proxy | Fails: `Expected 101 status code`, close code 1002 |
| WebSocket direct to the server (reference) | Works: 19 events in 20 s, close code 1000 |
| POST of 20 KB through the control path of the proxy, 10 s | 38 requests, all status 200, `auth=true` |
| SSE on the path `/v1/sessions/x/stream` through the proxy | 403 from the proxy: no rule matches the path |

The run of 20 seconds after a change to the test server gave the same result. The two lines of the WebSocket test:

```json
{"label":"direct-ws","mode":"ws","events":19,"endReceived":true,"closedAfterSeconds":22.1,"closeCode":1000,"closeReason":"done","echoRttP50Ms":0,"echoRttMaxMs":1}
{"label":"proxy-ws","mode":"ws","events":0,"error":"WebSocket connection to 'ws://sand-proxy:3128/bridge/ws?seconds=20&everyMs=1000' failed: Expected 101 status code","closeCode":1002}
```

## 5. Why the WebSocket fails in Docker

The code of `src/proxy/proxy.ts` explains the result:

- The control path goes to a local `Bun.serve`. Its `fetch` handler calls `control()`. That function makes a new `fetch` request to the control plane.
  `fetch` cannot do an HTTP upgrade.
- The list of hop-by-hop headers removes `upgrade` and `connection`.
- `control()` reads the full request body with `arrayBuffer()` before it sends the request. A POST is thus not a stream. The answer is a stream, so SSE works.

The proxy sends a request on the control path only when a rule matches the host, the path, and the method.
A rule for `/bridge/*` is thus sufficient for SSE and POST. No other change to `proxy.ts` is necessary for them.

## 6. The answer of the Docker part

1. WebSocket: no, not with the proxy of today. Two options:
   - The bridge uses SSE for the commands from the control plane, and POST for the events to the control plane.
   - `proxy.ts` gets an Upgrade passthrough on the control path: a raw TCP pipe after the rule check and the header change. [not verified]
2. SSE: yes. The lag through the proxy was the same as the lag with no proxy. The stream stayed open for 300 seconds.
3. POST: yes. The proxy reads the full body first. For bodies of 20 KB, this has no effect.
4. The sandbox of the test needs the rule `/bridge/*` in `rules.json` for the two credential modes. Phase 2, step 3 of the plan adds it.

## 7. The Azure part (prepared, not run)

CAUTION: the scripts make Azure resources. Do not run them before the owner approves.

The script `spikes/bridge-transport/azure-sandbox.ts` uses `AzureApi` and the sign-in of the engineer, as `sand` does with no control plane.
The test server is the temporary Container App of spike 0.4. Run `spikes/sse-ingress/run-azure.sh` with `SPIKE_KEEP=1` first.

```sh
SAND_AZURE_SUBSCRIPTION=... SAND_AZURE_RESOURCE_GROUP=... SAND_AZURE_GROUP=... SAND_AZURE_REGION=... \
SPIKE_HOST=<host of the test app> SPIKE_IMAGE=<disk image> \
bun spikes/bridge-transport/azure-sandbox.ts all
```

The script does these steps:

1. For `Partial` and for `Full` inspection, it makes a sandbox with a `Transform` rule on `<test host>/bridge/*`. The rule sets `Authorization`.
2. In each sandbox, the client tries SSE (60 s), WebSocket (30 s), POST (10 s), and a path with no rule.
3. Keep-awake test: two sandboxes with `autoSuspendPolicy {enabled: true, interval: 900, mode: "Memory"}`.
   One runs only an outbound SSE stream of 25 minutes. The other has no traffic.
   The script reads the state of the two each minute with a GET from the workstation, not with an exec.
4. The script deletes each test sandbox at the end. It prints no host, no token, and no sandbox ID.

The expected results are not known. [not verified]
If an outbound stream does not keep the sandbox awake, the control plane can control the suspend itself.
The control plane can set `autoSuspendPolicy.enabled: false` while a turn runs, or it can call stop and resume. [not verified]
