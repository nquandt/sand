# Source study: Open-Inspect, T3 Code, Jean (for the sand UI architecture document)

Date: 2026-11-24. Method: shallow clones, read only (nothing installed, built or run), plus web research for parts D and E.

| Project | Repository | License | HEAD read |
|---|---|---|---|
| Open-Inspect | ColeMurray/background-agents | MIT | 18ff761 |
| T3 Code | pingdotgg/t3code | MIT | 6632511 |
| Jean | coollabsio/jean | Apache-2.0 | c2d9b7d (v1.0.17) |

Marking used in this file:

- **[CODE]** = I read it in the source or in the repository's own docs. Paths are relative to the repository root.
- **[WEB]** = from a public web page (URL given). Not checked against code.
- **[UNVERIFIED]** = stated by a source but not confirmed, or inferred.
- **[PROPOSAL]** = my recommendation for sand. Not a fact about any project.

Not examined in depth: Open-Inspect bot internals (slack-bot, github-bot, linear-bot beyond their entry structure), Open-Inspect ADR 0004 (sandbox checkpoint and shutdown), the `sandbox_bootstrap` delivery path, the details of `tool-call-renderers.tsx`. The T3 Code and Jean sections come from subagent reads of the clones; I did not re-read every cited line myself.

---

## A. Open-Inspect

### A.1 Shape

[CODE] `docs/HOW_IT_WORKS.md`: three tiers. Clients (web, Slack, GitHub, Linear, MCP server). Control plane = Cloudflare Workers, one Durable Object (DO) per session with its own SQLite, plus D1 for the shared index and encrypted secrets. Data plane = sandboxes (Modal, Daytona, Vercel, E2B, Boat, EC2).

[CODE] Inside a sandbox: Supervisor → harness → Bridge. Harnesses: OpenCode (`opencode serve`, bridge talks HTTP + SSE), Claude Agent SDK (runs inside the bridge process), Codex (`codex app-server`, JSON-RPC over stdio). All emit the same session events. "The bridge owns turn completion": it emits exactly one `execution_complete` per prompt.

[CODE] Trust model is single tenant: everyone admitted to the deployment is trusted with the deployment's repositories.

### A.2 Session store (per-session SQLite)

[CODE] `packages/control-plane/src/session/schema.ts`. More than 30 numbered migrations tracked in `_schema_migrations`. Tables:

| Table | Key columns | Notes |
|---|---|---|
| `session` | id, title, repo_*, base_branch, branch_name, base_sha, current_sha, agent_session_id, harness, model, reasoning_effort, status, status_revision, parent_session_id, spawn_depth, total_cost, max_cost_usd, budget_exhausted, environment_id | One row. `harness` is fixed at create. status: created, active, completed, failed, archived, cancelled |
| `participants` | id, user_id, scm_login/email/name, role (owner, member), scm_access_token_encrypted, scm_refresh_token_encrypted, ws_auth_token (SHA-256 hash), ws_token_created_at | The user's SCM OAuth token lives here, encrypted |
| `messages` | id, author_id, content, source (web, slack, extension, github), model, attachments, callback_context, client_request_id, request_fingerprint, status (pending, processing, completed, failed), error_message, reported_cost_usd, created/started/completed_at | This table IS the prompt queue |
| `events` | id, type, data JSON, message_id, created_at, timeline_sequence UNIQUE | Timeline |
| `artifacts` | id, type, url, metadata | PRs, screenshots, previews |
| `sandbox` | id, provider object ids, snapshot ids, auth_token_hash, status, last_heartbeat, last_activity, boot_phase, boot_seq, fenced, active_socket_id, circuit breaker columns, tunnel URLs | status: pending, spawning, connecting, warming, ready, stale, snapshotting, stopped, failed |
| `session_repositories` | position, repo_owner, repo_name, base_branch, branch_name, base_sha, current_sha | Up to 10 repos; position 0 is primary |
| `ws_client_mapping` | ws_id, participant_id, client_id, authorization_expires_at | Survives DO hibernation |
| others | `step_usage`, `attachments`, `session_diff`, `session_alarm_state`, `sandbox_preservation`, `sandbox_bootstrap` | |

[CODE] Three indexes carry real design weight:

- `idx_messages_client_request_id` UNIQUE WHERE NOT NULL → idempotent prompt submit.
- `idx_messages_one_processing` UNIQUE ON messages(status) WHERE status='processing' → the database itself refuses a second running prompt.
- `idx_events_timeline_sequence` UNIQUE → total order of the timeline.

[CODE] `session/event-repository.ts`: sequence is `COALESCE(MAX(timeline_sequence),0)+1`. **The events table is not an append-only delta log.** `upsertTokenEvent` uses id `token:<messageId>` or `token-part:[messageId,partId]`, and the token content is cumulative, so one row per message part is overwritten as text streams. `upsertToolCallEvent` upserts per `callId`. So the table holds the latest state of each timeline item.

### A.3 Prompt queue

[CODE] `session/message-queue.ts`. `processMessageQueue()` returns early if a message is processing, a stop confirmation is pending, or the budget is exhausted; otherwise takes the oldest pending message (FIFO) and sends it to the sandbox. `MAX_UNFINISHED_PROMPTS` caps the queue. `cancelQueuedPrompt` removes a pending prompt. `failStuckProcessingMessage` fails a prompt that outlives the execution timeout (90 min). Duplicate detection uses `client_request_id` + `request_fingerprint`. Queue changes broadcast `processing_status` and `prompt_queue_updated`.

[CODE] Prompts sent while the sandbox boots wait in the same queue. There is no "steer" (inject into the running turn); follow-ups always wait for the turn to end.

### A.4 WebSocket protocol to web clients

[CODE] Client → server, `packages/shared/src/types/websocket.ts` (zod discriminated union):
`ping`, `subscribe {token, clientId}`, `prompt {..., clientRequestId}`, `cancel_prompt {messageId, clientRequestId}`, `stop`, `recover_preservation`, `typing`, `presence {status, cursor?}`, `fetch_history {cursor?, limit?}`.

[CODE] Server → client, `packages/shared/src/types/server-messages.ts`:
`pong`, `subscribed`, `prompt_queued {clientRequestId, messageId, position}`, `prompt_cancelled`, `prompt_queue_updated`, `sandbox_event {event}`, `presence_sync`, `presence_update`, `presence_leave`, `sandbox_warming`, `sandbox_spawning`, `sandbox_status`, `sandbox_error`, `artifact_created`, `artifact_updated`, `session_branch`, `snapshot_saved`, `sandbox_preservation`, `shutdown_recovery_accepted`, `sandbox_restored`, `sandbox_warning`, `processing_status`, `budget_status`, `diff_state_changed`, `history_page`, `session_status`, `session_title`, `child_session_update`, `tunnel_urls`, `sandbox_dashboard_url`, `sandbox_access_changed`, `error {code, message, clientRequestId?}`.

[CODE] Close codes: 1001, 1011, 1012 (host restart; reconnect), 1013 (overloaded; reconnect), 4001 (token expired), 4010 (authorization revoked; discard credential).

[CODE] Catch-up, `docs/adr/0003-session-snapshot-handoff.md`: every subscribe and every reconnect gets one full `subscribed` snapshot (session state, artifacts, last page of timeline with `hasMore` + cursor, boot phase, prompt queue, participant id). The snapshot read and the socket registration happen with no `await` between them, so no event can fall into the gap. The ADR explicitly rejects a retained revision or delta log. Older history is paged with `fetch_history` (cursor = createdAt:sequence:id, `session/event-cursor.ts`). Secrets for the sandbox (code-server password and so on) are not in the snapshot; the client fetches `GET /sessions/:id/sandbox-access` and refetches on `sandbox_access_changed`.

[CODE] Tolerant parsing: timeline events that fail schema validation are dropped, not fatal. Old clients ignore unknown message types and resync on reconnect.

[CODE] Presence: `presence` from client with active or idle; server sends `presence_sync` on join, then `presence_update` / `presence_leave`. Participant status values: active, idle, away. `typing` also triggers sandbox warming.

[CODE] There is no approval or permission-request message anywhere in the protocol. The product runs agents unattended.

### A.5 Sandbox bridge

[CODE] `packages/sandbox-runtime/src/sandbox_runtime/bridge.py` (Python).

- Dial-out: the bridge opens `{CONTROL_PLANE}/sessions/{session_id}/ws?type=sandbox`. The sandbox needs no inbound port.
- Auth: `Authorization: Bearer <sandbox token>` + `X-Sandbox-ID` header. The token is generated per spawn (`sandbox/lifecycle/manager.ts`, `reserveSpawnIdentity`); the control plane stores only the hash. `session/connection-authenticator.ts` checks the id (403), the hash (401), and blocked statuses (410), and re-checks the generation after the async hash step.
- Fatal vs retry: HTTP 401, 403, 404, 410 on upgrade end the bridge (`SessionTerminatedError`). Anything else retries.
- Heartbeat: WebSocket ping every 20 s (timeout 10 s) plus an application `heartbeat` event every 30 s. Control plane marks the sandbox stale after 90 s.
- Reconnect, `reconnect_backoff.py`: exponential base 2, max 15 s, jitter 0.5 (shortens only), reset after 30 s of stable connection. Stated invariant: heartbeat 30 + max delay 15 < stale 90.
- The bridge connects before the repository boot and sends `boot_progress` (starting, sync, setup, start, skills, harness, ready). The `ready` event, not the connection, marks the sandbox ready.
- A running prompt is a task that survives a WebSocket disconnect.
- The agent session id is persisted on disk so a restarted bridge can call `resume_session`.

[CODE] Commands, control plane → bridge: `prompt`, `stop`, `snapshot`, `sandbox_generation`, `prepare_preservation`, `shutdown`, `git_sync_complete`, `push`, `refresh_diff`, `ack {ackId}`.

[CODE] Events, bridge → control plane, `packages/shared/src/types/sandbox-events.ts` (base `{sandboxId, timestamp, ackId?}`, prompt-scoped events add `messageId`):
`heartbeat`, `ready`, `sandbox_generation_ready`, `preservation_prepared`, `token {content, partId}`, `tool_call {tool, args, callId, status, output, truncated, isSubtask, childSessionId}`, `tool_result`, `step_start`, `step_finish {cost, tokens, reason}`, `git_sync`, `error`, `execution_complete {success, error, messageCostUsd}`, `context_compacted`, `push_complete`, `push_error`, `warning`, `boot_progress`, `session_title`, `snapshot_ready`, `user_message`, `artifact`.

[CODE] Delivery, `event_forwarder.py`: no batching; one event per frame. Critical events (`execution_complete`, `error`, `snapshot_ready`, `push_complete`, `push_error`, `preservation_prepared`, `sandbox_generation_ready`) carry an `ackId`, are kept until the control plane answers `ack`, and are re-sent after reconnect. Everything else is at-most-once. Buffer limit 1000 events, non-critical evicted first. Send timeout 30 s. Oversized `tool_call` output is truncated. Token loss is harmless because token content is cumulative: the next token event repairs it.

[CODE] Harness seam, `harness/base.py` `AgentHarness` protocol: `open`, `close`, `resume_session(persisted_id) -> bool`, `create_session`, `run_prompt(prompt, emit) -> TurnOutcome`, `abort`, `stop_execution(timeout)`. Implementations: `harness/opencode.py`, `harness/claude.py` (+ `claude_translate.py`), `harness/codex/`.

[CODE] Control plane side: `session/sandbox-events/processor.ts` dispatches by type, persists (upsert), then broadcasts `{type: "sandbox_event", event}` to clients, and acks critical events after processing.

### A.6 Sandbox lifecycle and provider abstraction

[CODE] `packages/control-plane/src/sandbox/provider.ts` `SandboxProvider`: `name`, `capabilities` (supportsPersistentResume, supportsExplicitStop, snapshotRequiresShutdown, ...), `createSandbox`, optional `restoreFromSnapshot`, `resumeSandbox`, `takeSnapshot`, `stopSandbox`, `resolveSandbox`. Errors are classed transient or permanent. Implementations in `sandbox/providers/` (modal, daytona, e2b, boat, ec2, vercel).

[CODE] `sandbox/lifecycle/manager.ts` does I/O; `sandbox/lifecycle/decisions.ts` holds pure decision functions (easy to test). Spawn circuit breaker with a 5 min window.

[CODE] Timers: connect watchdog 4 min, boot budget 30 min, heartbeat 30 s, stale 90 s, inactivity 10 min (2 min unattended), execution timeout 90 min, default sandbox lifetime 7200 s.

[CODE] Snapshots: after a successful prompt, before inactivity stop, and on request; never after a failed boot. Warming starts when the user starts typing. Generation fencing: sandbox id + created-at + token hash; a replaced sandbox is `fenced` and its socket rejected.

### A.7 Commits, PRs, Git tokens

[CODE] `docs/HOW_IT_WORKS.md`, `git_signing.py`: author = the user who sent the prompt; committer = the Open-Inspect bot. `git_signer.py` is a stateless SSH signer backed by the control plane (the signing key never enters the sandbox).

[CODE] `credentials/git_credential_helper.py`: a Git credential helper asks the control plane for a short-lived SCM credential on demand, authenticated with the sandbox token. Cached in `/run/oi/scm-creds.json` (0600), refreshed 5 min before expiry, never falls back to a stale value. GitHub: App installation token scoped to the session's repositories.

[CODE] Push is a control-plane command (`push` → `push_complete` / `push_error`). The PR is created by the control plane (`session/pull-request-service.ts`) with the user's own GitHub OAuth token, so the user cannot approve their own PR; fallback is the GitHub App. Automation runs always use the App.

[CODE] `docs/AUTH.md` notes that snapshots can contain cached credentials.

### A.8 Auth

[CODE] Users: better-auth in the control plane, GitHub and/or Google sign-in, allowlist admission, roles Owner / Administrator / Member / Viewer, teams, session visibility, personal access tokens (`docs/AUTH.md`).

[CODE] Browser to session socket: the web app's server route calls `POST /sessions/:id/ws-token`; the browser sends the token in the first `subscribe` message (not in the URL). Token TTL 24 h (close 4001). Each socket has an authorization lease (`authorization_expires_at`) that is re-checked; revoke closes with 4010.

[CODE] Service to service: `sig1` HMAC request signing (`packages/shared/src/service-auth.ts`), binds method, path, query, body hash and actor. Callers: web, slack-bot, github-bot, linear-bot.

### A.9 Web client

[CODE] `packages/web`: Next.js 16, React 19, SWR, Tailwind 4, Radix, `@tanstack/react-virtual`, `@pierre/diffs`, react-markdown. Next.js API routes proxy to the control plane.

- `hooks/use-session-transport.ts`: fetch ws-token, connect, `subscribe`, ping interval, reconnect (1 s base, 30 s cap, jitter, unlimited), reconnect on `visibilitychange` and `online`.
- `hooks/use-session-socket.ts`: protocol reducer; pending requests keyed by `clientRequestId` with ack timeout.
- `components/session-timeline.tsx`: virtualized; renderers per event kind (user message, assistant message, tool result, git sync, artifact, error, warning, execution complete, context compacted).
- Tool calls: `tool-call-group.tsx` groups consecutive calls into a collapsed "work group" (`session-work-group.tsx`); `tool-call-item.tsx` + `tool-call-renderers.tsx` render per tool; `pierre-diff-renderer.tsx` for edits.
- `queued-prompt-stack.tsx` shows queued prompts with cancel; `mobile-session-actions.tsx` for narrow screens.

### A.10 Slack, GitHub, Linear clients

[CODE] Separate Cloudflare Workers (hono). They call the control plane HTTP API with `sig1`. A prompt carries `source` and a `callback_context`; when the turn completes the control plane calls back (`session/callback-notification-service.ts`, `callback-delivery.ts`: 2 attempts, 10 s timeout). slack-bot keeps a thread → session map (`sessions/thread-session-store`). So bots are plain API clients; the session core does not know Slack.

### A.11 What changes for a Bun service on Azure Container Apps

[CODE] Open-Inspect has already done this port once, which is the best evidence available. `packages/control-plane/src/platform-ports.ts` defines the ports (background tasks, structural WebSocket type, single wake-up alarm scheduler). Hosts: `src/cloudflare/*` and `src/node/*`. `docs/CONTROL_PLANE_CONTAINER.md` describes the Node host: one Node 24 process, `/data/global.db`, one SQLite file per session in `/data/sessions/<id>.db`, `host-alarms.db`, `jobs.db` (leases), Litestream for global.db only, SIGTERM drain 30 s. **It states that two processes on one volume are unsafe.** `docs/PORTABLE_SQL.md`: Postgres is planned; a lint rule enforces a portable SQL subset.

| Durable Object gives for free | Node host replacement [CODE] | Consequence for sand [PROPOSAL] |
|---|---|---|
| One single-threaded actor per session | `node/session-runtime-registry.ts`: open on first touch, activity leases, idle retire, `maxResident` | In-process actor per session is fine for one replica. For more replicas: route by session or use Postgres row lock + LISTEN/NOTIFY |
| Per-session SQLite, transactional with the actor | One .db file per session | With Postgres: one database, `session_id` on every table. Simpler listing across sessions, which sand needs |
| Alarms | `host-alarm-clock.ts`, `host-alarm-index.ts` | One timer wheel over a `deadlines` table |
| Hibernating WebSockets | `socket-host.ts`, close 1012 on restart | Plain sockets; clients must reconnect on every deploy |
| Global routing to the actor | Not solved (single instance) | ACA: start with min = max = 1 replica |

---

## B. T3 Code

[CODE, via subagent] Summary of what matters for sand.

**Server/client split.** `apps/server` is one Node process (Effect 4) that serves the web bundle, REST, and `GET /ws`. Desktop = Electron that spawns the same server. Mobile = Expo / React Native. All three use `packages/client-runtime`. SQLite via `node:sqlite`.

**Wire protocol.** Effect RPC over WebSocket, JSON. 259 RPCs, 33 of them streams (`packages/contracts/src/rpc.ts`). A parallel HTTP API (`packages/contracts/src/environmentHttp.ts`) gives `/.well-known/t3/environment`, auth, and bounded thread reads (`/api/orchestration/threads/:threadId/{bounded,history,transcript}`). Protocol mismatch answers 426.

**Subscriptions.** Two: shell (sidebar) and thread. Each = snapshot + live events. On reconnect the client sends `afterSequence`; the server replays if the gap is ≤ 128 events and ≤ 1 MiB, otherwise sends a fresh bounded snapshot (`apps/server/src/orchestration-v2/ThreadStream.ts`, `decideThreadResume`). Unknown event types decode as `unknown-event` and still advance the cursor.

**Commands.** Client sends a command with a client-made `commandId`. The receipt is written in the same transaction as the events, so a retry is safe. Reconnect never replays mutations automatically.

**Orchestration.** Orchestrator (per-thread lock, decides without I/O) → EventSink (events + projections + receipt + outbox in one transaction) → EffectWorker (does the I/O). Tables: `orchestration_v2_events`, `_command_receipts`, `_effect_outbox`, `_projection_*`. Not pure event sourcing: projections are the truth and the log is pruned. Events are whole-entity replacements (`message.updated`, `turn-item.updated`), coalesced in a 50 ms window. Raw command output bypasses the log (`CommandOutputHub.ts`).

**Provider adapters.** `packages/provider-core/src/server/ProviderAdapter.ts`: `getCapabilities`, `planSelectionTransition`, `openSession`; session runtime has `events`, `ensureThread`, `resumeThread`, `startTurn`, `steerTurn`, `interruptTurn`, `respondToRuntimeRequest`, `readThreadSnapshot`, `rollbackThread`, `forkThread`. The UI reads a boolean capabilities matrix and never a provider name. One `RuntimeRequest` type covers approval, user input, dynamic tool call and auth refresh (status pending, resolved, expired, cancelled). Adapters exist for Codex, Claude Agent SDK, ACP, OpenCode, pi (`packages/provider-pi`, the reference package) and Cursor.

**Code sharing.** `packages/contracts` (schemas), `packages/shared` (pure logic), `packages/client-runtime` (connection supervisor, state, presentation logic without React). Mobile does not reuse web React components.

**Phone.** Pairing link or QR (`t3 pair`) exchanged at `/oauth/token`; scopes; a short-lived WebSocket ticket fetched over HTTP so tokens never appear in socket URLs. Reach: LAN, Tailscale, SSH tunnel, or a hosted relay.

**Copy for sand [PROPOSAL]:** commandId receipts; bounded snapshot + cursor replay with a fallback; unknown-event tolerance; capabilities matrix; one runtime-request type; `contracts` + `client-runtime` packages; ticket for sockets; output deltas outside the durable log.

**Avoid [PROPOSAL]:** Effect RPC (large dependency and lock-in for a small team); 259-method surface; files of 15,000+ lines; a v1 → v2 rewrite caused by unbounded payloads (design bounded snapshots from day one); a second native UI layer.

---

## C. Jean

[CODE, via subagent]

**Headless server.** `src-server/src/main.rs` sets `JEAN_HEADLESS=1` and runs `jean_core::run_server()` (Axum). `jean-core/src/runtime.rs` shims the Tauri types. The web bundle is embedded. One generic WebSocket: `{type:"invoke", id, command, args}` → `response` or `error`, dispatched by a hand-written match of about 510 arms (`http_server/dispatch.rs`).

**Events.** `{type:"event", event, payload, seq}`, one global sequence, broadcast to every socket (no per-session subscribe). Heartbeat text frame every 5 s. Replay: ring buffer of 2,000 `chat:*` events per session; `GET /api/init` returns bootstrap + replay events. A lagging client gets `ws:resync`; the pure web client recovers with a full page reload.

**Token auth.** One random 32-byte token for the whole server, as `?token=` or Bearer. `GET /api/auth?token=` exchanges it for an HttpOnly cookie with an Origin check. Rate limit 10 per IP per 60 s. No TLS (expects a reverse proxy). Weak points: one shared secret, token in URLs, token in localStorage.

**Multi-server UI.** Native app only. `RemoteConnection {id, name, url, token, transport direct|ssh}` in localStorage (`src/lib/remote-connections.ts`); one transport per server (`src/lib/server-connections.ts`), status local, connecting, online, offline, auth-error, incompatible. Ids are prefixed `"<serverId>:<resourceId>"` and routed in the client. Sidebar groups projects by server (`project-server-sections.ts`).

**Session status.** 17 values (`src/components/chat/session-card-utils.tsx`): idle, planning, vibing, yoloing, reviewing, waiting, plan_approval, input_required, permission, command_approval, mcp_input, tool_approval, scheduled, review, completed, cancelled, crashed. Derived in the client by a priority chain. Sidebar groups: Waiting, In Progress, Review, Idle. Unread = `last_opened_at < updated_at`. `RunState` carries `statusVersion`; the client drops stale snapshots.

**Browser/Tauri sharing.** One Vite bundle. `src/lib/transport.ts` exports `invoke` and `listen`, backed by Tauri IPC or the WebSocket. `src/lib/environment.ts` gates native-only features.

**Copy for sand [PROPOSAL]:** the four sidebar groups (Waiting / In progress / Review / Idle) and the unread rule; versioned status snapshots; cookie exchange with Origin check; the transport seam idea.

**Avoid [PROPOSAL]:** client-derived status (compute it in the control plane so every client agrees); client-side multi-server fan-out (sand has one control plane that already knows all backends, so the list is one query); global broadcast; reload as recovery; shared token.

---

## D. SSE + POST or WebSocket

### D.1 What the projects do

| System | Down | Up | Catch-up |
|---|---|---|---|
| Open-Inspect [CODE] | WebSocket | same WebSocket | full snapshot on every connect |
| T3 Code [CODE] | WebSocket (Effect RPC) | same | snapshot + `afterSequence` replay with limit |
| Jean [CODE] | WebSocket | same | ring buffer replay, else reload |
| Hoplite [WEB] | SSE | HTTP | cursor; `Last-Event-ID` |
| OpenCode, Anthropic Managed Agents, OpenAI Responses, Vercel AI SDK, AG-UI [WEB] | SSE | POST | varies |

[WEB] Hoplite (https://hoplite.sh/docs/factory/events): `GET /api/events/head`, `GET /api/events` (replay after cursor), `GET /api/events/stream` (SSE). SSE `id:` is the cursor; reconnect with `Last-Event-ID` and the same filters. Cursors expire after 7 days → `410 cursor_expired`. Events are thin (ids and status; fetch the resource). `draft` frames carry in-progress text, replace each other, and are never replayed. Heartbeat 15 s. Streams re-check authorization and close.

### D.2 Constraints

[WEB] Azure Container Apps ingress (learn.microsoft.com/azure/container-apps/ingress-overview): HTTP/1.1, HTTP/2, WebSocket and gRPC supported. Request timeout 240 s; premium ingress allows an idle timeout of 4–30 min. Session affinity is cookie based and single-revision only. SIGTERM, then SIGKILL after 30 s by default.
[UNVERIFIED] Whether a heartbeat resets the idle timer, and whether ingress buffers SSE, are not documented. Test both before committing.

[WEB] Browser limits: `EventSource` cannot set an `Authorization` header; WebSocket cannot set headers at all. SSE read through `fetch` + `ReadableStream` can send a bearer header. HTTP/1.1 allows 6 connections per origin; HTTP/2 about 100 streams. Mobile browsers freeze background pages (Chrome Android after about 1 min) and iOS can leave a socket or EventSource looking open but dead.

[WEB] Entra access tokens live 60–90 min. Continuous Access Evaluation is not available for a custom API, so assume no revocation push.

### D.3 Fit for sand [PROPOSAL]

Use **SSE over fetch for browser clients, plain POST for commands. Keep WebSocket for the bridge.**

- Entra bearer token goes in a normal header on both the stream and the POSTs. No ticket endpoint, no token in a URL, no subprotocol trick.
- Every command is a normal HTTP request: status codes, idempotency key, ordinary middleware, easy to call from the CLI and from bots.
- `Last-Event-ID` gives resume for free; sand already has an append-only log with a sequence.
- Mobile: reconnect is the normal case. Client rule: reconnect on `visibilitychange` / `online`, and if no frame (heartbeat 15 s) for 45 s, abort and reconnect with the cursor.
- Token expiry: the server records `exp` at connect and closes the stream with a named event at `exp`; the client acquires a token silently and reconnects with the cursor.
- ACA: with a 15 s heartbeat the 240 s limit should not matter [UNVERIFIED, test]. On deploy, send a `server.restart` event during the SIGTERM window so clients reconnect at once.
- The bridge is different: it needs commands pushed to it with low latency, it is a server process with full header control, and it is never frozen by a browser. WebSocket dial-out as in Open-Inspect fits.

Cost of this choice: presence and typing indicators need POSTs (acceptable; throttle them). If terminal passthrough is added later, give that feature its own WebSocket.

---

## E. From web-first UI to desktop and mobile

| Approach | Who uses it | Shares | Risk for a small TS team |
|---|---|---|---|
| Responsive web only | Open-Inspect [CODE] | everything | lowest; no push on iOS unless installed as PWA |
| One web bundle + native shell with a transport seam | Jean (Tauri) [CODE] | whole UI | low; shell-specific auth work |
| Web + Electron that runs the same server | T3 Code desktop [CODE] | whole UI | low to medium |
| Separate React Native app sharing a headless runtime | T3 Code mobile [CODE] | contracts + state, not components | high; second UI |

[WEB] Shell notes: PWA — iOS web push only for Home Screen apps (16.4+); MSAL.js in standalone mode needs the redirect flow. Capacitor 8 wraps the same web build and has a push plugin; no official Entra guidance. Electron has an official Microsoft MSAL Node quickstart (system browser + PKCE). Tauri 2 is good on desktop; mobile is less mature and auth is hand-built. Expo / React Native has no official MSAL library.

[WEB] UI kits:

- **assistant-ui** (`@assistant-ui/react` 0.15.x, MIT, pre-1.0). `ExternalStoreRuntime` lets you keep your own store and supply `convertMessage`, `onNew`, `onCancel`, tool-approval callbacks, `onLoadEarlier`. Its newer transport layer is still changing. Virtualization is your own work.
- **Vercel AI Elements**: its site says it is moving into shadcn/ui and will be deprecated at the end of November 2026. Successor: https://ui.shadcn.com/docs/ai-elements, about 21 copy-in components (Message, Reasoning, Tool, Plan, Task, Terminal, Confirmation, Queue, Subagent, ...). Needs React 19 + Tailwind 4. No diff component. [UNVERIFIED] how tightly they depend on `useChat`; the AI SDK model is one request per assistant message, which does not fit a long-lived multi-client session.
- Streamdown (streaming markdown). `@pierre/diffs` (used by all three projects [CODE]; license not confirmed [UNVERIFIED]). Legend List v3 (MIT; used by T3 [CODE]) or TanStack Virtual (used by Open-Inspect [CODE]).

---

## Recommendations for sand

All of this section is [PROPOSAL]. Each item names the source fact it leans on.

### 1. Session store schema (Postgres; works on SQLite with the portable subset)

```
sessions(
  id, project_id NULL, title, owner_user_id, visibility,
  harness,                       -- fixed at create (Open-Inspect)
  status,                        -- computed by control plane, not client (contra Jean)
  status_version BIGINT,         -- Jean RunState.statusVersion
  attention,                     -- none | approval | input | review | error  -> sidebar group
  current_sandbox_id NULL, backend,   -- docker:<host> | aca
  last_seq BIGINT, created_at, updated_at, archived_at NULL)

session_repositories(session_id, position, repo, base_branch, branch, base_sha, head_sha)

session_participants(session_id, user_id, role, joined_at, last_read_seq)   -- unread = last_read_seq < last_seq

prompts(                                 -- the queue (Open-Inspect `messages`)
  id, session_id, author_user_id, source, content, attachments JSONB,
  intent,                                -- queue | steer   (T3 deliveryIntent)
  client_request_id, status, error, created_at, started_at, completed_at)
  UNIQUE(session_id, client_request_id)
  UNIQUE(session_id) WHERE status='processing'      -- one running turn, enforced by DB

events(                                  -- append-only, never updated
  session_id, seq BIGINT, id, type, item_id NULL, prompt_id NULL,
  actor, data JSONB, created_at,
  PRIMARY KEY(session_id, seq))

items(                                   -- projection: latest state of each transcript item
  session_id, item_id, kind, prompt_id, first_seq, last_seq, data JSONB,
  PRIMARY KEY(session_id, item_id))

runtime_requests(                        -- approvals and questions (T3 RuntimeRequest)
  id, session_id, prompt_id, kind, payload JSONB,
  status, resolved_by, resolution JSONB, created_at, resolved_at)

sandboxes(
  id, session_id, backend, generation INT, token_hash, status,
  bridge_instance_id, last_heartbeat, last_acked_seq, boot_phase, created_at, ended_at)

artifacts(id, session_id, kind, url, metadata JSONB)
command_receipts(session_id, client_request_id, result JSONB, created_at)
deadlines(session_id, kind, due_at)      -- replaces DO alarms
```

Reasons:

- Open-Inspect's `events` table is upserted, so it cannot replay. Sand has already decided on an append-only log, so split it: `events` is the log, `items` is the snapshot source (T3 does the same with projections). Events are state-carrying ("item X is now ...") so replay and snapshot use one reducer.
- Token text is not logged per delta. The bridge sends cumulative text per part; the control plane forwards it as a non-durable `draft` frame (Hoplite) and writes one `item.completed` event at the end. This keeps the log small, which makes moving a session between backends cheap.
- The two unique indexes on `prompts` are taken directly from Open-Inspect.
- Per-user `last_read_seq` and control-plane `attention` make the cross-backend session list one SQL query.
- `generation` + `token_hash` on `sandboxes` gives fencing during a move: the old sandbox's bridge gets 410 after the new generation is active.

### 2. Bridge protocol (WebSocket, bridge dials out)

```
GET /bridge/v1/sessions/{sessionId}/connect     (Upgrade)
  Authorization: Bearer <per-generation sandbox token>
  X-Sand-Sandbox-Id, X-Sand-Generation, X-Sand-Bridge-Instance
  401/403/404/410 = fatal, bridge exits.  Others: backoff base 2 s, max 15 s, jitter.

bridge -> control plane
  hello      {harness, harnessVersion, capabilities, agentSessionId?, resumeFromBridgeSeq}
  boot       {phase, status}
  heartbeat  {}                                   every 30 s; stale at 90 s
  event      {bridgeSeq, promptId?, event}        normalized event (below)
  draft      {promptId, itemId, text}             cumulative; at-most-once
  command.result {commandId, ok, error?}

control plane -> bridge
  welcome    {ackedBridgeSeq}                     bridge re-sends everything after this
  ack        {bridgeSeq}                          cumulative
  prompt.start   {commandId, promptId, content, attachments, author{name,email}}
  prompt.steer   {commandId, promptId, content}   only if capability
  turn.interrupt {commandId}
  request.resolve{commandId, requestId, resolution}
  checkpoint     {commandId}                      flush state before pause or move
  shutdown       {commandId, reason}

normalized events (adapter output)
  turn.started | turn.completed{outcome: completed|interrupted|failed, usage, cost}
  item.started | item.updated | item.completed
      kinds: assistant_message, reasoning, tool_call, command, file_change,
             plan, subagent, compaction, error
  request.opened{requestId, kind: approval|question, payload} | request.closed
  session.meta{title?, agentSessionId?}
  git.state{repo, branch, headSha, dirty}
```

Differences from Open-Inspect and why:

- Every durable event has a `bridgeSeq` and is kept in a small on-disk spool until acked (cumulative ack). Open-Inspect acks only seven event types and loses the rest on disconnect; that is fine for its upsert model but not for an append-only transcript.
- `request.*` events and `request.resolve` exist. Open-Inspect has none, but Claude Code, Copilot CLI and Cursor CLI ask for permission.
- The bridge must emit exactly one `turn.completed` on every path and close open tool calls and requests first (T3's adapter lesson; Open-Inspect's "bridge owns turn completion").
- Git credentials: copy Open-Inspect's credential helper that asks the control plane on demand. This matches sand's rule of no tokens in the sandbox.
- Write the bridge in TypeScript and compile it with `bun build --compile` so one binary is copied into any image.

### 3. Client API

```
GET  /api/v1/sessions?group=&backend=&project=       list (sidebar), includes attention + unread
POST /api/v1/sessions                                 create {repos, harness, backend, prompt?}
GET  /api/v1/sessions/{id}                            bounded snapshot: session, queue, open
                                                      requests, last N items, lastSeq
GET  /api/v1/sessions/{id}/items?before=&limit=       older transcript
GET  /api/v1/sessions/{id}/items/{itemId}             full tool output on demand (T3)
POST /api/v1/sessions/{id}/prompts                    {clientRequestId, content, intent}
DELETE /api/v1/sessions/{id}/prompts/{promptId}       cancel queued
POST /api/v1/sessions/{id}/interrupt
POST /api/v1/sessions/{id}/requests/{requestId}       {clientRequestId, resolution}
POST /api/v1/sessions/{id}/move                       {targetBackend}
POST /api/v1/sessions/{id}/read                       {seq}
POST /api/v1/sessions/{id}/presence                   later, for multiplayer

GET  /api/v1/sessions/{id}/stream        text/event-stream, Authorization: Bearer <Entra>
     Last-Event-ID: <seq>   or  ?after=<seq>
GET  /api/v1/stream                      sidebar stream: thin session.changed {id, statusVersion}
```

Stream frames: `id: <seq>` + `event: <type>` for durable events; `event: draft` without id; `event: heartbeat` every 15 s; `event: resync` when the gap is too large or the cursor too old (client refetches the snapshot; T3's 128 events / 1 MiB rule is a reasonable start); `event: auth.expiring` then close at token `exp`; `event: server.restart` on SIGTERM.

Rules: every POST carries `clientRequestId` and is idempotent through `command_receipts`; reconnect never re-sends a command; clients ignore unknown event types but still advance the cursor; a `capabilities` object on the session tells the UI what to show (steer, approvals, rollback), never the harness name.

The CLI, a future Slack bot and native shells use the same endpoints. Bots add a `callback` field on the prompt (Open-Inspect `callback_context`).

### 4. Front-end stack

- **React 19 + Vite single-page app, installed as a PWA.** No Next.js: the control plane is the API and Entra sign-in runs in the browser with MSAL.js, so server rendering adds a second server and a proxy layer (Open-Inspect needs both) for no gain.
- **TanStack Router + TanStack Query**; a small store (zustand) for the live session reducer.
- **Tailwind 4 + shadcn/ui**, and copy in the shadcn AI components (Message, Reasoning, Tool, Confirmation, Queue, Plan) as starting markup. They are source files in sand's repository, so the AI Elements deprecation is not a risk.
- **Own transcript reducer and store, not `useChat`.** Sand's session is long-lived, multi-client and server-owned; the AI SDK chat model is request-scoped. assistant-ui through `ExternalStoreRuntime` is an option for the composer and thread primitives, but it is pre-1.0; decide after a one-day spike and keep it behind sand's own store either way.
- **Streamdown** for streaming markdown, **`@pierre/diffs`** for diffs (confirm the license first), **TanStack Virtual or Legend List** for the timeline.
- **Packages:** `contracts` (zod schemas for REST, stream events and bridge messages; shared by control plane, bridge, CLI, web), `client-runtime` (fetch-SSE connection supervisor, reducer, command queue; no React), `web`. This is T3's split and is what makes later shells cheap.
- **Shells later, same bundle:** Capacitor for phones when push or store presence is needed; Electron for desktop if needed (Microsoft documents MSAL for it). Do not start a React Native UI. Prototype Entra sign-in in the installed PWA on iOS early, because that is the least documented path.

Reasons in one line each: one UI codebase (Jean and Open-Inspect prove it is enough); shared headless runtime (T3 proves it carries to other shells); no framework that hides the transport (all three projects wrote their own session reducer anyway).

### Open questions to test before the architecture is fixed

1. ACA ingress: does SSE stream unbuffered, and does a 15 s heartbeat keep a stream past 240 s?
2. MSAL.js token renewal inside an installed iOS PWA.
3. One replica or several for the control plane. With several, the per-session single writer needs a Postgres advisory lock or session-affine routing; Open-Inspect's own container host avoids the question by allowing one process only.
4. License of `@pierre/diffs`.
