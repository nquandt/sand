# Agent identities

This document tells how a sandbox gets an identity for Azure.
The status is "preview": the design can change.

## The aim

- An agent in a sandbox does work in Azure with its own identity, not with the identity of the engineer.
- A sandbox on the computer of an engineer and a sandbox in the cloud use the same identity.
- A sandbox holds no secret of Entra.
- A sandbox has no Azure identity unless the engineer gives one to it (requirement ID-6).

## The terms

| Term | Meaning |
| --- | --- |
| Agent identity | A Microsoft Entra Agent ID. It is a service principal with no credential. Azure roles go to it. |
| Blueprint | The Entra object that holds the credential for a set of agent identities. |
| Sponsor | The person or the group that is responsible for an agent identity. Entra records it. |
| Identity | In `sand`: the name of one agent identity in the settings of the control plane. |

Do not use the words "profile" or "persona" for an identity. A persona is a possible later function.

## The model

- One identity is for one team in one environment. A team with four environments has four identities.
- There is no separate identity for the computer of an engineer and for the cloud.
- Each environment has one blueprint. Thus the credential of one environment cannot get a token of a different environment.
- One control plane serves all the identities. The engineer signs in one time.
- The control plane gets no Azure role in the subscriptions of the environments. It can only get tokens for the agent identities.
- The settings give a policy to each identity: the engineers that can use it, and if a local sandbox can use it.
- A sandbox has one identity or none. The record permits more than one in a later version.

## How identities are managed

Agent identities are owned by Agent Plane; a person cannot bind one to a sandbox with the Sand CLI. The
control plane continues to expose identity APIs for Agent Plane and for existing identity-backed sandbox sessions.
See [Agent host](agent-host.md) for the Agent Plane contract.

## What the sandbox holds

`sand` writes the file `~/.sand/azure.env` in the sandbox. With an identity, it sets three variables:

| Variable | Value |
| --- | --- |
| `SAND_IDENTITY` | The name of the identity. |
| `IDENTITY_ENDPOINT` | `<control-plane address>/identity/token` for direct/cloud access; the local proxy address for a Docker sandbox with the credentials outside. |
| `IDENTITY_HEADER` | The sandbox token. The sandbox has it already for the model gateway and for Git. In a sandbox with the credentials outside: the placeholder `outside`. |

The base image (recipe 2 and later) loads the file in each shell through `/etc/sand-env`:
a login shell, an interactive shell, and each Bash script (`BASH_ENV`).
The command `az` in the image loads it also, thus `sand exec <name> -- az ...` works.
`sand agent` writes the file again each time.

The identity of a sandbox is fixed. To use a different identity, make a new sandbox.

`sand move` writes the file again in the new sandbox. Thus the sandbox uses the same identity after the move
if the identity permits local use.

## How a sandbox gets a token

The control plane is the only holder of the credential of the blueprints.
The credential is the managed identity of the control plane: each blueprint has a federated credential that trusts it.
Thus no part of the system holds a secret.

1. A program in the sandbox (the Azure CLI, an Azure SDK) reads `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`.
2. The program sends `GET <IDENTITY_ENDPOINT>?api-version=2019-08-01&resource=<resource>` with the header `X-IDENTITY-HEADER`.
   This is the format of the managed identity endpoint of Azure App Service. The programs use it with no change.
3. The value of the header is the sandbox token. The control plane finds the sandbox and its engineer.
4. The control plane does the checks (see below).
5. The control plane gets a token of its managed identity for `api://AzureADTokenExchange`.
6. The control plane asks Entra for a token of the blueprint for the agent identity (`fmi_path`).
7. The control plane asks Entra for the access token of the agent identity for the resource.
8. The sandbox gets the access token. Its life is about 60 minutes.

The control plane keeps the tokens of steps 6 and 7 in its memory until 10 minutes before their end.

The checks of step 4:

- The sandbox token is valid. `sand delete` revokes it, and then the sandbox gets no more tokens.
- The record of the sandbox has an identity.
- The settings have that identity, and they permit it to the engineer of the sandbox. The check runs at each request.
- If the identity does not permit local use: the sandbox has a placement on the cloud backend of the control plane.
- If the request has a `client_id`: it is the client ID of the identity of the sandbox.

A child sandbox does not get the identity of its parent.

## The limit of "cloud only"

An identity with `"local": false` gives tokens only to a sandbox on the cloud backend of the control plane.
After `sand move` to the computer of the engineer, the identity stays in the record, but the sandbox gets no token.

This rule stops the usual paths. It is not a hard wall:
an engineer can run commands in the cloud sandbox, and thus can read an access token there and copy it.
The token stops after about 60 minutes, and the audit log shows that the sandbox got it.
Use Azure roles with a small scope for an identity that must not leave the cloud.

A cloud sandbox with the credentials outside (see the next section) holds no access token. Thus this limit is smaller there.

## Credentials outside the sandbox (preview)

A cloud sandbox that the control plane makes on the Azure backend holds no sandbox token and no Azure access token.
The egress proxy of Azure Container Apps adds them to the requests, outside the sandbox.
A Docker sandbox holds its sandbox token as before, unless it has the credentials outside (see "A Docker sandbox with the credentials outside" below).

How it works:

1. The control plane makes the Azure sandbox with the inspection mode `Partial` (`Full` if the egress mode is `deny`).
   Then the platform installs the certificate of the proxy in the sandbox. The base image (recipe 3 and later) gives the certificate to Python, Node and Git.
2. `sand new`, `sand agent` and `sand send` ask for a sandbox token as before (`POST /v1/sandboxes/<id>/token`).
   The control plane keeps the token for itself and puts an egress ticket into the egress policy of the sandbox
   (see "What the egress policy holds" and "The token in the policy" below).
   The answer, and thus each file in the sandbox, has the placeholder `outside`.
3. The policy has these rules for the host of the control plane. Each rule has a path:
   - `/gateway/*`, `/git/*`, `/bridge/*`, `/relay/*` (the service relay, docs/service-callers.md) and `/docker/*`: the rule sets `Authorization: Bearer <egress ticket>`.
   - `GET /identity/token`: the rule sets `X-IDENTITY-HEADER: <egress ticket>`.

   Thus only the gateway, the Git proxy, the chat bridge, the service relay, the Docker routes and the identity endpoint get the ticket.
   A request to a different path of the control plane (for example `/v1/...`) gets no ticket from the proxy, and the control plane
   refuses the ticket there with `401` in any case.
   Since version 0.5.0 the rules have these paths. Before, one rule set both headers on all paths.
   The first token request to a new control plane sets the new rules (`sand agent <name>` or `sand send`).
   The control plane needs an `https://` address for these rules.
4. With an identity, the policy has one rule for each Azure API host: `management.azure.com` and `graph.microsoft.com`.
   The rule sends the request to `<control plane>/azure/forward` with the egress ticket (as a feed rule sends it to `/feeds/forward`).
   The proxy puts the original host and the original path in the headers `X-Ms-Adc-Original-Host` and `X-Ms-Adc-Original-Target`.
5. `GET /identity/token` gives a placeholder in the format of a JWT, with `tid`, `appid`, `oid` and `aud`, and with no signature.
   The Azure CLI reads `tid` from it. MSAL needs only `access_token` and `expires_on`. The placeholder has no permission.
6. The forward path does the checks of a token request (see above). Then it gets the access token of the agent identity,
   sends the request to the Azure host, and gives the answer back with its status, its headers and its body.

The forward path sends a request only to a host of its table. It removes the credentials of the sandbox and the headers of the proxies from the request.
The audit log gets `identity.token` (with `via: forward`) for each new access token, and `azure.write` for each request that is not a read (the method, the host and the path, with no query).

### What the egress policy holds

Since version 0.32.0 the policy holds an egress ticket, not the sandbox token. A reader of the policy (a role on the
sandbox resource, or `aca sandbox list -o json`) sees the ticket, and, with a Docker grant, the relay grant tokens
(docs/docker-design.md, "Authentication"). The sandbox token (`sbt_...`) stays in the control plane.

The ticket is `sbe_` and a value sealed with the seal key of the deployment (AES-GCM, the purpose `egress-ticket`; `src/control/egress-ticket.ts`). It holds:

| Field | Value |
|---|---|
| `u`, `s` | The owner and the sandbox ID. |
| `r`, `g` | The placement: its reference and its generation. |
| `h` | A hash of the shape of the rules (no secret in it). |
| `t` | The hash of the sandbox token record that the control plane made for these rules. |
| `p` | `egress`. |
| `x` | The end: 8 hours after it was made. |

The control plane accepts the ticket only on the paths of the rules: `/gateway`, `/git`, `/bridge`, `/relay`, `/docker` (each with its sub paths),
`GET /identity/token`, `/azure/forward` and `/feeds/forward`. It refuses it with `401` on `/v1` (also `GET /v1/me`), on each path that makes a token,
after its end, when the placement or its generation of the sandbox is not the one of the ticket, when the token record `t` is revoked or is not the
one of the rules now (after the grace of a rule change, below), and when a byte of it is changed. A valid ticket is the same caller as the sandbox token:
the same owner, sandbox, identity and grants. It never makes a child token.

Why 8 hours: a copy of a ticket (for example from the output of `aca sandbox list -o json` in a log) is of use for at most 8 hours, and only on the
paths of the rules, while each running sandbox needs only 4 rule changes a day. A shorter end gives more rule changes (each one is a write of the
policy and 4 seconds of wait); a longer end keeps a copy of use for longer.

The renewal: every 60 seconds the writer of the control plane looks for the running cloud sandboxes whose ticket ends in 2 hours or less (thus at
about 6 hours), at most 10 at a time, and sets their rules again with a new ticket through the usual rule change below (the old ticket holds for the
grace of the change). A failed change is tried again after 2 minutes. A token request of the sandbox (`sand agent`, `sand send`) also renews a ticket that is due.
A stopped or held sandbox gets no renewal: its ticket ends. Its start (`sand start`, a resume) sets the rules with a fresh ticket before the sandbox runs.
The Docker host of a grant gets its relay rules again with the agent sandbox (docs/docker-design.md).

The cost: about 4 rule changes for each running cloud sandbox a day. Each change is one read and one write of the egress policy on the data plane of the
sandbox group (no ARM deployment, no charge of its own), and 4 seconds of wait in the background. A sandbox with a Docker grant adds the same for its Docker host.

The rules of 0.31.0 and before hold the sandbox token itself. Such a token keeps working until the next rule change of its sandbox: the first sweep after
the upgrade makes that change for each running sandbox (the reason `upgrade`), and a stopped sandbox gets it at its start. The change revokes the old token
as usual. A token that could be known (for example from a log) is revoked at once with `sand agent <name> --new-token`.

### The token in the policy

The control plane records which token record is behind the ticket in the policy, for which placement (the reference and the generation), for which rules,
and the end of the ticket. It keeps only the hash of the token. A token request makes a new token and a new policy only in these cases:

- No token is in the policy of the current placement. For example a new sandbox, or a new placement after `sand move` or a recreate.
- The rules must change. For example the sandbox got an identity, or the address of the control plane changed.
- The token in the policy is not valid. For example after a revoke.
- The engineer asks for a fresh token: `sand agent <name> --new-token`.
- The ticket ends in 2 hours or less, or the policy holds the sandbox token itself (the rules of 0.31.0 and before).

In all other cases the policy and the token stay, and the answer comes at once.

A change of the policy takes effect after about 1 to 3 seconds, and Azure cannot say when; under load it can take longer. The control plane waits 4
seconds after the change, then records the new rules and revokes the token record of the old ones. Until Azure applies the new policy, its egress still
adds the old ticket. Thus the old ticket holds for a grace of 10 minutes after a change of the rules on the same placement and generation
(`EGRESS_GRACE_MS`, `RulesRecord.replaced`; at most the last 4 such tickets): it is then the caller of the new token record, with the same paths. It
gives nothing that the new ticket does not give, and a reader of the old policy can read the new one.
After the grace the old ticket gets `401` with the code `egress_ticket_replaced`: the policy is late, and a client may try again (the bridge connects
again with its spool, for at most its reconnect window of 15 minutes; docs/ui-architecture.md, section 7). Every other refusal is `401 unauthenticated`.
There is no grace after a fresh token (`sand agent <name> --new-token`), a revoke, a removal of the placement or a new placement or generation:
the old ticket stops at once with `unauthenticated`, also one in its grace, because the grace ticket is the caller of the current record.

The rule changes of a running sandbox, and so the moments of a swap: the first Docker request (a relay grant starts: the relay rules come), the end of
the last grant (the Docker host stopped after `SAND_DOCKER_HOST_IDLE_MINUTES`, 30 by default, with no Docker use, or the sandbox stops), the renewal at
about 6 hours, a change of the feeds or of the address of the control plane, and once the upgrade from the rules of 0.31.0 (the sandbox token of such a
policy gets no grace). The rules of a Docker host revoke no record: its feed ticket and its relay grant tokens hold until their end.

The removal of a placement (for example `sand move` to Docker) revokes the token of its policy also.
`sand delete` revokes all tokens of the sandbox and of its children.

A child token (see [control-plane.md](control-plane.md)) has the token of its parent as its parent.
When the control plane replaces the token in the policy because the rules or the placement change, the children of the old token become the children of the new token.
Thus a delegated sandbox keeps its access, and a delete of the parent sandbox still revokes it.

`sand agent <name> --new-token` is different: the engineer asks for it when the old token could be known.
A program that had the old token could also have made child tokens. Thus the control plane revokes the old token
and all its child tokens before it makes the new token. This is also true if the new policy then fails:
the old token stays revoked, and the next token request sets a new policy.

A sandbox with the credentials outside cannot get a child token for a delegated sandbox: the token would be in the answer, and thus in the sandbox.
`POST /v1/sandboxes/<id>/token` from such a sandbox gets `403`. Delegation from such a sandbox needs a later design.
Child tokens that a control plane before version 0.5.0 gave to such a sandbox stay valid until `sand agent <name> --new-token` or `sand delete`.

If the policy in Azure is lost or wrong, the requests of the sandbox get `401` with a message about the egress proxy.
Then run `sand agent <name> --new-token`: the control plane makes a new token, sets the policy again, and revokes the old token.

The limits:

- The sandbox token and the Azure access token are not in the sandbox. A program in the sandbox cannot read them,
  and the proxy adds the sandbox token only on the paths of the rules. But a program in the sandbox can USE the access
  through the proxy while the sandbox runs: model requests through the gateway, Git requests through the Git proxy,
  and Azure requests through the forward path, with the permissions of the identity.
- On `/v1`, a sandbox with the credentials outside can only use `GET /v1/me`. The control plane refuses all other `/v1` paths for it with `403`.
  Thus a request that gets the token on a different path also gets no child token and no data of the engineer.
- A reader of the Azure sandbox resource can read the policy, and thus the egress ticket (for at most 8 hours, and only on the paths of the rules) and the relay grant tokens.
  It cannot read the sandbox token or the relay secret. Give the role on the sandbox group only to the control plane and to the operators.
- Only the Azure API hosts of the table get the access token. A program that asks the identity endpoint for a different resource (for example Key Vault) gets a placeholder that the resource refuses.
- A cloud sandbox cannot make a child token for a delegated sandbox (see above). A sandbox with the credentials inside
  can make one only for a new sandbox ID: an ID that has a record of a different sandbox gets `403`.
- A sandbox that a version before 0.4.0 made stays as it was: its token is in the sandbox.
- The tokens that a control plane of version 0.4.0 put into a policy stay valid until `sand delete`: the control plane did not record them.
  The first token request to a control plane of version 0.4.1 sets a new policy, but it cannot revoke these old tokens.
- A CLI of version 0.4.0 has no `--new-token`. It gets the token that is in the policy.
- In a sandbox with the base image recipe 2, Python and Node do not trust the certificate of the proxy. Build the base image again.

### A Docker sandbox with the credentials outside (preview)

Since version 0.5.0, a Docker sandbox can also hold no sandbox token and no Azure access token.
The mode follows the control plane address of the CLI; there is no option:


- With a control plane at an `https://` address, the credentials are outside (the default since 0.9.12). The mode `outside` needs the base image recipe 4.
- With no control plane, or with an `http://` control plane (only for the development of sand), the credentials are inside.
  Then an agent in the sandbox can read the sandbox token and the Azure access token, and the egress modes `deny` and `allow-list` are not available.

The option `sand new --credentials outside|inside` was removed in 0.12.0: it now gives an error. Remove it from scripts.
The mode is fixed when the sandbox starts, like the identity. A sandbox that an older version made keeps its mode.

How it works:

1. `sand new` makes a private Docker network `sand-<name>-g<generation>` and a proxy container `sand-<name>-g<generation>-proxy` on it.
   The proxy container runs `/usr/local/lib/sand/proxy.ts` from the same base image. It is read-only, has no capabilities, and restarts with Docker.
   It makes a certificate authority (CA) for this sandbox only. The CA key stays in a volume of the proxy container.
2. The sandbox container is on the same network. It finds the proxy by the network name `sand-proxy`, never by an IP address.
   The files in the sandbox point at the proxy, not at the control plane: the gateway address of OMP and Claude Code
   (`http://sand-proxy:3128/gateway`), the Git proxy (`http://sand-proxy:3128/git`) and `IDENTITY_ENDPOINT`
   (`http://sand-proxy:3128/identity/token`). The proxy sends these requests to the control plane over HTTPS, with the token.
   This is the control path.
   The sandbox also gets `HTTPS_PROXY=http://sand-proxy:3128` (and `HTTP_PROXY`, in upper and lower case), and `sand-proxy` in `NO_PROXY`.
   The Azure CLI and the Azure SDKs send the requests for the Azure hosts through it. The CLI installs the CA certificate of the proxy in the sandbox (`/usr/local/share/ca-certificates/sand-proxy.crt`) at each `sand new` and `sand start`.
   `/etc/sand-env` gives it to Python, Node and Git, as for the cloud proxy.
3. The CLI sends `{ "proxy": "local", "held": <hash> }` to `POST /v1/sandboxes/<id>/token`. `held` is the SHA-256 hash of the token that the proxy has now.
   If that token is valid and the rules do not change, the answer is `rules: "kept"`. Else the answer has a new sandbox token and the rules (`rules: "local"`),
   and the control plane revokes the old token. The CLI writes the rules into the proxy container through stdin, never through the arguments.
   The files in the sandbox get only the placeholder `outside`.
4. The proxy uses the same rules as the cloud policy, with the same paths. On the control path it sends on only
   `/gateway/*`, `/git/*`, `/bridge/*` and `/relay/*` (with `Authorization`) and `GET /identity/token` (with `X-IDENTITY-HEADER`).
   All other paths, for example `POST /v1/sandboxes/<id>/token`, get `403` from the proxy. They do not go to the control plane.
   Through `HTTPS_PROXY`, it opens TLS only for the Azure hosts of its rules (with an identity: `management.azure.com` and `graph.microsoft.com`),
   and only on port 443: a `CONNECT` to such a host on a different port gets `403`.
   It sends these requests to `/azure/forward` with the headers `X-Sand-Original-Host` and `X-Sand-Original-Target`.
   For all other hosts, also the host of the control plane, it only opens a tunnel and reads nothing.
   A rule matches the host, the port, the path and the method.

   Why plain HTTP between the sandbox and the proxy: the private network has only these two containers. The requests
   of the sandbox on it carry only the placeholder, and the answers of the permitted paths carry no token
   (they carry the model, Git and identity answers). The token is added in the proxy, and the proxy uses HTTPS to the control plane:
   the credentials outside need an `https://` address of the control plane.
   All harnesses accept an `http://` base address, and the Azure CLI accepts an `http://` managed identity endpoint.
   TLS with the CA of the sandbox would add a certificate for the name `sand-proxy`, and protect nothing more.
5. `GET /identity/token` gives the placeholder, as for a cloud sandbox. The forward path accepts only the hosts of its table.

The life cycle:

- `sand stop` stops the proxy also. `sand start` starts it again. If the proxy container is gone, `sand start`, `sand send` and `sand agent`
  make it again, with a new CA and a new token. The old token does not come back.
  Docker DNS gives the new address of the proxy to the sandbox, thus a new IP address of the proxy needs no repair.
- `sand agent <name>` sets the rules again if the proxy lost them. `sand agent <name> --new-token` makes a new token.
- The rules and the CA key are in the named volume `sand-<sandbox ID>-g<generation>-proxy`, with the label of the sandbox.
  `sand delete`, `sand move`, the rollback of a move, and a new proxy find the volume by its label and remove it,
  also if the proxy container is gone. `sand delete` also removes the proxy container and the network, and revokes the token.
- The sandbox container has no `NET_RAW` capability: it cannot make raw packets on the network of the proxy.
- `sand move` from the cloud to Docker gives a Docker sandbox with the credentials outside. `sand move` from Docker to the cloud gives the cloud proxy.
  The CLI removes the rules from the proxy of the old placement. Each side gets its own addresses: the cloud sandbox
  gets the address of the control plane, and the Docker sandbox gets the address of the proxy.

The threat model:

- The aim is that the sandbox token is never in the sandbox. The agent can still USE the access through the proxy, as in the cloud,
  on the paths of the rules. It cannot get a child token, and it cannot use the other `/v1` paths.
- The engineer owns the computer. A user of the computer that can use Docker can read the token from the proxy container. This is not a limit for the engineer.
- A request that goes around the proxy has only the placeholder, and thus gets `401`. This is also true for a program that ignores
  `HTTPS_PROXY` and sends an Azure request directly to an Azure host: it gets `401`. With the egress mode `open` (the default) there is no egress firewall:
  the sandbox can still reach all hosts directly. For the modes `deny` and `allow-list`, see "The egress modes of a Docker sandbox" below.
- The proxy container is outside the sandbox container, but on the same Docker host. A container escape gives the token, as it gives the Docker host.
- A cloud-only identity stays forbidden for a Docker sandbox (see "The limit of 'cloud only'"): the token is on the computer of the engineer.
- A CLI of version 0.4 gets `409` for such a sandbox and writes no token. A CLI of version 0.5.0 with a control plane of version 0.4 fails and writes no token.

### The egress modes of a Docker sandbox

The egress policy of the spec (`egress: { mode, allowHosts }`) applies on Docker as on Azure. Docker never ignores a mode:

| Mode | What can go out | How |
|---|---|---|
| `open` (default) | Each host. | The private network has a way out. `HTTPS_PROXY` sends the requests through the proxy, but a program can go around it. |
| `deny` | Only the hosts of the egress rules (the control plane, the Azure hosts of an identity). | The private network is `--internal`: it has no way out. The proxy also connects to the default network of Docker, and is the only way out. It gives `403` to a `CONNECT` or a plain HTTP request to a different host. |
| `allow-list` | The hosts of the rules and the hosts of `allowHosts` (`name`, or `*.domain` for the names under the domain). | As `deny`. |

- A mode other than `open` needs the credentials outside (the proxy; a control plane at an `https://` address). With the credentials inside, the Docker backend refuses it.
- The proxy gets the mode in `SAND_PROXY_EGRESS` and writes the mode that it applies to `/proxy/egress`. The backend reads that file after the start.
  A proxy of an older image does not write it, so the create fails: a sandbox never starts with a weaker mode than the spec.
- The mode is fixed for the placement, in the label `sand.egress` of the sandbox container. A new proxy (a repair) gets the same mode.
- `sand move` keeps the egress policy of the spec. The Azure backend refuses `allow-list` at this time, so a move of an `allow-list` sandbox to Azure fails.

## The settings

The variable `SAND_IDENTITIES` of the control plane holds JSON:

```json
{
  "blueprints": { "dev": "<client ID of the blueprint>" },
  "identities": [
    {
      "name": "agent-supplychain-dev",
      "blueprint": "dev",
      "clientId": "<client ID of the agent identity>",
      "users": ["<Entra object ID of an engineer>"],
      "local": true
    }
  ]
}
```

- `users`: the object IDs of the engineers that can use the identity. `["*"]` permits each engineer of the tenant.
  Groups are not possible at this time, because the sign-in token of an engineer has no group claim.
- `local`: `true` permits a sandbox on the computer of an engineer. The default is `false`.
- `git` (preview, optional): a Git policy for each Git host, for example
  `"git": { "github.com": { "repositories": ["<owner>/<name>"], "access": "read" } }`.
  A sandbox with the identity then uses an installation token of the GitHub App for that host, not the login of the engineer.
  `repositories` has 1 to 100 exact names `owner/name`. `access` is `read` (the default) or `write`.
  `app` (optional) names a GitHub App of the table `gitApps`. With no `app`, the policy uses the default App of the deployment.
  The value for a host can also be a list of 1 to 10 policies, each with its own App, repositories and access (a repository is in one policy at most).
  See "Unattended work" in `git.md`.
  For Azure DevOps (`dev.azure.com`), each repository is `<organization>/<project>/<repository>`, and the credential
  is a managed identity of the control plane, not a GitHub App. An Entra agent identity cannot be a user of an
  Azure DevOps organization. See section 6 of `azure-devops-design.md`.
- `feeds` (optional): the names of the package feeds of `SAND_FEEDS` with a credential that a sandbox of the
  identity gets (at most 50; see [package-feeds.md](package-feeds.md), section 5.2). No selection is needed: each
  sandbox of the identity gets them, narrowed only by `policy.feeds` of its session. Absent: no feed with a
  credential; public feeds still apply. A name that `SAND_FEEDS` does not have stops the start of the control plane.
  A feed with `credential.agent` (`managedIdentity` or `secret`) serves only a sandbox of the identity on the cloud
  backend; on Docker the feed uses its `shared` secret, if any, or is left out.
- `gitApps` (preview, optional, at the top level): the named Git credentials, for example
  `"gitApps": { "team-a": { "host": "github.com", "appId": "<App ID>", "key": "<Key Vault key identifier>" } }`.
  The deploy script gives the identity of the control plane the role "Key Vault Crypto User" on the key of each App.
  See "More than one App" in `git.md`. For Azure DevOps, an entry is a managed identity:
  `"ado-read": { "host": "dev.azure.com", "managedIdentity": "<client ID>" }`. The deploy script gives it to the
  control plane.
- `tokenAudiences` (optional): the audiences that a sandbox with the identity can get a token for. See "Token
  audiences" below.

No value of a tenant is in the code.

### Token audiences

A sandbox with an identity gets tokens of the identity on the token path (`/identity/token`, also the Azure forward
path and the agent tokens of a gateway's `tokenResources`). By default it gets a token for each audience but the API of
Sand. Two settings narrow that:

- `SAND_TOKEN_AUDIENCE_DENY` (deploy profile `tokenAudienceDeny`, flag `--token-audience-deny <JSON>`): a JSON list
  of audiences that no sandbox gets a token for, whatever its identity.
- `tokenAudiences` of an identity in `SAND_IDENTITIES`: `{ "allow": [...], "deny": [...] }`, each a list of 1 to 50
  resources. With `allow`, the sandbox gets a token only for those audiences. `deny` is always refused.

```json
{ "name": "footing", "blueprint": "dev", "clientId": "<client ID>", "users": ["*"],
  "tokenAudiences": { "allow": ["https://management.azure.com", "https://graph.microsoft.com"] } }
```

The order: the API of Sand (always refused), then `SAND_TOKEN_AUDIENCE_DENY`, then `deny` of the identity, then
`allow` of the identity. An audience is compared with no case, no `/.default` and no `/` at its end, and
`api://<app ID>` is the same audience as `<app ID>` (Entra gives the token of `api://<app ID>` with the app ID as
`aud`). An app with another identifier URI (for example `api://agentplane`) needs both forms in a deny list: the URI
and its app ID. The control plane also checks the `aud` of each token from Entra against the deny lists, so a
resource name that Entra maps to a denied app gives no token. `allow` applies to the resource that the request names.

A refusal is `403` with the code `token_audience` and a message that names the list, and the audit row
`token.refused` (`sandboxId`, `identity`, `audience`, `reason`: `deployment_deny`, `identity_deny` or `not_allowed`;
`via` for the forward path or a gateway). One row for each sandbox, identity, audience and reason in an hour. A list
that is not valid stops the start of the control plane (and the deploy). A gateway whose token resource is refused
gets no token for it (a log line), as for a refusal of Entra.

To deploy the settings, put the JSON in a file and give it to the deploy script:

```
bun scripts/deploy-control.ts ... --identities <file>
```

The script makes a federated credential on each blueprint that trusts the identity of the service.
The blueprints and the agent identities must exist before the deploy.
A deploy with no `--identities` removes the settings: then no sandbox gets a token.

## A managed identity as an agent identity

An entry of `identities` can name a user-assigned managed identity (for example the managed identity of a service,
`<footing-id>` in these examples) in place of a Microsoft Entra Agent ID of the blueprint. Sand does not know the
difference: it keeps the `clientId` and uses it in two kinds of paths. Written from the code on 2026-12-09
(`src/control/agents.ts`, `src/control/service.ts`, `scripts/deploy-control.ts`).

**Paths that need no token of the identity.** These work with a managed identity, as with an agent identity:

- the owner `agent:<name>` of the sandboxes and sessions of an agent host (docs/agent-host.md);
- the Git policy (`git`): the Git proxy uses the GitHub App of the policy (installation tokens) or, for Azure DevOps,
  the managed identity of `gitApps` or `SAND_AZURE_DEVOPS_GIT_CLIENT_ID`. It never uses a token of the agent identity;
- the model login of the owner (`sand admin agent-login <name> <provider>`);
- the header `x-sand-principal: agent:<name>` of the relay and the gateways.

**Paths that need a token of the identity.** The identity endpoint (`/identity/token`), the Azure forward path and
the agent tokens of a gateway's `tokenResources` get the token from Entra with the flow of an agent identity
(`EntraAgentTokens`): (1) the blueprint, with the federated credential of Sand's managed identity, asks for a token of
`api://AzureADTokenExchange` with `fmi_path=<clientId>`; (2) Sand asks for the token of the resource with
`client_id=<clientId>` and the token of step 1 as the client assertion. An agent identity trusts its blueprint for
step 2. A managed identity does not: it needs a federated identity credential that accepts the token of step 1. **Not
verified:** the issuer and subject that Entra puts in that token for a managed identity, and whether Entra accepts
it. The POC's `<footing-id>` has no federated credential (checked 2026-12-09), so in the POC these three paths give
`502 identity` (or no gateway token, with a log line) for the identity `footing`. The judge of Footing does not need
them: it uses only Git, the model login and the run tools. If the agents of an identity need tokens of their own (Azure,
Graph, a gateway's `tokenResources`), use an Entra Agent ID of the blueprint.

### The steps

1. The identities file needs a blueprint in `blueprints`, also when each identity is a managed identity (the file
   refuses an identity with no known blueprint). A deploy with `--identities` (and no `--skip-entra`) adds the
   federated credential of Sand's managed identity to each blueprint; a blueprint that exists already can be used.
2. Add the entry. `clientId` is the **client ID** of the managed identity (not its object ID: for an Entra Agent ID
   the two are the same, for a managed identity they are not):

   ```json
   { "name": "footing", "blueprint": "<blueprint>", "clientId": "<client ID of footing-id>", "users": ["*"],
     "git": { "github.com": { "repositories": ["<owner>/<repo>"], "access": "read" },
              "dev.azure.com": { "repositories": ["<org>/<project>/<repo>"], "access": "read", "app": "ado" } } }
   ```

   The app ID must not also be a service of Sand (`appId` of an entry of `SAND_SERVICES`): the start stops. A service
   that calls Agent Plane, not Sand, has no such entry, so this is not a conflict.
3. For an agent host: add the name to `agentHost.identities` of the host's entry in `services` (docs/agent-host.md,
   section 13). The identity is then no longer usable by a person.
4. For Azure DevOps: the Git credential is a managed identity of Sand's container app, not the agent identity. Either
   `"azureDevOpsGitIdentity": true` (the deploy makes `<prefix>-ado-git-id`), or re-use an identity that has a Basic
   seat already: a `gitApps` entry `"ado": { "host": "dev.azure.com", "managedIdentity": "<client ID>" }`, named by
   `"app": "ado"` in each Azure DevOps policy (with no default credential, a policy with no `app` gets no Git access).
   See "Another resource group" below.
5. Deploy Sand with the profile and `--identities <file>`, then sign in the model of the owner:
   `sand admin agent-login footing github-copilot`.
6. Close the shared-identity risk (below), then set `sandDeniesAgentPlaneAudience: true` in the agent's entry of the
   Agent Plane registry.

### Another resource group

- **As an agent identity:** Sand uses only the client ID; it does not attach the identity to its container app and
  makes no role assignment for it. The managed identity can be in any resource group or subscription of the tenant.
- **As the Git credential for Azure DevOps (`gitApps` with `managedIdentity`):** the deploy finds the identity with
  `az identity list --subscription <subscription>` (`identityResourceIds` in `scripts/deploy-control.ts`) and puts
  its resource ID in the identities of the container app. Thus it can be in **any resource group of the deployment's
  subscription**, but not in another subscription (the deploy stops: "the subscription has no user-assigned managed
  identity with that client ID"). The sign-in of the deploy needs read access to it and the right to assign it
  (`Microsoft.ManagedIdentity/userAssignedIdentities/assign/action`, for example "Managed Identity Operator" on the
  identity). Not run in a tenant with an identity of another resource group.

### The shared-identity risk and the token audience deny list

When the agent identity is also a service that calls Agent Plane (`<footing-id>` is Footing's caller of Agent Plane, with
the app role `AgentPlane.Invoke`), a sandbox of the agent could ask Sand for a token of the identity for Agent Plane's
API. Agent Plane cannot tell that token from Footing's own token (the same app ID and roles), so a `reader` run could
start an `author` run as Footing.

The deny list closes it in Sand, before Entra: in the deploy profile,

```json
"tokenAudienceDeny": ["api://<AGENTPLANE_CLIENT_ID>", "api://<FOOTING_CLIENT_ID>"]
```

(the app IDs of the API apps of Agent Plane and Footing; add each other identifier URI of these apps). Sand checks it
on each of the three token paths (the identity endpoint, the Azure forward path, a gateway's `tokenResources`), and
also checks the `aud` of each token that Entra gives, so a name that Entra maps to the denied app gives no token. A
refusal is `403 token_audience` and the audit row `token.refused`. `tokenAudiences.allow` on the identity is the
narrower form: only the listed audiences. With a managed identity and no federated credential (the POC), Entra
refuses step 2 anyway; the deny list keeps the rule when a credential is added later. A separate identity for each
role stays the clean split for production.

## Make the blueprint and the identities (draft)

The script `scripts/setup-identities.ts` makes or finds a blueprint, its service principal and its agent identities, and writes the identities file:

```
bun scripts/setup-identities.ts --tenant <tenant ID> --blueprint <blueprint display name> --blueprint-key <name in the file> --identity <identity> --user <engineer object ID> --out <file> --dry-run
```

- `--dry-run` sends only GET requests, and prints each other request. Use it first.
- The script finds each object by its name. A second run changes nothing.
- It keeps the other entries of the file, `gitApps` and each `git` policy. It checks the file with the rules of the control plane before it writes.
- It does not make the federated credential: the deploy script does that with `--identities`.
- It does not give Azure roles. It prints the `az role assignment create` command for each identity.
- The script uses the Graph token of the Azure CLI. It sends the requests directly to Microsoft Graph, not through `az rest`.

The status is "draft". A dry run in a test tenant on 2026-11-24 found the objects that were there, thus the requests that find an object are verified. The script has not made an object in a tenant. The requests that make the objects are the same as the requests of the hand test of 2026-11-24 (Microsoft Graph v1.0, the header `OData-Version: 4.0`):

| Request | Source |
| --- | --- |
| `POST /v1.0/applications/` with `"@odata.type": "Microsoft.Graph.AgentIdentityBlueprint"`, `displayName`, `sponsors@odata.bind`, `owners@odata.bind` | Hand test |
| `POST /v1.0/serviceprincipals/microsoft.graph.agentIdentityBlueprintPrincipal` with `appId` | Hand test |
| `POST /v1.0/servicePrincipals/microsoft.graph.agentIdentity` with `displayName`, `agentIdentityBlueprintId` (the client ID of the blueprint), `sponsors@odata.bind` | Hand test |
| `GET /v1.0/me` | Hand test |
| `GET /v1.0/applications?$filter=displayName eq '<name>'` | Dry run of the script, 2026-11-24 |
| `GET /v1.0/servicePrincipals?$filter=appId eq '<client ID>'` | Dry run of the script, 2026-11-24 |
| `GET /v1.0/servicePrincipals/microsoft.graph.agentIdentity?$filter=displayName eq '<name>'` | Dry run of the script, 2026-11-24 |

The roles and the Graph permissions are in the header of the script. They are from the Microsoft documentation, not verified.
See step 6 of `deploy-new-tenant.md` for the procedure.

## The API

| Request | Caller | Result |
| --- | --- | --- |
| `GET /v1/identities` | Engineer | The identities that the engineer can use: `name`, `blueprint`, `clientId`, `local`. |
| `POST /v1/sandboxes` with `identity` | Engineer | A cloud sandbox with the identity. |
| `PUT /v1/sandboxes/<id>` with `identity` | Engineer | The first request for a sandbox gives it the identity. A later request with a different value gets `409`. A sandbox cannot change this field. |
| `GET /identity/token?resource=<resource>` | Sandbox | `{ access_token, expires_on, resource, token_type, client_id }`. With the credentials outside: a placeholder in `access_token`. |
| `<method> /azure/forward` | Sandbox with the credentials outside, through the egress proxy | The request to the host in `X-Ms-Adc-Original-Host`, with the access token. `400`: no original host or path. `403`: the host is not in the table, or a check fails. |

Errors of the token request: `401` (the sandbox token is not valid), `403` (no identity, or a check fails),
`400` (no resource), `502` (Entra refused; the message has the Entra error code).

The audit log gets `identity.bind` when a sandbox gets its identity,
and `identity.token` each time a sandbox gets a new token (with the resource and the end time).

## What the tests in a small tenant showed

A manual test in a tenant with no Microsoft Agent 365 license gave these results:

- Microsoft Graph v1.0 makes a blueprint, its principal, and an agent identity with no license.
- The token flow of steps 6 and 7 works. The access token has the agent identity as `oid` and `appid`,
  and the blueprint as `xms_par_app_azp`.
- An Azure role at the scope of a resource group works for the agent identity immediately.
- An agent identity can be a member of a security group, and the group can hold the role.
- The Azure CLI (`az login --identity`) and the Azure SDK for Python work with the endpoint format of this document,
  also when the endpoint is on a different computer.
- Terraform works after `az login --identity`. Its own managed identity mode does not work with this endpoint.
- A blueprint cannot get a token for an agent identity of a different blueprint (`AADSTS7002134`).
- A second path works also: the sandbox holds the token of step 6 in a file and uses it as a federated token.
  `sand` does not use this path, because the sandbox would hold a credential with a longer reach.

A test of the full identity path gave these results when a person could bind an identity through the CLI. This CLI option
is removed; new agent-owned sandboxes are created by Agent Plane through the service API (docs/agent-host.md).
The service identity endpoints remain available for that integration.

- The Azure CLI adds about 0.9 GB to the base image.

These functions need the Microsoft Agent 365 license, and the test did not include them:
Conditional Access for agents, Identity Protection for agents, and the governance functions (access reviews, life cycle).

## What is not built at this time

- A resource group for each session, groups in the policy, an end time for an identity on a sandbox, and budgets.
