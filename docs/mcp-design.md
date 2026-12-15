# MCP servers in a sandbox (design, for review)

Status: built. Steps 1 and 2 of section 11 are built; step 3 (the bundled gateway) was removed in
0.19.0. The user page is `docs/mcp.md`. It covers requirements MCP-1 and MCP-3 of
`docs/requirements.md` (section 3.10) and keeps MCP-4. MCP-2 is a later step (see "Not in this design").

## Goals

1. Every sandbox has a persistent home for MCP connections by default: an MCP gateway. A person connects an account
   one time, and every sandbox (also an unattended agent) uses it. No secret is in the sandbox.
2. The gateway is a separate service, not part of sand. Sand deploys no gateway (since 0.19.0; before, it deployed
   switchboard next to it by default). A deployment points sand at a gateway that runs already (switchboard, deployed
   from its own repository, the LiteLLM MCP gateway, or another), or has no gateway. Sand knows no switchboard internals.
3. Sand works without a gateway. People can still define their own MCP servers (the escape hatch), and sand says
   when a gateway would be better.
4. One entry format everywhere: the admin, a repository, a user profile and a service all write the same thing.
5. No groups or tenancy on the server. The admin sets what every sandbox gets. The user (with CLI profiles) or the
   service that makes the sandbox chooses the rest.
6. Sand writes the settings of each harness (Claude Code, OMP). A new harness needs one writer, not a new format.

## 1. The MCP entry

An entry is a JSON object. The key of the entry (in a map) is its name. A name is `[a-z][a-z0-9-]{0,39}`; the name
is the name of the server in the harness settings.

There are three kinds. The kind comes from the one key that is there: `gateway`, `command` or `url`. An entry with
none or more than one of them is refused.

### 1.1 `gateway`: a server behind a gateway of the deployment (recommended)

```json
{ "gateway": "default" }
{ "gateway": "default", "path": "/mcp/jira" }
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `gateway` | string | yes | The `name` of a gateway in `SAND_GATEWAYS` (section 3). The gateway of the deploy profile key `gateway` is `default`. |
| `path` | string | no | The path under the gateway. Default: the `mcpPath` of the gateway. Starts with `/`; no `..`, no query. |

What sand writes for the harness: `{ "type": "http", "url": "<control>/relay/<gateway><path>" }`. A URL only. The
egress proxy adds the sandbox token outside the sandbox. The control plane checks it, then adds the credential of the
gateway (section 3.2) and sends the call on. Thus:

- No secret is in the sandbox.
- It works for an unattended agent when the person's upstream accounts are in the gateway.
- One gateway can show as many servers: one entry for each `path` (for example LiteLLM's `/mcp/<server>` paths).

Requires: credentials outside (a Docker sandbox with a control plane at an `https://` address; always true for a cloud sandbox of the control plane). A
sandbox with credentials inside gets a warning and no gateway entry.

### 1.2 `command`: a stdio server in the sandbox

```json
{ "command": "npx", "args": ["-y", "@acme/mcp-jira@1.4.2"], "env": { "JIRA_URL": "https://jira.acme.example" }, "secretEnv": ["JIRA_TOKEN"] }
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `command` | string | yes | The program. It must be in the image, or installed by the command (as `npx` does). |
| `args` | string[] | no | Arguments. |
| `env` | map string→string | no | Plain values. No secrets: sand refuses a value that looks like a token (the checks of `secretEnv`). |
| `secretEnv` | string[] | no | Names of variables whose values are secrets. Sand reads each from the environment of the `sand new` process (or the `secrets` of the create call) and puts it in the sandbox. Sand warns: the secret is in the sandbox. |
| `cwd` | string | no | Folder for the process. Default: the harness default. |
| `unattended` | boolean | no | `false`: the server needs a person (for example it opens a sign-in). Default: `true`. |

What sand writes: `{ "command", "args", "env" }` with `env` = `env` + the values of `secretEnv`.

### 1.3 `url`: a remote server, straight from the sandbox

```json
{ "url": "https://mcp.example.com/mcp", "auth": "oauth" }
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `url` | string | yes | `https://` (or `http://` for a host of the sandbox itself). No user or password. |
| `transport` | `"http"` \| `"sse"` | no | Default `http` (streamable HTTP). |
| `auth` | `"none"` \| `"oauth"` \| `"header"` | no | Default `none`. |
| `secretHeaders` | map header→variable | with `auth: "header"` | For example `{ "authorization": "ACME_TOKEN" }`. The value is read as in `secretEnv`; `Bearer ` is not added. Sand warns: the secret is in the sandbox. |

What sand writes: `{ "type": "http" | "sse", "url", "headers"? }`.

Egress: sand adds the host of `url` to the egress allow list of the sandbox (`allowHosts`). A Docker sandbox in
`deny` mode moves to `allow-list`. Azure has no `allow-list` mode yet: until it does, a `url` entry in an Azure
sandbox with closed egress is refused at create, with a hint to use the gateway.

`auth: "oauth"`: the harness does the sign-in itself, in the sandbox, and keeps the token there. It needs a person:
it works only in an interactive session (`sand chat`, the web app). Sand treats it as `unattended: false`.

### 1.4 Fields for every kind

| Field | Type | Meaning |
| --- | --- | --- |
| `harness` | string[] | Only these harnesses get the entry (`"claude"`, `"omp"`). Default: all. |
| `disabled` | boolean | `true` removes an entry of the same name from a lower layer (section 6). It cannot remove a `required` entry. |
| `required` | boolean | Admin catalog only. A lower layer cannot disable or replace it. |

### 1.5 Unattended runs

A run is unattended when no person is there to sign in: `sand new --prompt`, `sand send` in the background, and every
sandbox that a service makes. For each entry with `unattended: false` (all `auth: "oauth"` entries), sand warns at
create: "`<name>` needs a sign-in in the sandbox; an unattended agent cannot use it. Use the gateway to sign in one
time for every sandbox." The entry is still written.

## 2. `SAND_MCP_SERVERS`: the admin catalog (control plane)

A JSON object: name → entry. Every sandbox of this control plane gets these entries. No groups.

```json
{
  "gateway": { "gateway": "default", "required": true },
  "docs": { "url": "https://docs-mcp.internal.acme.example/mcp" },
  "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@0.0.41"], "harness": ["claude", "omp"] }
}
```

Rules:

- No `secretEnv` and no `secretHeaders`: the control plane does not hold secrets for a server. A server with a
  shared secret goes behind a gateway.
- A `gateway` entry must name a gateway of `SAND_GATEWAYS`. Else the start of the control plane stops.
- Not set: each gateway with `default: true` (section 3) is a required entry of that name; else empty.
- In a `scripts/deploy-control.ts` profile: the key `mcpServers`, same shape.
- The CLI gets the catalog in the answer of `GET /v1/sandboxes/<id>/access` (as it gets `mcpRelays` now).

## 3. Gateways

### 3.1 The deploy profile: `gateway`

One key in the `scripts/deploy-control.ts` profile:

```json
{ "gateway": { "url": "https://mcp-gw.acme.example", "auth": { "kind": "entra", "audience": "api://<gateway app ID>" } } }
```

```json
{ "gateway": { "url": "https://litellm.acme.example", "mcpPath": "/mcp", "auth": { "kind": "personKey", "header": "x-litellm-api-key" } } }
```

```json
{ "gateway": "none" }
```

| Value | What the deploy does |
| --- | --- |
| `"bundled"` (removed in 0.19.0) | Stops the deploy with a message (`docs/upgrades/0.19.0.md`). Before 0.19.0 it was the default and deployed switchboard in the same resource group, with its own app registration and identity. Module: `br:ghcr.io/<owner>/bicep/switchboard:v<version>`; image: `ghcr.io/<owner>/switchboard:v<version>`, both in GHCR at one pinned tag (a switchboard release publishes both; no import). The module makes switchboard's own Key Vault (switchboard 0.3.0 and later; no vault shared with Sand). Sand's deploy calls the module with `sandAppId` = the client ID of sand's identity and `deployApp` false, writes `seal-key` into switchboard's vault once (output `vaultName`; an older install's `switchboard-seal-key` of Sand's vault is copied exactly), then calls it with `deployApp` true (as `control.bicep`). It registers the output `url` as gateway `default`, auth `entra`. |
| An object | Deploys nothing. Registers the object as gateway `default` (fields of section 3.2, without `name`). |
| `"none"`, or not set (the default) | No gateway. Sandboxes get only self-defined servers. |
| `gateways` (array) | The long form, for more than one gateway: entries of section 3.2. |

The deploy writes `SAND_GATEWAYS` from it.

### 3.2 `SAND_GATEWAYS` (control plane)

A JSON array. Each entry:

```json
[
  { "name": "default", "url": "https://switchboard.acme.example", "auth": { "kind": "entra", "audience": "api://<switchboard API app ID>" }, "default": true },
  { "name": "litellm", "url": "https://litellm.acme.example", "mcpPath": "/mcp", "auth": { "kind": "personKey", "header": "x-litellm-api-key", "login": "https://litellm.acme.example/ui" } }
]
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `name` | string | yes | `[a-z][a-z0-9-]{0,39}`, unique. The path `/relay/<name>/*`. |
| `url` | string | yes | `https://`, no user, password, query or fragment (as `relay.url`). |
| `mcpPath` | string | no | The MCP endpoint under `url`. Default `/mcp`. |
| `auth` | object | yes | How sand proves the call to the gateway (below). |
| `default` | boolean | no | `true`: a required entry of every sandbox (when `SAND_MCP_SERVERS` is not set). |
| `identityHeaders` | boolean | no | Send `x-sand-principal` (3.4), `x-sand-user`, `x-sand-sandbox`, `x-sand-session`, `x-sand-labels`, `x-sand-request-id`, and `x-sand-policy` and `x-sand-profile` when there is one. Default `true` for `entra`, `false` else. |
| `tokenResources` | string[] | no | Entra resources (at most 4). For a sandbox with an agent identity, sand adds `x-switchboard-upstream-token: <resource>=<token>` with a token of the identity for each one (docs/mcp.md, "Agent identities and the gateway"). Needs the identity headers. |

`auth.kind`:

| Kind | Fields | What sand sends | Fits |
| --- | --- | --- | --- |
| `entra` | `audience` | A token of sand's managed identity for `<audience>/.default`, plus the identity headers. The gateway trusts sand, and reads the person from `x-sand-user`. | switchboard; a gateway in front of Entra. |
| `sharedKey` | `header`, `secret` (a Key Vault secret name) | One key of the deployment in `header`, plus the identity headers if the gateway reads them. | A gateway with one service key. |
| `personKey` | `header`, `prefix` (for example `Bearer `), `login` (a URL for the hint) | The key of the person, in `header`. The person gives it one time: `sand gateway login <name>`; sand keeps it sealed (`SAND_SEAL_KEY`), as provider logins. No key: the call gets `401` and `sand mcp` says "run sand gateway login <name>". | LiteLLM (a virtual key per person); a gateway with personal tokens. |

The gateway is a plain relay with no service identity: no `appId`, no mode, no grant. It can call nothing in sand.
Every sandbox with credentials outside can call `/relay/<name>/*` of every gateway; the gateway decides what the
person may do. The relay rules of `docs/service-callers.md` ("Relay") hold: header allow list, body limit, time
limit, audit `relay.call`.

A `SAND_SERVICES` relay with `platform: true` (PR #111) is the same thing for a service that also calls the API.
Sand keeps it. The two share one relay code path; a name is unique across both.

### 3.3 What a sandbox reaches

A sandbox reaches a relay when:

1. It is a gateway (`SAND_GATEWAYS`) or a platform relay, or
2. The service made the sandbox (`via`), as now.

No per-sandbox declaration: the gateway is a service of the deployment.

### 3.4 Whose connections: the owner

Each sandbox has one **owner**: an opaque principal string, `<kind>:<id>`. Sand sets it at create from the caller's
token and never branches on the kind. A person's token gives `user:<Entra object ID>`; an agent identity gives
`agent:<identity name>`; an app-only service gives `service:<service name>`. A new kind (a shared team agent) is a new
way to sign in, not a change to sandboxes or MCP.

Sand sends the owner to the gateway as `x-sand-principal`, and the gateway keeps connections and policy per owner.
The sandbox cannot set the header. `x-sand-user` names the person who made the call when there is one, for audit only.

Where sand needs to behave differently, it looks at a fact, not at the kind:

- **Is a person there?** That is the "unattended" rule of 1.5 (a prompt run, a service-made sandbox, an owner with no
  person). It decides the warnings for `auth: "oauth"`, not who the owner is.
- **Who may set the owner's key** for a `personKey` gateway: whoever can sign in as that owner
  (`sand gateway login <name> --as <owner>`).

Sandboxes owned by no person (who may see, stop or delete them) are a separate sand design; the MCP side needs no change
when they come.

## 4. `.sand/mcp.json`: the repository file

The file in the root of a repository in `/workspace/<folder>`. The same object as the catalog, under `mcpServers`:

```json
{
  "mcpServers": {
    "db": { "command": "uv", "args": ["run", "tools/db-mcp.py"], "cwd": "/workspace/api" },
    "jira": { "disabled": true }
  }
}
```

Rules:

- No `secretEnv` and no `secretHeaders`: a repository holds no secrets. Sand refuses the file with a clear error.
- Sand reads the file of each repository of the sandbox when it prepares the sandbox (`sand new --from`, a clone, a
  start). Two repositories with the same name and different entries: a warning, and the first folder (sorted) wins.
- The `.mcp.json` of Claude Code stays as it is. Sand does not read or change it; Claude Code still reads it. A
  project that uses only Claude Code can keep it. `.sand/mcp.json` is for every harness.

## 5. `~/.sand/config.json`: CLI profiles

The file stays free of secrets. New keys:

```json
{
  "schema": 1,
  "profile": "work",
  "profiles": {
    "work": {
      "backend": "azure",
      "image": "sand-base",
      "harness": "omp",
      "mcpServers": {
        "jira": { "gateway": "default", "path": "/mcp/jira" },
        "linear": { "url": "https://mcp.linear.app/mcp", "auth": "oauth" }
      }
    },
    "local": {
      "backend": "docker",
      "mcpServers": {
        "notes": { "command": "/home/me/bin/notes-mcp" },
        "github": { "command": "github-mcp-server", "args": ["stdio"], "secretEnv": ["GITHUB_PERSONAL_ACCESS_TOKEN"] }
      }
    }
  }
}
```

| Key | Type | Meaning |
| --- | --- | --- |
| `profile` | string | The default profile of `sand new`. Not there: no profile. |
| `profiles.<name>` | object | A name is `[a-z][a-z0-9-]{0,39}`. |
| `profiles.<name>.backend`, `.image`, `.harness` | string | Defaults for the `sand new` options of the same name. (`.credentials` was removed in 0.12.0; sand ignores it.) |
| `profiles.<name>.env` | map | Plain variables, as `--env`. No secrets (same checks as 1.2). |
| `profiles.<name>.mcpServers` | map name→entry | MCP entries (section 1). |

A flag of `sand new` wins over the profile. The profile wins over `SAND_BACKEND` and `azure.image`. Models and an
egress mode in a profile are later steps (the CLI has no egress flag yet).

Commands:

```sh
sand profile                           # list profiles, mark the default
sand profile use <name>                # set "profile"
sand profile show [<name>]             # the profile as JSON
sand profile mcp add <name> <entry>    # <entry>: a JSON object, or --gateway/--command/--url flags
sand profile mcp rm <name> <server>
sand new --profile <name> ...          # one sandbox with this profile
sand new --no-profile ...              # one sandbox with no profile
sand new --mcp <name>=<json> ...       # one more entry for one sandbox (repeat)
sand gateway                           # the gateways, and the state of your key for personKey gateways
sand gateway login <name>              # store your key for a personKey gateway (sealed in the control plane)
```

A profile is read when the sandbox is created: sand keeps the entries of the profile and `--mcp` in the sandbox
(`~/.sand/mcp.json`, names of secret variables only). A later change of the profile does not change the sandbox.
`sand mcp <sandbox>` writes the merged list again (the gateways and the repository files can change) and lists it.

## 6. The create call: `mcp` for a service (and the CLI)

`POST /v1/sandboxes` takes one more top-level field, next to `harness` (built: not in `SandboxSpec`):

```json
{
  "name": "fix-1234",
  "harness": "claude",
  "mcp": {
    "servers": {
      "tracker": { "gateway": "default", "path": "/mcp/tracker" },
      "fixtures": { "command": "node", "args": ["tools/fixtures-mcp.js"] }
    },
    "repository": true
  }
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `mcp.servers` | map name→entry | The entries of the caller. The CLI sends the profile entries plus `--mcp` here. A service (orchestra) sends its own. A `gateway` entry may name any gateway. |
| `mcp.repository` | boolean | `false`: ignore `.sand/mcp.json`. Default `true`. |

- `secretEnv` and `secretHeaders` are refused in a create call of a service (a service sends no secrets into a
  sandbox). The CLI resolves them on the computer of the person and writes them with the files; they never go to
  the control plane.
- Sand stores `mcp` with the sandbox (without secret values), so a move or a start writes the same list again.
- A sandbox that a service made gets its own relay (rule 2 of 3.3) as now, plus the gateways.

## 7. Merge and precedence

Sand builds one list when it prepares the sandbox. Layers, from strong to weak:

| Order | Layer | Can be removed by a weaker layer? |
| --- | --- | --- |
| 1 | Catalog entries with `required: true`, `default: true` gateways, and `platform: true` relays | No |
| 2 | The sandbox's own service relay (rule 2, `via`) | No |
| 3 | The create call `mcp.servers` (profile + `--mcp`, or the service) | — |
| 4 | `.sand/mcp.json` of each repository | — |
| 5 | Catalog entries without `required` | — |

Rules:

1. One name, one server. The stronger layer wins the whole entry; fields are not merged.
2. An entry with `disabled: true` removes the name from the weaker layers. It cannot remove layer 1 or 2.
3. When a stronger layer replaces an entry of a weaker layer, sand prints a line: `mcp: "<name>" from <layer> replaces <layer>`.
4. A layer 3 or 4 entry with the name of a layer 1 or 2 entry is refused with a warning.
5. The written harness settings keep every server that sand did not write. Sand marks its own entries (it keeps the
   list of names in `~/.sand/mcp-written.json`) so it can remove an entry that left the list, and never a hand-made one.

Why the create call is stronger than the repository: the person or the service chose it for this sandbox. Why the
repository is stronger than the optional catalog: the project knows its tools better than a company default.

## 8. What sand writes

| Harness | File | Shape |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `mcpServers.<name>` (user scope, so every folder sees it) |
| OMP | `~/.omp/agent/mcp.json` | `mcpServers.<name>` |

A writer is one function: entry list → file text. Sand does not change a file that is not a JSON object (as now).

## 9. Steering to the gateway

- `sand mcp <sandbox>` lists the merged list: name, kind, layer, auth, "unattended" yes/no, "secret in sandbox"
  yes/no. Each line with a secret in the sandbox or `auth: "oauth"` ends with `(use the gateway: docs/mcp.md)`.
- With `gateway: "none"`, `sand mcp` and `docs/mcp.md` say once that the deployment has no gateway.
- `sand new` prints the warnings of 1.2, 1.3 and 1.5 once.
- `docs/mcp.md` (the user page) opens with this table:

| You want | Use |
| --- | --- |
| A remote server that needs your account (GitHub, Jira, Linear) | The gateway. Connect one time; every sandbox, also unattended. |
| A company server in the private network | The gateway, or a catalog `url` entry if it needs no credentials. |
| A tool of this repository | `.sand/mcp.json` with `command`. |
| A tool only you use | A `command` entry in your profile. |
| A remote server with OAuth and no gateway | A `url` entry with `auth: "oauth"`. Interactive sessions only. |
| A server with an API key and no gateway | `secretEnv` / `secretHeaders` in your profile. The key is in the sandbox. |

## 10. Not in this design

- MCP-2: harness settings owned by root, and stdio servers that cannot read harness secrets. Needs a second user in
  the image.
- OAuth callback forwarding to the browser of the person (for `auth: "oauth"` in a sandbox with no browser).
- Secrets held by the control plane for a server (a vault): use a gateway.
- Groups, teams or per-project catalogs on the server.

## 11. Delivery

1. Sand PR: the entry format, the writers, `.sand/mcp.json`, CLI profiles, `--mcp`, `sand mcp`, the warnings,
   `docs/mcp.md`. Gateway entries use the platform relays of PR #111.
2. Sand PR: `SAND_GATEWAYS` (the three auth kinds, `sand gateway login`), `SAND_MCP_SERVERS`, `mcp` in the create
   call, and the deploy profile key `gateway` with `"none"` and an external gateway.
3. Sand: `gateway: "bundled"` in the deploy (removed in 0.19.0: switchboard deploys alone, platform ADR 0008). Needs a switchboard release: `infra/switchboard.bicep` at a tag, and
   `switchboard:v<semver>` built into the deployment's ACR. Pin `v0.4.0` (toolbox `?load=`; v0.3.0 own Key Vault; `v0.1.0` did not publish; `v0.1.1` had a first-start race).

Notes from the build of PR 2:

- A `personKey` gateway uses the key of the person who owns the record, also for an `agent:` principal. Keys of an
  agent (`--as`) come with team agents.
- A create call with a `url` entry and the egress mode `deny` is refused; with `allow-list` the host is added.
- The sandbox view gives the CLI `mcpRelays` (the platform layer), `mcpGateways` (what it can reach) and `mcpCatalog`.

Notes from the build of PR 3 (history: the bundled gateway was removed in 0.19.0):

- A Bicep module path cannot be a parameter, thus the deploy writes a small Bicep file with the registry name and the
  pinned tag (`switchboardTemplate`, `SWITCHBOARD_VERSION` in `scripts/deployment-config.ts`) and deploys it as
  `<prefix>-switchboard`. The module prefix is `<prefix>-switchboard`.
- The second module step (the container app) runs after the image build of sand, so the roles of the first step have
  had time to work.
- Reused registrations (`entraApiClientId`): the script makes no registration, thus `bundled` needs
  `switchboard.apiClientId`. As the default with no `apiClientId`, the deploy makes no gateway and prints a note,
  so a deploy that worked before does not stop.
- Switchboard reads its seed (`switchboard.seedConfig`) on the first start only. Later changes go through its admin
  API (switchboard milestone 3).
