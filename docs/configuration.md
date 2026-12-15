# Configuration

This page lists configuration from `src/cli/main.ts`, `src/control/serve.ts` and `scripts/deployment-config.ts`. Do not put secret values in a deployment profile.

## The CLI

`src/client/config.ts` defines `~/.sand/config.json`. `docs/stable-surface.md` lists its stable keys. The file holds no secrets. Sand ignores keys it does not know.

| Key | What it does | Default |
| --- | --- | --- |
| `schema` | The file format number. | `1` |
| `omp.defaultModels` | Ordered `provider/model` defaults for OMP sessions. | Empty list. |
| `control.url` | The control-plane address. | Unset. |
| `control.clientId` | The control-plane API client ID. | Unset. |
| `control.tenantId` | The control-plane tenant ID. | Unset. |
| `control.scope` | The delegated API scope name. | `sand.use` |
| `entra.clientId` | The public client ID for CLI sign-in. | Unset. |
| `entra.tenantId` | The tenant ID for CLI sign-in. | `control.tenantId` |
| `azure.subscription` | The Azure subscription for direct Azure sandboxes. | Unset. |
| `azure.resourceGroup` | The resource group for direct Azure sandboxes. | Unset. |
| `azure.group` | The Azure sandbox group. | Unset. |
| `azure.region` | The Azure region. | Unset. |
| `azure.image` | The default Azure disk image. | `sand-base` |
| `profile` | The default profile of `sand new`. | Unset; no profile. |
| `profiles.<name>` | A profile: `backend`, `image`, `harness`, `env`, `mcpServers`, `feeds` (deprecated since 0.25.0, to be removed: feed names of the control plane's catalog; they change only the public feeds, a sandbox gets the feeds with a credential without them; see [package feeds](package-feeds.md#52-who-gets-which-feed)). Sand ignores the old key `credentials` (removed in 0.12.0). See [MCP servers](mcp.md#profiles). | Empty. |

`SAND_AZURE_SUBSCRIPTION`, `SAND_AZURE_RESOURCE_GROUP`, `SAND_AZURE_GROUP` and `SAND_AZURE_REGION` override the matching `azure` values.

Use these commands to view or change the file:

```sh
sand config
sand config models <provider/model>...
sand config control <address>
sand install --control <address>
```

`sand config` shows the current settings. `sand config models` replaces the ordered model list. `sand config control` and `sand install --control` fetch the control-plane setup and write it to the file.

`src/cli/main.ts`, `src/client/entra.ts`, `src/backends/azure-api.ts`, `src/backends/azure.ts`, `src/backends/docker.ts` and `src/link/frames.ts` read these Sand-specific environment variables:

| Variable | What it does | Default or fallback |
| --- | --- | --- |
| `SAND_HOME` | Sets the Sand data folder and install location. | `~/.sand` |
| `SAND_BACKEND` | Selects the default backend for `sand new`. | `docker` |
| `SAND_DOCKER` | Selects the Docker command. | `docker` |
| `SAND_DOCKER_BROKER` | Set to `0` to make local Docker sandboxes with no Docker commands (no broker container). | The broker is on. |
| `SAND_DOCKER_SOCKET` | Sets the engine socket on the engine host that the broker container uses. | `/var/run/docker.sock` |
| `SAND_CONTROL_TOKEN` | Supplies the control-plane Entra token. | Sand sign-in, then Azure CLI. |
| `SAND_AZURE_TOKEN` | Supplies the Azure API Entra token. | Sand sign-in, then Azure CLI. |
| `SAND_ENTRA_STORE` | Set to `file` to store the refresh token in `SAND_HOME` instead of the OS credential store. | OS credential store. |
| `SAND_ENTRA_AUTHORITY` | Sets the Microsoft Entra authority used for sign-in. | Public Microsoft Entra authority. |
| `SAND_AZURE_SUBSCRIPTION` | Overrides `azure.subscription`. | `config.json`; otherwise unset. |
| `SAND_AZURE_RESOURCE_GROUP` | Overrides `azure.resourceGroup`. | `config.json`; otherwise unset. |
| `SAND_AZURE_GROUP` | Overrides `azure.group`. | `config.json`; otherwise unset. |
| `SAND_AZURE_REGION` | Overrides `azure.region`. | `config.json`; otherwise unset. |
| `SAND_AZURE_ENDPOINT` | Overrides the Azure API endpoint. The code marks this as a test setting. | Endpoint derived from the region. |
| `SAND_AZURE_VNET_CONNECTION` | The VNet connection of the sandbox group for a direct Azure sandbox. | Unset; no VNet connection. |
| `SAND_DOCKER_DIAL_TTY` | Set to `1` to open the Docker exec stream of an Azure Docker host with a TTY. An open item of the Docker design; not for production. | No TTY. |
| `SAND_LINK_PROGRAM` | Sets the local `sand-link` executable. | Build output, next to `sand`, then `PATH`. |
| `SAND_UPDATE_FROM_CONTROL` | Makes an update use the control plane when `sand` runs from source. | Unset. |
| `SAND_LOADED` | Stops the installed loader from starting another version. The loader sets this value. | Unset. |
| `SAND_DEBUG` | Set to `1` to print an error stack trace. | No stack trace. |

The `SAND_CONTROL_TOKEN` and `SAND_AZURE_TOKEN` values are credentials. Do not copy token values into this page or a profile.

## The options of a sandbox

`src/cli/main.ts`, `src/backends/azure.ts` and `src/backends/docker.ts` define the sandbox options and their defaults.

| Option | What it changes | Default |
| --- | --- | --- |
| `--backend <kind>` | Selects `docker`, `azure` or the test-only `fake` backend. | `SAND_BACKEND`, then `docker`. |
| `--image <image>` | Selects the sandbox image. | Docker: `sand-base:latest`. Azure: `azure.image`, then `sand-base`. |
| `--harness <name>` | Sets the harness in the sandbox record. | Unset. A chat session uses `omp` if no harness is recorded. |
| `--from <path>` | Copies a local Git checkout into `/workspace/<folder>`. Repeat for more checkouts. | No checkouts. |
| `--env KEY=VALUE` | Sets an environment variable in the sandbox. Repeat for more variables. | No extra variables. |
| `--prompt <text>` | Starts the first prompt after creation. It needs `--harness`. | No prompt. |
| `--model <provider/model>` | Selects the first prompt's model. | For OMP with a control plane, the first available configured default; otherwise the harness default. |
| `--approval auto|ask` | Sets the initial OMP chat approval policy. It needs a control plane and `--harness omp`. | `auto` |
| `--max-time <time>` | Limits an initial in-sandbox turn. It does not cap a queued chat-session prompt. | No limit. |
| `--prompt-file <path>` | Uses the text of the file as the prompt. Do not use it with `--prompt`. | No prompt. |
| `--profile <name>` | Uses the defaults of a profile of `config.json`. A flag wins. | The `profile` of `config.json`. |
| `--no-profile` | Uses no profile. | — |
| `--mcp <server>=<JSON entry>` | Adds an MCP server to the sandbox. Repeat for more. See [MCP servers](mcp.md). | No extra servers. |
| `--feed <name>` | Deprecated since 0.25.0 (a warning; to be removed). Adds a public feed of the control plane's catalog; a feed with a credential needs no selection. See [package feeds](package-feeds.md#52-who-gets-which-feed). | The `feeds` of the profile and the catalog's defaults. |
| `--no-default-feeds` | Deprecated since 0.25.0 (a warning; to be removed). Leaves out the public feeds with `default: true` of the catalog. | The defaults apply. |

The credentials mode of a Docker sandbox has no option: it follows the control plane address. With a control plane at an `https://` address, the credentials are outside the sandbox; with no control plane or an `http://` one (the development of sand), they are inside. Azure control-plane sandboxes use credentials outside the sandbox always. The option `--credentials` was removed in 0.12.0 and gives an error. See [agent identities](agent-identity.md).

## The control plane

`src/control/serve.ts` defines service settings. `src/control/identity.ts`, `src/control/github/config.ts` and `infra/control.bicep` define conditional settings and deployment values. The `Required` column includes feature-specific conditions. `src/control/serve.ts` has the full list in its header comment; this table follows it.

| Variable | What it does | Required | Default | More |
| --- | --- | --- | --- | --- |
| `PORT` | Sets the listen port. | Optional | `8080` | [Control plane](control-plane.md) |
| `SAND_HOST` | Restricts the listen address. | Optional | All addresses. | [Control plane](control-plane.md) |
| `SAND_PUBLIC_URL` | Sets the address that sandboxes use for this service. | Optional | Address of the request. | [Control plane](control-plane.md) |
| `SAND_AUTO_RETIRE_HOURS` | Sets the hours with no activity before the service retires the compute of a cloud sandbox (the work stays). `0` turns it off. | Optional | `48` | [Session state](session-state.md) |
| `SAND_ENTRA_TENANT_ID` | Sets the Entra tenant for token checks and setup. | Required | None. | [Control plane](control-plane.md) |
| `SAND_ENTRA_CLIENT_ID` | Sets the API app client ID. | Required | None. | [Control plane](control-plane.md) |
| `SAND_ENTRA_SCOPE` | Sets the delegated API scope name. | Optional | `sand.use` | [Control plane](control-plane.md) |
| `SAND_ENTRA_IDENTIFIER_URIS` | Adds API identifier URIs excluded from identity tokens. Use a JSON array. | Optional | None. | [Service callers](service-callers.md) |
| `SAND_ALLOWED_USERS` | Lists admitted Entra object IDs as a non-empty JSON array. | Required | None. | [Control plane](control-plane.md#user-administration) |
| `SAND_ADMIN_USERS` | Lists administrator Entra object IDs as a JSON array. | Optional | Empty; administration is off. | [Control plane](control-plane.md#user-administration) |
| `SAND_CLI_CLIENT_ID` | Sets the public client ID used by `sand` sign-in and setup. | Optional | `SAND_WEB_CLIENT_ID`. | [Control plane](control-plane.md) |
| `SAND_WEB_CLIENT_ID` | Sets the web app client ID. | Optional | Unset; web sign-in is off. | [Web app](web.md) |
| `SAND_WEB_APP_DIR` | Sets the built web app folder. | Optional | Built `apps/sand-web/dist`, if present. | [Web app](web.md) |
| `SAND_WEB_ORIGINS` | Allows browser origins to call `/v1`. Use a JSON array of HTTPS origins. | Optional | Empty; cross-origin access is off. | [Service callers](service-callers.md) |
| `SAND_SERVICES` | Allows service callers and agent hosts. Use a JSON allow-list. An agent host has `"modes": ["agent-host"]` and `"agentHost": {"identities": [...]}`, and can have its own `relay` (not `platform`) for its run tools. With `"modes": ["agent-host", "app"]` the host also acts for people (R-7, [agent-host.md](agent-host.md#15-a-host-that-acts-for-a-person-r-7)). | Optional | Empty; service callers are off. | [Service callers](service-callers.md#agent-host) |
| `SAND_GATEWAYS` | The MCP gateways. Use a JSON array. | Optional | Empty; no gateway. | [MCP servers](mcp.md#gateways-for-the-operator) |
| `SAND_GATEWAY_KEY_<NAME>` | The key of a `sharedKey` gateway. secret: from the Key Vault (`gateway-key-<name>`). | Required for each `sharedKey` gateway. | None. | [MCP servers](mcp.md#gateways-for-the-operator) |
| `SAND_MCP_SERVERS` | The admin catalog of MCP servers for every sandbox. Use a JSON object. | Optional | Each gateway with `default: true`. | [MCP servers](mcp.md#gateways-for-the-operator) |
| `SAND_NOTIFY_TEAMS_URL` | Sets the deployment-wide Teams Workflows channel. secret: Key Vault `notify-teams-url`; enabled with profile `notifyTeams: true` or `--notify-teams`. | Optional | Unset; no shared channel. | [Elicitation](elicitation.md#36-notifications-teams-first) |
| `SAND_NOTIFY_HOSTS` | Allows Teams Workflows webhook hosts as a comma-separated DNS hostname list. | Optional | `logic.azure.com,powerplatform.com` | [Elicitation](elicitation.md#36-notifications-teams-first) |
| `SAND_NOTIFY_DELAY_SECONDS` | Sets the delay before a human-route request notification. | Optional | `120` | [Elicitation](elicitation.md#36-notifications-teams-first) |
| `SAND_PERSON_CLIENTS` | Lists app IDs that may request a person's token. | Required when `SAND_SERVICES` is non-empty; otherwise optional. | Unset; all apps are accepted when services are off. | [Service callers](service-callers.md) |
| `SAND_SERVICE_IMAGES` | Limits images that service callers can select. Use a JSON array. | Optional | Only the default image. | [Service callers](service-callers.md) |
| `SAND_SERVICE_GRANT_DAYS` | Sets the life of a service grant in days. | Optional | `90` | [Service callers](service-callers.md) |
| `SAND_SESSION_MAX_TIMEOUT_SECONDS` | The largest `limits.timeoutSeconds` of `POST /v1/sessions`. 60 to 2592000; another value stops the start. | Optional | `86400` | [Control plane](control-plane.md#session-deadline-and-turn-limit) |
| `SAND_SESSION_MAX_TURNS` | The largest `limits.maxTurns` of `POST /v1/sessions`. 1 to 100000; another value stops the start. | Optional | `1000` | [Control plane](control-plane.md#session-deadline-and-turn-limit) |
| `SAND_PROVIDERS` | Sets accepted model providers as a comma-separated list. | Optional | `github-copilot,anthropic` | [Control plane](control-plane.md) |
| `SAND_DEFAULT_MODEL` | Sets ordered default models as a comma-separated list. | Optional | None. | [Control plane](control-plane.md) |
| `SAND_MAX_CONTEXT_WINDOW` | Sets the largest context window (tokens) of a model in a sandbox. A model with a larger window gets this window. `400k` is permitted. `0` or `off` removes the limit. | Optional | `400000` | [Control plane](control-plane.md) |
| `SAND_SEAL_KEY` | Encrypts stored provider logins. 32 bytes, base64. secret: from the Key Vault. | Required | None. | [Control plane](control-plane.md) |
| `SAND_DB` | Sets the SQLite file path. | Optional; required with `SAND_REPLICA_ACCOUNT`. | In-memory database. | [Control plane](control-plane.md) |
| `SAND_DB_HOST`, `SAND_DB_PORT`, `SAND_DB_USER`, `SAND_DB_PASSWORD`, `SAND_DB_NAME`, `SAND_DB_TLS` | Removed with the PostgreSQL store. The service refuses to start if one of them is set ("PostgreSQL is no longer supported; Sand uses SQLite with Litestream."). | Must be unset. | Unset. | [Upgrade](upgrade.md) |
| `SAND_DB_ACCEPT_BEHIND` | Accepts, for one start, a restored SQLite copy that is behind the handover record with this number (the number is in the log line `BehindHandover`). Remove it after the start. | Optional, with replication; a positive integer, else no start. | Unset; a copy behind the record does not become the writer. | [Control plane](control-plane.md) |
| `SAND_DB_ROLE` | Sets the SQLite replica role to `reader` or `writer`. | Optional, with replication. | `writer` | [Control plane](control-plane.md) |
| `SAND_REPLICA_ACCOUNT` | Enables SQLite replication to Blob Storage. | Optional; needs `SAND_DB`. | Unset; no replication. | [Control plane](control-plane.md) |
| `SAND_REPLICA_CONTAINER` | Sets the replica container. | Optional, with replication. | `sqlite` | [Control plane](control-plane.md) |
| `SAND_REPLICA_PATH` | Sets the replica path. | Optional, with replication. | `control` | [Control plane](control-plane.md) |
| `SAND_REPLICA_SYNC_INTERVAL` | Sets the time between replica syncs. | Optional, with replication. | `1s` | [Control plane](control-plane.md) |
| `SAND_REPLICA_ENDPOINT` | Sets the storage endpoint for Azurite. | Optional; Azurite only. | Unset. | [Control plane](control-plane.md) |
| `LITESTREAM_REPLICA_URL` | Sets the replica URL for Litestream readers. | Required for a reader copy. | Unset. | [Control plane](control-plane.md) |
| `LITESTREAM_AZURE_ACCOUNT_KEY` | Supplies the Azurite emulator account key. secret: from the Key Vault; emulator only. | Optional; Azurite only. | Unset. | [Control plane](control-plane.md) |
| `SAND_AZURE_SUBSCRIPTION` | Selects the Azure subscription for cloud sandboxes. | Required with the Azure backend. | Unset; no cloud backend. | [Agent identities](agent-identity.md) |
| `SAND_AZURE_RESOURCE_GROUP` | Selects the Azure resource group. | Required with the Azure backend. | Deployment resource group. | [Agent identities](agent-identity.md) |
| `SAND_AZURE_GROUP` | Selects the Azure sandbox group. | Required with the Azure backend. | Unset; no cloud backend. | [Agent identities](agent-identity.md) |
| `SAND_AZURE_REGION` | Selects the Azure sandbox region. | Required with the Azure backend. | Deployment region. | [Agent identities](agent-identity.md) |
| `SAND_AZURE_IMAGE` | Sets the default cloud disk image. | Optional | `sand-base` | [Agent identities](agent-identity.md) |
| `SAND_IDENTITIES` | Defines agent identities and their policies as JSON. An identity can have `tokenAudiences: { allow?, deny? }`. | Optional | Unset; no sandbox identity. | [Agent identities](agent-identity.md) |
| `SAND_TOKEN_AUDIENCE_DENY` | Lists, as a JSON array, the audiences that no sandbox gets a token of its identity for (for example `api://<Agent Plane app ID>`). | Optional | Unset; each audience but Sand's own API. | [Token audiences](agent-identity.md#token-audiences) |
| `SAND_MIN_CLIENT` | Sets the oldest accepted CLI version. | Optional | All versions. | [Stable surface](stable-surface.md) |
| `SAND_RELEASE_ACCOUNT` | Selects Blob Storage for CLI releases. | Optional | Unset; no release source. | [Release](release.md) |
| `SAND_RELEASE_CONTAINER` | Selects the release container. | Optional, with `SAND_RELEASE_ACCOUNT`. | `releases` | [Release](release.md) |
| `SAND_SESSION_FILES_ACCOUNT` | Selects Blob Storage for the session state outside the sandboxes. | Optional | Unset; the control plane keeps no session files and the bridge mirror is off. | [Session state](session-state.md) |
| `SAND_SESSION_FILES_CONTAINER` | Selects the session files container. | Optional, with `SAND_SESSION_FILES_ACCOUNT`. | `sessions` | [Session state](session-state.md) |
| `SAND_SESSION_FILES_DIR` | Selects a local folder for the session files instead of Blob Storage. | Optional | Unset. | [Session state](session-state.md) |
| `SAND_RELEASE_DIR` | Selects a local release folder instead of Blob Storage. | Optional | Unset. | [Release](release.md) |
| `SAND_LINK_KEY` | Sets the service connection key. 64 hexadecimal characters. secret: from the Key Vault. | Required when terminals are enabled. | No terminals without a key. | [Web app](web.md) |
| `SAND_LINK_KEY_FILE` | Sets a key file instead of `SAND_LINK_KEY`. The service creates a missing file. | Optional alternative for terminals. | Unset. | [Web app](web.md) |
| `PLATFORM_STATUS_KEY` | Sets the key of the status endpoint for the platform dashboard (platform ADR 0009), 64 hexadecimal characters. A separate iroh key, not `SAND_LINK_KEY`. secret: a Container Apps secret from the `poc` secret of the same name. | Optional, with `PLATFORM_DASHBOARD_IDS`. | Unset; no status endpoint. Also off when the package `@number0/iroh` cannot load. | [Deploy with GitHub Actions](deploy-github-actions.md) |
| `PLATFORM_DASHBOARD_IDS` | Lists the endpoint IDs of the dashboard that may ask for the status, with commas. The dashboard dials only while a person looks, so it does not wake a service that sleeps. | Optional, with `PLATFORM_STATUS_KEY`. | Unset; no status endpoint. | [Deploy with GitHub Actions](deploy-github-actions.md) |
| `SAND_GITHUB_CLIENT_ID` | Enables the Git proxy for one GitHub host. | Optional; required for `SAND_GITHUB_APP_ID`. | Unset; no Git proxy. | [Git access](git.md) |
| `SAND_GITHUB_CLIENT_SECRET` | Supplies the GitHub App client secret when refresh needs it. secret: from the Key Vault. | Optional. | Unset. | [Git access](git.md) |
| `SAND_GITHUB_HOST` | Sets the Git host for the proxy. | Optional | Public GitHub host. | [Git access](git.md) |
| `SAND_GITHUB_API` | Sets the GitHub REST API endpoint. | Optional | Public GitHub API; otherwise derived from `SAND_GITHUB_HOST`. | [Git access](git.md) |
| `SAND_GITHUB_APP_ID` | Enables installation tokens for agent Git policies. | Optional; needs `SAND_GITHUB_CLIENT_ID` and `SAND_GITHUB_APP_KEY`. | Unset. | [Git access](git.md) |
| `SAND_GITHUB_APP_KEY` | Gives the Key Vault key identifier, not the private key. | Required with `SAND_GITHUB_APP_ID`. | Unset. | [Git access](git.md) |
| `SAND_GIT_REPOSITORIES` | The repository list of the deployment: JSON `{ "read": [patterns], "write": [patterns], "outside": "ask" \| "deny" }`. The Git proxy refuses a repository outside it. | Optional | Unset; no limit (each repository that a login can read). | [Repository approvals](repository-approvals.md) |
| `SAND_FEEDS` | The package feed catalog of the deployment: JSON, feed name to entry. No secret. A catalog that is not valid, two feeds on the same host and path, or a name in `identities[].feeds` that it does not have: no start. | Optional | Unset; no feeds. | [Package feeds](package-feeds.md) |
| `SAND_KEY_VAULT_URL` | The Key Vault of the deployment (`https://<vault>.vault.azure.net/`). The service reads the `secret` sources of `SAND_FEEDS` from it with its own identity. The deploy sets it when `feeds` is set. | Required when `SAND_FEEDS` names a secret. | Unset; no secret source. | [Package feeds](package-feeds.md#6-the-credential-sources) |
| `SAND_AZURE_DEVOPS_ORGS` | Enables the Git proxy for these Azure DevOps organizations, with commas. The login is the person's Entra token (on-behalf-of flow of the API app, with the federated credential of the service identity; no secret). | Optional; required for `SAND_AZURE_DEVOPS_GIT_CLIENT_ID`. | Unset; no Git proxy for Azure DevOps. | [Azure DevOps](azure-devops-design.md) |
| `SAND_AZURE_DEVOPS_GIT_CLIENT_ID` | The client ID of the managed identity that is the default Git credential of the agent identities with an Azure DevOps Git policy. The container app must have that identity. | Optional; needs `SAND_AZURE_DEVOPS_ORGS`. | Unset; an agent identity with an Azure DevOps Git policy and no named `gitApps` credential gets no Git access. | [Agent identities](agent-identity.md#a-managed-identity-as-an-agent-identity) |
| `SAND_DOCKER_HOSTS` | `0` turns off the Docker host sandboxes of cloud sandboxes. | Optional | On. | [Docker design](docker-design.md) |
| `SAND_DOCKER_HOST_CPUS` | The CPUs of one Docker host sandbox. | Optional | `2` | [Docker design](docker-design.md) |
| `SAND_DOCKER_HOST_MEMORY_MB` | The memory of one Docker host sandbox, in MB. | Optional | `4096` | [Docker design](docker-design.md) |
| `SAND_DOCKER_HOST_DISK_GB` | The disk of one Docker host sandbox, in GB. | Optional | `40` | [Docker design](docker-design.md) |
| `SAND_DOCKER_HOST_IDLE_MINUTES` | The minutes with no tunnel and no running container before the service stops a Docker host. | Optional | `30` | [Docker design](docker-design.md) |
| `SAND_DOCKER_HOST_IMAGE` | The disk image of a Docker host (recipe 17 or later). A sandbox made with an image of its own (`sand new --image`) gets a Docker host on that image instead. | Optional | `SAND_AZURE_IMAGE` | [Docker design](docker-design.md) |
| `SAND_DOCKER_BUILDKIT_IMAGE` | The BuildKit image of the Docker hosts, by digest (the mirror of the deployment). | Optional | Unset; the pinned image (preloaded on Azure, else Docker Hub). | [Docker design](docker-design.md) |
| `SAND_DOCKER_TUNNEL` | `exec` or `relay`: `relay` sends the Docker tunnel clients through the relay in the VNet. `exec` is the rollback of the relay. | Optional | `exec` | [Docker design](docker-design.md) |
| `SAND_DOCKER_RELAY_URL` | The `http://` address of the relay; its host is one of `SAND_DOCKER_RELAY_ADDRESSES`. | Required with `SAND_DOCKER_TUNNEL=relay`. | Unset. | [Docker design](docker-design.md) |
| `SAND_DOCKER_RELAY_ADDRESSES` | The private addresses that the relay can have, with commas. The egress rules name them. | Required with `SAND_DOCKER_TUNNEL=relay`. | Unset. | [Docker design](docker-design.md) |
| `SAND_DOCKER_RELAY_TOKEN` | The master secret of the relay, 16 to 512 visible ASCII characters: the control plane derives a relay grant token for each grant from it (HMAC-SHA256); it is in no egress rule. secret: from the Key Vault (`relay-token`). | Required with `SAND_DOCKER_TUNNEL=relay`. | Unset. | [Docker design](docker-design.md) |
| `SAND_DOCKER_RELAY_ID` | The resource ID of the relay's container group. With it, the service starts the relay at the first connect and stops it at the end of the last grant. Needs `SAND_AZURE_SUBSCRIPTION`. | Optional, with the relay. | Unset; the relay runs all the time. | [Docker design](docker-design.md) |
| `SAND_AZURE_VNET_CONNECTION` | The VNet connection of the sandbox group. New sandboxes and Docker hosts are made in it. | Optional, with the relay. | Unset. | [Docker design](docker-design.md) |
| `AZURE_CLIENT_ID` | Selects the user-assigned identity of the service for the Azure SDK and Litestream. `infra/control.bicep` sets it to the client ID of `<prefix>-control-id`. | Required in Azure. | Unset; `DefaultAzureCredential` picks. | [Control plane](control-plane.md) |

In Azure, `infra/control.bicep` injects these secrets as Key Vault references: `SAND_SEAL_KEY` (`seal-key`, always), `SAND_LINK_KEY` (`link-key`, with the web app), `SAND_DOCKER_RELAY_TOKEN` (`relay-token`, with `dockerRelay`) and each `SAND_GATEWAY_KEY_<NAME>` (`gateway-key-<name>`). `PLATFORM_STATUS_KEY` is a Container Apps secret. The deploy makes `seal-key`, `link-key` and `relay-token` only when they are not there. Configure the optional `SAND_GITHUB_CLIENT_SECRET` and the emulator key separately; the profile does not hold them. The PostgreSQL store is removed: there is no `SAND_DB_PASSWORD` (a set value stops the service).

## The deploy profile

`scripts/deployment-config.ts` defines profile keys, flags and defaults. `scripts/deploy-control.ts` maps deployment values to the service. `infra/control.bicep` sets the runtime variables.

A profile holds no credentials. `githubAppKey` is a Key Vault key identifier, not private-key data. Unknown profile keys stop the script. The script merges defaults, the profile, then explicit flags. `--config <path>` selects the profile; it is not a profile key. Rows with `—` in the first column are flags only: a profile cannot hold them. The removed keys `githubBot` (0.17.0) and `switchboard` (0.19.0) stop the deploy with a note.

| Profile key | Flag | Default | Runtime variable, when set |
| --- | --- | --- | --- |
| `subscription` | `--subscription` | Required. | `SAND_AZURE_SUBSCRIPTION` when `sandboxGroup` is set. |
| `resourceGroup` | `--resource-group` | Required. | `SAND_AZURE_RESOURCE_GROUP` when `sandboxGroup` is set and `sandboxResourceGroup` is absent. |
| `registry` | `--registry` | Required. | — |
| `location` | `--location` | Resource-group location. | `SAND_AZURE_REGION` when `sandboxGroup` is set and `sandboxRegion` is absent. |
| `prefix` | `--prefix` | `sand` | `SAND_PUBLIC_URL` is derived from the prefix. |
| `appName` | `--app-name` | `sand-control-plane` | — |
| `entraApiClientId` | `--entra-api-client-id` | Unset; create an API app. | `SAND_ENTRA_CLIENT_ID` |
| `entraCliClientId` | `--entra-cli-client-id` | Unset; create a CLI app. | `SAND_CLI_CLIENT_ID` |
| `entraScope` | `--entra-scope` | `sand.use` | `SAND_ENTRA_SCOPE` |
| `allowedUsers` | `--allowed-users` | Required, non-empty array. | `SAND_ALLOWED_USERS` |
| `budgetAmount` | `--budget-amount` | Unset; no budget. | — |
| `budgetEmail` | `--budget-email` | Unset; required with a budget. | — |
| `adminUsers` | `--admin-users` | Empty array. | `SAND_ADMIN_USERS` |
| `budgetStartDate` | `--budget-start-date` | First day of the current month, when a budget is set. | — |
| `budgetEndDate` | `--budget-end-date` | Ten years after the start date, when a budget is set. | — |
| `store` | `--store` | `sqlite`, the only value; `postgres` fails (the PostgreSQL store is removed). | `SAND_DB`, `SAND_REPLICA_*` |
| `syncInterval` | `--sync-interval` | `1s` | `SAND_REPLICA_SYNC_INTERVAL` |
| `minReplicas` | `--min-replicas` | `0` | — |
| `githubClientId` | `--github-client-id` | Empty. | `SAND_GITHUB_CLIENT_ID` |
| `githubAppId` | `--github-app-id` | Empty. | `SAND_GITHUB_APP_ID` |
| `githubAppKey` | `--github-app-key` | Empty. | `SAND_GITHUB_APP_KEY` |
| `azureDevOpsOrgs` | `--azure-devops-orgs` | Empty; no Git proxy for Azure DevOps. A text of organization names with commas. The deploy makes the federated credential of the service identity on the API app (the on-behalf-of flow). | `SAND_AZURE_DEVOPS_ORGS` |
| `azureDevOpsGitIdentity` | `--azure-devops-git-identity` | `false`. With `true`, the deploy makes the managed identity `<prefix>-ado-git-id` and gives it to the service. Needs `azureDevOpsOrgs`. | `SAND_AZURE_DEVOPS_GIT_CLIENT_ID` (its client ID) |
| `feeds` | `--feeds` | Unset; no feeds. A JSON object, feed name to entry; the deploy checks it as the service does, and adds the ID path of each Azure Artifacts feed with a credential to its `paths` (read with your Azure DevOps token; no change in Azure DevOps). | `SAND_FEEDS` |
| `feedsIdentity` | `--feeds-identity` | `false`. With `true`, the deploy makes the managed identity `<prefix>-feeds-id` and gives it to the service, and shows its client ID and the steps in Azure DevOps. Name it in a feed as `credential.agent.managedIdentity`. The deploy also gives the service each managed identity that the catalog names, and stops if a secret that the catalog names is not in the Key Vault. | The container app identity |
| `gitRepositories` | `--git-repositories` | Unset; no limit (with a Git host, the deploy writes a warning). A JSON object `{ read, write, outside }`. | `SAND_GIT_REPOSITORIES` |
| `sandboxGroup` | `--sandbox-group` | Empty; no cloud sandboxes. | `SAND_AZURE_GROUP` |
| `sandboxResourceGroup` | `--sandbox-resource-group` | `resourceGroup` | `SAND_AZURE_RESOURCE_GROUP` |
| `sandboxRegion` | `--sandbox-region` | `location` | `SAND_AZURE_REGION` |
| `sandboxImage` | `--sandbox-image` | `sand-base` | `SAND_AZURE_IMAGE` |
| `identities` | `--identities` | Unset; no agent identities. | `SAND_IDENTITIES` |
| `releaseDir` | `--release-dir` | Unset; download or build a release. | — |
| `services` | `--services` | Unset; no service callers. | `SAND_SERVICES` |
| `personClients` | `--person-clients` | Unset. | `SAND_PERSON_CLIENTS` |
| `gateway` / `gateways` | `--gateway` | No gateway. A gateway object `{ url, auth, ... }` of a gateway that runs already (for example a Switchboard deployed from its own repository), or `"none"`. `"bundled"` was removed in 0.19.0 and stops the deploy. | `SAND_GATEWAYS`, `SAND_GATEWAY_KEY_<NAME>` |
| `mcpServers` | `--mcp-servers` | Unset. | `SAND_MCP_SERVERS` |
| `notifyTeams` | `--notify-teams` | `false`; with `true`, create Key Vault secret `notify-teams-url` before deploy. | `SAND_NOTIFY_TEAMS_URL` (secret reference) |
| `webOrigins` | `--web-origins` | Unset; no cross-origin access. | `SAND_WEB_ORIGINS` |
| `tokenAudienceDeny` | `--token-audience-deny` | Unset; no deployment-wide deny. A JSON array of 1 to 50 audiences. | `SAND_TOKEN_AUDIENCE_DENY` |
| `noRelease` | `--no-release` | `false` | — |
| `noWeb` | `--no-web` | `false` | Omits `SAND_WEB_CLIENT_ID` and `SAND_LINK_KEY`. |
| `appsOnly` | `--apps-only` | `false` | — |
| — | `--skip-entra` | `false`. Reuse mode only (needs `entraApiClientId`, `entraCliClientId` and `entraScope`): no Microsoft Graph call, no check or change of the registrations, the blueprint credentials or the Azure DevOps credential. For a sign-in with no Graph permission, after one deploy without it. | — |
| — | `--build local` | Unset: the images (`sand-control:<tag>`, and `iroh-relay:<version>-<digest>` with `dockerRelay`) must be in the registry (CI pushes them), else the deploy stops before a change. `local`: build a missing image with the local `docker buildx` (linux/amd64) and push it. No other value. No ACR Task. | — |
| `baseImage` | `--base-image` | `false` | — |
| `baseImageIfNeeded` | `--base-image-if-needed` | `false` | — (the disk image only when the newest one has an older recipe or there is none) |
| `baseImageRef` | `--base-image-ref` | Unset: the platform builds the disk image from the source (`aca --source`). An image by digest (`<registry>/<repository>@sha256:<digest>`, public, of the recipe of the checkout): `baseImage`, `baseImageIfNeeded` and `stageImage` make the disk image from it (`aca --image`). The deploy-poc workflow gives the digest of `ghcr.io/<owner>/sand-base`. Empty is unset. | — |
| `stageImage` | `--stage-image` | Unset. A name (not the name of `sandboxImage`): the deploy only makes a disk image of the checkout under that name (as `baseImage`, with the labels `sand.recipe` and `sand.version`) and stops: no other step, no change of the service or its settings. Test it with `sand new --image <name>`. Needs `sandboxGroup`. See "Test a new disk image before everyone gets it" in [Deploy to a new tenant](deploy-new-tenant.md). | — (no setting changes; `SAND_AZURE_IMAGE` keeps the default name) |
| `dockerRelay` | `--docker-relay` | `false` | `SAND_DOCKER_TUNNEL=relay`, `SAND_DOCKER_RELAY_URL`, `SAND_DOCKER_RELAY_ADDRESSES`, `SAND_DOCKER_RELAY_TOKEN`, `SAND_DOCKER_RELAY_ID`, `SAND_AZURE_VNET_CONNECTION` (the relay for Docker; needs `sandboxGroup`) |
| `relayAddressSpace` | `--relay-address-space` | `10.61.0.0/16` | — (the VNet of the relay; a /16 to a /23) |
| `buildkitMirror` | `--buildkit-mirror` | `false`. With `true`, a copy of the pinned BuildKit image in the registry of the deployment, which the Docker hosts pull first (an Azure Docker host of recipe 29 or later loads the preloaded image and pulls neither). See "The mirror of the builder image" in [Docker design](docker-design.md). | `SAND_DOCKER_BUILDKIT_IMAGE` |
| `diskIdentity` | `--disk-identity` | — | — (obsolete since 0.12.3, no effect: the platform builds the disk image from the source, with no pull) |

For `services`, a profile entry uses one `mode`; the deploy script writes the runtime `modes` array. See [service callers](service-callers.md).

## The egress modes of a Docker sandbox

`open` allows each host. `deny` allows only hosts in the egress rules. `allow-list` also allows hosts in `allowHosts`. Modes other than `open` need the credentials outside (a control plane at an `https://` address). Azure does not support `allow-list` yet. See [the egress modes of a Docker sandbox](agent-identity.md#the-egress-modes-of-a-docker-sandbox).
