# Agent host: sandboxes and sessions owned by an agent

Status: **built**, released in 0.18.0 and changed since (section 14: 0.23.0; section 15, a host that acts for a person (R-7): unreleased). Accepted 2026-12-04. The decisions of the review are in section 12. Section 13 gives
the settings, the admin path and the clarifications of the build. Cross-product decisions: platform
[ADR 0006](https://github.com/nquandt/platform/blob/main/docs/adr/0006-private-work-is-the-person-shared-work-is-the-agent.md)
and [ADR 0007](https://github.com/nquandt/platform/blob/main/docs/adr/0007-agent-plane-owns-agents.md), and
platform `docs/agent-plane.md` (phase 1). Platform work: a bot session owner, and inference funding.

## 1. Goal

A service with the app role `Sand.AgentHost` (Agent Plane) can create a sandbox and a chat session whose **owner is
an agent identity** (`agent:<identity>`), not a person. People who talk to the agent are **actors**. Sand records
each actor, but Agent Plane decides who may act.

After this change:

- Two people can send prompts to one agent session. Each prompt has its own author, and no personal credential is
  used.
- A person can no longer bind an agent identity to their own sandbox. The `--identity` CLI option is removed (section 9).

Not in scope: pools (a later design), break-glass shells, retention release, A2A. They are in platform
`docs/agent-plane.md` phase 5.

## 2. What Sand has today

| Fact | Where |
| --- | --- |
| Each `Caller` has a `user: User`, a person. | `src/control/service.ts:246` |
| Sandboxes are keyed by `(user_id, sandbox_id)`. Sessions have `owner_user_id`. | `src/control/store.ts:315`, `src/control/sessions/store.ts:336` |
| A service acts for a person (`via`). It cannot bind an agent identity, set `spec.env` or set `spec.egress`. | `docs/service-callers.md` rule 7 |
| A person in an identity's `users` list binds it to their own sandbox. | `src/control/service.ts` `usableIdentity`, `boundIdentity` |
| Prompts record `author` and `source`. | `src/control/sessions/store.ts:1146` |
| The relay sends `x-sand-principal: agent:<identity>` for a sandbox with an identity, and `x-sand-user` for the person. | `docs/service-callers.md`, "Relay" |

## 3. The owner is a principal

Represent an agent owner as a **synthetic `User`** with `id = "agent:<identity>"` and `login = "agent:<identity>"`.
An Entra object ID never has a colon, so the two kinds cannot collide. All the code that is keyed by the owner
(sandboxes, sessions, tokens, labels, usage, the event feed) then works with no schema change.

The risk is code that treats the owner as a person. Each of these paths must refuse or branch on an agent owner.
The implementation must find them all. A test makes an agent owner and calls each path.

| Path | For an agent owner |
| --- | --- |
| Admission (`isAllowedUser`, `SAND_ALLOWED_USERS`) | Not used. The host's configuration admits the identity (section 4). |
| Provider logins (`credentials`), `/v1/logins/*` | Never a person's login. Inference: section 7. |
| Git logins of the person | Not used. The identity's Git policy and its App are the only Git access (ADR 0005). |
| Service grants (`service_grants`) | Not used. The host has no person grant. |
| Person views: `/v1/sandboxes`, `/v1/sessions`, `/v1/stream` | A person never sees an agent-owned record in their own lists. |
| Terminal, exec, file, attach, `sand pull` | Refused for everyone (break-glass is later). |
| Personal project (`personalProject`) | One project for each agent owner, the same mechanism. |

## 4. The host

A new entry kind in `SAND_SERVICES`:

```json
[{ "appId": "<Agent Plane app ID>", "name": "agentplane", "modes": ["agent-host"],
   "agentHost": { "identities": ["supply-dev", "platform-dev"] } }]
```

- Mode `agent-host` needs an app-only token with the role `Sand.AgentHost`. On this path it has no person header and
  no person grant. With the mode `app` too, the host can also act for a person (section 15).
- `agentHost.identities` lists the identities in `SAND_IDENTITIES` that this host may own. `["*"]` allows all of
  them. An identity in the list is no longer usable by a person (section 9).
- The owner of each call is named by `x-sand-owner: agent:<identity>`. Sand checks that the identity is in the list.
  A host sees and changes only the records whose owner is in its list and whose `via` is the host.
- The paths are those of a service (`docs/service-callers.md`, "The paths a service can use"), with these changes:
  - `POST /v1/sandboxes` must have `identity` equal to the owner's identity. Only the cloud backend is allowed (an
    agent runs on no person's computer).
  - `spec.env` and `spec.egress` stay refused.
  - `GET /v1/repositories*` uses the identity's Git policy, not a person's login.

## 5. The actor

- Each command that changes a session must have `x-sand-actor: user:<object ID>` or `agent:<identity>` (an agent
  that calls another agent). A missing or malformed header gets 400.
- Commands: create, prompts (post, cancel, retry), interrupt, steer, answers to requests, configure.
- Sand does not authorize the actor. Agent Plane did. Sand records it:
  - `prompts.author` = the actor; `prompts.source` = `host:<appId>`.
  - `session_participants`: one row for each actor with the role `actor`, the first time it acts.
  - Events (`prompt.queued`, `request.resolved`): `actor`.
  - Audit: `actor` = the actor principal, `owner` = the agent, `via` = the host.
- **The actor of the current turn.** The session keeps the author of the running prompt. The relay sends it as
  `x-sand-user` when it is a person (and leaves `x-sand-user` out for an agent actor). Thus Switchboard audits the
  person behind an agent call (the caller-facts contract of Switchboard).

## 6. The sandbox of an agent

- The identity endpoint, the Azure forward and the gateway agent tokens check the host, not `canUse(identity, user)`:
  the identity is still in the host's list, and the host is still in `SAND_SERVICES`.
- `x-sand-principal` on the relay is `agent:<identity>`, as today.
- The Git proxy uses the identity's Git policy. A commit trailer `On-behalf-of: <actor>` is later work (bot attribution), not this change.
- When the sandbox is deleted, its sessions are archived, as today. Their events stay. This is the base of the
  retention contract in phase 5.

## 7. Inference

An agent session must not use a person's model logins. Two options:

1. **The agent identity pays (recommended).** The model provider accepts an Entra token, and the agent identity
   has a role on the model resource (for example Azure OpenAI or Foundry). The control plane gets the token as for
   the gateway agent tokens. No secret is stored. To check: whether the `omp` provider path of Sand can use an Entra
   token for a model endpoint.
2. **A login for the agent owner.** A credentials row with `user_id = "agent:<identity>"`. The host sets it through
   a new host-only path. It is simpler to build, but it stores a secret for each agent.

Phase 1 can start with option 2 behind a flag, if option 1 needs more work. Decide in review.

Direction (2026-12-11): option 1 becomes an `endpoint` provider with `entra` auth, assigned to the agent identity.
See [inference-gateway.md](inference-gateway.md#9-the-owner-pays).

## 8. Records and schema

- No new columns for the owner. `user_id` and `owner_user_id` hold `agent:<identity>`.
- `session_participants.role` gets the value `actor`.
- Sessions get `turn_actor` (nullable), the author of the running prompt.
- Additive and idempotent on SQLite, as the service change was.

## 9. Agent identities and the CLI

Agent identities are owned by Agent Plane. Sand does not offer a CLI option for binding one to a person's sandbox.
The control plane refuses `identity` from a person for an identity in a host's list (403 `identity_hosted`).

`sand list` and Sand web show the owner of each record. A person sees only their own records, so the column is
"you" in phase 1. It becomes useful when break-glass access and pools come.

## 10. Tests

- A host creates an agent sandbox and session. Two actors prompt it. The prompts have their own authors, and the
  participants table has both actors.
- A host cannot name an identity outside its list, a person owner, or another host's records.
- A person cannot see, read, prompt, attach to or exec in an agent-owned record. A person cannot bind a hosted
  identity.
- A command with no `x-sand-actor` gets 400.
- The relay sends `x-sand-principal: agent:<identity>`, and `x-sand-user` is the person of the running prompt.
- No path reads a person's credentials for an agent owner (section 3 table, one test for each row).
- Removal of the identity from the host's list stops token requests and new commands at once.

## 11. HTTP contract for the host

The host uses the service paths (`docs/service-callers.md`, "The paths a service can use") with an app-only token
that has the role `Sand.AgentHost`. These headers are on each call:

| Header | Value |
| --- | --- |
| `x-sand-owner` | `agent:<identity>`. Required on each call of the agent path. No `x-sand-on-behalf-of` (that header is the person path, section 15). |
| `x-sand-actor` | `user:<object ID>` or `agent:<agent id>`. Required on each call that changes a session or a sandbox. |
| `x-sand-actor-name` | Optional. The display name of the actor, for the transcript and audit. At most 200 characters. |

The calls that Agent Plane makes:

1. `POST /v1/sessions` with `{ harness, backend: "cloud", sandbox: { new: {} }, prompt, title, labels,
   clientRequestId, mcp?, instructions? }`. Sand makes the sandbox with `identity` = the owner's identity. The answer
   is the session (with `currentSandboxId` when known). A retry with the same `clientRequestId` gets the same session.
   The two optional fields (0.19.1 and later) are the sandbox layer of the new sandbox; with `sandboxId` each gets
   400 `invalid`:
   - `mcp: { servers?: { <name>: <entry> }, repository?: boolean }`: the MCP servers of the persona. The same shape
     and rules as the `mcp` of `POST /v1/sandboxes` (docs/mcp.md, "A service"): no secrets, and a `gateway` entry
     names a known gateway (else 400 `invalid`).
   - `instructions: string`: extra instructions for the harness (the persona), at most 32 KiB in UTF-8 (else 400
     `invalid`). Sand writes them between `<!-- sand:instructions:begin -->` and `<!-- sand:instructions:end -->` at
     the end of `~/.omp/agent/AGENTS.md` (omp reads this user-scope context file at each session start) and
     `~/.claude/CLAUDE.md` (claude's user memory). The rest of each file stays.

   Sand keeps both with the sandbox. Each prepare writes them again: the create, each start, and new compute after a
   retirement or a lost compute. The new sandbox gets the MCP step of every cloud sandbox: the platform layer, the
   admin catalog (`SAND_MCP_SERVERS`, else each gateway with `default: true`) and `mcp.servers`. The credentials of an
   agent sandbox are outside (the egress proxy adds its token), thus its gateway entries are written, and the relay
   calls the gateway with `x-sand-principal: agent:<identity>` and the agent tokens of the gateway's `tokenResources`
   (`x-switchboard-upstream-token`).
2. `POST /v1/sessions/<id>/prompts` with `{ clientRequestId, content }`. The prompt `author` is the actor.
3. `GET /v1/sessions/<id>/items?after=<seq>` (the transcript) and
   `GET /v1/sessions/<id>/prompts/<pid>/wait?timeout=<s>` (the long poll). Each prompt item has its `author`.
4. `GET /v1/sessions/<id>` and `PATCH /v1/sessions/<id>` (`archived`).

The host never gets an `x-sand-owner` that is not in its `agentHost.identities`, and never a person owner.

## 12. Decisions of the review (2026-12-04)

1. Inference: **option 2 first.** An administrator signs in a provider login for the agent owner:
   `sand admin agent-login <identity> <provider>` (the device flow of `sand login`, stored under
   `agent:<identity>`). The administrator chooses the account; it should be a service account, not a person.
   Option 1 (an Entra token for a model endpoint) comes later.
2. The host makes only `chat` sessions at first.
3. `basedOn` is not required at first. Prompts queue in order.
4. The host may set labels with the prefix `agentplane.` only. Other prefixes get 400.
5. The persona's Switchboard profile is not sent yet. It comes with the platform item that binds the profile to the session.
6. The CLI options `sand new --identity` and `sand agent --new --identity` are removed. The control plane refuses
   `identity` from a person for an identity in a host's list (403 `identity_hosted`).

## 13. As built

Settings:

- `SAND_SERVICES` takes an entry with `"modes": ["agent-host"]` and `"agentHost": { "identities": [...] }`. `["*"]`
  means all identities of `SAND_IDENTITIES`. Such an entry has only one other mode: `app` (section 15). It can have its own `relay` (section
  14), but not a platform relay. Each identity has one host. The start stops when a host names an identity that is not in `SAND_IDENTITIES`, or when two hosts name one
  identity.
- The host's app needs the app role `Sand.AgentHost` (an app-only token). `scripts/deploy-control.ts` adds the role
  to the Sand API app, and keeps an existing role.

Admin path: `/v1/admin/agent-logins/<identity>` (GET), `/v1/admin/agent-logins/<identity>/<provider>` (PUT,
DELETE), `/v1/admin/agent-logins/<identity>/<provider>/start` and `.../poll` (POST). Only an administrator. The
identity must be in a host's list, else 404. The CLI is `sand admin agent-login <identity> <provider>`.

Clarifications of the build:

1. Refusals of the owner (`x-sand-owner` missing, a person, not in the host's list, or `x-sand-on-behalf-of` from a
   host without the mode `app`) get 403, with an audit row. A malformed `x-sand-actor` or `x-sand-actor-name` gets 400.
   A call that changes something (not GET) with no `x-sand-actor` gets 400.
2. `backend: "cloud"` names the cloud backend of the control plane. The name of the backend (for example `azure`)
   is also accepted.
3. `GET /v1/sessions/<id>/items?after=<seq>` gives the items after that sequence number, oldest first.
4. The host can read the service event feed `GET /v1/events` with the role `Sand.AgentHost`.
5. The sandbox token of an agent sandbox can use only `GET /v1/me` and `PUT` of its own sandbox record outside the
   paths of the sandbox (gateway, relay, identity token, Git). No token for a child sandbox, no exec, no list.
6. A Git provider login is refused for an agent owner. The Git proxy of an agent sandbox uses the Git policy of the
   identity only.
7. `sessions.turn_actor` is set when a prompt starts. The relay sends `x-sand-user` only while a prompt runs and
   its actor is `user:<object ID>`.
8. An actor row (`session_participants.role = 'actor'`) gives no read access to the session.

## 14. The run tools and the policy of a run (R-12, R-15)

Platform ADR 0013 makes a run of Agent Plane a typed call: the agent ends the run with the output tools of Agent
Plane, and the persona sets what the agent can do with Git and pull requests. Sand gives two parts.

### The run tools through the relay of the host (R-12)

The `SAND_SERVICES` entry of the host can have its own relay:

```json
{ "appId": "<Agent Plane app>", "name": "agentplane", "modes": ["agent-host"],
  "agentHost": { "identities": ["*"] },
  "relay": { "url": "https://<Agent Plane host>/v1/run-tools", "audience": "api://<AGENTPLANE_CLIENT_ID>", "mcp": true } }
```

- Only the sandboxes of that host reach `/relay/agentplane/...`; a sandbox of a person, of a service or of another
  host gets 403. A platform relay (`"platform": true`) is refused for a host.
- With `"mcp": true` the relay is not written into each sandbox of the host. A session gets it only when its create
  call names it: `mcp: { servers: { "<key>": { "gateway": "agentplane", "tools": ["*"] } } }`. Thus a conversation
  of a person with an agent does not get the run tools.
- The call goes to `https://<Agent Plane host>/v1/run-tools/mcp` with the token of Sand's managed identity for the
  audience, `x-sand-session: <session ID>`, `x-sand-principal: agent:<identity>` and the other relay headers
  ([service-callers.md](service-callers.md#relay)). Agent Plane finds the run by `x-sand-session` and checks that the
  caller is `service:<app ID of Sand's managed identity>` (`AGENTPLANE_RUN_TOOLS_CALLER`).
- The relay name is not also a name in `SAND_GATEWAYS`. With this relay Agent Plane sets
  `AGENTPLANE_RUN_TOOLS_GATEWAY=agentplane` and needs no `SAND_GATEWAYS` entry for the run tools (before, the entry
  `agentplane-runs` made the run tools a gateway that each sandbox could reach).

### The policy of a run (R-15, S7)

The create call of a session with a new sandbox can carry `policy` ([git.md](git.md#the-policy-of-a-session)):

```json
{ "sandbox": { "new": {} },
  "policy": { "git": "push-branch", "branchPrefix": "agent/<agent>/", "pullRequest": "draft", "repositories": ["<owner>/<name>"] } }
```

Agent Plane computes the capabilities of the run (platform guard, then the identity's Git policy, then the agent
definition, then the persona, then the profile; each level only narrows) and sends the result:

| Capability of the run | `policy` |
|---|---|
| `git: none` | `git: "none"` (and no `repos`: a clone is refused) |
| `git: read` | `git: "read"` |
| `git: push-branch` | `git: "push-branch"`, `branchPrefix: "agent/<agent>/"` |
| `pullRequest: none`, `draft`, `open` | `pullRequest`, the same value |
| The repositories of the run (S7) | `repositories`: at most 20 repository keys; each `repos` entry must be one of them |

Sand cannot widen the policy: the repository list of the deployment, the protected branches and the Git policy of
the identity still apply. A sandbox keeps its policy for its life (also when its session is archived); `GET` of the
session shows it as `policy`. Agent Plane also leaves out the MCP servers that the persona does not need.

S7 (built; platform ADR 0015, decision 4): with `repositories`, the Git proxy refuses every other repository of the
sandbox, after the repository list of the deployment, for read and for write (`proxyDecision`,
`src/control/git-access.ts:400-407`). An agent owner never gets an approval request, with or without the list
(`agent_owner`, `not_in_run_policy`; `test/git-access.test.ts`). For an agent owner (`agent:<identity>`) the field
is optional, as before; a session that the host makes for a person (R-7, section 15) must carry `git` and
`repositories`, else `400 policy_required` (`needsRunPolicy`, `src/control/sessions/api.ts:106`). The host can narrow the policy of a running session with
`PATCH /v1/sessions/<id>` and `policy`; a wider policy (a new repository, `read` to `push-branch`) is
`403 policy_widening`.

### One identity for the agent and for the caller of Agent Plane

An agent identity can be the same managed identity as a service that calls Agent Plane (decided
2026-12-09: for testing, the agent identity `footing` is the managed identity of the Footing service, `<footing-id>`
in these examples). The steps: [agent-identity.md](agent-identity.md#a-managed-identity-as-an-agent-identity).
Sand does not need two principals:

- Sand sees the identity only as an agent identity of `SAND_IDENTITIES`. Footing calls Agent Plane, not Sand, so it
  has no `SAND_SERVICES` entry. (An app ID can be an agent identity or a service of Sand, not both: the start stops.)
- The relay sends `x-sand-principal: agent:<identity>`, and Agent Plane's caller check is on Sand's own managed
  identity. Neither compares the agent identity with a service caller.
- The Git policy of the identity is the same for each persona that uses it. Thus the `reader` persona is read-only
  only because of the run's `policy` (`git: "read"`, `pullRequest: "none"`): the Git proxy checks it before the
  identity's Git policy and before the installation token, and the relay refuses the pull-request and
  content-write tools. Agent Plane must send `policy` for each run of such an identity.
- A sandbox with the identity can get tokens of it for other APIs (the identity token path; never Sand's own API).
  With a shared identity that would include the API of Agent Plane as the Footing service: a `reader` sandbox could
  start runs as Footing. Close it with the token audience rule
  ([agent-identity.md](agent-identity.md#token-audiences)):
  - for each sandbox, the deploy profile `"tokenAudienceDeny": ["api://<AGENTPLANE_CLIENT_ID>", "api://<FOOTING_CLIENT_ID>"]`
    (`SAND_TOKEN_AUDIENCE_DENY`; an example: the app IDs of the API apps of Agent Plane and Footing in your tenant).
    `api://<app ID>` also covers the bare app ID; add any other identifier URI of the app;
  - or, narrower, `tokenAudiences.allow` on the identity `footing` in `SAND_IDENTITIES`: only the audiences its agents
    need.
  A refusal is `403 token_audience` and an audit row `token.refused`. A separate identity for production is still
  the clean split; Agent Plane can also refuse a token of an agent identity as a service caller.

## 15. A host that acts for a person (R-7)

Platform [ADR 0015](https://github.com/nquandt/platform/blob/main/docs/adr/0015-one-identity-model.md), gap 2. A
Footing Draft is the engineer's work: Footing asks Agent Plane, and Agent Plane asks Sand for a session that **the
person owns**, with the person's logins. Agent Plane is a carrier: the person grants Footing (the origin), not Agent
Plane.

### The setting

The host entry of `SAND_SERVICES` also has the mode `app`:

```json
{ "appId": "<Agent Plane app>", "name": "agentplane", "modes": ["agent-host", "app"],
  "agentHost": { "identities": ["*"] } }
```

In a deploy profile: `"mode": ["agent-host", "app"]` (`scripts/deployment-config.ts`). Only `app` can be next to
`agent-host`; `delegated` stops the start (`parseServices`, `src/control/identity.ts:247`). An entry with only
`["agent-host"]` works as before and refuses `x-sand-on-behalf-of`. The token is the same app-only token with the role
`Sand.AgentHost`; no `Sand.Service` role is needed.

### Dispatch on the owner

| Headers of the host | Path | Owner | What must hold |
|---|---|---|---|
| `x-sand-owner: agent:<identity>`, no `x-sand-on-behalf-of` | the agent path (sections 3 to 14), unchanged | `agent:<identity>` | the identity is in the host's list; no grant, no person |
| `x-sand-on-behalf-of: <object ID>` | the person path | the person | the host has the mode `app`; the grant of the origin holds; the person is admitted and signed in once |

`hostCaller` and `carrierCaller` (`src/control/service.ts:2675`, `:2719`). With `x-sand-on-behalf-of`,
`x-sand-owner` must be missing or `user:<the same object ID>` (else 403).

### `x-via` and the grant

- `x-via: service:<app ID>[,service:<app ID>...]`: the services before the host, first to last (ADR 0015, decision 2).
  At most 8, each `service:<GUID>`; another value is `400 invalid` (`parseVia`, `src/contract/service.ts:150`;
  `hostChain`, `src/control/service.ts:5569`).
- Sand takes `x-via` only from an agent host (both paths). From a person, a sandbox, a delegated token or a service
  with `Sand.Service` it is dropped: such a service is itself the origin, and its own grant holds.
- The chain is `x-via` and then the host (`service:<host app ID>`, not twice). Its first service is the **origin**.
  On the person path, the grant of the person to the origin must hold (`grantProblem`,
  `src/control/service.ts:2610`): the origin is in `SAND_SERVICES` with the mode `app` (else `403 forbidden`), and the
  person granted it, did not revoke it, and it did not end (else `403 grant_required`). Without `x-via` the host is
  the origin and needs the person's grant itself; `GET /v1/services` then lists the host, and the person grants it as
  any service. The grant of the host never stands in for the grant of the origin.
- On the agent path `x-via` is only recorded.
- Records: the session keeps the chain (`sessions.via_chain`, in the API `viaChain`, for example
  `["service:<footing>", "service:<agentplane>"]`); `via` stays the host's app ID (a host sees what it made). The audit
  `via` of each call with a chain is the chain, comma-separated. A refusal (`service.refused`) has `via` the host, and
  `code` and the chain in the detail.
- A host on the person path sees only the sessions of the same origin: a session that it made through Footing is
  `404` for a call through another origin.

### The person path

- The session, its sandbox and its usage are the person's: `ownerUserId` and the sandbox `userId` are the object ID,
  the sandbox has no agent identity, and `via` is the host. The rules of a service sandbox apply (rule 7 of
  docs/service-callers.md: allowed images, no `identity`, `spec.env` or `spec.egress`); the session rules of section
  12 apply too (chat only, the cloud backend, labels `agentplane.*`).
- `x-sand-actor` is optional and recorded (the prompt author, the participants, the audit `actor`); without it the
  actor is the person. `x-sand-actor-name` as in section 11.
- **S7:** a session with a sandbox needs `policy.git` and `policy.repositories`, else `400 policy_required`. No window.
- **The repository list of the deployment** (ADR 0015, decision 4). No person is there to approve, thus a repository
  outside the list is refused, never a `needs_approval` request: a `repos` clone at the create gets
  `403 not_allowed` before the sandbox is made (`repoListProblem`, `src/control/service.ts:4110`, called at
  `src/control/sessions/api.ts:928`), and a Git request of the sandbox gets the `remote: sand:` lines
  `sand: github.com/<owner>/<name> is not on the repository list of this deployment, and this run has no person to
  approve it: this sandbox cannot use it.` and `sand: Do not try another way to get this repository. Tell the user,
  and do other work.` (`proxyDecision`, `src/control/git-access.ts:411`), with the audit `git.refused`,
  `reason: "not_in_deployment_list"` and the `sessionId`. The same holds for every session with
  `policy.repositories`; a person's own session with no run policy keeps the approval flow.
- **The person pays** (ADR 0015, decision 7). Before it makes the session, Sand checks the person's own logins
  (`ownerLoginProblem`, `src/control/service.ts:4028`): a valid model login when the control plane has a model gateway,
  and with `git` other than `none` a Git login for the host of each repository of `policy.repositories`. Missing:
  `409 login_required` (`src/control/sessions/api.ts:974`). The login of the agent is never used for a person.
- **Revoke.** `DELETE /v1/services/<origin>/grant` by the person ends the sessions on that grant: those that the
  origin made, and those that the host made for the person with the origin first in `x-via`. Their open streams and
  bridge streams end, a bridge that connects again is refused, the relay of the host refuses the sandbox, and the next
  call of the host for those sessions gets `403 grant_required` (`closeService`, `src/control/sessions/api.ts:1647`;
  `sessionIdsOfOrigin`, `src/control/sessions/store.ts:999`). The sessions of another origin go on.

### Errors

| Status, code | When |
|---|---|
| `403 forbidden` | the host has no mode `app`; no object ID in `x-sand-on-behalf-of`; `x-sand-owner` names another owner; the origin is not a service with the mode `app`; the person is not admitted or never signed in |
| `403 not_allowed` | a `repos` entry outside the repository list of the deployment (no approval request) |
| `403 grant_required` | the person has no grant of the origin that holds (never granted, revoked or ended) |
| `409 login_required` | the person has no valid model login, or no Git login for a host of the policy's repositories |
| `400 policy_required` | a session with a sandbox without `policy.git` and `policy.repositories` |
| `400 invalid` | a malformed `x-via`, `x-sand-actor` or `x-sand-actor-name` |

### What Agent Plane sends (its R-7 slice, ADR 0015 gaps 3 and 4)

```http
POST /v1/sessions
authorization: Bearer <app-only token of Agent Plane, role Sand.AgentHost>
x-sand-on-behalf-of: <object ID of the person>
x-via: service:<app ID of the caller of Agent Plane, for example Footing>
x-sand-actor: user:<object ID of requestedBy>
x-sand-actor-name: <display name>

{ "harness": "omp", "backend": "cloud", "sandbox": { "new": {} }, "title": "...", "labels": { "agentplane.run": "..." },
  "clientRequestId": "...", "mcp": { ... }, "instructions": "...",
  "policy": { "git": "read", "repositories": ["<owner>/<name>"] } }
```

No `x-sand-owner` on these calls. The same `x-sand-on-behalf-of` and `x-via` on every later call of the run
(prompts, items, wait, interrupt, archive, `DELETE /v1/sandboxes/<id>`): the origin of a call must be the origin of the
session. A run that Agent Plane starts itself (its own form) leaves out `x-via`; the person then grants Agent Plane.

Tests: `test/agent-host.test.ts`, "R-7: an agent host that acts for a person"; the Git proxy with a real `git`:
`test/session-git-policy.test.ts`, "a run policy outside the deployment list".

### Next steps

- **Known gap: origin scoping of lists.** A host reaches a single session only through the origin that made it
  (`x-via`). The lists are scoped by the host alone, not by the origin: `GET /v1/sessions`, the sandboxes
  (`/v1/sandboxes`), the event feed (`GET /v1/events`) and the usage of a person show the records that the host
  made for that person through any origin.
