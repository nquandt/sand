# Inference gateway: one login for every app

Status: **design**. The owner approved the direction on 2026-12-11. Nothing in this file is built yet, except where
section 2 says "today". The decision is [ADR 0001](adr/0001-one-login-inference-gateway.md). Written against Sand
0.31.0 (`bc37f23`).

Words in this file:

- **Owner**: whose work it is, and who pays. `user:<object ID>`, `agent:<identity>` or (later) `service:<app ID>`
  (platform ADR 0006).
- **Caller**: the app or sandbox that sends the request. The caller is not always the owner.
- **Login**: a stored credential of an owner for one model provider (an OAuth login or a key).
- **Endpoint**: an OpenAI- or Anthropic-shaped base URL with Entra or key auth (section 6.2).
- **Inference gateway** (in this file: "the gateway"): the model gateway of the control plane,
  `src/control/gateway.ts`. It is not the MCP gateways of `SAND_GATEWAYS` (docs/mcp.md).

## 1. Goal

1. **One login.** An engineer adds a model login or an endpoint one time. Every app uses it: sandboxes, Agent Plane
   runs, Footing, and the local CLIs. No app has its own provider login flow.
2. **Credentials stay in the gateway.** No app and no sandbox gets a provider token.
3. **The owner pays.** The run owner is a parameter. A person's work spends the person's logins.
4. **One API for other products.** The gateway has its own versioned API with Entra auth.
5. **Company-paid inference is configuration.** Foundry, Azure AI Gateway and LiteLLM are one provider type, the
   endpoint.
6. **Records and limits for each owner.** Usage records, quotas and budgets. No prompt content unless the owner
   enables it.

Not in this design: a new harness (the owner said no harness stubs now), model routing or failover between
providers, semantic caching, and MCP traffic (Switchboard does MCP).

## 2. What Sand has today

| Part | Today (0.31.0) | Source |
| --- | --- | --- |
| Login flows | `sand login <provider>` runs the flow of the OMP library (`@oh-my-pi/pi-ai`) on the engineer's computer, then uploads the result with `PUT /v1/logins/<provider>`. The control plane seals it and refreshes it each minute. | `src/client/login.ts`, `src/control/providers/omp.ts`, [control-plane.md](control-plane.md#the-flows) |
| Providers | `SAND_PROVIDERS`, default `github-copilot,anthropic`. Only OAuth logins. | `src/control/serve.ts` |
| Request rules | The OMP library (`createAuthGatewayRouter`, `@oh-my-pi/pi-catalog`). One router and one storage in memory for each person. GitHub Copilot gives a model list for each account; other providers use the bundled catalog. | `src/control/gateway.ts` |
| API shapes | `/gateway/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1/models`, `/v1/pi/stream`. | [control-plane.md](control-plane.md#the-api) |
| Callers | A sandbox (sandbox token `sbt_...`) or the engineer (own Entra token). The owner is always the user of the token. A service cannot use the gateway (rule 4 of [service-callers.md](service-callers.md#rules)). | `src/control/service.ts` `gatewayForward` |
| Sandboxes | Get the gateway URL and the sandbox token (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, the OMP `models.yml`). A cloud sandbox holds only the placeholder `outside`; the egress proxy adds the token. The sandbox token lives until the sandbox is deleted, and it also opens `/git`, `/relay`, `/bridge` and `/identity`. | `src/client/gateway.ts`, [agent-identity.md](agent-identity.md) |
| Agent owners | An administrator signs in a login for `agent:<identity>`: `sand admin agent-login <identity> github-copilot` (option 2 of agent-host §7). | [agent-host.md](agent-host.md#12-decisions-of-the-review-2026-12-04) |
| Records | One `usage` row for each request: owner, sandbox, session, provider, model, tokens, cost at list price, and the `via` of a service. `GET /v1/usage` sums them. No run ID, no correlation ID, no budget. | `src/control/store.ts`, `src/control/service.ts` `recordUsage` |
| Limits | The session deadline and turn limit (S5) stop model requests of a session. No quota and no budget. | [control-plane.md](control-plane.md#session-deadline-and-turn-limit) |

What is missing: a service or an agent host cannot call the gateway; there is no key or endpoint provider; the
sandbox token is long-lived and wide; usage has no run or correlation ID; there are no quotas.

## 3. Rules

1. **One store of logins.** The gateway keeps all model logins and endpoint keys, sealed, in the control plane.
   Another app has no provider login flow and no provider credential.
2. **The caller proves who it is with Entra.** A person's token (delegated, or on-behalf-of through a service), a
   service's own app token, or an agent host's app token. A sandbox uses a short-lived scoped token (section 8).
3. **The owner selects the login.** The gateway finds the owner of the request (section 5), then uses only the logins
   and endpoints of that owner. A login of one owner never pays for the work of another owner.
4. **A caller is never more than the owner.** A service for a person gets at most what the person gets, and only
   while the person's grant holds (as for `/v1` today).
5. **No provider token leaves the gateway.** Not in an answer, not in an error, not in a log, not in a record.
6. **Fail closed.** An unknown caller, owner, provider or model gets an error with a reason. The gateway never falls
   back to a login of a different owner, or to a company endpoint that the owner does not have.
7. **The gateway does not interpret the work.** It records the run ID and correlation ID that the caller gives. It
   does not know what a run means (platform ADR 0011).

## 4. The flow

```text
 engineer ── sand login / web "Add login" ──► gateway: sealed logins and endpoints, per owner
                                                 ▲
 sandbox ── URL + short-lived token ─────────────┤
 Agent Plane (agent host, owner agent:<id>) ─────┤  Entra app token
 Footing, Orchestra (service, for a person) ─────┤  OBO token, or app token + grant
 sand CLI, Footing CLI (the person) ─────────────┘  the person's Entra token
                                                 │
                         owner → login → provider (GitHub Copilot, Anthropic, an endpoint)
                                                 │
                         usage row: owner, caller, run ID, correlation ID, tokens, cost
```

## 5. Callers and the owner

The gateway finds the owner from the token and two headers that Sand already uses: `x-sand-on-behalf-of`
(services, [service-callers.md](service-callers.md#the-two-modes)) and `x-sand-owner` (agent hosts,
[agent-host.md](agent-host.md#11-http-contract-for-the-host)).

| Caller | Token | Owner | What the gateway checks | Status |
| --- | --- | --- | --- | --- |
| The person (sand CLI, sand web, Footing CLI) | Delegated Entra token for Sand's API | `user:<oid>` | Admitted; the client is in `SAND_PERSON_CLIENTS` (when set). | Today at `/gateway` |
| A sandbox | Inference token `sit_...` (section 8); today the sandbox token | The owner of the sandbox | The token is live and bound to that sandbox; the session is not at a limit. | Today (with `sbt_`) |
| A service for a person, delegated | On-behalf-of token, `azp` is the service | `user:<oid>` | The service is in `SAND_SERVICES` with `inference: true`; the token has the inference scope (open question 2). | New |
| A service for a person, app-only | App token with `Sand.Service` + `x-sand-on-behalf-of` | `user:<oid>` | As for `/v1`: the role, `inference: true`, and a grant of the person that holds. | New |
| An agent host (Agent Plane) | App token with `Sand.AgentHost` + `x-sand-owner: agent:<identity>` | `agent:<identity>` | The identity is in the list of this host (as for sessions today). | New |
| A service for itself | App token with a new role `Sand.Inference` | `service:<app ID>` | The service has an endpoint assigned to it (section 9). | Later |

Each row records the actor too: the person, `service:<app ID>` (as `via`), or the actor that the agent host sends in
`x-sand-actor`.

A person's work started by a service is still the person's work: the person's logins pay, and the person sees the
usage. This is ADR 0006 and ADR 0013 (a person-owned run uses the person's model login).

## 6. Providers

The gateway has three provider types. The owner adds each one one time.

| Type | Examples | Auth | How it is added |
| --- | --- | --- | --- |
| `oauth` (today) | `github-copilot`, `anthropic` (a Claude seat) | The OAuth login of the OMP library | `sand login <provider>`; the flow stays in the OMP library |
| `key` | Anthropic API key, OpenAI API key, OpenRouter | A provider API key, sealed | `sand login <provider> --key` (reads the key from standard input), or the web |
| `endpoint` | Azure Foundry (for example a work group's `gpt-6-luna`), Azure AI Gateway, LiteLLM, a vLLM host | `key`, or `entra` | A person: `sand inference endpoint add`. A company: the deploy profile (section 9) |

### 6.1 Logins of the OMP library

Keep the OMP library for the `oauth` and `key` providers: its login flows, refresh rules, request rules, model
catalog and price list. The owner said that they work well. Sand adds only the store, the schedule, the owner
selection and the records (as today).

### 6.2 The endpoint provider

One shape for every company endpoint. It is the `InferenceEndpoint` of the platform research note on Azure AI Gateway
(platform `docs/research/azure-ai-gateway.md`, section 5):

```jsonc
{
  "name": "company-ai",                          // what a person or an agent selects: "company-ai/<model>"
  "baseUrl": "https://<host>/default/models",    // the shape adds /anthropic/v1 or /openai/v1
  "shapes": ["anthropic-messages", "openai-chat", "openai-responses"],
  "auth": {
    "kind": "entra",                             // or "key" (sealed in the gateway)
    "audience": "https://ai.gateway.azure.com"   // Foundry: https://cognitiveservices.azure.com
  },
  "models": [
    { "id": "claude-agents", "shape": "anthropic-messages", "contextWindow": 200000 },
    { "id": "gpt-6-luna", "shape": "openai-responses" }
  ]
}
```

- **The model list comes from the configuration.** A Foundry or AI Gateway runtime role cannot always list the
  deployments or aliases. The OMP catalog does not know them. The gateway shows only the models in `models`.
- **`key` auth.** The gateway seals the key like a login. The person or the administrator puts it one time; it is
  never read back.
- **`entra` auth for a person.** The gateway gets a delegated token for `audience` with the on-behalf-of flow, from
  the person's Entra token, when the person adds the endpoint. It keeps the refresh token sealed and refreshes it,
  as the Azure DevOps login does today (`src/control/azure-devops.ts`). Thus a sandbox can use it while the person is
  not there, and the endpoint sees the person (`oid`) for its own limits.
- **`entra` auth for an agent.** The gateway gets a token of the agent identity for `audience`, as it does today for
  `tokenResources` of an MCP gateway. No secret is stored. This is option 1 of agent-host §7.
- **Never Sand's own managed identity** for a person's or an agent's request. With one identity for all callers, the
  limits and the cost records of the endpoint mean nothing.
- **Translation.** The gateway does not translate between shapes in the first slices. A harness that speaks
  Anthropic Messages can use only models with `anthropic-messages`. The OMP library can translate for its own
  transport (`/pi/stream`); use that where it works.

### 6.3 The Anthropic fidelity test

A coding harness (Claude Code, omp) needs features of the Anthropic Messages API that a proxy can change or drop
with no clear error. Before an endpoint with `anthropic-messages` is marked as usable for a harness, it must pass
**the Anthropic fidelity test**: one request set, sent through the gateway to the endpoint, that checks:

1. Streaming: the SSE event order and types (`message_start`, `content_block_start`, `content_block_delta` with
   `text_delta`, `input_json_delta` and `thinking_delta`, `content_block_stop`, `message_delta`, `message_stop`).
2. Tool use: a tool call and a `tool_result` round trip, with streamed tool input.
3. `anthropic-beta` headers go to the provider unchanged.
4. Prompt caching: `cache_control` on a block is accepted, and the second call reports
   `cache_read_input_tokens` > 0 (`cache_creation_input_tokens` on the first).
5. Extended thinking: the thinking blocks and their `signature` come back, and a later turn that sends them back is
   accepted.
6. `POST /v1/messages/count_tokens`.
7. Errors: `429` with `retry-after`, `529 overloaded_error`, and the Anthropic error body shape.
8. Usage fields in `message_delta` (the gateway's cost record needs them).

`sand inference test <endpoint>` runs it and stores the result with the endpoint (`verified`, `failed: <checks>`, or
`untested`). A model of an endpoint that failed is still usable by a plain API caller, but the gateway does not offer
it to a harness. The test runs again when the endpoint changes. The same test can run against the gateway's own
`oauth` providers, to find a regression after an OMP library update. A smaller test does the same for the OpenAI
shapes (streaming chunks, tool calls, usage in the last chunk, `responses` events).

## 7. The API for other apps

The gateway API is a separate surface with its own version: `/inference/v1`. It is on the Sand control plane host for
now. Its paths do not mix with `/v1` (Sand's sandbox and session API), so that a split (section 12) moves the prefix
and changes nothing else for a caller.

### 7.1 Paths

| Method and path | Callers | Function |
| --- | --- | --- |
| `POST /inference/v1/anthropic/v1/messages` | all | Anthropic Messages. An Anthropic SDK uses the base URL `<host>/inference/v1/anthropic`. |
| `POST /inference/v1/anthropic/v1/messages/count_tokens` | all | Token count, where the provider has it. |
| `POST /inference/v1/openai/v1/chat/completions` | all | OpenAI Chat Completions. An OpenAI SDK uses the base URL `<host>/inference/v1/openai/v1`. |
| `POST /inference/v1/openai/v1/responses` | all | OpenAI Responses. |
| `POST /inference/v1/pi/stream` | all | The native transport of OMP (today `/gateway/v1/pi/stream`). |
| `GET /inference/v1/models` | all | The models that the owner can use: `[{ id: "<provider>/<model>", provider, shapes, label, harness: true \| false }]`, the source of each list, and the providers whose list failed. |
| `GET /inference/v1/logins` | person; service and agent host for their owner | The providers and endpoints of the owner, with `status` (`none`, `ok`, `needs_login`) and `addUrl`. Never a secret. |
| `PUT`, `DELETE /inference/v1/endpoints/<name>` | person | Add or remove a person's own endpoint. A key goes in the body one time. |
| `POST /inference/v1/endpoints/<name>/test` | person, administrator | Run the fidelity test (section 6.3). |
| `POST /inference/v1/tokens` | person, agent host, service with `inference: true` | A scoped inference token for one sandbox or one run (section 8). |
| `GET /inference/v1/usage` | person; service and agent host for what they called | Usage of the owner, with filters `run`, `correlation`, `session`, `label`, and `groupBy` (as `GET /v1/usage`). |

The login flows themselves stay where they are (`sand login`, `PUT /v1/logins/<provider>`, the web). An app that
finds no login sends the person to `addUrl`. It never starts a provider flow itself.

### 7.2 Request headers

| Header | Who sends it | Meaning |
| --- | --- | --- |
| `Authorization: Bearer <token>` | all | Section 5. |
| `x-sand-on-behalf-of: <object ID>` | a service with an app token | The person who owns the work. |
| `x-sand-owner: agent:<identity>` | an agent host | The agent that owns the work. |
| `x-sand-actor`, `x-sand-actor-name` | an agent host | Who asked (recorded only). |
| `x-sand-run-id` | a caller with no sandbox | The caller's run ID, recorded on the usage row. Max 200 characters. |
| `x-sand-correlation-id` | any caller | The caller's correlation ID. `traceparent` is also kept, when sent. |

A sandbox sends none of these: the gateway takes them from the token (section 10.2).

### 7.3 Errors

The body has the error shape of the API shape that was called (an Anthropic SDK and an OpenAI SDK must parse it),
with the Sand fields in it. The Anthropic form:

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "no login for the provider \"anthropic\"; add one at https://<web>/app/settings/logins?provider=anthropic",
    "code": "needs_login",
    "provider": "anthropic",
    "addUrl": "https://<web>/app/settings/logins?provider=anthropic",
    "cli": "sand login anthropic",
    "requestId": "req_..."
  }
}
```

| HTTP | `code` | When | Extra fields |
| --- | --- | --- | --- |
| 401 | `unauthenticated` | No token, or a token that is not valid or has expired. | — |
| 403 | `forbidden` | The caller may not act for this owner: not an allowed service, no `inference: true`, no grant, the identity is not of this host, or a sandbox token of a different sandbox. | — |
| 403 | `deadline`, `turn_limit` | The session of the sandbox ended at a limit (as today). | — |
| 409 | `needs_login` | The owner has no login for the provider of the model. | `provider`, `addUrl`, `cli` |
| 409 | `login_expired` | The provider refused the refresh. The owner must log in again. | `provider`, `addUrl`, `cli` |
| 404 | `model_not_found` | No provider of the owner has this model. | `models` (a link to `GET /inference/v1/models`) |
| 400 | `model_not_available` | The account cannot use the model (for example a Copilot policy). | `provider`, `reason` |
| 400 | `shape_not_supported` | The model does not offer the called API shape. | `shapes` |
| 403 | `endpoint_not_assigned` | The company endpoint is not assigned to this owner. | `endpoint` |
| 429 | `quota_exceeded`, `budget_exceeded` | A limit of the owner (section 10.4). | `limit`, `resetAt`, and `retry-after` |
| 429 | `provider_rate_limited` | The provider refused for its own rate limit. | The provider's `retry-after` and reset time (INF-10) |
| 502 | `provider_error` | The provider failed or gave an answer that is not valid. | `provider`, `status` |
| 503 | `unavailable` | The control plane is in a handoff (as today). | `retry-after` |

Each answer has `x-sand-request-id`, also an answer with no error.

## 8. Sandboxes: a URL and a short-lived scoped token

A sandbox gets only the gateway URL and an **inference token** (`sit_...`):

- **Scoped.** It opens only `/inference/v1/*` (and the old `/gateway/*` while it exists). Not `/git`, `/relay`,
  `/bridge`, `/identity` or `/v1`. It names one sandbox, its owner, and its chat session.
- **Short-lived.** One hour (open question 3). The control plane makes a new one before the end.
- **A sandbox with the credentials `outside`** keeps the placeholder `outside`, as today. This is every cloud
  sandbox, and a Docker sandbox on the person's computer with `credentials: "outside"`: the Docker backend already
  starts the proxy container (`src/proxy/proxy.ts`) that holds the token and adds it to `/gateway/*`. The proxy
  holds the inference token and gets a new one. The harness sees no change and holds no key.
- **A Docker sandbox with the credentials `inside`** has no proxy. It is the only case that needs a key in the
  sandbox. Prefer `outside` for a sandbox that uses inference. If a sandbox must stay `inside`, it gets the token in a
  file, and the harness reads it through a helper (Claude Code's `apiKeyHelper`). Check that OMP can read its key
  from a command before G10 builds this helper; if it cannot, `inside` sandboxes keep today's behaviour.
- **The sandbox token `sbt_` stays** for the other paths, until those paths have scoped tokens of their own. This
  design does not change them.
- **An agent run** gets its inference token from the agent host in the session create, or the control plane makes one
  for the session. The host never sees a provider credential.

The provider login is never in the sandbox. This is INF-7 (requirements.md), as today.

## 9. The owner pays

The owner of the work is a parameter of every request (section 5). The gateway selects a login of that owner.

| Owner | Which logins pay | Who adds them |
| --- | --- | --- |
| A person (`user:<oid>`), also on-behalf-of through a service | The person's `oauth` and `key` logins and the person's endpoints, and the company endpoints assigned to the person | The person (`sand login`, web). The administrator assigns company endpoints. |
| A team agent (`agent:<identity>`) | Today: the login that an administrator made with `sand admin agent-login`. Later: a company endpoint assigned to the identity, with `entra` auth (the agent identity's own token) | The administrator, or the agent definition in Agent Plane |
| A service (`service:<app ID>`) | Later: a company endpoint assigned to the service, with `entra` auth (the service's managed identity) | The administrator |

**Company endpoints** are in the deploy profile (`inferenceEndpoints`, written into `SAND_INFERENCE_ENDPOINTS`, as
`SAND_GATEWAYS` is today). Each has the endpoint of section 6.2 and an `assign` list: Entra groups, `agent:<identity>`,
`service:<app ID>`, or `*`. A key of a company endpoint is a Key Vault secret, mapped into the container, as the keys of
MCP gateways are today.

So service and team-agent inference is configuration, not a new design: an endpoint assigned to that identity. Agent
Plane names the endpoint and model for each agent environment in the definition (`inference: { endpoint, model }`)
and passes it in the session create. The deployment-wide `AGENTPLANE_SAND_MODEL` becomes the default only.

## 10. Records, audit and limits

### 10.1 The usage record

One row for each model request that used tokens (as today), with new nullable columns:

| Field | Value |
| --- | --- |
| `owner` | `user:<oid>`, `agent:<identity>`, `service:<app ID>` (today `user_id`) |
| `actor` | Who asked: the person, the agent host's actor, or null |
| `via` | The service or agent host app ID (today, for sandboxes of a service) |
| `caller` | `sandbox`, `person`, `service`, `agent-host` |
| `sandbox_id`, `session_id` | As today |
| `run_id`, `correlation_id` | Section 10.2 |
| `request_id` | The `x-sand-request-id` of the answer |
| `provider`, `endpoint`, `model` | `endpoint` for an endpoint provider |
| `input`, `output`, `cache_read`, `cache_write`, `cost_usd` | As today. `cost_usd` is the list price; an endpoint can give its own price in the configuration |
| `status` | `ok`, or the error code of section 7.3 |

Rows with no tokens (refusals) go to the audit, not to `usage`: `inference.refused` with the owner, caller, code and
request ID. Adding, changing and removing a login or an endpoint is in the audit (as `login.*` is today).

**No prompt content.** The gateway does not store prompts or answers. An owner can enable capture (open question 5):
a person for their own work, an agent definition for an agent. Captured content is sealed, kept for a fixed time, and
readable only by the owner (and, for an agent, its sponsors and auditors, ADR 0006).

### 10.2 Run ID and correlation ID

A gateway call is tied to a run with no join in the caller:

```text
Footing ─ POST /v1/runs, correlationId=C ─► Agent Plane run R
Agent Plane ─ POST /v1/sessions (owner agent:footing, labels agentplane.run=R, agentplane.correlation=C) ─► Sand session X on sandbox S
Sand ─ inference token for S, session X ─► harness in S
harness ─ POST /inference/v1/anthropic/v1/messages (token only) ─► gateway
gateway ─ usage row: owner agent:footing, via <Agent Plane>, sandbox S, session X, run_id R, correlation_id C, request_id
```

- **From a sandbox**: the gateway copies the run ID and correlation ID from the session when it writes the row. The
  session gets them in the create, as two fields `runId` and `correlationId` (open question 8), or from labels whose
  keys the caller names. The copy keeps the row correct when a label changes later.
- **With no sandbox**: the caller sends `x-sand-run-id` and `x-sand-correlation-id`.
- `GET /inference/v1/usage?run=R` and `?correlation=C` give the tokens and cost of one run, or of all runs of one
  Footing request. Agent Plane can put them on its run (ADR 0013, usage for each call).

### 10.3 OpenTelemetry

Later: one span for each request, with the owner, caller, run ID, correlation ID, provider, model, tokens and status,
and the caller's `traceparent` as parent. No prompt content.

### 10.4 Quotas and budgets

Limits are for each owner, and the gateway enforces them (INF-5: a harness flag is not a control):

- **Quota**: requests per minute and tokens per day.
- **Budget**: cost per month at list price (or the endpoint's configured price).
- **Where they come from**: a deployment default; a lower limit that a person sets for their own work; the agent
  definition for an agent; the endpoint assignment for a company endpoint. The lowest limit applies.
- **A sub-limit for a caller**: a service that acts for a person can have a cap inside the person's budget, so that one
  app cannot spend all of it.
- At the limit the gateway answers `429` (section 7.3). Before the limit (80 %), the answer has a header
  `x-sand-budget-remaining`, and `GET /inference/v1/usage` shows it.
- A provider's own limit state (INF-10) goes into the `429` and into `GET /inference/v1/logins`.

## 11. Footing's local CLI

The first local runner of the Footing CLI (judge and propose on one repository, on the developer's computer) uses the
GitHub Copilot CLI and the developer's own Copilot login on that computer. Later, with the gateway:

1. `footing login`: the CLI signs in the person with Entra (a public client, the device or browser flow) and gets a
   token for Sand's API with the inference scope. It stores the Entra refresh token only, in the OS key store.
2. The CLI reads `GET /inference/v1/models`. With no login, it shows the `addUrl` of the error. The person adds the
   Copilot login one time in Sand (`sand login github-copilot` or the web), and every app has it.
3. The local agent runner (git worktree, or the local Sand Docker backend) points its harness at
   `<sand>/inference/v1/...` with a short-lived token from `POST /inference/v1/tokens` (owner the person, no sandbox,
   `x-sand-run-id` the local run).
4. The person's Copilot seat pays, and the usage is in the person's records, with the Footing run ID.

This removes the install of the Copilot CLI and its login, and the run is the same as a cloud run (same harness, same
gateway, same records). The local runner never holds an agent identity: local work is the person's work (ADR 0006).

## 12. When to split the gateway out of Sand

The gateway stays in the Sand control plane. Its API (`/inference/v1`), its tables and its configuration are separate
from Sand's, so that a split is a move, not a redesign.

**The trigger: a product needs inference without Sand.** That is, a product must call the gateway for people or agents
in a deployment that has no Sand control plane, or for people who are not admitted to Sand. Until then, do not split.
Load, a second team or "it is cleaner" are not triggers by themselves.

A split then needs: a host of its own, its own Entra API app (callers change the audience; accept both audiences for
one release), the store of logins, the refresh job, and a token path for Sand's sandboxes.

## 13. Migration from today

| Today | After | Change for users |
| --- | --- | --- |
| `/gateway/v1/*` | `/inference/v1/*`. `/gateway/*` stays as an alias for one minor release after harness settings move, then it is removed with an upgrade note. | None: `sand agent` writes the new settings. |
| Sandbox token `sbt_` in harness settings | Inference token `sit_` (section 8) | None for sandboxes with the credentials `outside` (cloud, and local Docker with the proxy). Only `inside` sandboxes need the token helper. |
| `credentials` rows for OAuth logins | The same rows; a new `kind` column (`oauth`, `key`, `endpoint`) | None. |
| `sand admin agent-login <identity> github-copilot` | Stays. Later, a company endpoint assigned to the identity can replace it. | None. |
| A service cannot use the gateway (service-callers rule 4) | A service with `inference: true` can, for a person, under the same grant | The rule in service-callers.md changes with that slice. |
| `GET /v1/usage` | Stays. `GET /inference/v1/usage` adds run, correlation and caller. | None. |
| `usage` table | New nullable columns (section 10.1). Additive and idempotent, as earlier schema changes. | None. |
| `AGENTPLANE_SAND_MODEL` | Stays as the default. The definition's `inference` field overrides it. | An Agent Plane change. |
| MCP gateway `personKey` (`gateway:<name>` in `credentials`) | No change. MCP is not inference. | None. |

## 14. The plan

Small slices. Each one is one pull request with tests and an upgrade note, and works alone.

| # | Slice | Depends on |
| --- | --- | --- |
| G1 | `/inference/v1` paths over the existing gateway (all shapes, `models`, `logins`), `/gateway` as alias. Errors with `code`, `addUrl`, `cli`, `x-sand-request-id`. | — |
| G2 | `run_id`, `correlation_id`, `request_id`, `caller`, `actor` on usage rows; `x-sand-run-id` and `x-sand-correlation-id`; `GET /inference/v1/usage` with `run` and `correlation`. | G1 |
| G3 | Agent host calls: an app token with `x-sand-owner` (owner `agent:<identity>`). | G1 |
| G4 | Service calls for a person: `inference: true` in `SAND_SERVICES`, delegated and app modes, the grant; service-callers rule 4 changes. | G1 |
| G5 | `key` provider type (Anthropic, OpenAI, OpenRouter keys). | G1 |
| G6 | `endpoint` provider type with `key` auth, for a person; model list from the configuration. | G5 |
| G7 | The Anthropic fidelity test and `sand inference test`; the `harness` flag on models. | G6 |
| G8 | `entra` auth: the person (OBO login, refreshed) and the agent identity. | G6 |
| G9 | Company endpoints in the deploy profile, assigned to groups, agents and services. Agent Plane's `inference` field. | G8, G3 |
| G10 | Inference token `sit_` for sandboxes; egress proxy rotation; token helper only for `inside` sandboxes. | G1 |
| G11 | Quotas and budgets for each owner, sub-limits for callers, `429` codes. | G2 |
| G12 | Prompt capture, off by default. | G2, open question 5 |
| G13 | Service-owned inference (`service:<app ID>`, `Sand.Inference`). | G9 |
| G14 | Footing CLI: `footing login` and the gateway (a Footing change). | G1, G4 or G10 |
| G15 | OpenTelemetry spans. | G2 |

G1 to G4 give the first value: Agent Plane, Footing and Orchestra can call one gateway with the logins that people
already have. G5 to G9 add company-paid inference.

## 15. Open questions

1. The path: `/inference/v1` on the Sand host, or a host name of its own now (`inference.<domain>`), to make a later
   split invisible?
2. A separate delegated scope for inference (for example `Sand.Inference.Use`), so that a service can get inference
   and no other Sand access? Recommended: yes.
3. The life of an inference token: one hour, renewed by the proxy? (A harness reads a key from a command only in an `inside` sandbox.)
4. Budgets: who sets the defaults, and is the first version hard (refuse) or soft (warn)?
5. Prompt capture: where is it stored, for how long, and who can read it?
6. Company endpoints: assigned in the deploy profile only, or also through an admin API?
7. A person-owned run started by a service: a separate sub-budget for each service, or only the person's budget?
8. Run and correlation IDs: two fields on the session create, or label keys that the caller names?
