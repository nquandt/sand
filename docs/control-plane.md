# The control plane

The control plane is one service for all engineers of a tenant. It keeps the
provider logins, keeps them fresh, and gives sandboxes access to models. The
code is in `src/control/`.

Local sandboxes work without it (decision DEC-6). It is necessary for shared
logins and for cloud sandboxes.

## User administration

Configure administrator Entra object IDs with `adminUsers` in the deployment profile, `--admin-users` as a JSON array, or `SAND_ADMIN_USERS` on the service. Empty or missing admin configuration disables administration; malformed values fail startup. Administrators are always admitted and cannot be disabled from the UI/API. Administrator changes require deployment configuration and rollout, not a user-management request.

After deployment, administrators see **Users** in the web header. Paste an email label and the user's Entra object ID, then select **Add / update user**. New users are enabled. The list supports label changes and enabling/disabling access. Email is an unverified display label, not an authorization key; there is no Graph lookup or extra directory permission.

`GET /v1/admin/users` lists membership; `PUT /v1/admin/users/<object-ID>` accepts `{email, enabled}`. Only configured administrators with delegated user authentication can call them; sandbox tokens cannot administer users. Changes are audited and persist through the existing SQLite replication.

Service callers (preview, off by default): `SAND_SERVICES` is a JSON allow list of other systems (their Entra app IDs) that may call `/v1` for a person, with a delegated on-behalf-of token or an app-only token and a grant of the person. A service is never more than the person and has no admin path. See [service callers](service-callers.md).

`SAND_PERSON_CLIENTS` (required when `SAND_SERVICES` is not empty, else optional): a JSON array of app IDs that may ask for a token of a person (the Sand CLI, web app, Azure CLI). When set, a delegated token from another app that is not an allowed service gets 403; `SAND_CLI_CLIENT_ID` and `SAND_WEB_CLIENT_ID` are always included. Not set (and no services): every app, as before. An empty configured list is valid when the CLI or web client ID contributes an entry; startup fails if the resulting list is empty or an ID is malformed. Set it before work rollout. `SAND_SERVICE_IMAGES` (optional): the images a service may choose (default: only the default image). `SAND_SERVICE_GRANT_DAYS` (optional, default 90): how long a person's grant for an app-only service holds.
`SAND_WEB_ORIGINS` is an optional JSON array of HTTPS browser origins and is configured as `webOrigins` in the Sand deployment profile. It enables CORS responses and preflights for `/v1` from those origins. The API does not enable cookie credentials. See [service callers](service-callers.md).

`SAND_ALLOWED_USERS` remains the required bootstrap admission list. Managed entries override it, including disabled tombstones: redeploying the same bootstrap list does not re-enable a disabled member. A configured administrator remains enabled regardless of managed entries. Each new protected request, sandbox credential, terminal/release ticket, and provider refresh checks current admission without a process-local membership cache.

Disabling access blocks new operations and ends the open session and list streams of the person and of the services for them; it does not stop compute, delete stored provider credentials, or terminate already-open terminal/direct iroh connections. Immediate offboarding still requires operator session termination and sandbox/credential cleanup. Removing administrator IDs is a configuration rollout; restore data/configuration deliberately rather than deleting membership tombstones.


## The three tokens

| Token | Who holds it | What it proves | Life |
|---|---|---|---|
| Entra token | The `sand` CLI of the engineer | Who the engineer is | About one hour. The sign-in of `sand` (`sand signin`) gets a new one. |
| Provider login | Only the service, encrypted | That the engineer has a license (GitHub Copilot, Claude) | Until the provider stops it. The service refreshes it. |
| Sandbox token (`sbt_...`) | One sandbox. For a cloud sandbox of the service: only the egress policy of the sandbox (see below). | That the sandbox belongs to one engineer | Until the sandbox is deleted. |

A provider login does not go into a sandbox. A sandbox sends its model
requests to the gateway of the service with its sandbox token. The service
adds the login of the engineer (requirement INF-7).

## The flows

**Login (one time for each provider).**

1. The engineer runs `sand login <provider>`.
2. The CLI does the login flow of the provider on the computer of the engineer. The flow comes from the OMP library. The result stays in memory.
3. The CLI uploads the result with `PUT /v1/logins/<provider>` and the Entra token.
4. The service encrypts the login and stores it for that engineer.

The flow runs on the computer of the engineer because some providers send the
browser to a fixed `localhost` address. A service cannot receive that.

**Refresh (no person).** A job in the service runs each minute. It refreshes
each login that expires in less than 10 minutes and stores the new login. If
the provider refuses the refresh, the status of the login changes to
`needs_login`. Only then must the engineer log in again.

**Model request from a sandbox.**

1. `sand new` asks the service for a sandbox token (`POST /v1/sandboxes/<id>/token`) and writes it into the sandbox. `sand agent` does the same for a sandbox that has no token.
2. The harness in the sandbox gets the gateway address and the sandbox token as its base address and key.
3. The gateway finds the engineer of the token, adds the login of that engineer and sends the request to the provider.
4. `sand delete` revokes the token (`DELETE /v1/sandboxes/<id>`).

**The files in the sandbox.** The code is in `src/client/gateway.ts`. All files have the mode 600 and are in the home folder (`/state/home`), thus a stop and a start keep them.

| File | Function |
|---|---|
| `.sand/token` | The address of the control plane and the sandbox token. |
| `.omp/agent/models.yml` | For OMP: each provider with a good login gets the gateway as its `baseUrl`, the token as its `apiKey`, and `transport: pi-native`. OMP then sends each model request to `/gateway/v1/pi/stream`. Each model of the catalog of Sand gets a `modelOverrides` entry: `contextWindow` is the smaller of its window and `SAND_MAX_CONTEXT_WINDOW` (default 400000), `maxContextWindow` is the limit. OMP then compacts at the smaller window, and reports it as the context size: the context meter of the web app shows it. The first line names the writer and its version (`# Written by sand 0.44.0 (cli)` or `(control plane)`): the CLI writes the file at `sand new`, `sand start` and `sand agent`, the control plane at a start from the web app or the API, and the last writer wins. A provider with no entries although a limit applies gets the reason as a comment (`# No modelOverrides: ...`); then OMP uses the windows of its own catalog. If the catalog does not load, the CLI also prints `sand: warning: no context window limit for <provider>: ...`, and the control plane writes the line in the activity log of the start. |

`sand agent` writes the settings files again at each start, thus they follow the logins that the engineer has at that time.


**Credentials outside the sandbox (preview).** A cloud sandbox that the service makes on a backend with request rules (the Azure backend) holds no sandbox token.
The record of the sandbox has `credentialsOutside: true`. For such a sandbox, `POST /v1/sandboxes/<id>/token` from the engineer keeps the token in the egress policy of the sandbox,
and the answer is `{ "token": "outside", "sandboxId": "<id>", "credentialsOutside": true, "rules": "kept" }`. Thus all files above have the placeholder `outside`.
The egress proxy sets the real token only on the paths that the sandbox needs: `Authorization` on `/gateway/*` and `/git/*`,
and `X-IDENTITY-HEADER` on `GET /identity/token`. Such a sandbox can use only `GET /v1/me` of the `/v1` paths, and it gets no child token.
The address of the service must be `https://`.
The service makes a new token and a new policy only when it is necessary (then `"rules": "set"`), or when the body of the request is `{ "fresh": true }`.
See [agent-identity.md](agent-identity.md) for the rules of this choice, the Azure requests (`/azure/forward`) and the limits.
A request that has the placeholder as its token gets `401` with a message about the egress proxy. Then run `sand agent <name> --new-token`.

`sand new`, `sand agent` and `sand send` ask for the token at each call, thus a new placement after `sand move` also gets its rules.
A CLI of version 0.3 or 0.4.0 works with such a sandbox: it sends no body, thus it gets the kept token.
A CLI of version 0.4.1 works with a service of version 0.4.0: that service ignores the body and makes a new token at each request.

A Docker sandbox can also have the credentials outside (preview, since 0.5.0): the CLI sends `"credentials": "outside"` in the record request (`PUT /v1/sandboxes/<id>`)
when the placement starts, and the record gets `credentialsProxy: "local"`. A proxy container on the computer of the engineer keeps the token.
The CLI sends `{ "proxy": "local", "held": "<SHA-256 hex of the token in the proxy, or null>" }` to the token path. The answer has the real token and the rules
(`"rules": "local"`) only if the proxy must get new rules. Else it is `"rules": "kept"` with the placeholder. A token request without `"proxy": "local"` gets `409`,
thus a CLI of version 0.4 writes no token into such a sandbox. See [agent-identity.md](agent-identity.md).

**Child sandboxes.** A sandbox can ask for the token of a child sandbox with
its own token. The child belongs to the same engineer. A delete of the parent
revokes all its children (requirement ID-5).

## The API

API routes that operate on user data need a bearer token. Health probes and public version/setup metadata do not.
"Sandbox" is a sandbox token.

| Method and path | Caller | Function |
|---|---|---|
| `GET /healthz` | all | Startup/liveness probe. HTTP 200 while the service runs; returns `sessionStoreReady` for the session tables. |
| `GET /ready` | all | Readiness status: handoff role, epoch, and `sessionStoreReady`. A writer is not ready until the session store opens; a reader with an available blob copy stays ready for non-session reads. |
| `GET /v1/me` | engineer, sandbox | The identity of the caller. |
| `GET /v1/logins` | engineer | The status of each provider: `none`, `ok`, `needs_login`. |
| `GET /v1/repositories` | engineer; a service may also list the person's repositories under the service-caller grant and on-behalf-of rules in docs/service-callers.md. The repositories of the GitHub login of the person: `{ host, login, repositories: [{ fullName, private, pushedAt }] }`. `login` is `missing` with no login; `host` is null with no GitHub host. |
| `PUT /v1/logins/<provider>` | engineer | Upload a login. Body: `{"login": {...}}`. |
| `DELETE /v1/logins/<provider>` | engineer | Remove a login. |
| `POST /v1/logins/<provider>/start`, `/poll` | engineer | A login flow in the service, for providers that permit it. |
| `POST /v1/sandboxes/<id>/token` | engineer, sandbox | A new sandbox token. From a sandbox: a child token, only for an ID with no record, and not from a sandbox with the credentials outside (`403`). For a sandbox with the credentials outside: the placeholder, and the token stays in the egress policy (see above). Optional body: `{ "fresh": true }`. |
| `DELETE /v1/sandboxes/<id>` | engineer | Revoke the tokens of the sandbox and of its children. Remove its cloud sandbox and its record. |
| `GET`, `POST /v1/sandboxes`, and the paths below `/v1/sandboxes/<id>` | engineer | The records, the cloud sandboxes of the service, and the terminals. See [web.md](web.md). `GET /v1/sandboxes` takes `?name=<name>` and `?label=k=v` (repeatable, AND). See "Sandbox labels" below. |
| `PATCH /v1/sandboxes/<id>` | engineer, service (its own sandboxes) | Change the labels of a sandbox: `{"labels": {"k": "v", "old": null}}`. A text sets a label, null removes it. Only `labels` can change. See "Sandbox labels". |
| `GET /v1/sessions/<id>/prompts/<pid>/wait?timeout=<s>` | engineer, service | Wait for that prompt in an owner- or via-scoped session. Maximum 25 seconds per call. |
| `/gateway/v1/chat/completions`, `/messages`, `/responses`, `/models` | engineer, sandbox | Model requests in the OpenAI and Anthropic formats. |
| `/gateway/v1/pi/stream` | engineer, sandbox | Model requests in the format of OMP. |
| `/azure/forward` | sandbox with the credentials outside | An Azure request that the egress proxy sent. See [agent-identity.md](agent-identity.md). |


## Waiting for a session prompt

`GET /v1/sessions/<id>/prompts/<pid>/wait?timeout=<seconds>` is a long poll. `timeout` defaults to 30 seconds; each call is capped at 25 seconds (a larger value gets 25), and `timeout=0` returns immediately. The cap is under the 60-second idle timeout of the listener, so a waiting connection is not closed. The response is `{status, prompt, result?, bridge, sessionStatus}`: `status` is `running`, `done`, `failed`, `cancelled`, or `interrupted`; `prompt.status` retains the queue state (`queued`, `processing`, `completed`, `failed`, or `canceled`). `bridge` says whether the session bridge is connected; `sessionStatus` is the current session runtime state. A terminal prompt includes its final assistant text, model, usage when reported, and error.

The route first loads the session by owner and then checks a service caller's `via` against the session. A service can wait only on its own sessions, as with the other session routes. The long poll ends on client disconnect and is capped at the service token's expiry; a revoked or expired service grant is refused.

When a session has a processing prompt but no connected bridge, the control plane starts the bridge through the same sandbox path as `POST /v1/sessions/<id>/bridge` and `sand send`. It checks every 5 seconds and retries the start every 15 seconds, including after service restart. The 5-minute recovery deadline is recorded in the session event log so another restart does not reset it. If no bridge connects by the deadline, the control plane terminates the prompt as canceled, with wait status `interrupted` and `prompt.error` / `result.error` set to `bridge_lost`; a notice in the transcript explains the lost work. A bridge-less interrupt of a processing prompt uses the same terminal status instead of 409. `409 no_bridge` remains when there is no processing prompt to interrupt, and on other commands that require a connected bridge.
If the replacement bridge reports a new harness process while the prompt is processing, the previous prompt is also interrupted with `bridge_lost`; a reconnect from the same process leaves the prompt running. If a bridge-less interrupt marked a prompt `bridge_lost`, the next hello from the same harness process gets a delayed `turn.interrupt`; an acknowledged delivery is recorded so future reconnects do not abort later turns.

The newest commands stream wins. The control plane sends the old stream a final `superseded` frame and closes it; its close handler cannot record `bridge.disconnected` or start recovery after the new stream attaches. The bridge stops its own harness after receiving `superseded`. A stale stream at the server is superseded rather than rejected with 409.

The sandbox bridge keeps the harness running while the control-plane socket is lost. It reconnects with exponential backoff from 1 to 30 seconds for up to 15 minutes. Unacknowledged durable events are replayed in `bridgeSeq` order; the on-disk spool is capped at 64 MiB. A full spool stops the bridge and harness rather than dropping events.

While a chat session has a queued or processing prompt, or its turn is running, the control plane sweeps stored session state every minute and asks the cloud backend to execute `true` when the shared last-request time is at least four minutes old. The shared session store coordinates replicas and preserves that time across restarts; the one-minute sweep makes normal request gaps four to five minutes. Idle sessions and Docker sandboxes receive no session keep-alive and remain eligible to stop.

Sand creates each Azure sandbox with the per-sandbox `lifecycle.autoSuspendPolicy` enabled, `interval: 900` seconds (15 minutes), and `mode: "Memory"` (`autoSuspendSeconds`, default 900). The setting remains enabled and is unchanged by this fix. Azure reports `stateDetails.stoppedReason: "Idle"`. Coordinator traces showed f-b3, f-b4, and f-b6 started at 19:46:08Z and stopped at 20:02:17–20:02:37Z, about 15 minutes after the last management API calls (`start` and `send`). f-b6 wrote files at 19:51Z while f-b4's prompt was still running. Guest model calls, guest file writes, and bridge traffic over sand-link do not reset the idle timer; management API calls such as `exec`, file operations, and `resume` do.

In `Memory` mode a resumed sandbox can retain the old harness turn (`Agent is already processing`) while its bridge connection is lost. Starting or recovering a cloud chat bridge now calls the backend `start` first, which resumes an auto-stopped Azure sandbox before `sand-bridge-start` runs over sand-link. The bridge's reconnect loop and the control plane's processing-prompt recovery then reconnect or restart the bridge; idle sessions are still allowed to auto-stop.

A deploy moves the database writer to the new revision. While that handoff runs, the database reads and writes throw `UnavailableError`. A model request through `/gateway` retries its login reads for up to 15 seconds, with a delay of 250 ms that doubles up to 2 s. A due login refresh that cannot write during the handoff uses the current login. If the database stays unavailable, the request gets HTTP 503 with `retry-after: 2` and a retryable message, so the harness does not fail the turn on "the database is not ready". At stop, the old revision releases the lease, stops new requests, and waits up to 18 seconds for active model requests and streams before it closes the database.

## The parts

| File | Function |
|---|---|
| `service.ts` | The paths, the rules for each caller, the refresh job. |
| `identity.ts` | The check of Entra tokens: signature, tenant, audience, scope. |
| `store.ts` | The `Store` interface and the SQLite implementation: users, logins, sandbox tokens, audit record. |
| `../../packages/handoff/src/handoff.ts` | The handoff library: the sequence for one SQLite writer and many readers. It does not know Azure. |
| `../../packages/handoff/src/azure.ts` | The blob lease and Litestream on Azure Blob Storage. |
| `seal.ts` | AES-256-GCM encryption of logins. The user and the provider are bound to the encrypted value. |
| `provider.ts`, `providers/omp.ts` | The provider interface and the adapter for the logins of the OMP library. |
| `gateway.ts` | The model gateway. |
| `serve.ts` | The entry point. All settings come from variables. |

## Decision: use the OMP library, not the OMP broker

The OMP broker has no users: each caller with the broker token can read all
logins. Thus one OMP broker for all engineers is not safe, and one broker for
each engineer is not acceptable.

The service uses the OMP library `@oh-my-pi/pi-ai` (MIT license, version
pinned) for the two things that are different for each provider:

- the refresh of a login (`refreshOAuthToken`);
- the request rules, for example the headers for GitHub Copilot (`createAuthGatewayRouter`).

Identity, storage, encryption, sandbox tokens and the schedule are our code.
Each engineer gets a separate router with a separate storage in memory. That
storage gets the access token only, not the refresh token. Thus the refresh
job is the only code that can change a login.

A different provider implementation can replace the library later: the
`ProviderAdapter` and `Gateway` interfaces hide it.

## The deployment

`bun scripts/deploy-control.ts --subscription <id> --resource-group <name> --registry <name> --allowed-users '["<Entra object ID>"]'` makes the resources from `infra/control.bicep`. Every deployment requires explicit admitted users; missing, empty, malformed, or wildcard membership is rejected before Azure changes.

The script makes `sand-control-plane` (the API) and `sand-control-plane-cli` (the public client). The CLI registration has no secret, the `http://localhost` redirect, and permissions for the control plane and Azure sandbox API. With a control plane configured, `sand signin` requests the Sand API scope; it requests the Azure sandbox API audience only for direct Azure use without a control plane. The script prints the `control` and `entra` config sections. `--apps-only` makes only the app registrations.

### Owner-managed POC deployment

`bun scripts/deploy-control.ts --config /path/outside/repo/poc.json --release-dir <local-build>` merges defaults, the JSON profile, then explicitly supplied flags. Keep tenant-specific values outside the repository. A profile can contain `subscription`, `resourceGroup`, `registry`, `location`, `prefix`, `allowedUsers` (object-ID array), `sandboxGroup`, `sandboxImage`, `store`, `minReplicas` (number), and `releaseDir`.

To reuse registrations, supply `entraApiClientId`, `entraCliClientId`, and `entraScope` together. The scope is the exposed name, such as `user_impersonation`. The reuse path requires enabled existing service principals and an enabled API scope; it adds client permissions, preauthorization, and localhost/SPA redirects without replacing existing scopes or token-version settings. It requests no delegated Azure sandbox-management permission for the engineer. The service publishes the scope in `GET /v1/setup`; CLI sign-in, refresh, and update use it.

After a deploy, run the smoke test: `bun scripts/smoke-poc.ts` (add `--relay <name>` to also call the relay to a service). It waits until `/ready` says that the new revision is the writer (session paths give 503 for about 1 minute after a deploy), then makes a chat sandbox with a prompt, checks the answer, checks that the sandbox holds no credentials, stops and starts it, and deletes it. Exit 0: all checks pass.

`budgetAmount` (positive integer), `budgetEmail`, and optional `budgetStartDate`/`budgetEndDate` (`YYYY-MM-DD`) add resource-group actual-cost notifications at 50%, 80%, and 100%. Alerts are not spending caps.

The service requires `SAND_ALLOWED_USERS` as a nonempty JSON array of UUIDs before opening its store. Admission applies to users and the owners of sandbox credentials, release tickets, and terminal tickets. Updating the profile and redeploying changes membership; active requests/connections are not instantaneously revoked. Stop the removed user's sandboxes and revoke provider authorization for immediate offboarding.


The defaults give the lowest cost. Each part has a cost only when it does work:

| Resource | Function | Cost model |
|---|---|---|
| Container App (0.25 CPU, 0.5 GiB, 0 to 1 copies) | The service, with the SQLite file and Litestream. | Each second that a copy runs. No cost while it sleeps. |
| Storage account, blob container | The copy of the SQLite file, and the lock blob. | Each stored GB and each operation. |
| Key Vault | The encryption key. | Each operation. |
| Log Analytics workspace (limit 0.1 GB each day) | The logs. | Each GB above the free quantity. |
| Entra app registration, managed identity | Identity. | No cost. |
| Container registry (not made by the script) | The image. | A fixed price for each day. |

**The installation tokens of the GitHub App (preview).** With `--github-app-id <App ID> --github-app-key <key identifier>`, an agent identity with a Git policy gets installation tokens (see [git.md](git.md), "Unattended work"). The key identifier is the address of a Key Vault key that cannot be exported, not the key. The script gives the identity of the service the role "Key Vault Crypto User" on that key. The service sets `SAND_GITHUB_APP_ID` and `SAND_GITHUB_APP_KEY`.

**The cloud sandboxes, the web app, and the terminals.** With `--sandbox-group <name>`, the script gives the identity of the service the role "Container Apps SandboxGroup Data Owner" on the sandbox group, and the service makes the cloud sandboxes (see [web.md](web.md)). The script also makes the secret `link-key`, sets the web app to the client ID of `sand-control-plane-cli`, and adds the address of the service to that app registration as a redirect address of the type "Single-page application". `--no-web` stops these three steps.

**Scale to zero.** With `--min-replicas 0` (the default) the service sleeps when there are no requests, and the refresh timer does not run. Thus a gateway request refreshes the due logins of its caller before it uses them. The first request after a sleep is slower, because the container must start. A login that nobody uses for longer than its grant life ends, and the engineer must log in again.

**No PostgreSQL.** The store is SQLite: the file with Litestream (the default), or a sqliteless database (see "The two stores"). The PostgreSQL store is removed: `--store postgres` (or the profile `store: "postgres"`) stops the deploy, and a service with `SAND_DB_HOST` or another `SAND_DB_*` PostgreSQL variable set does not start. Both say "PostgreSQL is no longer supported; Sand uses SQLite with Litestream.".

## The two stores

The control plane has two stores. Both are SQLite, with the same tables; the second one is new and the first one stays the default.

| | The file store (default) | The sqliteless store |
|---|---|---|
| Selected by | no `SAND_DB_URL` | `SAND_DB_URL` (and `SAND_DB_TOKEN`) |
| Where the data is | A SQLite file on the disk of the copy; Litestream keeps it in Blob Storage (next section). | A database of [sqliteless](https://github.com/nquandt/sqliteless), reached over Hrana (HTTP). Its service keeps the lease, the restore and the replica. |
| Code | `SqliteStore` (`src/control/store.ts`), `@sand/handoff` | `DbStore` (`src/control/store-db.ts`) and the session store on `LibsqlDb` (`src/control/db-libsql.ts`) |
| Profile | no `store`, or `"sqlite"` | `store: { "url": "https://<host>/<db>/" }` |

**The settings.** `SAND_DB_URL` is the HTTP(S) URL of the database, for example `https://<host>/sand/`; `SAND_DB_TOKEN` is its bearer token (a URL on `localhost` needs none). The control store and the session store use one client and one write mutex. With `SAND_DB_URL` the service does not start the handoff: no lease, no Litestream, no local file. The service does not start when `SAND_DB_URL` is set with a setting of the file store (`SAND_DB`, `SAND_REPLICA_ACCOUNT`, `SAND_DB_ROLE`, `SAND_DB_ACCEPT_BEHIND`), when `SAND_DB_TOKEN` is set without `SAND_DB_URL`, or when the URL is not HTTP(S), has credentials, or is not on `localhost` and has no token. The deploy (`scripts/deploy-control.ts`) reads the token from its environment variable `SAND_DB_TOKEN` (never from the profile; the release workflow passes the secret `SAND_DB_TOKEN` to the Deploy step only) and gives it to the app as the secret `sand-db-token`. Then the app has no file, replica or Litestream variable and no disk. The storage account and its replica container stay: the release files and the session files are there, and a rollback to the file store restores from the replica.

The URL can also come from the deploy's environment variable `SAND_STORE_URL` when the profile has no `store` (the profile field wins, also `store: "sqlite"`; a flag `--store sqlite` wins over both). The same checks apply, and the token is required as above. The release workflow passes the environment secret `SAND_STORE_URL` to the Deploy step only, so that the profile and the log do not name the host of the database; the deploy does not print a URL that came from it.

**Writes.** Each write is atomic as with the file: a multi-statement write (`Db.write`) is one Hrana batch, one request and one transaction on the server. A transaction that reads between its writes (`Db.tx`) is a Hrana interactive transaction; its writes wait in the client and go with its next read or with the commit, thus a transaction costs one request per read plus one. The migration at start is three requests for each of the two schemas.

**Unavailable.** A refused or reset connection, a 502, 503 or 504 of the ingress, or a closed stream of the database gives `UnavailableError`: the request gets 503 with `Retry-After`, as during a handoff of the file store. The client does not retry. A commit that fails this way may have committed on the server.

**Limits of the sqliteless store.** The control plane runs one copy (`maxReplicas: 1`), but there is no lease in the control plane: during a deploy the old and the new revision run together and both run the periodic work (the egress renewal, the notifications, the Docker idle checks, the relay life, the retirement sweep). Their writes are atomic, but one item can be done twice. Some state is in the memory of the process (the waiters of a rule change and of a renewal, a cache of the backfill); the other revision does not see it. Two revisions that start at the same time can run the migration together: one of them can fail its start with `duplicate column name`, and the platform starts it again. A process that ends in a transaction leaves the transaction open on the server until its stream expires (about 20 to 40 seconds with the tested version); the writes of other copies get `SQLITE_BUSY` until then.

**Tests.** `test/test-db.ts` runs the store tests, the session store tests, the egress ticket tests and the `Db` tests (`test/db-libsql.test.ts`) on the file store, on `DbStore` over a local SQLite memory database, and, with `SAND_TEST_SQLITELESS_URL` (and `SAND_TEST_SQLITELESS_TOKEN` for a server with auth), on a sqliteless database. The CI job `test-sqliteless` runs the full suite with a sqliteless image and Azurite. The other tests use the file store.

## The store: one SQLite writer with Litestream

The design document is "Single-Writer SQLite on Azure Container Apps with Litestream" (2026-11-20). The service talks SQLite. Litestream 0.5 keeps the file in Azure Blob Storage. A lease on the blob `control/leader.lock` selects the one writer. The code is in `packages/handoff` (`@sand/handoff`) and has no relation to the control plane: other services can use it too.

The life of one copy of the service:

1. It starts as a reader. If Blob Storage has a copy of the database, the service opens it directly with the Litestream VFS extension. `/ready` reports the handoff role, epoch, and `sessionStoreReady`. A writer is ready only after its session tables open; a reader with an available copy remains ready for other read paths. `/healthz` stays HTTP 200 for startup/liveness and reports the session-store state.
2. It tries to get the lease (30 seconds) one time each second. Session tables are opened only after writer promotion; until then the session, search, person stream, service event feed, bridge, and GitHub paths return 503 with `Retry-After`. A transient store-open failure retries with exponential backoff from 1 to 30 seconds. While it does not have the lease, a write waits for a maximum of 5 seconds. Then the write gets the status 503 with `Retry-After`. The `sand` CLI tries again.
3. With the lease, it increases the epoch number in the metadata of the lock blob, restores the latest database to its local disk (`/data`, an `EmptyDir` volume), checks the restored file against the handover record (see "The handover record"), opens it, and starts `litestream replicate` as a child process. Only the writer makes or changes the tables.
4. It renews the lease each 10 seconds. If the lease is lost, it stops Litestream immediately with no sync, closes the file, and becomes a reader again.
5. Each second, the writer looks for a request from a different copy (the blob `control/leader.wanted`). If there is one, the writer closes its write gate, does a last sync, releases the lease, and stays a reader. It does not ask for the role again.
6. On SIGTERM it refuses writes, closes its write gate, does a last sync, stops Litestream, releases the lease, completes the requests in progress, and exits. If the SIGTERM of the platform also ended Litestream, Sand starts Litestream again for the last sync (see "Litestream ended by the stop of the container").

Thus a rollout loses no write: the old revision syncs before it releases, and the new revision restores after it gets the lease.

**The write gate.** Before the last sync, the writer waits until no write transaction is open on its database, then sets `PRAGMA query_only = ON`. After that, each write and each `BEGIN IMMEDIATE` on that connection fails at once, and reads continue. Thus no write can commit after the last sync. A request that got the writer database just before the gate and runs its statement after it gets `SQLITE_READONLY` from SQLite; the control plane answers it as a write during a handoff, with 503 and `Retry-After`. A transaction of the session store holds the database across `await`, thus without the gate its commit could come after the last sync and be lost. The gate does not use a SQLite lock on a second connection (as sqliteless does with a child process): in one Bun process a write would then wait for `busy_timeout` and stop the event loop. The option `closeGate` of the library changes the gate.

**The last sync.** The last sync is `litestream sync -wait` through the control socket of `litestream replicate` (the file `litestream.sock` next to the database). The command opens the database in Litestream if necessary, writes the new changes to the blob store, and tells the local position (`txid`) and the position in the blob store (`replica_txid`). The last sync is good only if the command exits 0 and `replica_txid` is not lower than `txid`. After it, Sand stops `litestream replicate` with SIGTERM. While Litestream starts and its socket does not answer yet, Sand tries the command again, for a maximum of 20 seconds. Sand does not use the sync of Litestream at SIGTERM as the last sync: Litestream 0.5.18 opens the database at its first check, 1 second after its start, and a SIGTERM before that check stops it with no sync and the exit code 0 (a test with real Litestream found this: `test/handoff-litestream.test.ts`; it runs the real `BlobLock` and `LitestreamReplica` with Litestream 0.5.18 and Azurite in Docker, with the command `bun run scripts/handoff-litestream.ts`. CI does not run it). Without the sync command, a writer that gave the role away in its first second lost its writes and recorded a handover that the blob store did not have.

**Litestream ended by the stop of the container.** In Container Apps the SIGTERM of a stop also reaches the Litestream child, not only the main process: Litestream logs `signal received, litestream shutting down` before the first log line of the stop of the service, at each stop in the logs of Sand and Orchestra. (Sand sends SIGTERM to Litestream only after the last sync, and `docker stop` signals only PID 1. Whether the platform signals each process or the process group is not known.) Litestream then ends with the exit code 0 (with its own sync if it had opened the database), and its control socket goes away, before the write gate and the last sync. Up to 0.36.0 the last sync then failed (`"litestream replicate" ended before the last sync`): the old copy kept the lease, recorded no handover, and the next copy waited for the end of the lease (about 30 seconds). A write between the signal and the gate was only on the local disk. A stop through a request for the role was not hit when the request came before the SIGTERM. Now an end of `litestream replicate` with the exit code 0 that Sand did not ask for starts Litestream again (log `"litestream replicate" ended with the exit code 0, and this process did not stop it ...`), at most 3 times. The last sync then uses the new process, and the stop is complete: mark, last sync, record, release. Such an end also no longer stops the writes of the writer and releases the lease with no last sync (the path "the replication stopped"). An end with a different exit code is a failure, as before. Tests: `test/handoff-litestream-sync.test.ts` (a fake `litestream`) and `test/handoff-litestream.test.ts` (real Litestream 0.5.18 and Azurite in Docker: SIGTERM to the process only, and to the process group). Not verified on Azure Blob.

**A last sync that fails.** If the last sync fails (the sync command fails, the blob store is behind the local position, or Litestream stops with an error), the writer does not release the lease and logs `the last sync failed ... does not release the lease`. The lease ends after its time (30 seconds) with no renewals, as after a crash. Then the next copy restores the last good sync. The writes after it are only on the disk of the old copy: they are lost, as in a crash. The old copy records no handover (see "The handover record"), thus the next writer cannot see this loss.

**The handover record.** This is the "recorded handover position" of sqliteless (`lease.handoff.json`). Sand does not use the position (TXID) of Litestream: Litestream 0.5.18 runs as a child process, and Sand would have to read the TXID from its log lines or its internal files, which are not a stable interface. Thus the position is a value that Sand writes in the database itself, and a SQL read of the restored file checks it:

1. When the writer closes its write gate, its last write (in the same turn of the event loop as the gate) is its epoch number in the table `handoff_position` (one row).
2. Only after a good last sync, the writer records the same number in the metadata `handover` of the lock blob, then releases the lease. The record write uses the lease ID: only the holder can write it.
3. The next writer reads the record, restores, and reads the mark in the restored file before it opens the file for writes. Litestream restores the transactions in order, thus a file with the mark has each write before the gate. If the mark is equal to or higher than the record, the copy becomes the writer.
4. If the mark is lower than the record, or the blob store has no copy while a record exists, the copy does not become the writer. It logs `BehindHandover: the restored copy is behind the handover record ...` with the number, releases the lease, stays a reader (writes get 503), and tries the restore again. The wait before the next try doubles from 2 seconds up to 60 seconds (option `behindMaxMs`): the copy in the blob store does not change until a new good handover or the operator.

| Case | Record | Result |
|---|---|---|
| Rollout, scale to zero, request for the role | The new epoch, after the last sync. | The next writer starts if its restore has the mark. |
| The restore is behind the last good handover, or the blob store is empty | Unchanged. | Refused: no writer until a restore has the mark, or until the escape. |
| The last sync fails | Nothing new: the record of the handover before stays. | The next writer starts if its restore has that older mark. The lost writes are not detected. |
| Crash of the writer | Nothing new. | As for a failed last sync: the writes after the last sync are lost and not detected. |
| First start, or an existing deployment (no record) | None. | No check. The first good handover adds the table and the record. |
| A version before this one gets the lease | Removed (it writes the metadata of the lock blob as one). | No check until the next good handover of this version. |

The check finds a restore that is older than the last good handover: for example a wrong or empty blob folder, missing files, or a copy from before the handover. It does not find the writes that a crash or a failed last sync loses after the last good handover: no record tells the next writer about them.

**The escape.** A refused restore is an outage. If the operator accepts the older copy (the data after the last good handover is then lost), set `SAND_DB_ACCEPT_BEHIND` to the number in the log, for example `SAND_DB_ACCEPT_BEHIND=12`, and start a new revision. A copy accepts only a record with that number: it logs `The operator accepts the older copy`, removes the record, and becomes the writer. Its next good handover records again. Remove the variable after this start. A value that is not a positive integer stops the start. The option `acceptBehind` of the library does the same; the option `handoverMark` changes the mark (null: no mark, no record and no check).

**Why a copy asks for the role.** Container Apps moves the traffic to a new revision when the revision is ready. It stops the old revision later: a test on Azure measured 27 seconds. In that time the old revision has the lease and the new revision has the writes. Thus a copy that gets a write, and is not the writer, writes the blob `leader.wanted`. The traffic shows where the writer must be.

CAUTION: Keep the maximum of the copies that can write at 1. Two such copies that get writes at the same time would move the role between them all the time.

| Condition | Result | Data at risk |
|---|---|---|
| Rollout | The new revision reads at once. Its first write asks the old revision for the role, and waits. | None. |
| Crash of the writer | The lease ends after a maximum of 30 seconds. Then the next copy restores and writes. | The writes after the last sync. |
| The last sync fails | The old copy keeps the lease until it ends (a maximum of 30 seconds), logs the error, and records no handover. Then the next copy restores and writes. | The writes after the last good sync. |
| The restore is behind the handover record | The copy does not become the writer, and tries the restore again after 2, 4, 8 ... up to 60 seconds. Writes get 503 until a restore has the mark, or until the operator sets `SAND_DB_ACCEPT_BEHIND`. | None, until the operator accepts the older copy. |
| Scale to zero | The last copy syncs and releases the lease. | None. |
| Start from zero | The copy gets the lease at once and restores. | None. |

**The sync interval.** `--sync-interval` sets the time between two syncs (default `1s`). Litestream uploads only when the file has changes, thus a longer interval decreases the number of blob operations only for a service that writes all the time. Keep the default for this service: a refresh can give a new refresh token, and if a crash loses that write, the engineer must log in again.

**SQLite settings.** The writer sets `busy_timeout = 5000` (Litestream locks the file for a short time at a checkpoint), `journal_mode = WAL`, `synchronous = NORMAL` and `foreign_keys = ON`, as the Litestream documentation recommends. Litestream makes a full snapshot each hour, thus a restore replays a small number of files. Before a restore, the library removes the local file, its `-wal` and `-shm` files and the Litestream metadata folder.

**Differences from the design document.**

- One Container App does the two roles. The variable `SAND_DB_ROLE=reader` makes a copy that never writes. It serves existing non-session read paths from its blob-backed SQLite copy; session, search, person stream, service event feed, bridge, and GitHub paths remain 503 (`unavailable`) because their tables require writer-only migrations. `sessionStoreReady` stays false for that process. The deployment has no separate reader app, because clients do not send reads and writes to different addresses.
- Litestream runs as a child process, thus the library cannot check the lease before each sync. As a replacement, the library stops Litestream immediately when a renewal fails or when the lease is near its end.
- The epoch number is in the lock blob and in `/ready`. No part rejects a write by its epoch.
- Writes do not have request identifiers. The writes of this service are safe to repeat.

## Memory

`bun scripts/control-memory.ts` runs the Bun control-plane service code with file-backed SQLite, a signed test identity, `FakeBridge`, and a live session SSE consumer. It sends small durable events plus one transcript item per 100 events. Each checkpoint runs `Bun.gc(true)`; RSS is Bun only, and the SQLite column sums the database, WAL, and SHM files.

| Checkpoint | RSS MiB | `heapUsed` MiB | JSC heap MiB | SQLite files MiB |
|---|---:|---:|---:|---:|
| Start | 74.1 | 5.1 | 5.1 | 0.6 |
| 1,000 events | 89.1 | 6.1 | 7.2 | 1.0 |
| 10,000 events | 130.5 | 8.0 | 7.7 | 4.0 |
| 50,000 events | 139.7 | 12.3 | 7.9 | 13.3 |
| Streams closed | 138.1 | 7.9 | 7.6 | 13.3 |

Litestream 0.5.18 used 40.5 MiB RSS replicating a 7,192,576-byte SQLite database to a local file replica. Azure Blob networking was not part of that measurement.

The Hub retains at most 64 drafts and 256 KiB of estimated strings/metadata per session, with a 2 MiB / 128-session process-wide cap. SSE output queues are limited to 1 MiB per client; a slow client is closed and can resume from SQLite. Stream initialization coalesces session signals instead of queueing event bodies. `resyncGap` (5,000 events by default) is a cursor-distance check, not an in-memory transcript buffer; replay reads 500 stored events at a time. Closing a stream removes its Hub listener and tracked-stream entry.

Other process-local retention is bounded: 4,096 pending bridge commands, 256 legacy-notice backfill keys, 512 Git account entries, 1,024 GitHub App token entries, and 200 OMP gateway users. Expired agent-token audit keys are swept during identity traffic. Audit and usage records stay in the configured SQL store; the usage promise set contains only writes in progress and deletes them on completion.

The POC cgroup measured 340–420 MiB idle and 450–548 MiB with two live sessions, including page cache. A conservative linear estimate for five sessions is 420 + 5 × 64 = 740 MiB, leaving about 284 MiB under 1 GiB. Keep 0.5 CPU / 1 GiB for five live sessions; verify with a five-session soak because payloads and page cache vary.

## Risks

- **Provider terms.** A provider can forbid the use of a subscription login outside its own tool. Get a decision for each provider before a tenant uses it.
- **Library changes.** The OMP project changes fast and gives no promise for these modules. The version is pinned, and the tests fail if an update breaks the gateway.
- **Claude logins end after about 30 days** (an observation in the OMP source). Then the engineer must log in again.

## What the tests show

| Test | Docker | Azure |
|---|---|---|
| `sand new` puts the token and the settings in the sandbox. | Yes | Yes |
| OMP in the sandbox gets an answer from `github-copilot/gpt-4.1` through the gateway. | Yes | Yes |
| Claude Code in the sandbox gets an answer from `github-copilot/claude-haiku-4.5` through the gateway. | Yes | Yes |
| After `sand delete`, the token gets the status 401. | Yes | Yes |
| With an `anthropic` login: Claude Code gets an answer with its default model and with `claude-sonnet-4-5`. | Yes | Yes |
| With an `anthropic` login: OMP gets an answer from `anthropic/claude-haiku-4-5`. | Yes | Yes |
| After `sand move`, the same token and the same logins work at the destination. | Yes | Yes |

**The refresh of a login.** A person uploaded an `anthropic` login at 04:32 UTC. No request used it for 8 hours, and the service was at zero instances. At 12:46 UTC, a request of Claude Code from a sandbox got a good answer. The service did the refresh before it sent the request: the `updatedAt` time of the login changed from 04:32 to 12:46, and the status stayed `ok`. The engineer did nothing.

A person did `sand login anthropic` with a real account. Not tested, because a person must do it: the interactive session of `sand agent` with the gateway settings.

## The usage record

The service writes one record for each model request that used tokens: the time, the engineer, the sandbox, the provider, the model, and the token counts (input, output, cache read, cache write). `GET /v1/usage?days=<n>` gives the sums for each UTC day, sandbox and model. Only the engineer can read it, not a sandbox. `sand usage [--days <n>]` shows the table.

## Session deadline and turn limit

`POST /v1/sessions` takes optional limits that the control plane enforces, not the client (Footing slice S5; the run API of Footing maps `limits.timeoutSeconds`, `limits.maxTurns` and `timed_out` to them, platform ADR 0013):

```json
{ "limits": { "timeoutSeconds": 900, "maxTurns": 40 } }
```

- **`timeoutSeconds`** is a duration from the create call, not an absolute time: the caller and the control plane then do not need the same clock. The control plane adds it to its own clock and stores the absolute end as `limits.deadlineAt`.
- **`maxTurns`** is the most model requests of the agent. A turn is one model request (POST) through `/gateway` with the sandbox token of the session's sandbox; a request of the person is not counted. This is the agent loop step of Footing, not a Sand prompt: one prompt can use many turns.
- **Bounds.** Each value is a whole number from 1 up to the deployment maximum: `SAND_SESSION_MAX_TIMEOUT_SECONDS` (default 86400, 24 hours) and `SAND_SESSION_MAX_TURNS` (default 1000). A value that is too large, zero, negative, fractional or not a number, an unknown field, or `limits` on a terminal session (it has no agent turn) is 400 `invalid`.
- **The session** has `limits: { deadlineAt, maxTurns, turns } | null` and `ended: { reason, at } | null`. `turns` is the count so far. Both are null for a session with no limits.

When the deadline passes, or the agent asks for the model request after `maxTurns`, the control plane ends the session:

1. It cancels the running prompt with the reason (`turn.canceled`, wait status `interrupted`, `prompt.error` and `result.error` `deadline` or `turn_limit`) and sends `turn.interrupt` to the bridge. With no bridge connected, the next hello of the same harness process gets the interrupt, as for `bridge_lost`. Queued prompts are canceled with the same error.
2. It archives the session as an archive of the owner, so the sandbox follows the existing rules: it is marked archived with its other sessions, and the idle retirement stops it. The session takes no more prompts (409 `session_ended`), and `PATCH {"archived": false}` is 409 `session_ended`: start a new session.
3. It refuses later model requests of the sandbox with 403 and the code `deadline` or `turn_limit`; the over-limit request does not reach the provider.
4. It writes a transcript notice and the log event `session.ended` (`{reason, at, deadlineAt, maxTurns, turns}`), and sends the new status to the session and list streams.
5. It writes the audit row `session.ended` (actor `service:session-limits`, with the session, owner, reason, limits and prompt) and the service event `session.ended` with `errorCode` set to the reason (for a service session). That service event takes the place of `session.deleted` for this archive.

`session.status` stays one of the existing values (`archived`): a new status value would break older clients that parse the enum. A client tells a limit end from an archive of the owner by `ended`.

**Restarts.** The deadline is stored (table `session_limits`), so a restart does not move it. At start the control plane ends each session whose deadline passed while it was down, then sets one timer to the earliest pending deadline (at most one hour ahead; it checks and sets the timer again then). The turn count is in the same row and is increased in one transaction with the check, so two replicas cannot pass the limit together.

## Session Git policy

`POST /v1/sessions` with `sandbox: { new: {} }` takes an optional `policy: { git?, branchPrefix?, pullRequest? }`
(platform ADR 0013, R-15): `git` is `none`, `read` or `push-branch` (with `branchPrefix`, for example
`agent/builder/`), `pullRequest` is `none`, `draft` or `open`. The Git proxy and the MCP relay enforce it for the new
sandbox; it only narrows the deployment and the identity. The session shows `policy` (null when none). A bad policy,
a policy without a new sandbox, or `git: "none"` with `repos` is 400 `invalid`. Details:
[git.md](git.md#the-policy-of-a-session).

The session also shows `pullRequests`: the pull requests that it opened, the oldest first (`[]` when none). The relay
records each from the answer of the Git host to a create tool call, never from the text of the agent. Each entry has
`host`, `repository`, `number`, `url`, `head`, `base`, `draft`, `sandboxId`, `createdAt` and `updatedAt`. The service
feed has the row `pull_request.opened` with `include=pull_requests`. Details:
[git.md](git.md#the-pull-requests-of-a-session).

## Session labels and usage per session

A session has opaque labels: `labels: {key: value}` on `POST /v1/sessions` (also from a service), returned as `labels` on the session. Sand stores and filters them and never reads their meaning. A client (for example a planner service) uses them for its own words, such as `planner.project=p1`.

- Keys: 1 to 63 characters of `a-z 0-9 . - _ /`, starting with a letter or digit. Values: at most 256 characters, no control character, may be empty. At most 32 labels. A bad label is a 400.
- The prefix `sand.` is reserved: only sand sets such a label, and a caller that sets one gets a 400. A caller can read and filter on them. (No `sand.*` session label is set yet.)
- Session labels are fixed at create. A sandbox made with `sandbox.new` gets the labels of `sandbox.new.labels` (sandbox labels, below), not the session labels.
- Storage: table `session_labels (session_id, key, value)` with an index on `(key, value)`. It is a new table, so the schema change is additive and idempotent on SQLite.
- Filter: `GET /v1/sessions?label=k=v`, repeatable; a session must match all (AND). The key is the text before the first `=`. The same filter works on `GET /v1/stream?label=k=v` (the `session.changed` signal carries `labels` for it). The person's own scope and the `via` scope of a service apply first: a filter never widens what a caller sees.
- App-only service event feed: `GET /v1/events?after=<cursor>&label=k=v&wait=<seconds>` requires the `Sand.Service` role and does not require `x-sand-on-behalf-of`. Response `{events, cursor, more}`; an empty long poll keeps the same cursor. It returns only the caller app's sessions (`sessions.via`), status events (`session.created/stopped/deleted`, `session.ended` for a deadline or turn limit, prompt queued/started/done/failed/interrupted/canceled, and `sandbox.lost`), labels, ids, timestamps and safe error codes. `include=requests` adds the request rows (docs/elicitation.md) and `include=pull_requests` adds `pull_request.opened` with `pullRequest` (docs/git.md, "The pull requests of a session"). No transcript text, prompt text or tokens. Cursors are durable increasing row ids; at most 500 rows per response and `more` indicates another page. `wait` defaults to 25 seconds and is capped at 25. Seven-day retention returns `410 cursor_expired` with the latest cursor for resynchronization.

- Usage: each usage row has `session_id`, the chat session of the sandbox at the time of the request (null for a request with no sandbox). `GET /v1/usage` takes `?session=<id>` and `?label=k=v` (repeatable, AND) to keep only the rows of those sessions, and `?groupBy=session` or `?groupBy=label:<key>` to sum tokens and cost per session or per value of a label key. The answer is `{since, groupBy, groups: [{key, sessions, requests, input, output, cacheRead, cacheWrite, costUsd}]}`, the largest cost first. `key` is null for rows with no session or no such label. With no `groupBy` the answer is the day rows as before, narrowed by the filters. A service may read `GET /v1/usage` for the rows of its own sandboxes (their `via`). Cost is the list price from the usage record; sand makes no projection or budget.
- Old usage rows have no session and are not in any filtered or grouped sum except the `null` group.

## Sandbox labels and names (0.20.0)

Sand has no project, team or group (platform ADR 0011). A sandbox name is a label for people; the sandbox ID is the identity. Grouping is with opaque sandbox labels. Sand stores, shows and filters them, and never interprets them.

- **Names are not unique.** `POST /v1/sandboxes`, `POST /v1/sessions` with `sandbox.new`, and a service caller with a name in use make a new sandbox; there is no 409 for a name. The automatic name of a new chat gets no `-2`. A service still learns nothing about the sandboxes of the person: it gets a new sandbox, and its list shows only its own sandboxes. A `sandboxId` that exists is still a 409 with the same message for all callers.
- **The rules** are the rules of session labels (above): keys of 1 to 63 characters of `a-z 0-9 . - _ /`, values of at most 256 characters, at most 32 labels. The prefix `sand.` is reserved: a caller that sets a `sand.*` label gets a 400 (before 0.20.0, `spec.labels` took such a key and ignored it).
- **Set at create:** `POST /v1/sandboxes` with `spec.labels`, `POST /v1/sessions` with `sandbox.new.labels`, and the CLI registration (`PUT /v1/sandboxes/<id>` with `labels`, for a local sandbox). An agent host sets only labels with its prefix (`agentplane.`).
- **Change:** `PATCH /v1/sandboxes/<id>` with `{"labels": {...}}`: a text sets a label, null removes it, a key that is not in the change stays. A service changes only the labels of its own sandboxes. The audit has the row `sandbox.labels`. The placement keeps the backend labels that it got at its start; the record of the control plane has the current labels.
- **Filter:** `GET /v1/sandboxes?label=k=v` (repeatable; a sandbox must match all) and `?name=<name>` (the exact name). The scope of the caller applies first: a filter never widens what a caller sees. A bad filter is a 400.
- **The answer** has `labels` and `createdAt` on each sandbox. The list is in the order of the name, then the newest first.
- **Storage:** the columns `labels` (JSON) and `created_at` of the table `sandboxes`, on SQLite. The control plane adds them at its start (`ADD COLUMN`, idempotent), and copies `updated_at` into `created_at` for old rows. An old row has no `labels`: its labels are the `spec.labels` of its kept spec (with no `sand.*` key) and its project (below). The row stays as it is until a change.
- **`spec.project` is deprecated.** It was a grouping in Sand. Sand accepts it and makes it the plain label `project=<value>`, with no meaning to Sand. The backend label `sand.project` is not written any more. An old record with a project shows the label `project`.
- **Start fresh:** `POST /v1/sessions` with `sandbox: { new: { from: "<sandbox ID>" } }` makes a new sandbox with the name, the repositories (when the body has none), the size, the egress and the labels of that sandbox, with an empty workspace and a new session. The old sandbox stays. The body can give a `name` and `labels`, which win. A service can start fresh only from its own sandboxes, and its new sandbox gets no egress of the old one. The environment, the agent identity, the MCP servers and the instructions do not come with it: give them in the body. The CLI does the same with `sand new <name> --fresh`, and the web Sandboxes view has "Start fresh".
- **The CLI:** a name selects the newest sandbox with the name, and sand writes a note with the short IDs of the others. An ID or the unique start of an ID (at least 4 characters) selects any sandbox. `sand delete` refuses a name that more than one sandbox has, and asks for the ID: it never deletes more than one sandbox. `sand label <name> k=v k-` changes the labels, and `sand list --label k=v --name <name>` filters.

### Session approval mode

With `sandbox: { new: {} }`, `POST /v1/sessions` clones `repos` into `/workspace` before the agent starts: at most 20 specs `{ repo, ref?, depth?, filter?, into? }`. `repo` is a key (`owner/name` for the GitHub host, `dev.azure.com/<org>/<project>/<repo>` for a configured Azure DevOps organization) or a Git URL; `ref` is a branch, a tag or a commit ID (`baseBranch` is its older alias); `depth` is 1 to 1000; `filter` is `blob:none` or `tree:0`; `into` is the folder name (default: the last part of the key). A bad spec, an unknown field, two repositories with one folder, or a host that the control plane does not serve is 400 `invalid` with the reason. The clone goes through the Git proxy with the person's login; a failed clone is an error notice and the session starts all the same (docs/repositories-design.md, R1 and R4). With `sandboxId`, `repos` only labels the session.

With `sandbox: { new: {} }`, `POST /v1/sessions` also accepts the optional `mcp` (the MCP servers of the new sandbox, the same shape and rules as `mcp` of `POST /v1/sandboxes`, docs/mcp.md "A service") and `instructions` (extra instructions for the harness, at most 32 KiB, written into `~/.omp/agent/AGENTS.md` and `~/.claude/CLAUDE.md` at each prepare; docs/agent-host.md, section 11). With `sandboxId`, each gets 400 `invalid`.

`POST /v1/sessions` accepts optional `approvalMode: "auto"|"ask"` and defaults to `auto`; `POST /v1/sessions/{id}/approval-mode` changes it. The snapshot reports `config.approvalMode` and `config.approvalStatus` (`pending`, `applied`, or `rejected`), and each change is a live `config.choice` event. In OMP rpc-ui mode the bridge starts with `--approval-mode always-ask`; Auto answers tool-approval requests in the bridge so the agent's question requests still reach the person. Selecting Auto while an approval card is open approves it. A disconnected bridge applies the preference on its next start.

The record also has the price of the tokens at the list price of the provider. A subscription does not pay this amount. Use it only to compare.

A failure of the write does not stop the model request. The service makes a log line, and that record is lost.

Tested on the deployed service: a request of Claude Code from an Azure sandbox, a request of OMP from a Docker sandbox, and a request of the engineer each made a record with the correct sandbox.

**A fault that this test found.** The service gave the body stream of a request to a second request. Behind the Azure ingress, some requests with a large body (50 KB and more) got no answer. An agent session sends large requests, thus this fault stopped OMP. The service now reads the full body first. After the correction, 8 of 8 requests from 13 KB to 260 KB got an answer.

## Not done yet

1. The dispatch of child sandboxes through the service.
2. A limit on the usage of one engineer, and the removal of old usage records.
3. A separate reader app, if the read load makes it necessary. Then the clients must send reads to it.
4. `/gateway/v1/messages/count_tokens`. Claude Code works without it.
