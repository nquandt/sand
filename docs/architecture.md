# Architecture

sand provides isolated computers for agent work. It runs sandboxes on an engineer's computer or in the cloud. The CLI, control plane, and web app manage sandboxes and sessions. Agents run in the sandboxes.

## Parts

- **CLI** — `src/cli/main.ts` parses commands and connects the CLI to the engine and control plane. `src/client/control.ts` sends control-plane API requests. The CLI can also run without a control plane.
- **Engine and catalog** — `src/engine/engine.ts` manages sandbox creation, start, stop, move, rollback, and deletion. It calls a backend. `src/engine/catalog.ts` stores local sandbox records and events in SQLite.
- **Backends** — `src/backends/docker.ts` manages local Docker sandboxes. `src/backends/azure.ts` manages Azure Container Apps Sandboxes. `src/backends/control.ts` sends cloud sandbox operations through the control plane. `src/backends/fake.ts` provides compute-free behavior for tests.
- **Control plane API and stores** — `src/control/service.ts` authenticates callers and serves the API. `src/control/store.ts` stores users, provider logins, sandbox tokens, and audit records. The store is SQLite, kept in Blob Storage by Litestream (one writer, selected by a blob lease). `src/control/sessions/store.ts` stores sessions and their events.
- **Identity and tokens** — `src/control/identity.ts` checks Entra tokens. `src/control/agents.ts` validates agent identities and policies. `src/control/forward.ts` handles approved Azure API requests for a sandbox. `src/control/seal.ts` encrypts provider logins.
- **Model gateway** — `src/control/gateway.ts` adds the engineer's provider login to model requests from a sandbox. It keeps provider logins outside the sandbox.
- **Git proxy** — `src/control/git.ts` handles Git smart HTTP requests and applies Git policies. `src/control/service.ts` routes those requests through the API service.
- **Service callers and relay** — `src/control/identity.ts` checks service callers. `src/control/relay.ts` forwards approved sandbox calls to a configured service.
- **Sessions and bridge** — `src/control/sessions/api.ts` serves session requests. `src/control/sessions/store.ts` keeps session state. `src/control/sessions/hub.ts` sends live updates. `src/bridge/main.ts` runs in the sandbox and connects a chat harness to the control plane.
- **Egress proxy** — `src/proxy/proxy.ts` runs in a separate container for Docker sandboxes with credentials outside. It adds credentials only to requests that match rules. It also applies Docker egress modes.
- **Docker in a sandbox** — `src/docker-broker/broker.ts` is the Docker API of a sandbox: it checks each request, keeps the objects of the sandbox in its own namespace, runs the BuildKit builder of the sandbox, and serves the local registry of the sandbox (`src/docker-broker/registry.ts`). On Azure the engine and the broker run in a Docker host sandbox of each sandbox (`src/control/docker-host.ts`), and `src/docker-host/tunnel.ts` in the sandbox carries the Docker API to it. See [Docker in a sandbox](docker-design.md).
- **Package feeds** — `src/control/feeds.ts` reads the feed catalog and computes the feeds of a sandbox. The egress proxy sends a feed request to the control plane (`/feeds/forward`), which adds the credential. See [Package feeds](package-feeds.md).
- **Base image** — `images/base/Dockerfile` builds the sandbox image. It includes `sand-session` (`images/base/sand-session.c`) to keep terminal programs running after disconnects, `sand-link` (`link/src/main.rs`) for terminal and file connections, and `sand-bridge` (`src/bridge/main.ts`) for chat sessions. `images/base/sand-harness-omp` starts the harness. `images/base/sand-bridge-start` starts the bridge.
- **Web app** — `apps/sand-web/src/api.ts` selects the API client. `apps/sand-web/src/ui.tsx` connects the shared session views to the app routes. The control plane serves the app.
- **Shared packages** — `packages/contract/index.ts` exports API and data types. `packages/client-core/src/http.ts` provides the web and CLI API client. `packages/ui-session/src/index.ts` exports shared session views. `packages/entra/src/index.ts` shares Entra token checks. `packages/handoff/src/index.ts` provides database handoff tools. `packages/repo-key/src/index.ts` normalizes repository keys. See [Monorepo layout](monorepo.md).

## How the parts connect

```text
Engineer computer
  sand CLI ── Engine + catalog ── Docker sandbox container
                                     │ private Docker network
                                     └── proxy container ── HTTPS ── control plane / allowed hosts
  web app ── HTTPS ──┐
  sand CLI ── HTTPS ─┴── control plane ── Azure backend API ── cloud sandbox
                                                        cloud egress policy ── control plane / allowed hosts
```

## Main flows

### Make a sandbox

1. Run `sand new <name> --from <path> --harness omp`.
2. The CLI selects the backend and asks the engine to create the sandbox.
3. The CLI copies the checkout into `/workspace` and records the sandbox with the control plane.
4. The CLI prepares the sandbox's connection and model settings when a control plane is configured.

### Start an agent and a chat session

1. Run `sand agent <name>` for the harness saved with the sandbox.
2. For OMP with a control plane, the CLI finds or creates the tracked chat session and starts its bridge.
3. Use the web chat or the `sand agent` TUI. Both connect to that session.
4. Use `sand attach` for a shell. Use `sand detach` to disconnect terminals without stopping the agent.

### Send a model request

1. The harness sends a request to the model gateway with its sandbox credentials.
2. With credentials outside, the proxy adds the sandbox token only on a matching gateway route.
3. The gateway gets the engineer's provider login and sends the request to the model provider.
4. The provider login stays in the control plane; it does not enter the sandbox.

### Push Git work

1. Git in the sandbox sends a smart HTTP request to the Git proxy with the sandbox token.
2. The proxy checks the request and adds the engineer's Git login, or an identity's GitHub App token.
3. The proxy sends the request to the Git host. It refuses pushes to protected branches.

### Move between backends

1. Run `sand move` while the sandbox runs.
2. The engine exports `/workspace` and `/state`, creates a placement on the other backend, and imports the archive.
3. The engine stops the old placement and records the new placement.
4. Processes do not move. Start the agent again after the move.

## Security rules

- Provider logins stay in the control plane. A sandbox sends model requests through the gateway. See [Agent identities](agent-identity.md) for credentials outside the sandbox.
- With credentials outside, the sandbox gets a placeholder, not the sandbox token. The egress proxy adds the token only on permitted paths.
- A sandbox gets no Git token. Git goes through the Git proxy, which refuses a push to `main`, `master`, or the repository's default branch. See [Git access](git.md).
- Docker egress mode `open` permits direct network access. Modes `deny` and `allow-list` block direct egress to hosts the policy does not allow.
- The control plane API and its caller rules are in [Control plane](control-plane.md). Stable commands and interfaces are in [Stable surface](stable-surface.md).

## Where to read more

| Topic | Read |
|---|---|
| CLI use and troubleshooting | [User guide](guide.md) |
| Source tree and package boundaries | [Monorepo layout](monorepo.md) |
| Control plane API and storage | [Control plane](control-plane.md) |
| Agent identities and credentials outside | [Agent identities](agent-identity.md) |
| Git access and protected branches | [Git access](git.md) |
| Docker, Compose and BuildKit in a sandbox | [Docker in a sandbox](docker-design.md) |
| Package feeds and registries | [Package feeds](package-feeds.md) |
| Web app and terminal connections | [Connection program and web app](web.md) |
| Session API and web views | [UI architecture](ui-architecture.md) |
| Public commands and interfaces | [Stable surface](stable-surface.md) |
