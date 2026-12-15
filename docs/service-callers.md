# Service callers

Status: preview, off by default. Requirement `ID-2`: a service calls with its app identity on behalf of a user, and the records keep both identities.

A service is another system with its own Entra app registration (for example a planner or a CI bot). It calls the public `/v1` API of sand for a named person. Sand does not know what the service does; the contract has no words of a client (no project, no work item).

## Rules

1. A service is never more than the person. Every check of the person also applies (admission, ownership, model list, agent identities). A person who is removed or disabled stops the service for them at once.
2. A service is not a privilege-escalation path. It cannot reach the administration paths, even with the token of an administrator.
3. Explicit, validated operations. A service can use only a fixed list of paths (below). Every other path answers 403. This fails closed: a new path is closed to services until someone adds it to the list.
4. No token in a sandbox. A service gets no sandbox token, no provider login, no terminal, no exec and no file access. It cannot use the gateway, the Git proxy, the identity endpoint, the forward path, the bridge paths or the relay path (`/relay`, a path of the sandbox; see "Relay").
5. A service sees only what it made. It sees and changes only the sessions and sandboxes that it created (the records carry its app ID). The person sees all of them in their own clients.
6. The binding holds after the create. A session of a service starts its bridge in, wakes, and connects its bridge (`/bridge/v1`) to only a sandbox whose `via` is the same service, and only while the service may still act for the person (allowed, the person admitted, for an app-only service a grant that holds). A deleted sandbox, or a sandbox that the person moved, leaves the sessions of the service: they are archived, have no sandbox, and their bridge streams end. Thus a later sandbox with the same ID is not theirs, and the chat of the sandbox is a new session of the person. A refusal names no sandbox, session or name of the person.
7. V5.0: a service makes a sandbox only from an allowed image (`SAND_SERVICE_IMAGES`; default: only the default image), with no agent identity, no `spec.env` and no `spec.egress` (each is 400). Thus a service cannot bind the person's agent identity and get its tokens, or run its own code with the sandbox token.

## The two modes

| Mode | Token | When | What sand checks |
|---|---|---|---|
| `delegated` (default) | A delegated user token for sand (`scp` has `sand.use`), from the OAuth on-behalf-of flow. `azp` (v2) or `appid` (v1) is the app ID of the service. | A person is present (a page of the service, or a refresh token the service holds). | The usual user checks, plus: the client app is in the allow list with mode `delegated`. |
| `app` | An app-only token for sand (no `scp`) with the app role `Sand.Service`, and the header `x-sand-on-behalf-of: <object ID of the person>`. | Background work with no person present. | The token is app-only (`idtyp` is `app`; or, without `idtyp`, `oid` equals `sub` and there is no `preferred_username` or `upn`); the app is in the allow list with mode `app`; the token has the role; the person made a grant for this app in sand, did not revoke it, and it has not expired; the person is admitted and signed in to sand at least once. |

Why `delegated` is the default: Entra already proves that the person consented, the token carries the person's own scope, and sand's existing user checks apply unchanged. It needs no new trust in the service. Its limit: background work needs the service to keep a refresh token of the person.

Why `app` needs a grant: an app-only token says nothing about the person. Without a grant, a service with the role could act for any user of the tenant. The grant is the person's consent, made in sand (not in the service), owner-scoped and revocable. The tenant administrator still controls who holds the app role (an app role assignment on sand's API registration).

A token of an app that is not in the allow list:
- a delegated token: 403 unless the app is in `SAND_PERSON_CLIENTS`; without services and without that setting, a plain user token, as before this change (sand cannot tell a new first-party client from a service);
- an app-only token gets 403.

Each refused call of a known service (403) is in the audit as `service.refused`, with the path, the reason and `via`. The actor is the person only when sand verified the person (a delegated token, or an app-only call that passed the checks); else `app:<appId>`, with the person that the header claimed in the detail (`onBehalfOf`).

## Settings

`SAND_SERVICES`: a JSON array, empty or missing by default (no service). Each entry:

```json
[{ "appId": "<client ID of the service>", "name": "planner", "modes": ["delegated", "app"] }]
```

`name` is a label (`[a-z][a-z0-9-]{0,39}`). A malformed value stops the start of the service. The start also stops when an entry has the app ID of an app that sand trusts in a different role: sand's own API (`SAND_ENTRA_CLIENT_ID`), the CLI (`SAND_CLI_CLIENT_ID`), the web app (`SAND_WEB_CLIENT_ID`), an app in `SAND_PERSON_CLIENTS`, or a blueprint or agent identity of `SAND_IDENTITIES`. A service needs its own app registration.

`SAND_PERSON_CLIENTS` (required when `SAND_SERVICES` is not empty): a JSON array of app IDs that may ask for a token of a person. A delegated token from another app that is not an allowed service gets 403. `SAND_CLI_CLIENT_ID` and `SAND_WEB_CLIENT_ID` are always included. An empty configured list is valid when either ID contributes an entry; startup fails if the resulting list is empty or an ID is malformed. Without services and without it, every app is accepted as before. Set it before work rollout; without it, any app with a delegated token acts as the person.

`SAND_WEB_ORIGINS` (optional) is a JSON array of HTTPS browser origins (scheme and host, no path, query, or fragment). Empty or missing means no cross-origin browser API access. Sand adds CORS headers to `/v1` responses and answers allowed preflights. The bearer-token API does not enable cookie credentials. See [control-plane.md](control-plane.md) for the `webOrigins` deployment field.

For `scripts/deploy-control.ts` profiles, use `services: [{ "appId": "<client ID>", "mode": "app" | "delegated", "name": "<optional label>" }]`; the script emits the runtime `modes: [mode]` shape above. `personClients` lists additional person-token clients and the deploy adds Sand's CLI and web client IDs. `webOrigins` supplies `SAND_WEB_ORIGINS`. When a service also has a web app, the service API app ID goes in `services`, and the distinct browser app ID goes in `personClients`.

An entry may also have `relay` (see "Relay"):

```json
[{ "appId": "<client ID>", "name": "planner", "modes": ["app"], "relay": { "url": "https://planner.example.com/sand-relay", "audience": "api://<service API app ID>", "mcp": true } }]
```

`relay.url` must be `https://`, with no user, password, query or fragment (a slash at the end is removed). `relay.audience` is not empty and is not sand's own API. Two services with a relay cannot have the same `name`. In a `scripts/deploy-control.ts` profile, a `services` entry takes the same `relay` object.

#### A dev profile for a dev instance of a service

Use a separate Sand deploy profile for the development of a service. Do not point the relay of the production Sand at a dev instance. The dev profile has:

- Its own `appName` and `prefix`, thus its own control plane, store and Key Vault.
- In `services`, the app ID of the dev instance (a different app registration from production) and a `relay.url` of the dev instance.
- In `webOrigins`, the HTTPS origin of the dev web app, if there is one.

```json
{
  "appName": "sand-dev",
  "prefix": "sanddev",
  "services": [{ "appId": "<client ID of the dev service>", "mode": "app", "name": "planner",
    "relay": { "url": "https://planner-dev.example.com/sand-relay", "audience": "api://<dev service API app ID>", "mcp": true } }],
  "personClients": ["<client ID of the dev web app>"],
  "webOrigins": ["https://planner-dev.example.com"]
}
```

Add the other keys of a profile (subscription, resource group, registry, `allowedUsers`) as for production. Keep the file outside the repository: `bun scripts/deploy-control.ts --config <path>`. The sandboxes of the dev control plane then call only the dev instance.

`SAND_SERVICE_IMAGES` (optional): a JSON array of the images that a service may choose for a new sandbox. Not set: only the default image (`SAND_AZURE_IMAGE`).

`SAND_ENTRA_IDENTIFIER_URIS` (optional): a JSON array of more identifier URIs of sand's API app registration (besides `api://<SAND_ENTRA_CLIENT_ID>`). The identity endpoint gives no token for them.

`SAND_SERVICE_GRANT_DAYS` (optional, default 90, 1 to 3650): how long a grant holds. The end is `createdAt` plus this time, thus a change of the setting applies to the grants that exist.

The identity endpoint (`/identity/token`) of a sandbox gives no token for sand's own API (`api://<SAND_ENTRA_CLIENT_ID>`, the bare client ID, or an entry of `SAND_ENTRA_IDENTIFIER_URIS`; with or without `/.default`), and none whose `aud` is one of them: an agent cannot call sand as a person or a service.

For `delegated`, the service's app registration gets the delegated scope configured on Sand's API (commonly `sand.use`) with admin consent, and the service uses the on-behalf-of flow. For `app`, Sand's API registration defines the `Sand.Service` app role (allowed member type: Applications), and an administrator assigns it to the service principal. A browser app of the service separately needs the configured delegated Sand scope and must be listed in `SAND_PERSON_CLIENTS`.

## The paths a service can use

| Path | Note |
|---|---|
| `GET /v1/me` | Gives `service: {appId, name, mode}` next to the user. `admin` is always false. |
| `GET /v1/models` | The models of the person. |
| `GET /v1/repositories` | Lists the repositories of the person's Git login, including private repositories the login can access; returns host, login status, and safe repository metadata, never a credential. The person must have granted an app-only service; delegated calls use the delegated person's access. |
| `GET /v1/repositories/check?repo=<key-or-url>` | Checks one repository through the person's Git login; returns its canonical key, host/login status, reachability, default branch and `cloneUrl` (the Git host address that the sandbox clones, or null with no host; never a credential). Azure DevOps keys and URLs are checked for configured organizations. A service gives the same repository spec in `POST /v1/sessions` (`repos: [{ repo, ref?, depth?, filter?, into? }]`, at most 20; docs/control-plane.md). The person must have granted an app-only service; delegated calls use the delegated person's access. |
| `GET /v1/sandboxes`, `GET /v1/sandboxes/<id>` | Only the sandboxes of this service. |
| `POST /v1/sandboxes`, `POST /v1/sandboxes/<id>/start`, `.../stop`, `DELETE /v1/sandboxes/<id>` | A new sandbox only (not an existing ID); start, stop and delete only of its own. |
| `GET /v1/usage` | Only the usage rows of its own sandboxes (their `via`), with the filters `session`, `label` and `groupBy` of docs/control-plane.md. |
| `/v1/sessions...` | List, create, read, patch, stream, items, prompts (post, cancel, retry, wait), interrupt, requests (answer an agent request for the person), configure, read marks, bridge. Only the sessions of this service (`via`). Wait is owner- and via-scoped, with a 25-second maximum per call. Not `import`. A stream ends at the end of the token, at a revoke of the grant, and when the person is disabled. Create takes `limits: { timeoutSeconds?, maxTurns? }`: the control plane ends the session at the deadline or the turn limit (below the table). |
| `GET /v1/events?after=<cursor>&label=<key>=<value>&wait=<seconds>` | App-only service token with the `Sand.Service` role; no `x-sand-on-behalf-of` header. The feed covers only sessions whose `via` is this service, across people and grants. Events contain status, ids, labels, timestamps and safe error codes, never prompt/transcript text or tokens. Response `{events, cursor, more}`; an empty long poll returns the same cursor. Cursors increase durably; at most 500 events per response, `more` indicates another page. Long poll defaults to and caps at 25 seconds. Seven-day retention; an older cursor gets `410 cursor_expired` with the newest cursor for resync. |

A service run with a time or step budget gives it at create: `POST /v1/sessions` with `limits: { "timeoutSeconds": 900, "maxTurns": 40 }`. `timeoutSeconds` counts from the create on the clock of the control plane; `maxTurns` counts the model requests of the agent. Each is a whole number up to the deployment maximum (`SAND_SESSION_MAX_TIMEOUT_SECONDS`, default 86400; `SAND_SESSION_MAX_TURNS`, default 1000), else 400 `invalid`. At a limit the control plane interrupts the running prompt (wait status `interrupted`, error `deadline` or `turn_limit`), archives the session with `ended: { reason, at }`, and writes the `/v1/events` event `session.ended` with `errorCode` `deadline` or `turn_limit`. The service needs no timer of its own. Details: [control-plane.md](control-plane.md#session-deadline-and-turn-limit).

The agent's questions and approvals (docs/elicitation.md, sections 3.2 and 3.4): a session that a service makes has the question route `parent` (`questions.route` in the session). The service sees each request with `GET /v1/events?include=requests` (rows `request.opened`, `request.answered`, `request.canceled`, `request.escalated` with `requestId` and `requestKind`, never the text; read the form with `GET /v1/sessions/<id>/requests`), answers it with `POST /v1/sessions/<id>/requests/<rid>`, or gives it to the person with `POST /v1/sessions/<id>/requests/<rid>/escalate` and `{clientRequestId, note?}`. Create or `PATCH` with `questions: { route?, escalateAfterSeconds? }` sets a timer that escalates an open request (none by default for a service), or the route `off` (the agent has no `ask` tool). Once the person sets the route `human`, the service may only read the requests: an answer, an approval, an escalation, a change of the approval mode or of the route gets `403 not_parent_route`. Without `include=requests` a feed page is as before.

The pull requests of a run ([git.md](git.md#the-pull-requests-of-a-session)): the session has `pullRequests` (`GET /v1/sessions/<id>` and the list; `[]` when none and on an older control plane). Each entry: `host`, `repository` (a key of `@sand/repo-key`), `number`, `url`, `head`, `base`, `draft` (each of the three can be null), `sandboxId`, `createdAt`, `updatedAt`. Sand writes an entry only from the answer of the Git host to a create tool call through the relay, never from the text of the agent. With `GET /v1/events?include=pull_requests` the feed also has the row `pull_request.opened` with `pullRequest: {host, repository, number, url, head, base, draft, sandboxId}`, once for each session, repository and number. Without `include=pull_requests` a feed page is as before. An older control plane ignores the value.

A parked session (E8a, docs/elicitation.md, section 3.5): the owner can park a session whose prompt waits only for questions (`POST /v1/sessions/<id>/park`; a service cannot). With `include=requests` the feed then has `session.parked` (`status: "paused"`, `promptId`), not `session.stopped`: the prompt stays running and its requests stay open. Answer as usual: the answer starts the sandbox, and the prompt continues; the next rows are the usual `request.answered`, then the end of the prompt.

**The run policy (S7, platform ADR 0015, decision 4).** An app-only service (`x-sand-on-behalf-of`) that makes a session with a sandbox (`sandbox: { new: {} }`, or `sandboxId` of a sandbox that it made) must give `policy` with `git` and `repositories`: the repositories that the run may clone, fetch and push, for example `"policy": { "git": "read", "repositories": ["<owner>/<name>"] }`. With `sandboxId`, the policy that the sandbox has counts. The Git proxy refuses each other repository, for read and for write, with no approval request: the person is not there to approve (audit `git.refused`, `reason: "not_in_run_policy"`, with the session). For the same reason a repository of `repositories` that the repository list of the deployment does not have is refused, not sent to the approvals: `403 not_allowed` for a `repos` clone at the create, and `git.refused` with `reason: "not_in_deployment_list"` in the Git proxy. A `PATCH /v1/sessions/<id>` with `policy` can only narrow it (`403 policy_widening`). A session with no sandbox needs no policy (it has no Git). A delegated token (mode `delegated`) and the person's own clients are unchanged: the field is optional, and the approvals stay. Fields, limits and messages: [git.md](git.md#the-policy-of-a-session).

**The window.** Since 0.32.0 a session of an app-only service without `policy.git` or `policy.repositories` is still made (201), with the answer header `x-sand-deprecation: policy-required-next-minor` and the audit record `session.policy_missing` (`caller: service:<appId>`, `owner: user:<object ID>`, `sessionId`, `sandboxId`; `via` the app ID). Its sandbox has no repository list. **The window goes on in 0.33.0, 0.34.0, 0.35.0 and 0.36.0 (Orchestra sends the policy from its version 5.5.0; an older Orchestra does not); the release that ends it answers such a create with `400 policy_required`** (`APP_RUN_POLICY_REQUIRED`, `src/control/sessions/api.ts:234`). Send the policy now. An agent host that acts for a person has no window (400 now). Sand 0.31.0 and before answer a create with `policy.repositories` with `400 invalid` (`policy: Unrecognized key: "repositories"`): send the field only to 0.32.0 or later (`GET /v1/version`).

Closed to services: `/v1/admin/*`, `/v1/logins/*`, `/v1/services/*` (a service cannot grant itself), `/v1/identities`, `/v1/search`, `/v1/stream`, `/v1/release/*`, sandbox `token`, `exec`, `file`, `state`, `placement`, `terminal`, `PUT /v1/sandboxes/<id>`, and every path outside `/v1`. Service repository access is limited to the person's own list and checks above. `/v1/events` is the sole service-wide read exception and still requires an app-only token with `Sand.Service`.

## Agent host

Status: built (released in 0.18.0; the person path R-7 in 0.33.0). Design: [agent-host.md](agent-host.md).

An agent host (Agent Plane) is a service that owns sandboxes and chat sessions for agent identities. The owner of these records is `agent:<identity>`, not a person. The rules above for a person do not apply to the host. These rules apply:

- The `SAND_SERVICES` entry has `"modes": ["agent-host"]` and `"agentHost": { "identities": ["<identity>", ...] }`. `["*"]` means all identities of `SAND_IDENTITIES`. The only other mode it can have is `app` (`"modes": ["agent-host", "app"]`): then the host also acts for people (R-7, below). It can have its own `relay` (not `platform`): only its own sandboxes reach it, and with `"mcp": true` a session gets it only when the create call names it in `mcp.servers` (`{ "gateway": "<host name>" }`; [agent-host.md](agent-host.md), section 14). Each identity has one host only. The start stops when a host names an identity that is not in `SAND_IDENTITIES`.
- The token is app-only, with the app role `Sand.AgentHost` (not `Sand.Service`). An administrator assigns the role to the service principal of the host.
- Each call of the agent path has `x-sand-owner: agent:<identity>`. The identity must be in the host's list, else 403. A person owner, a missing owner, and `x-sand-on-behalf-of` from a host without the mode `app` get 403. Each refusal is in the audit (`service.refused`, with `owner` in the detail).
- Each call that changes something (not GET) has `x-sand-actor: user:<object ID>` or `agent:<agent id>`, else 400. `x-sand-actor-name` (optional, at most 200 characters) is the display name. Sand records the actor in `prompts.author`, on the events and in the audit (`actor`), and adds a participant row with the role `actor`. The source of a prompt is `host:<appId>`. An actor row gives no read access.
- No grant and no admission: the host's list is the permission. A person cannot see or use the records of an agent owner, also an administrator.
- A session: only `chat`, only on the cloud backend (`backend: "cloud"` or the backend name), with `sandbox: { new: {} }` or an existing sandbox of the host. Labels only with the prefix `agentplane.` (else 400). With `sandbox: { new: {} }`, the optional `mcp` (the MCP servers of the persona, the shape of `POST /v1/sandboxes`) and `instructions` (at most 32 KiB) are the sandbox layer of the new sandbox (0.19.1 and later; [agent-host.md](agent-host.md), section 11). The optional `policy` (`git`, `branchPrefix`, `pullRequest`, `repositories`) narrows Git and pull requests for the new sandbox ([git.md](git.md#the-policy-of-a-session)). For an agent owner `repositories` is optional; a host that makes a session for a person (R-7) must give `git` and `repositories`, else `400 policy_required` (no window). The optional `switchboardProfile` fixes the Switchboard profile of the session; the relay sends it as `x-sand-profile` ([The Switchboard profile of a session](#the-switchboard-profile-of-a-session)).
- A sandbox: the identity is always the owner's identity. Another `identity`, `spec.env` and `spec.egress` get 400.
- The host can read `GET /v1/sessions/<id>/items?after=<seq>` and the event feed `GET /v1/events`.
- The identity token, the forward path, the gateway tokens and the sandbox token of an agent sandbox check the host's list on each call. Remove an identity from the list, and these calls get 403 at once.
- The relay sends `x-sand-principal: agent:<identity>`. It sends `x-sand-user` only while a prompt of a person (`user:<object ID>`) runs.
- Model logins: an administrator signs in a provider login for the agent: `sand admin agent-login <identity> <provider>` (paths `/v1/admin/agent-logins/<identity>[/<provider>[/start|/poll]]`). Use a service account, not a person. A Git provider login is refused; the Git proxy uses the Git policy of the identity.
- A person who binds a hosted identity to a sandbox gets 403 `identity_hosted`.

### An agent host that acts for a person (R-7)

Built, released in 0.33.0. Design and contract: [agent-host.md](agent-host.md), section 15 (platform ADR 0015, gap 2).

- A host with `"modes": ["agent-host", "app"]` that sends `x-sand-on-behalf-of: <object ID>` (and no `x-sand-owner`) acts for that person: the person owns the session, the sandbox and the usage, and pays with their own logins. `hostCaller` dispatches on the owner headers, `carrierCaller` checks the person path (`src/control/service.ts:2675`, `:2719`). A host without the mode `app` gets 403, as before.
- `x-via: service:<app ID>[,...]` (ADR 0015, decision 2) is read only from an agent host; Sand drops it from every other caller (a person, a sandbox, a delegated token, a service with `Sand.Service`). Its first service is the origin. **The grant that must hold is the person's grant to the origin**, not to the host (`grantProblem`, `src/control/service.ts:2610`); without `x-via` the host is the origin and needs the grant itself, and `GET /v1/services` lists a host with the mode `app` so that the person can grant it.
- The chain (`x-via`, then the host) is in the session (`viaChain`, column `sessions.via_chain`) and is the audit `via` of each call. `via` of the session and the sandbox stays the host's app ID.
- Errors: `403 forbidden` (the host has no mode `app`; the origin is not a service with the mode `app`; the person is not admitted), `403 grant_required` (no grant of the origin that holds), `409 login_required` (no model login of the person; no Git login for a host of `policy.repositories`; `ownerLoginProblem`, `src/control/service.ts:4028`), `400 policy_required` (S7), `400 invalid` (a malformed `x-via`).
- A revoke of the origin's grant ends the sessions that the host made for the person through that origin (streams, bridges, relay, and later calls get `403 grant_required`); see "The grant".

## Relay

A sandbox that a service made can call that service through sand: `GET`, `POST` or `DELETE` `<control plane>/relay/<name>/<path>`. Sand sends the call to `<relay.url>/<path>` (with the query). The sandbox and its egress policy hold no credential of the service: sand adds a token of its own identity (the managed identity in Azure, `DefaultAzureCredential`) for `<relay.audience>/.default`.

This is a path of the sandbox, not of the service. The egress policy of a sandbox with the credentials outside adds the sandbox token on `/relay/*`, as on `/gateway/*`; a service token gets 403 there. The service checks the token of sand (its issuer, audience and app ID) and the facts below; sand does not tell the service the sandbox token.

Sand sends the call only when all of these hold; else `403` with the same message, which names no service:

1. The caller is a sandbox (the sandbox token), and the person is admitted.
2. The sandbox has the credentials outside (the cloud or the local egress proxy), as on the forward path.
3. The sandbox has `via`, that service is in `SAND_SERVICES` with `relay`, and `<name>` is the `name` of that service.
4. The service may still act for the person (allowed, the person admitted, for an app-only service a grant that holds; as for the bridge). Sand does not record how a service made a sandbox, so for a service with both modes the delegated mode is enough, and a revoked grant does not close the relay. Give a service only the `app` mode to make a revoke close it.
5. The chat session on the sandbox is a session of that service.

The call:

| Part | Value |
|---|---|
| Methods | `GET`, `POST`, `DELETE` (else 405). |
| Body | At most 1 MiB (else 413). |
| Request headers | Only `content-type`, `accept`, `mcp-protocol-version` and `mcp-session-id` of the sandbox. No cookie, no `authorization`. |
| Added headers | `authorization: Bearer <token of sand>`, `x-sand-principal` (the owner of the sandbox: `user:<object ID>`, or `agent:<identity>` for a sandbox with an agent identity; see `docs/mcp.md`), `x-sand-user` (object ID of the person), `x-sand-sandbox`, `x-sand-session`, `x-sand-labels` (the labels of the session as JSON, non-ASCII as `\uXXXX`), `x-sand-request-id`, `x-sand-policy` (the policy of the sandbox, when it has one; [git.md](git.md#the-policy-of-a-session)), `x-sand-profile` (the Switchboard profile of the session, when it has one; below). |
| Answer | Status, headers and body of the service, streamed; no `set-cookie`. Redirects are not followed. |
| Time | 60 seconds, then 504. An error of the service connection or of the token is 502 with no address. |
| Audit | `relay.call` with `sandboxId`, `service` (the name), `method`, `path` and `status`. No body, query or header. |

Sand keeps the token in memory until five minutes before its end. With no relay in `SAND_SERVICES`, sand asks for no relay token. A sandbox gets the `/relay/*` rule at its next token request (`sand agent <name>`, a session start); until then the relay path gets no sandbox token (401).

With `"mcp": true`, Sand adds the service as an HTTP MCP server to the harness settings when it prepares a sandbox of that service: `mcpServers.<name> = { "type": "http", "url": "<control>/relay/<name>/mcp" }` in `~/.omp/agent/mcp.json` and `~/.claude.json`. The entry has a URL only, no token or header. Sand keeps the other content of the files. Sand does not change a file that is not a JSON object.

### Platform relay

A relay with `"platform": true` is a platform relay: a service of the platform for every sandbox, for example a company
MCP gateway. Its entry can have no mode (`"modes": []`) when the service does not call the `/v1` API; an entry with no
mode and no platform relay is refused at the start.

```json
[{ "appId": "<client ID>", "name": "switchboard", "modes": [], "relay": { "url": "https://switchboard.example.com", "audience": "api://<switchboard API app ID>", "mcp": true, "platform": true } }]
```

The differences from the relay above:

- Every sandbox with the credentials outside can call `/relay/<name>/*`, whatever its `via`, and with or without a
  chat session. Rules 1 and 2 hold; rules 3, 4 and 5 do not apply.
- No grant of the person: the configuration of the control plane decides. The service decides what the person may do.
- `x-sand-session` is left out when the sandbox has no chat session; `x-sand-labels` is then `{}`.
- With `"mcp": true`, Sand adds `mcpServers.<name>` to the harness settings of every such sandbox, next to the entry
  of the sandbox's own service. A CLI before this change writes only the entry of the sandbox's own service.

The headers, limits, time, token and audit are the same as above.

### The Switchboard profile of a session

`POST /v1/sessions` takes an optional `switchboardProfile`: the name of a Switchboard profile (`^[a-z][a-z0-9-]{0,31}$`,
exactly the pattern of Switchboard for the path `/mcp/<profile>`, so that Sand never stores a profile that Switchboard
refuses; another value is `400 invalid`). The session stores it and shows
it as `switchboardProfile` (null: none). It is fixed for the life of the session: a `PATCH /v1/sessions/<id>` with
`switchboardProfile` is `400 invalid`.

Each relayed call of the sandbox of the session (a service relay, a platform relay, and an MCP gateway that gets the
identity headers) carries `x-sand-profile: <profile>`. A session with no profile sends no such header. The sandbox
cannot set it: `x-sand-profile` is not one of the request headers that the relay passes on, and a gateway cannot use
it as its key header. Switchboard takes the profile from this header, thus the sandbox cannot widen its grants by the
path that it calls. Agent Plane sets it from the `switchboardProfile` of the persona.

## The grant (mode `app`)

| Path | Who |
|---|---|
| `GET /v1/services` | The person: the allowed services, their modes, and the person's grant for each (`createdAt`, `expiresAt`, `revokedAt`). `unlisted`: each app with a grant that is no longer in `SAND_SERVICES`, thus the person can revoke it. |
| `PUT /v1/services/<appId>/grant` | The person: let this service act for me with an app-only token. Only for a service with mode `app`. A new grant renews an expired or revoked one. |
| `DELETE /v1/services/<appId>/grant` | The person: revoke, also for an unlisted app. The next call of the service for this person gets 403; its open streams and the bridge streams of its sessions end; a bridge of a session of an app-only service is refused when it connects again. The same for the sessions that an agent host made for the person with this app first in `x-via` (R-7, `closeService`, `src/control/sessions/api.ts:1646`): the next call of the host for them gets `403 grant_required`. |

A person manages grants in sand web under **Settings → Services**, or in the CLI with `sand services grant <name|appId>` and `sand services revoke <name|appId>`. `sand services` lists the configured services and grant status.

A grant is one row per person and app (`service_grants`), with `created_at` and `revoked_at`. It expires `SAND_SERVICE_GRANT_DAYS` after `created_at` (default 90 days). A revoke keeps the row. A revoked grant stays revoked when the app leaves `SAND_SERVICES` and comes back: only a new grant of the person opens it. A grant does not widen anything: the service still has only the paths above, and only what the person can do.

## Records

The app ID of the service is `via` next to the person:

| Record | Field |
|---|---|
| Session | `sessions.via`, in the API as `via` (null for a person). A session of an agent host with `x-via` also has the chain: `sessions.via_chain`, in the API as `viaChain` (principals, the origin first and the host last; R-7). |
| Sandbox | `sandboxes.via`, in the sandbox view as `via`. The chat session of a sandbox takes the `via` of the sandbox. |
| Usage | `usage.via`: the `via` of the sandbox that sent the model request. |
| Audit | `audit.via`: the app ID; for a call of an agent host with `x-via`, the chain, comma-separated (`service:<origin>,service:<host>`). `actor` stays `user:<object ID>` (an agent host: the actor it named). Each change that a service makes through the session paths also gets an audit row `service.session`; each refused call, `service.refused` (with `code` when it is not `forbidden`). |
| Prompt | `prompts.source` is `service:<appId>`; the event `prompt.queued` has `via`. |
| Answer to an agent request | The event `request.resolved` has `via`. |

A move of a sandbox by the person (a `PUT /v1/sandboxes/<id>` with a different backend or place, for example to the person's workstation) clears its `via`: the service loses the sandbox, its sessions on it are archived and lose it, and their bridge streams end. The audit row is `sandbox.unservice` (with the session IDs). A chat session of a service that still names a sandbox that is not of the service (a binding from before this rule) is replaced by a new chat session of the person when the sandbox starts. A start, a stop or a change of the record by the sandbox itself keeps `via`.

The schema change is additive (new nullable columns, a new table), idempotent on SQLite.

## Open questions

1. Delegated tokens of unknown clients: done as `SAND_PERSON_CLIENTS` (required when `SAND_SERVICES` is not empty). Open: the list of client IDs per tenant for the work rollout.
2. Grant expiry: done (default 90 days, `SAND_SERVICE_GRANT_DAYS`). Open: a notice to the person before a grant ends.
3. Reads across the person's records. A service sees only its own sessions and sandboxes. A later need (for example usage per service, A8) adds a filtered read, not the person's full view.
4. The payer of background model use. A sandbox of a service uses the person's model logins through the gateway, as a sandbox of the person does. A service payer (a Foundry deployment) is a separate decision. Direction (2026-12-11): [inference-gateway.md](inference-gateway.md) and [ADR 0001](adr/0001-one-login-inference-gateway.md). A service payer is an endpoint assigned to the service, and a service with `inference: true` may call the gateway for a person (a later change to rule 4).
5. The A7 service event feed is `GET /v1/events` (not the person list stream `/v1/stream`). It requires an app-only token with `Sand.Service`, needs no on-behalf-of header, and filters by the service's `via`; durable status-only rows are retained for seven days, then an old cursor gets 410 and the latest cursor for resync.
6. A name oracle (second review, L-5): the generic conflict of `POST /v1/sandboxes` still tells a service that the person has a sandbox with a given name or ID, though not which one. Deferred.
7. Edits by the person keep `via`; only a move clears it. If the person binds an agent identity to a service-made sandbox or changes its credentials mode, the service keeps driving that sandbox. Decide whether such edits should also clear `via`.
8. Per-service policy beyond V5.0 (more images, an egress profile or an identity of the service itself) is a separate decision.
