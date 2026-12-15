# MCP servers

Sand writes the MCP servers of a sandbox into the settings of each harness (`~/.omp/agent/mcp.json` and
`~/.claude.json` in the sandbox). You declare a server one time, in one format, and every harness gets it.

## Which way to use

| You want | Use |
| --- | --- |
| A remote server that needs your account (GitHub, Jira, Linear) | The MCP gateway of your deployment. Connect your account one time in the gateway; every sandbox can use it, also an unattended agent. No secret is in the sandbox. |
| A company server in the private network | The gateway. |
| A tool of one repository | `.sand/mcp.json` in the repository, with `command`. |
| A tool that only you use | A `command` entry in your profile. |
| A remote server with OAuth and no gateway | A `url` entry with `"auth": "oauth"`. Interactive sessions only: the harness signs in inside the sandbox and keeps the token there. |
| A server with an API key and no gateway | `secretEnv` or `secretHeaders` in your profile. The key is in the sandbox. |

Prefer the gateway. It keeps the credentials outside the sandbox, it works for agents that run with no person, and
your connections stay when a sandbox goes away.

## Where servers come from

Sand merges these layers. A stronger layer wins the whole entry of a name.

| Order | Layer | Where |
| --- | --- | --- |
| 1 | Platform | The required entries of the admin catalog (by default: the gateways with `default: true`), the platform relays, and the service that made the sandbox. You cannot remove or replace them. |
| 2 | Sandbox | Your profile and `--mcp`, when you make the sandbox. |
| 3 | Repository | `/workspace/<folder>/.sand/mcp.json` of each repository in the sandbox. With two files that have a name, the first folder (sorted) wins. |
| 4 | Admin catalog | The entries of `SAND_MCP_SERVERS` without `required`. An entry with `"required": true` is in the platform layer. |

An entry `{ "disabled": true }` removes the name from the weaker layers (not from the platform layer).

Sand keeps a server that it did not write. It removes a server that it wrote before and that left the list.

`sand mcp <name>` writes the list again and shows it: name, kind, layer, target, and notes ("needs a person",
"secret in the sandbox"). `sand agent`, `sand chat` and `sand new` write it too.

## The entry

The key is the name of the server: `a-z`, `0-9` and `-`, at most 40, starting with a letter. An entry has exactly
one of `gateway`, `command` and `url`. Each kind can have `"harness": ["omp"]` (or `"claude"`) to give it to only
these harnesses.

### `gateway`

```json
{ "gateway": "switchboard" }
{ "gateway": "switchboard", "path": "/mcp/jira" }
{ "gateway": "default", "tools": ["github__get_me", "github__*issue*"] }
```

| Field | Meaning |
| --- | --- |
| `gateway` | The name of a gateway of the deployment. |
| `path` | The path under the gateway. Default `/mcp`. |
| `tools` | Patterns for the harness tool list (`*` is any text; at most 100). Not set: only search tools. With `enforce: true`, Sand also limits calls at the control-plane relay. |
| `enforce` | For session entries (`POST /v1/sessions`). `true`: the control-plane relay refuses calls outside stored `tools` patterns. Default `false`. |

Sand writes a URL on the control plane (`<control>/relay/<gateway><path>`), with no token: the egress proxy adds the
sandbox token outside the sandbox, and the control plane adds the credential of the gateway. It needs a control plane
with the credentials outside: for a Docker sandbox, a control plane at an `https://` address (always true for a cloud sandbox).

A sandbox reaches every gateway of `SAND_GATEWAYS`, the platform relays, and the service that made it
(`docs/service-callers.md`, "Relay"). A gateway that the sandbox cannot reach is not written, with a warning.
`sand gateway` lists the gateways of the deployment.

#### Tools of a gateway (the toolbox)

A gateway can have hundreds of tools. Sand sends the `tools` patterns of the entry as `?load=<pattern>,<pattern>` on
the URL. Switchboard (v0.4.0 and later) then lists only the tools that match, plus two search tools:
`tool_search(query, limit)` finds the other tools that the rules allow, and `call_tool(name, arguments)` calls one of
them. With no `tools`, the harness gets only the two search tools. The rules of the gateway decide first: a pattern
never gives a tool that the rules refuse.

Entries of one name for the same gateway and path join their `tools`, also with a platform entry. Thus a profile
loads tools of the platform gateway `default` with an entry of the same name:

```json
{ "mcpServers": { "default": { "gateway": "default", "tools": ["github__get_me", "github__*issue*"] } } }
```

A repository can add tools the same way in `.sand/mcp.json`. An entry for another gateway or path still replaces the
weaker entry of its name (and cannot replace a platform entry).

An entry can set `enforce: true` to make the patterns a control-plane rule. Sand checks each `tools/call` against the
stored patterns, including the tool named by `call_tool`; it does not trust `?load=`. Patterns from all session entries
for the gateway are combined. No patterns refuses every tool call; `tool_search` stays available. `GET /v1/version`
lists `mcp-tool-enforcement` in `features`.

omp waits 250 ms for the MCP servers at the start of a session by default. Sand sets `mcp.startupTimeoutMs` to
30000 in `~/.omp/agent/config.yml` (if it is not set, or if it has the old default 10000), so that the gateway tools are
in the first turn also when the gateway starts from zero replicas.

### `command`

```json
{ "command": "npx", "args": ["-y", "@acme/mcp-jira@1.4.2"], "env": { "JIRA_URL": "https://jira.acme.example" }, "secretEnv": ["JIRA_TOKEN"] }
```

| Field | Meaning |
| --- | --- |
| `command` | The program. It must be in the image, or be installed by the command (as `npx` does). |
| `args` | Arguments. |
| `env` | Plain variables. Sand refuses a value that looks like a token. |
| `secretEnv` | Names of secret variables. Sand reads each value from your environment when it writes the settings, and puts it in the sandbox. Not in a repository file. |
| `cwd` | The folder of the process (an absolute path). |
| `unattended` | `false`: the server needs a person, for example for a sign-in. |

### `url`

```json
{ "url": "https://mcp.example.com/mcp", "auth": "oauth" }
{ "url": "https://api.example.com/mcp", "auth": "header", "secretHeaders": { "authorization": "EXAMPLE_TOKEN" } }
```

| Field | Meaning |
| --- | --- |
| `url` | `https://`, or `http://`. No user or password. |
| `transport` | `http` (default, streamable HTTP) or `sse`. |
| `auth` | `none` (default), `oauth` (the harness signs in; a person must be there), or `header`. |
| `secretHeaders` | With `auth: "header"`: header → name of a variable with the value (for example `Bearer ...`). Not in a repository file. |

The sandbox must reach the host. A sandbox with closed egress needs the host in its allow list.

## Secrets

Sand never stores a secret value in `config.json`, in a repository file, or in the record of the sandbox. A
profile names the variable; sand reads it from the environment of `sand` when it writes the settings. If the variable
is not set at a later write (`sand agent`, `sand mcp`), the server keeps the entry that the sandbox has. `sand new`
stops when a variable is missing.

A secret in the sandbox can be read by the agent and by every program in the sandbox. Sand warns each time.

## Unattended agents

`sand new --prompt` runs an agent with no person. Sand warns for each server that needs a sign-in (`auth: "oauth"`, or
`unattended: false`): the agent cannot use it. Use the gateway for those servers.

## Profiles

A profile is a named set of defaults for `sand new`, in `~/.sand/config.json`. A flag of `sand new` wins.

```json
{
  "profile": "work",
  "profiles": {
    "work": {
      "backend": "azure",
      "harness": "omp",
      "mcpServers": {
        "jira": { "gateway": "switchboard", "path": "/mcp/jira" }
      }
    },
    "local": {
      "backend": "docker",
      "env": { "TZ": "UTC" },
      "mcpServers": {
        "notes": { "command": "/usr/local/bin/notes-mcp" },
        "github": { "command": "github-mcp-server", "args": ["stdio"], "secretEnv": ["GITHUB_PERSONAL_ACCESS_TOKEN"] }
      }
    }
  }
}
```

| Key | Meaning |
| --- | --- |
| `profile` | The default profile of `sand new`. |
| `profiles.<name>.backend`, `.image`, `.harness` | Defaults for the flags of the same name. (`.credentials` was removed in 0.12.0; sand ignores it.) |
| `profiles.<name>.env` | Plain variables, as `--env`. |
| `profiles.<name>.mcpServers` | MCP entries. |

```sh
sand profile                                   # list; * marks the default
sand profile use work                          # the default of sand new
sand profile use --off                         # no default
sand profile set local backend docker
sand profile set local env.TZ UTC
sand profile mcp add work jira '{"gateway":"switchboard","path":"/mcp/jira"}'
sand profile mcp rm work jira
sand new box --profile local                   # one sandbox with this profile
sand new box --no-profile
sand new box --mcp 'tool={"command":"my-tool"}'
```

`sand new` keeps the entries of the profile and `--mcp` in the sandbox (`~/.sand/mcp.json`, with no secret values).
A later change of the profile does not change the sandbox.

## A repository file

`.sand/mcp.json` at the root of a repository:

```json
{
  "mcpServers": {
    "db": { "command": "uv", "args": ["run", "tools/db-mcp.py"], "cwd": "/workspace/api" },
    "jira": { "disabled": true }
  }
}
```

No `secretEnv` and no `secretHeaders`: a repository holds no secrets. A file with an error is ignored, with a warning.
Claude Code still reads its own `.mcp.json`; sand does not change that file.

## Gateways (for the operator)

`SAND_GATEWAYS` on the control plane is a JSON array of gateways. A gateway is a relay with no service identity:
every sandbox with the credentials outside reaches `<control>/relay/<name>/*`, and the control plane adds the
credential of the gateway. Any MCP gateway fits: switchboard, the LiteLLM MCP gateway, or another.

```json
[
  { "name": "switchboard", "url": "https://switchboard.example.com", "auth": { "kind": "entra", "audience": "api://<switchboard API app ID>" }, "default": true },
  { "name": "litellm", "url": "https://litellm.example.com", "auth": { "kind": "personKey", "header": "x-litellm-api-key", "prefix": "Bearer ", "login": "https://litellm.example.com/ui" } }
]
```

| Field | Meaning |
| --- | --- |
| `name` | `a-z`, `0-9` and `-`. Unique, and not the name of a service relay. |
| `url` | `https://`, no user, password, query or fragment. |
| `mcpPath` | The MCP endpoint under `url`. Default `/mcp`. |
| `auth` | How sand proves the call (below). |
| `default` | `true`: every sandbox gets the gateway as a server of its name (when `SAND_MCP_SERVERS` is not set). |
| `identityHeaders` | Send `x-sand-principal`, `x-sand-user`, `x-sand-sandbox`, `x-sand-session`, `x-sand-labels`, `x-sand-request-id`, and `x-sand-policy` and `x-sand-profile` when the sandbox or its session has them ([service-callers.md](service-callers.md#the-switchboard-profile-of-a-session)). Default: `true` for `entra`, `false` else. |
| `tokenResources` | At most 4 Entra resources of the gateway's `entra` upstreams, for example Azure DevOps `499b84ac-1321-427f-aa17-267ca6975798`. A sandbox with an agent identity sends its own token for each one (below). Needs the identity headers. |

| `auth.kind` | Fields | What sand sends |
| --- | --- | --- |
| `entra` | `audience` | A token of sand's identity for `<audience>/.default`, and the identity headers. The gateway reads the owner from `x-sand-principal`. |
| `sharedKey` | `header`, `prefix` | One key of the deployment, from the variable `SAND_GATEWAY_KEY_<NAME>` (the name in upper case, `-` as `_`). The start fails without it. |
| `personKey` | `header`, `prefix`, `login` | The key of the person who owns the sandbox. The person stores it one time with `sand gateway login <name>`; the control plane keeps it sealed. With no key, a call gets `401`. |

`x-sand-principal` is the owner of the sandbox: `user:<object ID>`, or `agent:<identity>` for a sandbox with an agent
identity. Sand sets it; a sandbox cannot. In this version a `personKey` gateway uses the key of the person for both.

#### Agent identities and the gateway

Entra has no on-behalf-of exchange for an app token. Thus a gateway cannot turn sand's token into the agent
identity's token for Azure DevOps or another Entra resource. The holder of the identity sends that token: for a
sandbox with an agent identity, sand gets a token of the identity for each resource in `tokenResources` and adds
`x-switchboard-upstream-token: <resource>=<token>` (one value for each resource, joined with `, `).

- The checks are the same as for the token endpoint of the sandbox: the person may use the identity, and an identity
  with `local: false` serves only a cloud sandbox. The audit has `identity.token` with `via: gateway:<name>` for each
  new token.
- A sandbox of a person gets no such header. A sandbox cannot set the header itself.
- A token that sand cannot get is left out, with a message in the log. The gateway then refuses only the tools of
  that resource (switchboard: `credential_missing`).
- The control plane does not start if a resource is the API of sand.

Switchboard checks the token: its signature, its tenant, its audience, and that it belongs to the agent identity of
the owner. For that it needs the list of agent identities, from its own deploy (not from Sand).

`SAND_MCP_SERVERS` is the admin catalog: a JSON object name → entry, for every sandbox. Entries cannot have secrets.
`"required": true` puts an entry in the platform layer. Not set: each gateway with `default: true`.

```json
{ "switchboard": { "gateway": "switchboard", "required": true }, "docs": { "url": "https://docs-mcp.example.com/mcp" } }
```

In a deploy profile (`scripts/deploy-control.ts`): `gateway` is one gateway object (its name is `default` unless it
has one, and it is `default: true`) or `"none"`; not set: no gateway. `gateways` is the long form (the array above);
`mcpServers` is the catalog. For a `sharedKey` gateway, put the key in the Key Vault of the deployment as the secret
`gateway-key-<name>` before the deploy.

### Switchboard as the gateway

Sand deploys no gateway. [Switchboard](https://github.com/nquandt/switchboard) is a product of its own: deploy it from
its repository (its `docs/deploy.md`), then give Sand its URL and audience:

```json
{
  "gateway": {
    "url": "https://<switchboard host>",
    "auth": { "kind": "entra", "audience": "api://<switchboard API app ID>" },
    "tokenResources": ["499b84ac-1321-427f-aa17-267ca6975798"]
  }
}
```

The identity of the control plane needs the app role `Switchboard.Relay` on the Switchboard API registration; Sand's
deploy does not give it. Switchboard's deploy owns its app registration, its seed, its secrets, its Azure DevOps
sidecar and its list of agent identities. README "Compatibility" gives the Switchboard version that Sand needs.

Before 0.19.0, `gateway: "bundled"` (the default) and the profile field `switchboard` deployed Switchboard with Sand.
They are removed: a profile with them stops the deploy with a message (`docs/upgrades/0.19.0.md`).

## Gateways (for a person)

```sh
sand gateway                       # the gateways, and your key for each personKey gateway
sand gateway login litellm         # store your key (a prompt, or standard input)
sand gateway logout litellm
```

Your key stays in the control plane, sealed. It never goes into a sandbox.

## A service

A service (or a person through the API) gives the servers of a new sandbox in the create call:

```json
{ "name": "fix-1234", "harness": "omp", "prepare": true, "mcp": { "servers": { "jira": { "gateway": "switchboard", "path": "/mcp/jira" } }, "repository": true } }
```

`mcp.servers` is the sandbox layer. No `secretEnv` and no `secretHeaders`. A `gateway` entry must name a gateway or a
relay with `"mcp": true`. `mcp.repository: false` ignores the `.sand/mcp.json` files. A `url` entry in a sandbox with
the egress mode `allow-list` adds its host to `allowHosts`; with `deny` the call is refused. The control plane keeps
`mcp` with the sandbox, thus new compute after a retirement gets it again.

A session with a new sandbox (`POST /v1/sessions` with `sandbox: { new: {} }`, for example from an agent host) takes
the same `mcp`, with the same rules (0.19.1 and later):

```json
{ "harness": "omp", "backend": "cloud", "sandbox": { "new": {} }, "mcp": { "servers": { "jira": { "gateway": "default", "tools": ["jira__*"] } } }, "instructions": "You are the release persona." }
```

With `sandboxId` (an existing sandbox), `mcp` gets 400 `invalid`: the sandbox keeps its own layers. The new sandbox
gets the MCP step of each cloud sandbox: the platform layer, the admin catalog and these servers. A gateway entry is
written only when the credentials of the sandbox are outside (a cloud backend with an egress proxy); the relay then
calls the gateway with `x-sand-principal` (`agent:<identity>` for an agent sandbox) and the agent tokens of the
gateway's `tokenResources` (see "Agent identities and the gateway"). `instructions` is in
[Agent host](agent-host.md), section 11.

## Moves

Before a move, `sand move` warns for each server that points to the local computer (`localhost`); it does not exist
at the destination. The servers of the layers move with the sandbox.
