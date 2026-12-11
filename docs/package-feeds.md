# Package feeds and registries

Status: slices 1, 2, 3 and 5 are built (0.24.0, section 11): the catalog, the effective set, `sand feeds`, the egress
hosts of public feeds, the feed route `/feeds/forward` with the person's Azure DevOps login, the `managedIdentity` and
`secret` sources (agent work and shared access, cloud deployment), and the NuGet and npm client settings with the hint
in the agent files. Since 0.25.0 a sandbox needs no selection: it gets each feed that it may use, and Sand answers the
refusals (`405`, `403`, an audit row). Since 0.27.0 the Docker host of an Azure sandbox has the feed rules of its
sandbox (4.5). OCI (slices 4 and 6) and publish (slice 7) are not built. The rest of this file is the design
of 2026-12-09. The decision that binds more than Sand is platform ADR 0014
(proposed): "Package feeds and registries are credentialed routes; the credential stays in the control plane".
Validation steps 1 to 4 ran in our own organization on 2026-12-09 (section 9). They changed the OCI design for
GHCR (4.2) and the path match of Azure Artifacts (5.1).

## Goals

1. A sandbox restores packages and pulls images from an organization's feeds: Azure Artifacts (NuGet, npm), GHCR,
   ACR (one for each team), GitHub Packages (npm, NuGet), and public registries. Engineers' sandboxes first, agent
   sandboxes next.
2. No feed credential is in the sandbox. This is the rule of [Git access](git.md#the-rule): the agent can use the
   access through Sand, but it can never read a token.
3. One mechanism. A new feed of a known kind is configuration only: the deployment catalog (and, for an agent, its
   identity).
4. Read only. Publish is a later, separate access.
5. Clients use the real feed URLs. A repository that already names its feed in `NuGet.config` or `.npmrc` works
   with no change, and lockfiles keep the real URLs. Projects configure their own feeds: Sand only makes the
   authentication possible, and writes no client settings unless the catalog asks for them (`configure: true`).
6. The owner of the work selects the credential (platform ADR 0006): a person's sandbox uses the person's grant, an
   agent's sandbox uses the agent's.

## Not in this design

- Publish (`dotnet nuget push`, `npm publish`, `docker push`). See slice 7.
- A cache or mirror that Sand runs. The feed services have their own (section 7).
- Azure DevOps Server (on-premises) and GitHub Enterprise Server feeds.

## 1. The facts for each feed type

Checked on 2026-12-09 in the official pages below. "Not verified" means that no official page says it.
"Verified 2026-12-09" means that the validation (section 9) tested it with `curl` against our own resources; the
results are in 9.2.

### Azure Artifacts (NuGet v3 and npm)

| Item | Fact | Source |
|---|---|---|
| Entra token | Resource `499b84ac-1321-427f-aa17-267ca6975798`. The docs say to send it "in the headers as a `Bearer` token" (for the REST API). | [Entra tokens](https://learn.microsoft.com/en-us/azure/devops/cli/entra-tokens) (2026-11-03), [service principals and managed identities](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/service-principal-managed-identity) (2026-09-21) |
| Token on a feed | The documented feed forms put the token in the password slot (Basic): the credential provider (`VSS_NUGET_ACCESSTOKEN`, `ARTIFACTS_CREDENTIALPROVIDER_FEED_ENDPOINTS` with `clientId` for a managed identity) and npm `_password`. **Verified 2026-12-09:** a feed accepts the Entra token in both forms, `Authorization: Bearer <token>` and Basic (any user name, the token as password), for the NuGet service index, registrations, the flat container, the npm package document and the downloads; the same results for a person's token and a managed identity's token. With no header: `401` with `WWW-Authenticate: Bearer authorization_uri=...`, `Basic realm=...`, `TFS-Federated`. Sand sends `Bearer` (the documented REST form); `basic` stays as a form. | [GitHub Actions quickstart](https://learn.microsoft.com/en-us/azure/devops/artifacts/quickstarts/github-actions) (2026-11-03), [artifacts-credprovider README](https://github.com/microsoft/artifacts-credprovider), [npmrc](https://learn.microsoft.com/en-us/azure/devops/artifacts/npm/npmrc) (2026-08-31) |
| A managed identity | It must be added to each organization. "Each identity consumes a license in every organization where it's assigned a paid access level." Stakeholder in Azure DevOps Services "includes full access to all Azure Artifacts features". **Verified 2026-12-09:** Stakeholder is enough for a managed identity (`POST .../_apis/serviceprincipalentitlements` with `accountLicenseType: stakeholder`: `200`; no paid seat). A new identity can fail for some minutes with `VS403283: Could not add user ... at this time`; the same request worked about 3 minutes later. For a **project-scoped** feed the identity also needs read access to the project (its Readers group): with Stakeholder and Feed Reader only, each feed request is `404` (not `401` or `403`). An organization-scoped feed was not tested. | Service principals page (above), [access levels](https://learn.microsoft.com/en-us/azure/devops/organizations/security/access-levels) (2026-11-03) |
| Feed role | Feed Reader: "list, view, and download". Feed and Upstream Reader (Collaborator): "can save packages from upstream sources". A Feed Reader cannot get a package from an upstream that the feed has not saved yet. **Verified 2026-12-09:** as Feed Reader, a version that only the upstream has is `404`, also its npm package document. As Collaborator, the first download of such a version is `200` with the content from `pkgs.dev.azure.com` (no redirect); the feed saves it, and the next download is a `303`. | [Feed permissions](https://learn.microsoft.com/en-us/azure/devops/artifacts/feeds/feed-permissions) (2026-09-09), [upstream sources](https://learn.microsoft.com/en-us/azure/devops/artifacts/how-to/set-up-upstream-sources) (2026-08-31) |
| URLs | npm: `https://pkgs.dev.azure.com/<org>/<project>/_packaging/<feed>/npm/registry/` (no `<project>/` for an organization feed). NuGet: `https://pkgs.dev.azure.com/<org>[/<project>]/_packaging/<feed>/nuget/v3/index.json`. **Verified 2026-12-09:** the NuGet service index names its resources with IDs, not names: `https://pkgs.dev.azure.com/<org>/<project ID>/_packaging/<feed ID>/nuget/v3/flat2/` (and `registrations2-semver2/`, `v2/`). The npm package document keeps the names (`.../<project>/_packaging/<feed>/npm/registry/<pkg>/-/<pkg>-<version>.tgz`). All URLs in the metadata are on `pkgs.dev.azure.com`. | npmrc page, upstream sources page (above) |
| Upstreams | nuget.org, npmjs.com, PyPI, Maven Central, Google Maven, Gradle Plugins, JitPack, Crates.io, PowerShell Gallery, and other Azure Artifacts feeds. Custom upstreams: npm only. | Upstream sources page (above), [upstream concepts](https://learn.microsoft.com/en-us/azure/devops/artifacts/concepts/upstream-sources) |
| Content hosts | Azure Artifacts needs `*.blob.core.windows.net`, `*.visualstudio.com`, `*.dedup.microsoft.com`; the common list adds `*.vsblob.visualstudio.com`, `*.vsassets.io`, `<org>.pkgs.visualstudio.com`. **Verified 2026-12-09:** a download (NuGet `.nupkg`, npm `.tgz`) is a `303` to `https://<name>vsblobprodcus<n>.blob.core.windows.net/b-<id>/<hash>.blob?<user delegation SAS>` (`sp=r`, `sr=b`, valid 1 hour). The storage account changes for each file, so the egress needs `*.blob.core.windows.net`. The signed URL works with no header (`200`); **with an `Authorization` header it is `403`.** | [Allowed addresses](https://learn.microsoft.com/en-us/azure/devops/organizations/security/allow-list-ip-url) (2026-11-03) |
| Cost | First five Basic users free; Stakeholder free; Artifacts storage 2 GiB free for each organization. | [Billing overview](https://learn.microsoft.com/en-us/azure/devops/organizations/billing/overview) (2026-11-03) |

### GHCR (`ghcr.io`)

| Item | Fact | Source |
|---|---|---|
| Credentials | "GitHub Packages only supports authentication using a personal access token (classic)", with `read:packages` to download. `GITHUB_TOKEN` works in Actions. Public images: anonymous. **Verified 2026-12-09:** a private image needs a credential (an anonymous realm request is `401`; for a public image it is `200`). The OAuth token of the GitHub CLI (`gho_`, scope `write:packages`) also worked; a classic PAT (V4) was not tested yet. | [About permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages), [container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) |
| GitHub App | An installation token can have the `packages` permission, and `GITHUB_TOKEN` is an installation token. **Not verified (blocked 2026-12-09):** the Sand App (`sand-agents-dev`) has no "Packages" permission (it has contents write, issues, pull requests, actions/checks/statuses read), so GitHub cannot give it a token with `packages: read`. The test needs the owner's steps in 9.3. A user token of a GitHub App (the `sand login github` token) is not named either. | [Installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) |
| Token flow | Standard Docker token auth: `GET /v2/` is `401` with `WWW-Authenticate: Bearer realm="https://ghcr.io/token",service="ghcr.io",scope=...`; `GET https://ghcr.io/token?scope=repository:<owner>/<image>:pull&service=ghcr.io` with Basic gives `{"token": ...}`. **Verified 2026-12-09, and it changes the design:** the token is not a scoped pull token. It is `base64(<credential>)`, byte for byte. The token server gives the same value for any scope: `pull,push`, a repository that does not exist, and other private repositories of the owner; that value reads another private repository (`200`) and starts an upload (`POST /v2/<image>/blobs/uploads/`: `202`). `Authorization: Bearer base64(<credential>)` works on `/v2/` with no realm call; Basic on `/v2/` is `401`. Thus a GHCR "pull token" in the sandbox is the credential (4.2). | Tested; not in GitHub docs |
| Content host | `pkg-containers.githubusercontent.com` ("needed for downloading ... packages or containers"). **Verified 2026-12-09:** a blob is a `307` to `https://pkg-containers.githubusercontent.com/ghcrblobs<n>/blobs/sha256:<digest>?<signed query>`, which works with no header. | [Self-hosted runner hosts](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) |

### ACR (`<registry>.azurecr.io`)

| Item | Fact | Source |
|---|---|---|
| Entra flow | Entra token, then `POST /oauth2/exchange` (`grant_type=access_token`) gives an ACR refresh token, then `POST /oauth2/token` (`grant_type=refresh_token`, `scope=repository:<repo>:pull`) gives an access token. `docker login` uses the user `00000000-0000-0000-0000-000000000000` and the refresh token (valid 3 hours). The audience of the Entra token (ARM or `containerregistry.azure.net`) is stated two ways. **Verified 2026-12-09:** the exchange accepts both audiences (`https://management.azure.com/` and `https://containerregistry.azure.net`), for a managed identity and for a person (`200`). The refresh token lives 3 hours 15 minutes, the access token 75 minutes. The access token is a JWT for the registry (`aud` `<registry>.azurecr.io`) with `access: [{type: repository, name, actions}]`: it reads only that repository (another repository: `401`), and a request for `pull,push` with a read role gives only `["pull"]` (a push start: `401`). The Entra token or the refresh token used as `Bearer` on `/v2/`: `401`. | [Authentication](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-authentication) (2026-06-12), [AAD-OAuth.md](https://github.com/Azure/acr/blob/main/docs/AAD-OAuth.md) |
| Roles | `AcrPull` on a registry without ABAC. A registry with ABAC repository permissions ignores `AcrPull`: use "Container Registry Repository Reader", optionally with a condition on the repository name. ABAC "will become the default". All SKUs. **Verified 2026-12-09** on Basic: with ABAC, `AcrPull` alone gives a token with `actions: []` (still `200` from `/oauth2/token`) and `401` on the manifest. A subscription Owner also gets `actions: []`: a person needs a data role too. "Container Registry Repository Reader" with the condition `@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase 'feedtest/'` gives `["pull"]` for `feedtest/hello` and `[]` for `other/hello`. | [ABAC repository permissions](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-rbac-abac-repository-permissions) (2026-12-01) |
| SKU limits | Anonymous pull: Standard and Premium only. Private endpoints and dedicated data endpoints: Premium only. Basic includes 10 GiB. | [SKUs](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-skus) (2026-10-16) |
| Content host | A 307 redirect to `*.blob.core.windows.net`; with dedicated data endpoints, `<registry>.<region>.data.azurecr.io`. **Verified 2026-12-09** (Basic): `307` to `https://<region>managed<n>.blob.core.windows.net/...?<user delegation SAS>`, `200` with no header. | [Dedicated data endpoints](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-dedicated-data-endpoints) |
| Artifact cache | Basic, Standard and Premium. Upstreams include GHCR (with a credential or anonymous), Docker Hub (credential required), MCR, Quay, ECR Public and others. The credential is a user name and password in Key Vault. The cache fills on the first pull. **Verified 2026-12-09** on Basic: a rule `ghcr.io/nquandt/muck` → `cache/muck` (anonymous, public image) was created, and the managed identity with `AcrPull` read a manifest through it (`200`, 0.7 s the first time, 0.35 s next). With ABAC, the condition of the role must include the cache repositories. A private GHCR source with a credential set was not tested (V4 missing). | [Artifact cache](https://learn.microsoft.com/en-us/azure/container-registry/artifact-cache-overview) (2026-12-08) |
| Price | Basic: $0.1666 a day (about $5 a month), storage over 10 GiB $0.10 a GB-month. **Verified 2026-12-09** in the Azure retail prices API (Central US). | [Pricing](https://azure.microsoft.com/pricing/details/container-registry/), `prices.azure.com/api/retail/prices` |

### GitHub Packages (npm and NuGet)

| Item | Fact | Source |
|---|---|---|
| Credentials | Classic PAT only (and `GITHUB_TOKEN` in Actions). npm needs a token also for public packages. | [npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry), [NuGet registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-nuget-registry) |
| Forms | npm: `//npm.pkg.github.com/:_authToken=TOKEN` (the header form is not documented; Sand sends `Authorization: Bearer`, to verify). NuGet: `https://nuget.pkg.github.com/<namespace>/index.json` with a user name and the PAT as password (Basic). **Verified 2026-12-09** (with the GitHub CLI OAuth token; a classic PAT not yet): npm and NuGet each accept `Bearer`, `token` and Basic; no header: `401` (NuGet: `Basic realm="GitHub Package Registry"`). | Same pages |
| Content hosts | **Verified 2026-12-09:** an npm tarball is a `302` to `pkg-npm.githubusercontent.com`; a `.nupkg` is a `302` to `nugetregistryv2prod.blob.core.windows.net`. Both are signed URLs that work with no header; the NuGet one is `403` with an `Authorization` header. | Tested |

### Public registries

No credential: only egress. npm: `registry.npmjs.org` (tarballs on the same host by convention). NuGet:
`api.nuget.org`, `globalcdn.nuget.org` ([NuGet announcement](https://github.com/NuGet/NuGetGallery/discussions/10313)).
PyPI: `pypi.org`, `files.pythonhosted.org` ([PyPI API](https://docs.pypi.org/api/)). Docker Hub:
`registry-1.docker.io`, `auth.docker.io`, `production.cloudfront.docker.com`
([allow list](https://docs.docker.com/desktop/setup/allow-list/)), and `docker-images-prod.s3.dualstack.us-east-1.amazonaws.com`
(the blobs redirect there: seen 2026-12-10 by the BuildKit job of CI).

### The Docker engine

"Authentication for registries is handled client side": the client sends `X-Registry-Auth` on
`POST /images/create`, and `X-Registry-Config` (auth for each registry) on `POST /build`
([Engine API v1.51](https://docs.docker.com/reference/api/engine/version/v1.51.yaml)). The moby `AuthConfig` has
`registrytoken`, "a bearer token to be sent to a registry"
([authconfig.go](https://github.com/moby/moby/blob/master/api/types/registry/authconfig.go); not in the Docker
docs). `registry-mirrors` work only for Docker Hub ([mirror](https://docs.docker.com/docker-hub/image-library/mirror/)).
**Verified 2026-12-09** (Docker Desktop, engine 28.5.1, containerd image store): with only `registrytoken` in the
auth of `ghcr.io`, `docker pull` of a private image worked; with a wrong `registrytoken` the error was `403` on
`HEAD /v2/<image>/manifests/1`, not a realm error. Thus `dockerd` sends `registrytoken` to the registry as is, with
no realm call.

## 2. What a feed is, for Sand

Each HTTP package protocol (NuGet v3, npm, PyPI, Maven) is a set of HTTPS reads under one host and one path prefix,
with one header (Bearer or Basic). The content often comes from a signed storage URL that needs no header. An OCI
registry is the same, plus one token endpoint (the realm) that changes a credential into a pull token. The
validation showed that this pull token is short and scoped for ACR, but that GHCR gives back the credential itself
(section 1).

Thus a feed is a **credentialed route**: an egress rule (host, path prefix, methods) and a credential source (who
gives the token, in which header form). Sand already has the egress rule: `RequestRule` in
`src/contract/backend.ts`, with `forward`. The local proxy (`src/proxy/proxy.ts`) and the Azure egress policy
(`Transform` and `Rewrite` in `src/backends/azure.ts`) apply it. The Azure API forward path (`/azure/forward`,
`src/control/forward.ts`) is the first user. Feeds are the second user.

## 3. The options

| Option | How | Verdict |
|---|---|---|
| A. A Sand URL, as the Git proxy | Client settings point at `<proxy>/feeds/<name>/...`. | No. The NuGet service index and the npm package documents carry absolute URLs of the real host, so the client goes around Sand unless Sand rewrites JSON bodies. npm writes the Sand URL into `package-lock.json`, which then fails outside Sand. Repositories must change their settings. |
| **B. TLS interception, forward to the control plane** | The egress layer matches the real host and path prefix, and sends the request to `<control>/feeds/forward` with the sandbox token. The control plane adds the credential. | **Chosen.** Real URLs, no change to repositories, no token in the sandbox. Both backends already trust a proxy CA for the hosts that have rules. |
| C. The feed token in the Azure egress policy (`Transform`) | Azure adds `Authorization: Basic <token>` itself. | No. The token is in the policy (a reader of the sandbox group can read it). Entra tokens live about 1 hour, so the policy changes each hour (1 to 3 seconds to apply). A person's token is in each sandbox policy. The Docker backend has no such store. |
| D. A cache or mirror (Artifactory, a Sand mirror) | One proxy for all feeds. | Not by Sand. The feed services have upstreams and cache rules already (section 7). They reduce the number of routes; they do not remove the credential. |
| E. A token in the sandbox (`.npmrc`, `docker login`) | — | No. It breaks the rule. |

Azure's own credential types in the egress proxy (`github-copilot`, `anthropic-claude`, `requirements.md` section 5,
spike 1) are for named providers. This design does not use them.

## 4. The design

### 4.1 HTTP feeds (NuGet, npm, PyPI, Maven, generic HTTP)

```
dotnet restore in the sandbox ──(real URL, no credential)──▶ egress layer (local proxy or Azure egress policy)
   ──(rule: host + path prefix, every method; Rewrite + sandbox token)──▶ control plane /feeds/forward
   ──(checks; credential of the owner)──▶ pkgs.dev.azure.com
   ◀── 200 (metadata) or 30x to a signed content URL ── the client follows the redirect directly
```

1. For each feed of the sandbox, the control plane adds a rule to the rule table (`requestRules` in
   `src/control/service.ts`): `{ host, path: "<prefix>*", headers: { authorization: "Bearer <sandbox token>" },
   forward: { host: <control>, path: "/feeds/forward" } }`, with no method limit. Each feed of the catalog with a
   credential that the sandbox does not get has the same rule (a refusal route). The same table goes to the Azure
   policy and to the local proxy, as today.
2. The egress layer puts the original host and target in the forward headers (`X-Ms-Adc-Original-*` on Azure,
   `X-Sand-Original-*` locally), as for `/azure/forward`.
3. `/feeds/forward` checks: the sandbox token; the feed is in the effective set of the sandbox (section 5), else a
   `sand:` `403` with the reason; the original host and path match that feed; the method is `GET` or `HEAD`, else
   Sand's own `405` (`Allow: GET, HEAD`; "read only in Sand, publish is not supported yet"). Then it removes the
   headers of the sandbox and of the proxies, adds the credential (section 6), and sends the request.
4. It streams the answer (no 16 MiB limit, unlike `/azure/forward`) and does not follow redirects. A redirect to a
   signed content URL goes back to the client. The client fetches the content from the storage host with no Sand
   credential. The signed URL is a short, read-only grant for one file; Sand accepts that the sandbox sees it.
   Do not follow the redirect with the credential: the signed URLs of Azure Artifacts and of GitHub NuGet refuse a
   request with an `Authorization` header (`403`, validation 2026-12-09).
5. A `401` or `403` of the feed goes to the sandbox as `403` with a `sand:` message and no detail of the token.
   Audit: `feed.refused` (policy, method, not in the set) and `feed.credential_failed` (the feed refused the
   credential), at most once an hour for each sandbox, feed and action (and method, for a refused method), with the
   sandbox, its owner and identity, the feed, the method and the path; never a header or a body. Reads are not
   audited one by one; the access log has the count.

Each method on the paths of a feed comes to Sand, so the client never gets the uncredentialed answer of the feed
service (a `401` that could send an agent to look for a token). A write method (`PUT`, `POST`, `DELETE`) gets Sand's
`405`. `npm audit` (a `POST`) therefore fails; the npm settings that Sand writes set `audit=false` for a feed that has
no audit route. Slice 7 (`access: "publish"`) adds the write methods for a feed that allows them
(`feedMethods` in `src/control/feeds.ts`). Other paths of the feed host are not routes: in mode `open` they go out
with no credential, in modes `deny` and `allow-list` the egress refuses them.

**TLS.** On Azure, a host with a rule is inspected (`Partial`), and the platform installs its CA in the sandbox. On
the Docker backend, the local proxy opens TLS only for the hosts of its rules, with the CA of the sandbox. The base
image gives the CA to the system store, Node, Python and Git (`images/base/sand-env`). .NET on Linux reads the
system store. A client with its own trust store (a JVM) needs a setting; the Maven writer adds it.

**Redirect hosts.** Each kind has a list of content hosts (section 1). In modes `deny` and `allow-list` the egress
allows them for a sandbox with a feed of that kind. In mode `open` nothing changes.

### 4.2 OCI registries (images)

The token of an OCI registry is not always a short grant. The validation (2026-12-09) showed two classes:

- **ACR: a scoped pull token.** `/oauth2/token` gives a JWT for one repository with `actions: ["pull"]`, valid 75
  minutes. It cannot read another repository or push. Sand gives this token to the client: a **token route**.
- **GHCR: the credential.** The realm gives `base64(<credential>)` for any scope. It reads each repository that the
  credential can read, and it can push if the credential can. Sand must never give it to the client. All reads of
  the registry go through the control plane: a **full route**, as for an HTTP feed (4.1).

Sand knows the class from the host: `*.azurecr.io` uses the token route. Each other registry uses the full route,
also if its token server gives scoped tokens (Docker Hub), because the full route does not depend on that.

**Token route (ACR).** Only the token endpoint is a route. The manifests and blobs go direct, with the short pull
token.

```
docker / crane / helm / dockerd ── GET /v2/ ──▶ 401, realm="https://<registry>.azurecr.io/oauth2/token"
   ── GET realm?scope=repository:<repo>:pull ──▶ egress rule (Rewrite) ──▶ control plane /feeds/oci-token
   ◀── { token, expires_in } (a pull token for that one repository) ──
   ── GET manifests and blobs with Bearer <pull token> ──▶ registry, then 307 to the blob host
```

`/feeds/oci-token` checks the repository against the feed (`url` gives the host and an optional repository
prefix, for example `https://<registry>.azurecr.io/team-a/`) and removes `push` from the scope. It gets an Entra
token of the credential source (audience `https://containerregistry.azure.net`; ARM also works), calls
`/oauth2/exchange`, then `/oauth2/token` with the pull scope. It checks that the token's `access` has `pull` for
that repository: an ABAC registry gives `200` with `actions: []` when the identity has no data role (also for
`AcrPull` and a subscription Owner). Then it answers `403` with a `sand:` message ("the identity has no read role
on <repo>"), not a token that fails later with `401`. The refresh token (3 hours) stays in the control plane.

**Full route (GHCR and others).** The egress rule matches the registry host, with the path prefix `/v2/<owner>/`
(from `url`), and also the realm path (`/token` on `ghcr.io`).

```
docker / crane / dockerd ── GET /v2/<owner>/<image>/manifests/<tag> ──▶ egress rule ──▶ /feeds/forward
   ──(checks; Authorization: Bearer base64(<credential>))──▶ ghcr.io ── 200 manifest
   ── GET /v2/<owner>/<image>/blobs/<digest> ──▶ the same route ◀── 307 to pkg-containers.githubusercontent.com
   ── the client gets the blob there directly (a signed URL, no header)
```

A client that first asks the realm (`GET /token?scope=...`) gets from the control plane a placeholder token with no
value outside the route; the route replaces the `Authorization` header in each request. `GET /v2/` (the API check)
matches the route too. Only `GET` and `HEAD` are forwarded, so `push` gets Sand's `405` (4.1). A manifest is small; the blobs go direct, as the 4.1 content.

The pull token of a token route is in the client (and in `dockerd`) for its life (75 minutes for ACR). It can pull
only the repository of that scope. This is the same class as the signed content URL of 4.1.

Where the pull runs:

| Who pulls | Egress | Token route (ACR) | Full route (GHCR) |
|---|---|---|---|
| A tool in the sandbox (`crane`, `skopeo`, `oras`, `helm`) | The sandbox | The realm rule of the sandbox. | The registry rules of the sandbox. |
| `dockerd` in the Azure Docker host sandbox | The Docker host sandbox (Azure egress) | The realm rule in the policy of the Docker host. The Docker host has the feed rules of its sandbox with a sealed ticket (4.5), valid only on `/feeds/forward/docker-host`; the realm route (`/feeds/oci-token`) is not in it yet and would use the same ticket. **Not verified:** that `dockerd` in the Docker host trusts the platform CA. | The registry rules in the policy of the Docker host, with the host token. Same CA question. |
| `dockerd` of the person's computer (Docker backend) | None of Sand | The broker. For `POST /images/create`, and for the `FROM` images of `POST /build`, it calls the realm URL through the proxy of the sandbox (`sand-proxy`, which adds the sandbox token on the control path), and puts the pull token in `X-Registry-Auth` as `registrytoken` (`X-Registry-Config` for a build). **Verified 2026-12-09:** `dockerd` sends `registrytoken` with no realm call (section 1). | **Not possible.** `dockerd` is not behind Sand's egress, and any token that Sand could give it is the credential. The broker refuses the pull with a `sand:` message. Use an ACR artifact cache rule for the GHCR image (section 7), then the ACR token route applies. |

`docker login` in the sandbox is not needed and stores nothing of value.

### 4.3 Public registries

A feed with `"public": true` has no route and no credential. With `default: true` it adds its hosts and content hosts
to the egress of modes `deny` and `allow-list` of each sandbox (and its client settings with `configure: true`). In
mode `open` it needs nothing. This is configuration
only, and it works today with `allowHosts` on the Docker backend.

A public Docker Hub feed, `"dockerhub": { "kind": "oci", "url": "https://registry-1.docker.io/", "public": true,
"default": true }`, opens `registry-1.docker.io` and its content hosts (`auth.docker.io`, the CloudFront and S3 hosts
of the blobs). With the egress `deny` it is what lets a sandbox pull from Docker Hub, and a build use a `# syntax=`
frontend and `FROM` a Docker Hub image (docs/docker-design.md, "The preloaded builder image").

### 4.4 Client settings

Most repositories already name their feeds, and they work as they are: a project configures its own feeds, with the
real URLs and no credential. Sand writes nothing by default (`configure` is `false`). Only for a feed with
`"configure": true` (opt-in, for a feed that the projects do not name themselves), Sand writes user-level settings at each prepare of the sandbox (as `~/.sand/gitconfig`), between Sand markers, with no
credential:

| Kind | File | Content |
|---|---|---|
| `nuget` | `~/.nuget/NuGet/NuGet.Config` | `<add key="<name>" value="<url>" />` |
| `npm` | `~/.npmrc` | `registry=<url>`, or `@<scope>:registry=<url>` for each of `scopes`; `audit=false` when needed |
| `pypi` | `~/.config/pip/pip.conf` | `index-url` or `extra-index-url` |
| `maven` | `~/.m2/settings.xml` | a mirror or a repository; the CA for the JVM |
| `oci` | none | — |

### 4.5 The Docker host (Azure): build steps and containers

On Azure each sandbox with Docker has a paired Docker host sandbox (docs/docker-design.md, section 4): the containers
and the `RUN` steps of a build run there, behind the egress proxy of the Docker host, not of the agent sandbox. The
Docker host gets the feed rules of its agent sandbox (decision of 2026-12-10). It belongs to the same sandbox (the same
owner, the same life cycle) and runs the code of the agent anyway, so this gives no access that the agent does not
have already:

- **The same set.** The rules of the Docker host are the feed routes and the refusal routes of the effective set of the
  agent sandbox (5.2), and the same allow hosts (the content hosts, the public feeds in `deny`). A person's sandbox: the
  person's feeds. An agent sandbox: the feeds of its identity. A sandbox with no feed: no rule. Nothing else: the
  Docker host gets no rule of the control plane paths (`/gateway`, `/git`, ...). With a live relay grant it also keeps
  its relay rules (both in one policy).
- **No token in the rules.** The rules of the Docker host forward to `/feeds/forward/docker-host` with a ticket that
  the control plane sealed (the owner, the sandbox and the ref of the Docker host), not the sandbox token. The ticket
  is not a sandbox token: it works on no other path. It holds while that Docker host is the current one of the
  sandbox, the sandbox keeps the credentials outside on the cloud backend, and the token of the rules of the sandbox
  is valid (a revoke of the sandbox stops the Docker host too). The agent sandbox cannot send a request to that path
  (its rules forward only to `/feeds/forward`), so it cannot claim to be its Docker host.
- **The same checks.** `/feeds/forward/docker-host` runs the checks of `/feeds/forward` for the agent sandbox: the
  effective set computed now, the credential of the owner of the work (the person's Azure DevOps login, or the agent
  or shared credential), Sand's `405` for a write method, the `403` of a refusal route, the redirect check.
- **The audit.** A refusal row (`feed.refused`, `feed.credential_failed`) names the agent sandbox (actor
  `sandbox:<id>`, `sandboxId`, owner, identity) and has `from: "docker-host"` and `dockerHost: <ref>`. A request of the
  Docker host has its own row an hour (the key includes `from`).
- **When.** The control plane sets the rules of a Docker host when it makes it, starts it, or finds it running and not
  checked for 30 seconds (`DockerHostManager.onReady`, `dockerHostReady` in `src/control/service.ts`), and only if
  the rules differ from the rules that it set before (the shape, as for the agent sandbox). A new Docker host has its
  rules before the first Docker request goes on. A change of the feed set (the policy of the session) applies at the
  next such check. After a restart of the control plane each Docker host gets its rules again once, at its first
  Docker request. A failure is in the log (`docker hosts: the rules of the Docker host ... were not set`) and the next
  check tries again; Docker still works.
- **The rule count** (open item 5): the Docker host has its own egress policy, with the same number of feed rules as
  the agent sandbox and none of the control plane rules. The policy of the agent sandbox does not change.
- **The authority.** The egress proxy of the Docker host reads the requests to the feed hosts with the platform
  authority of the Docker host (`/etc/ssl/certs/adc-egress-proxy-ca.crt`). A step and a container trust it through
  the `sand-ca` secret (docs/docker-design.md, "The certificate authority of the sandbox"), which is the CA list of
  the agent sandbox. After new feed rules the control plane reads the authority of the Docker host and checks that
  the CA list of the agent sandbox has it; if not, it adds it to the agent sandbox
  (`/usr/local/share/ca-certificates/sand-docker-host.crt`, `sudo -n update-ca-certificates`). The log line says
  `same` (the platform gives both sandboxes the same authority) or `added`. Not verified on Azure yet that it is the
  same authority; the check makes the documented command work either way.

## 5. The configuration

### 5.1 The catalog of the deployment

`SAND_FEEDS` (deploy profile key `feeds`) is a JSON object, name → entry. It holds no secret.

```json
{
  "work-nuget": {
    "kind": "nuget",
    "url": "https://pkgs.dev.azure.com/<org>/<project>/_packaging/<feed>/nuget/v3/index.json",
    "credential": { "person": "azure-devops", "agent": { "managedIdentity": "<client ID>" } }
  },
  "work-npm": {
    "kind": "npm",
    "url": "https://pkgs.dev.azure.com/<org>/<project>/_packaging/<feed>/npm/registry/",
    "scopes": ["@<scope>"],
    "credential": { "person": "azure-devops", "agent": { "managedIdentity": "<client ID>" } },
    "configure": true
  },
  "work-ghcr": {
    "kind": "oci",
    "url": "https://ghcr.io/<owner>/",
    "credential": { "shared": { "secret": "feed-ghcr-read", "username": "<machine user>" } }
  },
  "team-a-acr": {
    "kind": "oci",
    "url": "https://<registry>.azurecr.io/",
    "credential": { "person": "entra", "agent": { "managedIdentity": "<client ID>" } }
  },
  "npmjs": { "kind": "npm", "url": "https://registry.npmjs.org/", "public": true, "default": true },
  "dockerhub": { "kind": "oci", "url": "https://registry-1.docker.io/", "public": true, "default": true }
}
```

| Field | Meaning |
|---|---|
| `kind` | `nuget`, `npm`, `pypi`, `maven`, `oci`, or `http` (generic: give `form` and `contentHosts`). The kind gives the path match (the path of `url` up to the protocol part, for example `/<org>/<project>/_packaging/<feed>/`), the header form, the content hosts and the settings writer. For `oci`, the host gives the route class (4.2): `*.azurecr.io` a token route, other hosts a full route. |
| `paths` | More path prefixes of the same feed. An Azure Artifacts NuGet service index names its resources by ID (`/<org>/<project ID>/_packaging/<feed ID>/`), not by name (validation 2026-12-09), so a feed has two prefixes. The deploy script reads the IDs (`GET https://feeds.dev.azure.com/<org>/<project>/_apis/packaging/feeds/<feed>?api-version=7.1`, with the token of the person who deploys; `project.id` and `id` of the answer) and adds the ID prefix `/<org>/<project ID>/_packaging/<feed ID>/<kind path>/` (an org-scoped feed: no project part). In GitHub Actions this read fails by design (the identity of the workflow is not in Azure DevOps, `docs/deploy-github-actions.md`): keep the ID prefix in `paths` of the profile, one step for each new feed. When the read fails, the deploy says per feed either that `paths` has the ID prefix (nothing is missing) or a warning with the exact path to add and the request that gives the IDs. Without it, NuGet downloads of the feed in the sandboxes fail with 401. A rule matches one prefix, so a feed with two prefixes has two rules. |
| `url` | The real URL that clients use. |
| `credential.person` | For the sandboxes of a person: `azure-devops` (the existing `sand login azure-devops` login), `entra` (an on-behalf-of token of the person for the feed's resource), or absent (no person access). |
| `credential.agent` | For agent sandboxes (cloud only, ADR 0006): `{ "managedIdentity": "<client ID>" }`, `{ "githubApp": "<name in gitApps>" }` (only if GitHub accepts it, section 1), or `{ "secret": "<Key Vault secret name>", "username": "..." }`. |
| `credential.shared` | One read credential for people and agents: a Key Vault secret. Only for a feed that accepts no personal grant that Sand can hold (GHCR, GitHub Packages). The access of the secret must be read of packages that each allowed user can read anyway. The audit records the person or the agent. |
| `form` | `bearer` (default) or `basic` (any user name, the token as password). Azure Artifacts and GitHub Packages accept both (validation 2026-12-09). |
| `public` | No credential, no route; egress and settings only. |
| `default` | A public feed only: each sandbox gets its egress hosts (modes `deny` and `allow-list`) unless the policy of the session removes it. No effect on a feed with a credential (section 5.2). |
| `configure` | Opt-in, default `false`: Sand writes the client settings (4.4). Else Sand writes nothing, and the project names the feed itself. |

The control plane does not start if an entry is not valid, if two entries match the same host and path, or if a
secret or a managed identity is unknown. The deploy script assigns each managed identity to the control plane and
gives the control plane "Key Vault Secrets User" on each named secret (as for the App keys in `git.md`).

### 5.2 Who gets which feed

Each level only narrows. Sand never widens. A feed makes authentication possible; it does not configure a client, so
no sandbox has to select a feed (changed 2026-12-10: the selection level is gone for the feeds with a credential).

1. The catalog: the outer limit.
2. The owner of the work and its credential:
   - A person's sandbox: each feed with a `person` credential, else a `shared` one. Never an `agent` credential.
   - An agent sandbox: only the feeds that its identity names in `identities[].feeds` of `SAND_IDENTITIES`, with the
     `agent` credential (cloud backend only), else the `shared` one. Absent: no feed with a credential.
3. Public feeds (`public: true`, no credential, egress hosts only): the entries with `default: true`, for each
   sandbox. `identities[].feeds` does not limit them.
4. The policy of the session (R-15, [git.md](git.md#the-policy-of-a-session)): `"feeds": ["work-nuget"]` narrows,
   public feeds too; `[]` gives none. Not set: no limit. An agent host computes it as for `git`. Agent Plane (as of
   2026-12-10) sends no `feeds` in its policy, so no limit: an Agent Plane sandbox gets the feeds of its identity.

Deprecated since 0.25.0 (0.24.0 had a selection level): the profile key `feeds`, `sand new --feed <name>`,
`--no-default-feeds`, and `sandbox.new.feeds`/`defaultFeeds` of the session API. They are still accepted and stored
(the CLI prints a warning, and leaves out a name that the catalog does not have), but they change only the public
feeds: a named public feed is added, `--no-default-feeds` removes the public defaults. They never add or remove a feed
with a credential. Do not use them: a later release removes them.

The effective set is fixed for the placement and goes into the rule table. `sand feeds <sandbox>` and
`GET /v1/sandboxes/<id>/feeds` show it, with each rule, the credential kind (never the value) and the content hosts
(SEC-2).

## 6. The credential sources

| Source | Owner | How the control plane gets it | Feeds |
|---|---|---|---|
| `azure-devops` | person | The sealed login of `sand login azure-devops` (Entra on-behalf-of, audience `499b84ac-...`). Exists today for Git. | Azure Artifacts |
| `entra` | person | On-behalf-of from the person's Sand sign-in for the resource of the feed (ACR). Needs the delegated permission and consent, as for Azure DevOps. **Verified 2026-12-09:** the ACR exchange accepts a person's own Entra token for `https://containerregistry.azure.net` and for ARM. **Not verified:** the on-behalf-of step from the Sand sign-in to that audience. A person needs a data role on the registry too (with ABAC, even an Owner gets no `pull`). | ACR |
| `managedIdentity` | agent | A token of a managed identity assigned to the control plane. One identity for feeds (`<prefix>-feeds-id`), separate from `<prefix>-ado-git-id`, so that each path has only its own access. | Azure Artifacts (Stakeholder; Readers of the project for a project-scoped feed; Feed Reader, or Collaborator to save upstream versions), ACR (AcrPull without ABAC; Repository Reader with ABAC). All verified 2026-12-09. |
| `githubApp` | agent | An installation token with `packages: read`, as for Git. **Not verified:** the Sand App has no "Packages" permission, so the test is blocked (9.3). | GHCR, GitHub Packages, if verified |
| `secret` | agent, or `shared` | A Key Vault secret, read with the managed identity of the control plane, kept in memory 10 minutes. | Fallback for any feed |

Rules:

- An `agent` credential serves only a sandbox on the cloud backend of the control plane (ADR 0006: no identity on
  a computer that one person controls).
- A person's sandbox never uses an `agent` credential. If the feed has no `person` and no `shared` credential, the
  person's sandbox does not get the feed.
- Tokens stay in memory until 10 minutes before their end, as the Git tokens. Two requests at the same time make
  one token request.
- Read only: the route has `GET` and `HEAD`, and `/feeds/oci-token` removes `push` from the scope. Even so, give
  each credential only read access in the feed service: that is the outer limit. For GHCR this matters most: its
  token is the credential (4.2), so a credential with `write:packages` could push if it left the control plane.

## 7. What an organization can do with configuration only

Today, before any slice:

- **Public registries.** Mode `open`: nothing. Docker backend mode `allow-list`: add the hosts of section 4.3 to
  `allowHosts`.
- **Private feeds.** Nothing safe: each way needs a token in the sandbox. Wait for slices 2 to 4.

In the feed services (now, and useful after the slices):

- **One Azure Artifacts feed with upstreams** (nuget.org, npmjs.com, PyPI, other Artifacts feeds) gives one route
  for NuGet and one for npm. The credential then needs Feed and Upstream Reader (Collaborator) to save new public
  versions; Feed Reader cannot.
- **ACR artifact cache rules** in each team ACR can cache GHCR images (with a credential set in Key Vault) and
  Docker Hub images. Then a sandbox needs only the ACR route, with Entra, and no GHCR secret. Available on Basic
  (verified 2026-12-09 with a public GHCR image). On an ABAC registry the role condition must include the target
  repositories of the cache rules. This is also the only way for GHCR images on the Docker backend (4.2).

After the slices, a new feed of a known kind is configuration only: a catalog entry, a deploy, and read access for
the credential in the feed service.

## 8. Threats and limits

- **The agent can use the access.** As with Git, a program in the sandbox can read each package of the feed
  through the route while the sandbox runs. It cannot read a token or publish.
- **Signed content URLs and pull tokens** reach the sandbox. They are short and read-only, for one file (Azure
  Artifacts: 1 hour) or one repository (ACR: 75 minutes). A GHCR token is never given out: it is the credential
  (4.2).
- **A shared read credential** is a secret of the deployment that is not the person. Use it only for read of
  organization packages, and prefer ACR artifact cache for GHCR.
- **The person's computer.** On the Docker backend, the pull token is in the person's `dockerd`. The person owns
  the computer; no agent credential goes there.
- **Load.** Metadata goes through the control plane (one replica). A restore of a medium .NET solution can make some
  hundred requests. Content goes direct when the feed redirects; a feed that does not redirect streams through the
  control plane. Azure Artifacts, ACR, GHCR and GitHub Packages redirect each download (verified 2026-12-09), except
  the first download of an upstream version in Azure Artifacts, which streams (and saves it). Measure in step 8.
- **Matching.** A feed must have its own host, or its own path prefixes on a shared host. The Azure egress cannot
  match a port. An Azure Artifacts feed has two prefixes, by name and by ID (5.1).

## 9. Validation in our own organization

The owner approved these resources on 2026-12-09. They are the smallest resources that test each claim marked
"not verified". The column "State" is the state at the end of 2026-12-09.

### 9.1 Resources

| # | Resource | Where | Cost | State |
|---|---|---|---|---|
| V1 | A new Azure DevOps project `sand-feeds-test` (not `Platform`) with one project-scoped feed `sand-test` (NuGet and npm, upstreams nuget.org and npmjs). One package each: `Sand.FeedTest 0.0.1` (NuGet, a few KB) and `@sand-test/hello 0.0.1` (npm). | The nquandt ADO organization | $0 (inside the 2 GiB of Artifacts) | Exists. The feed also saved `Humanizer.Core 2.14.1` and `is-number 7.0.0` from its upstreams. Kept for slices 2 and 3. |
| V2 | The managed identity `<prefix>-feeds-id` (POC resource group), added to the ADO organization at Stakeholder, Feed Reader on `sand-test` (then Collaborator for the upstream test). | POC subscription, ADO | $0 | Exists: `<prefix>-feeds-id` in the POC resource group, Stakeholder, member of Readers of `sand-feeds-test`, **Collaborator** on `sand-test`. No Azure role (the V5 roles went with the registry). Kept for slice 3. |
| V3 | One private image `ghcr.io/nquandt/sand-feed-test:1` (a `busybox`-size image, about 2 MB). | The nquandt GitHub account | $0 (inside the free package storage) | Exists, private: `FROM scratch` with one text file (142 bytes of layer). Kept for slice 4. |
| V4 | A classic PAT with only `read:packages`, 7-day expiry, as the Key Vault secret `feed-ghcr-read` in the existing POC vault. Deleted after the test. | POC Key Vault | $0 | **Not made.** A classic PAT needs the owner's browser (9.3). |
| V5 | An ACR Basic `sandfeedtest<random>` with one tiny image, `AcrPull` (and a second run with ABAC and Repository Reader) for `<prefix>-feeds-id`, and one artifact cache rule for the GHCR image of V3. Deleted after the test. | POC resource group | $0.1666 a day (Basic) | Made as `sandfeedtest14c755` (images `feedtest/hello:1`, `other/hello:1`; cache rule from the public `ghcr.io/nquandt/muck`, since V4 was missing), tested, **deleted** 2026-12-09. |
| V6 | Optional: `@nquandt/hello` on `npm.pkg.github.com` and one NuGet package on `nuget.pkg.github.com`. | The nquandt GitHub account | $0 | Exists, private: `@nquandt/sand-feed-test 0.0.1` (npm) and `Sand.FeedTest 0.0.1` (NuGet). Kept. |

The managed identity tests ran in a short Azure Container Instances group `val-feeds-aci` in `rg-sand` (image
`mcr.microsoft.com/azure-cli`, the identity `sand-feeds-id`, restart policy `Never`), one group for each run, each
deleted after its logs were read. The scripts printed only statuses, header values without the query part, and
JWT claims (never a token or a signature).

### 9.2 The test steps and their results

The test steps (in a cloud sandbox, then a Docker sandbox, modes `open` and `deny`):

1. Before any Sand code, with `curl` from a laptop: the feed of V1 with an Entra token of the owner as `Bearer`, then
   as Basic password. Record which works for NuGet and npm, and whether a download is a redirect (status, host).
2. The same with a token of V2 (from a test container app with the identity): Stakeholder enough or not; Feed Reader
   and an upstream package that is not saved yet (expect a refusal), then Collaborator.
3. `curl` the GHCR token flow with V4; then with an installation token of the Sand GitHub App with `packages: read`
   (expect a refusal; record it). Record the blob redirect host.
4. ACR: the exchange flow with an ARM-audience and a `containerregistry.azure.net`-audience token of V2; `AcrPull`;
   then ABAC; record the blob redirect host. A pull through the cache rule of V5.
5. After slice 2: `dotnet restore` and `npm ci` in a sandbox of the owner (person, `azure-devops`), with a repository
   that names the feed in its own `NuGet.config` and `.npmrc`. Check `package-lock.json` keeps the real URLs, the
   sandbox has no token (`rg` over the home folder and the environment), and `POST` is refused.
6. After slice 3: the same with an agent sandbox (Agent Plane, `<prefix>-feeds-id`); and refused on the Docker backend.
7. After slice 4: `crane pull` in the sandbox; `docker pull` and `docker build` with a private `FROM` on Azure (the
   Docker host) and on the Docker backend (the broker); a pull of another repository of the same owner is refused.
8. Measure: the requests and bytes through the control plane for one restore; the time against a laptop with a PAT.

Results, 2026-12-09:

| Step | Result |
|---|---|
| 1 | **Done.** Owner token (`az account get-access-token --resource 499b84ac-...`): `Bearer` and Basic each `200` for the NuGet service index, registrations and flat container, and the npm package document. Downloads: `303` to `<x>vsblobprodcus<n>.blob.core.windows.net` (NuGet and npm), a user delegation SAS (`sp=r`, `sr=b`, 1 hour), `200` with no header, `403` with an `Authorization` header. No header on the feed: `401`. The service index uses ID paths (5.1). |
| 2 | **Done.** Token of `sand-feeds-id` (`idtyp: app`). Adding it as Stakeholder: first `VS403283` (identity too new), then `200`. Stakeholder + Feed Reader only: `404` on each request (Bearer and Basic). Plus Readers of the project: `200` and `303`, as step 1. An upstream-only version as Feed Reader: `404` (`.nupkg`, npm document and `.tgz`). As Collaborator: `200` with the content (no redirect); the next download of it is a `303`. |
| 3 | **Partly done.** V4 does not exist; the GitHub CLI OAuth token (`gho_`, `write:packages`) stood in for it. Realm `401` with no credential for a private image; `200` with Basic for each scope, and the token is `base64(<credential>)`, valid for all repositories of the owner and for an upload start (`202`). Blob: `307` to `pkg-containers.githubusercontent.com`. The installation token of the Sand App could not be made: the App has no "Packages" permission (and this run has no right to sign with its key). V6: npm and NuGet accept `Bearer`, `token` and Basic; downloads `302` to `pkg-npm.githubusercontent.com` and `nugetregistryv2prod.blob.core.windows.net`. |
| 4 | **Done.** Exchange with ARM and `containerregistry.azure.net` audiences: `200` for both (identity and person). With `AcrPull` (no ABAC): pull token for `feedtest/hello` reads it (`200`), not `other/hello` (`401`), no push (`401`); blob `307` to `<region>managed<n>.blob.core.windows.net`. ABAC with `AcrPull` only: `actions: []`, manifest `401`. ABAC with conditional Repository Reader (`feedtest/`): `feedtest/hello` `200`, `other/hello` `actions: []`. Cache rule on Basic (public GHCR source): `200` through the cache with `AcrPull`; `401` with ABAC when the condition does not cover `cache/`. |
| 5, 6 | After slices 2 and 3. |
| 7 | After slice 4. Done ahead, on the owner's computer: `dockerd` uses `registrytoken` with no realm call (section 1). Open: `dockerd` in the Docker host and the platform CA. |
| 8 | After slice 2. |

### 9.3 What the owner must do to finish steps 3 and 4

1. **V4 (the GHCR PAT).** In GitHub: Settings → Developer settings → Personal access tokens → Tokens (classic) →
   Generate new token (classic). Note `sand-feeds-validation`, expiration 7 days, scope `read:packages` only.
   Copy the token, then in a terminal (the token is not written to the history):
   `az keyvault secret set --vault-name sand-kv-ighclsbdhzom4 --name feed-ghcr-read --expires <date + 7 days> --file <a file with only the token>`,
   then delete the file. The secret name is `feed-ghcr-read`. Then run step 3 with the PAT (`GUSER=nquandt`) and
   make one ACR cache rule with a credential set that names that secret (a new Basic registry for one day).
2. **The GitHub App test.** Give the Sand App (`sand-agents-dev`) the repository permission "Packages: Read" and
   accept the new permission on its installation. To sign the App JWT from a computer, the person who runs the test
   needs "Key Vault Crypto User" on the key `github-app-sand-agents-dev` (or run the test from the control plane in
   slice 6). Then request an installation token with `{"permissions": {"packages": "read"}}` and run step 3 with
   it. If GHCR accepts it, note that its realm also returns the token itself, so the full route (4.2) applies.

## 10. Slices

Each slice is small and has tests with fakes before the real test.

| Slice | Content |
|---|---|
| 1 | The catalog (`SAND_FEEDS`, deploy key `feeds`, checks), `identities[].feeds`, profile `feeds` and `sand new --feed`, `policy.feeds`, the effective set, `sand feeds` and `GET /v1/sandboxes/<id>/feeds`. Public feeds: egress hosts in `deny` and `allow-list`. No credential yet. |
| 2 | `/feeds/forward` and the feed rules on both backends (person work): the `azure-devops` source, `bearer` and `basic` forms, `GET`/`HEAD`, streaming, no redirect follow, content hosts (`*.blob.core.windows.net` for Azure Artifacts), the second path prefix by ID (`paths`, read by the deploy script), the `sand:` refusals and the audit. Tested with a fake Azure Artifacts, then against V1. |
| 3 | Agent work: the `managedIdentity` and `secret` sources, cloud only, `<prefix>-feeds-id` in the deploy script, Key Vault roles. Tested against V1 and V2. |
| 4 | OCI: the token route for ACR (`/feeds/oci-token`, the exchange, the check of `actions`), the full route for other registries (the `/v2/<owner>/` and realm rules, the placeholder realm token), the host token of the Docker host, `registrytoken` in the broker for ACR, and the broker's refusal of a full-route registry. Tested with a fake registry, then V3, V4 and a new V5. |
| 5 | Client settings writers (4.4, opt-in) and the hint in the agent files ("use the project's own feed settings with the real URLs and no credential; never look for a token"). |
| 6 | The `entra` person source for ACR (on-behalf-of; the exchange accepts a person's token, the on-behalf-of step is still to test) and the `githubApp` source (only if step 3 shows that GHCR accepts an installation token; 9.3). |
| 7 | Later: `access: "publish"` (the write methods, an audit record for each publish, as a push), and an allow-list of `POST` paths (`npm audit`). |

## 11. What is built

### 0.27.0: the feeds in the Docker host (2026-12-10)

- The Docker host of an Azure sandbox gets the feed rules of its sandbox (4.5): the same routes, refusal routes and
  allow hosts, with a sealed ticket to `/feeds/forward/docker-host`, so a `RUN dotnet restore` or `npm ci` in a build
  step, and a `docker run` container, reach the feeds of the sandbox with the same credential and the same refusals.
  The audit rows name the sandbox with `from: "docker-host"`. The control plane checks that the agent sandbox trusts
  the authority of the Docker host (the `sand-ca` secret).
- Tests: `test/docker-host-feeds.test.ts` (the same rules for a person's sandbox and an agent sandbox, none with no
  feed, a change of the set, the relay rules kept, the forward path with the credential, `405`, `403` and the audit,
  the ticket checks, the authority check).

### 0.25.0: authentication only, no selection (2026-12-10)

- The effective set (5.2) has no selection level for the feeds with a credential: a person's sandbox gets each feed
  with a `person` or `shared` credential, an agent sandbox the feeds of its identity (an Agent Plane sandbox, made with
  no selection, got none before). Public feeds: `default: true`, and the deprecated selection for one release. The
  policy of the session narrows as before. `sand feeds <sandbox>` lists each feed of the catalog that the sandbox does
  not get, with the reason.
- The profile key `feeds`, `--feed` and `--no-default-feeds` are deprecated (a warning of the CLI, no error).
- `configure` stays opt-in; the hint in the agent files says to use the project's own feed settings.
- Each method on the prefixes of a feed goes to `/feeds/forward`: Sand answers a write method with its `405` and an
  audit row, and a feed of the catalog that the sandbox does not get (a refusal route) with a `403` and an audit row.
  Choice: the refusal routes cover only the feeds with a credential (their hosts are already inspected for the routes);
  a public feed host is not made a route. A sandbox has one rule for each prefix of each feed with a credential in
  the catalog (open item 5).
- Tests: `test/feeds.test.ts` (the effective set with no selection, the deprecated selection, the policy),
  `test/feeds-forward.test.ts` (every method is a route, Sand's `405` with an audit row for each method, the refusal
  route), `test/feed-settings.test.ts` (no settings file with `configure` off).

### Slice 1 (0.24.0)

- `SAND_FEEDS` (deploy key `feeds`, flag `--feeds`). The control plane and the deploy script refuse a catalog that is
  not valid, two entries on the same host and path (case is ignored), and a name in `identities[].feeds` that the
  catalog does not have. Sources that are not built yet are refused with "not built yet": `oci` with a credential
  (slice 4), `person: "entra"` and `agent.githubApp` (slice 6). `azure-devops` and `managedIdentity` are refused on a
  host that is not Azure Artifacts (`pkgs.dev.azure.com` or `<org>.pkgs.visualstudio.com`), so such a token never goes
  to another host.
- The route prefix of an Azure Artifacts URL ends with the protocol part (`.../_packaging/<feed>/nuget/` or
  `.../npm/`), so NuGet and npm on one feed are two entries with no overlap. A NuGet index outside Azure Artifacts:
  the folder of the index. Else the path of the URL.
- The content hosts come from the host of the feed (`pkgs.dev.azure.com`: `*.blob.core.windows.net`;
  `api.nuget.org`: `globalcdn.nuget.org`; `pypi.org`: `files.pythonhosted.org`; and the GitHub and Docker Hub hosts),
  plus `contentHosts` of the entry.
- The selection `{ names, defaults }` is stored on the sandbox record, not its result: the effective set is computed
  each time the rules are made (5.2), so a change of the catalog or of the policy applies at the next rule update.
  A sandbox with no selection gets the defaults. `sand new --fresh` keeps the selection of the source.
- `GET /v1/feeds` (the catalog with no secret name and no client ID) and `GET /v1/sandboxes/<id>/feeds` (the
  selection, the effective set with each credential kind, the feeds left out with the reason, and the policy).
  `sand feeds` shows the catalog; `sand feeds <sandbox>` the effective set.
- `sand new --feed <name>` (repeat), `--no-default-feeds`, and the profile key `feeds` (`sand profile set <p> feeds
  a,b`). The CLI checks the names against `GET /v1/feeds` before the create. A local sandbox gives its selection when
  the CLI registers it. A plain service cannot choose the feeds; an agent host can (`sandbox.new.feeds` and
  `defaultFeeds` of the session API).
- `policy.feeds` of a session narrows. A name the catalog does not have is no error there (it only narrows).
- Agent sandboxes: `identities[].feeds` limits only the feeds with a credential; public feeds always apply. An `agent`
  credential serves only a sandbox on the cloud backend; on another backend the `shared` credential, if any.
- Public feeds: their host and content hosts go out in the egress modes `deny` and `allow-list`. On Azure each is an
  `Allow` rule after the other rules, only in `deny` (mode `open` lets all out, and its `Partial` inspection refuses
  `Allow` rules). On Docker the rules file of the local proxy has `allowHosts`. A sandbox with no egress host keeps
  the rule shape of before, so an update does not reset its rules. The release test must check that Azure matches a
  wildcard host (`*.blob.core.windows.net`) in an `Allow` rule.

### Slice 2 (0.24.0)

- Each prefix of each feed with a credential in the effective set is a rule `{ host, path: "<prefix>*", methods:
  ["GET", "HEAD"], headers: { authorization: "Bearer <sandbox token>" }, forward: <control>/feeds/forward }`, on both
  backends (the same table as the Git and Azure rules). The content hosts of such a feed (not its host: that is the
  route) go out in `deny` and `allow-list`.
- A feed whose credential this control plane cannot serve is left out, with the reason in `sand feeds <sandbox>`, and
  gets no rule: a sandbox whose credentials are inside it (no route at all), a person feed with no Azure DevOps login
  of the control plane (`SAND_AZURE_DEVOPS_ORGS`), and the `managedIdentity` and `secret` sources until slice 3.
- `/feeds/forward` takes only a sandbox token of a sandbox with the credentials outside, and the forward headers of
  its backend. It checks the original host and target as `/azure/forward` does (https, the same host, no port), then
  finds the feed by host and path prefix (case is ignored, as Azure Artifacts does) in the effective set computed
  now. So a change of the catalog, the selection or the policy applies at once, also before the next rule update.
- The credential `person: "azure-devops"` is the Azure DevOps login of the owner (`sand login azure-devops`), the same
  login as the Git proxy, refreshed when due. An agent owner has no person login. Form `bearer`: `Authorization:
  Bearer`. Form `basic`: `Basic base64("sand:" + token)` (Azure Artifacts accepts any user name).
- The headers of the sandbox never go on: `authorization`, cookies, `x-api-key`, the API key headers of the package
  clients (`x-nuget-apikey`, npm OTP), and the proxy and forward headers are removed before the credential is added.
  Choice: strip, not refuse. A client that has an old token in its settings still works, and the token never leaves.
- No redirect is followed (`redirect: "manual"`). A `3xx` goes back to the client only when its `Location` is https on
  the feed host or a content host of the feed; else a `502` refusal and an audit row. The `set-cookie` and
  `www-authenticate` headers of the feed are removed. The body is streamed, with no size limit. `HEAD` has no body.
- Refusals are `text/plain` lines that start with `sand:` and end with "Feeds come through Sand. Do not look for a
  token or another way to reach the feed. Tell the user, and do other work.": `403` (no feed in the set for the host
  and path, or no login of the owner), `405` with `Allow: GET, HEAD` (another method), `502` (a redirect to a host
  that is not permitted), and `403` for a `401` or `403` of the feed (the feed refused the credential; no detail).
  A `404` of the feed (Azure Artifacts gives it to a reader with no access) goes back as it is.
- Audit: `feed.refused` (with the reason: not in the set, method, redirect, no credential) and
  `feed.credential_failed`, at most one row an hour for each sandbox, feed and action (in memory: a restart can add
  one row). Reads that pass are not audited.
- The ID paths: the NuGet service index of Azure Artifacts names its resources by ID
  (`/<org>/<project ID>/_packaging/<feed ID>/nuget/v3/...`; checked against V1 on 2026-12-09). The deploy script reads
  `https://feeds.dev.azure.com/<org>/[<project>/]_apis/packaging/feeds/<feed>?api-version=7.1` with the Azure DevOps
  token of the person who deploys, and adds the ID form to `paths` of each Azure Artifacts feed with a credential
  (org-scoped feeds: no project part). It changes nothing in Azure DevOps. If the read fails (in GitHub Actions it
  fails by design: the workflow identity is not in Azure DevOps), the deploy goes on: a feed whose `paths` has an ID
  prefix gets an info line; a feed with none gets a warning that names the feed, the path to add
  (`/<org>/<project ID>/_packaging/<feed ID>/<kind path>/`) and the `GET` that gives the IDs. Keep the ID path in the
  profile (one step for each new feed); without it, NuGet downloads of the feed fail with 401.
- Tests: `test/feeds-forward.test.ts`, with a fake Azure Artifacts (service index, ID paths, `303` to a blob host,
  `401` with no header, `404` for a reader that is not allowed) behind the forward fetch of the service.

### Slice 3 (0.24.0)

- `credential.agent.managedIdentity`: an Azure DevOps token (`499b84ac-.../.default`) of that managed identity of the
  container app, kept until 10 minutes before its end; two requests at the same time make one token request; a
  failure is not kept, and the next request has a new token source (as the Git credential).
- `credential.agent.secret` and `credential.shared.secret`: the value of the secret in the Key Vault of the deployment
  (`SAND_KEY_VAULT_URL`), read with the identity of the service (it has "Key Vault Secrets User" on the vault
  already, so no new role), kept 10 minutes. Form `basic` uses the `username` of the secret (else `sand`).
- Only a cloud deployment has these sources (`feedTokens` of the service, made when the catalog names one). With no
  such source a feed is left out with the reason. An `agent` credential serves only a sandbox on the cloud backend:
  `/feeds/forward` checks it again. On Docker an agent sandbox gets the `shared` secret of the feed, if any; else the
  feed is left out ("an agent credential serves only a sandbox on the cloud backend") and its route refuses. Choice:
  a shared secret serves a Docker sandbox, because the value stays in the control plane; only the agent's own
  identity is bound to the cloud (ADR 0006).
- A credential that the control plane cannot get: `502` with a `sand:` text and no detail; the log of the control
  plane has the reason (the source, never a value); audit `feed.refused` with the reason "no credential".
- The deploy: `--feeds-identity` (profile `feedsIdentity`) makes `<prefix>-feeds-id`, gives it to the service, and
  shows its client ID and the steps in Azure DevOps (Stakeholder; the feed role Reader; for a project feed the
  project group Readers). The script changes nothing in Azure DevOps. Each client ID that the catalog names must be a
  managed identity in the subscription; the deploy gives it to the service (as `gitApps`). Each secret that the
  catalog names must be in the Key Vault of the deployment: else the deploy stops with the `az keyvault secret set`
  command to run (it reads no value). The deployment sets `SAND_KEY_VAULT_URL` when `feeds` is set.
- Choice: the catalog names the client ID, not the word "feeds-id", so the same catalog works with an identity that
  an operator made. The first deploy with `--feeds-identity` shows the client ID to put in the catalog.
- Tests: `test/feed-tokens.test.ts` (token and secret keep times, one request for two callers, no value in an
  error, the agent and shared sources through `/feeds/forward`, `managedIdentity` on Docker, a person's sandbox
  never uses an agent credential, a control plane with no source).

### Slice 5 (0.24.0)

- At each connect of a sandbox (the CLI after `new` and `start`, and the control plane when it prepares a cloud
  sandbox), Sand writes the client settings of each feed of the effective set with `configure: true`, from
  `GET /v1/sandboxes/<id>/feeds`. The real URL, no credential: the route adds it outside the sandbox.
  - NuGet: `~/.nuget/NuGet/NuGet.Config`, `<add key="<name>" value="<url>" protocolVersion="3" />` in
    `packageSources`, between `<!-- sand:feeds:begin -->` and `<!-- sand:feeds:end -->`. A new file when there is
    none; in a file of the user, before `</packageSources>`, or a new `packageSources` before `</configuration>`. A
    file that Sand cannot read so (no `</configuration>`, or `<packageSources />`) stays as it is.
  - npm: `~/.npmrc`, between `# sand:feeds:begin` and `# sand:feeds:end`, at the end (a later key wins):
    `@<scope>:registry=<url>` for each scope of the feed (`scopes`, now also in the feed view), else `registry=<url>`
    for the first feed with no scope; `audit=false` when that registry has a credential (an audit is a `POST`, and the
    route takes only `GET` and `HEAD`).
  - A feed that leaves the set: its line goes at the next connect; the rest of each file stays.
- Not written yet: `pip.conf` and Maven `settings.xml` (the brief of this work named NuGet and npm only).
- A control plane before the feeds (`404` on the route): no settings, no error. Another error stops the connect, as
  the other settings do.
- The hint in `~/.claude/CLAUDE.md` and `~/.omp/agent/AGENTS.md` (the Sand block) has a line: use the project's own
  feed settings (`nuget.config`, `.npmrc`) with the real feed URLs and no credential, Sand adds the credential
  outside the sandbox; never look for a token or a PAT, never put one in `nuget.config`, `.npmrc` or an environment
  variable; give a `sand:` refusal to the user and do not try another way.
- Tests: `test/feed-settings.test.ts` (the writers, the merge with a file of the user, the removal, a control plane
  before the feeds, and a cloud sandbox that the control plane prepares).

## Open items

1. Closed 2026-12-09: Azure Artifacts accepts `Bearer` and Basic (step 1).
2. Closed 2026-12-09: Stakeholder is enough for a managed identity; a project-scoped feed also needs the project's
   Readers (step 2).
3. GitHub App installation tokens on GHCR and GitHub Packages (step 3): blocked, the App has no "Packages"
   permission (9.3). If no, GitHub content uses a shared secret (full route) or ACR artifact cache.
4. `dockerd` in the Docker host and the platform CA (step 7). `registrytoken` without a realm call: closed
   2026-12-09.
5. The number of rules that an Azure egress policy accepts (each feed adds one to three rules: an Azure Artifacts
   feed has two prefixes, a full-route registry has the `/v2/<owner>/` and realm rules). The Docker host of a sandbox
   has its own policy with the same feed rules (4.5): no policy gets more rules.
6. The classic PAT (V4) on GHCR, and an ACR cache rule with a credential set for a private GHCR image (9.3).
