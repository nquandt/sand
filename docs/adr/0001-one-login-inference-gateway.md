# 0001: One login for every app; the inference gateway keeps the credentials and the owner pays

**Status:** Accepted, 2026-12-11, by the owner (the direction). The design is
[inference-gateway.md](../inference-gateway.md). Not built. Follows platform ADR 0006 (private work is the person,
shared work is the agent), ADR 0011 (Sand is for sandboxes) and ADR 0013 (typed runs).

## Context

- Sand's model gateway keeps each engineer's model logins sealed in the control plane, and a sandbox calls it with a
  sandbox token. The login never goes into the sandbox (INF-7; sand@0.31.0 `src/control/gateway.ts`,
  `src/control/service.ts` `gatewayForward`).
- The login flows come from the OMP library (`@oh-my-pi/pi-ai`, `@oh-my-pi/pi-catalog`). Only OAuth providers are
  there: `github-copilot` and `anthropic` by default (`src/control/serve.ts`). There is no key or endpoint provider.
- Only two callers can use the gateway: a sandbox and the person. A service cannot ([service-callers.md](../service-callers.md#rules),
  rule 4), and an agent host cannot. The owner is always the user of the token.
- Other products need inference: Agent Plane runs (owner a person or an agent), Footing (judge and propose, in the
  cloud and on a developer's computer), Orchestra. Without a shared gateway, each one needs its own provider login
  flow, or holds provider tokens.
- Agent-owned runs pay with a login that an administrator makes for the agent (`sand admin agent-login`, agent-host
  §12). A team agent or a service with company-paid inference (Foundry, Azure AI Gateway) has no path.
- The platform research note on Azure AI Gateway (platform `docs/research/azure-ai-gateway.md`) recommends one seam:
  an OpenAI- or Anthropic-shaped endpoint with Entra or key auth. It also finds that AI Gateway cannot carry a
  person's own subscription (a Copilot seat), so Sand's gateway stays the path for a person's logins. The fidelity of
  Anthropic-shaped features through such endpoints is not documented.
- Usage records have the owner, sandbox and session, but no run ID or correlation ID, and there are no quotas or
  budgets (INF-4, INF-5).

## Decision

1. **One login.** An engineer adds a model login or an endpoint one time, in Sand's inference gateway. Every app uses
   it: sandboxes, Agent Plane runs, Footing, and the local CLIs. No app has its own provider login flow. Keep the login
   flows of the OMP library.
2. **Credentials stay in the gateway.** No app and no sandbox receives a provider token. An app calls the gateway with
   the person's Entra identity (a delegated or on-behalf-of token) or with its own service or agent identity. The
   gateway selects the stored login of the owner. A sandbox gets only a gateway URL and a short-lived scoped token.
3. **The owner pays.** The owner of the work is a parameter of each request: a person (also on-behalf-of through a
   service), a team agent, or a service. A person's work spends the person's logins. Inference for a team agent or a
   service is configuration: an endpoint assigned to that identity. Never fall back to the login of another owner.
4. **The gateway has its own API.** It stays inside the Sand control plane, with its own versioned API
   (`/inference/v1`) and Entra auth, so that other products can call it. Split it into a separate service only when a
   product needs inference without Sand: for people or agents in a deployment with no Sand control plane, or for
   people who are not admitted to Sand.
5. **Company-paid inference is an endpoint.** One provider type, `endpoint`: an OpenAI- or Anthropic-shaped base URL
   with Entra or key auth, and a model list from the configuration. Foundry, Azure AI Gateway and LiteLLM are then
   configuration only. An endpoint with the Anthropic shape must pass **the Anthropic fidelity test** (streaming
   events, tool use, `anthropic-beta`, prompt caching, thinking blocks, `count_tokens`, errors, usage fields) before a
   harness can use it.
6. **Records, audit and limits for each owner.** A usage row for each request, with the owner, the caller, the run ID
   and the correlation ID. No prompt content unless the owner enables it. Quotas and budgets for each owner, enforced
   by the gateway.

## Consequences

- **Sand.** New: the `/inference/v1` API, the `key` and `endpoint` provider types, agent-host and service callers of
  the gateway, a scoped inference token for sandboxes, run and correlation IDs on usage rows, quotas and budgets, and
  the fidelity test. Rule 4 of service-callers.md changes: a service with `inference: true` can call the gateway for a
  person, under the person's grant. `/gateway` stays as an alias for a time.
- **Agent Plane.** Calls the gateway as an agent host, or passes the run ID to the session. The agent definition can
  name an endpoint and a model; `AGENTPLANE_SAND_MODEL` becomes the default.
- **Footing.** Its local CLI can use `footing login` (Entra) and the gateway, not the Copilot CLI and its own login.
- **People.** One place to add and remove logins, and one usage view for all apps.
- **Harder.**
  - The gateway becomes a shared dependency of several products. Its API needs the same care as Sand's stable
    surface, and an outage of the control plane stops inference for all apps.
  - The gateway sees all model traffic. It must keep prompt content out of logs and records.
  - A company endpoint that changes Anthropic features breaks harnesses quietly. The fidelity test must run again
    when an endpoint or the OMP library changes.
  - Local harnesses need a way to refresh a short-lived token.
