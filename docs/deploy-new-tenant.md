# Deploy sand in a new tenant

This document is a procedure for a platform engineer. Follow it from top to bottom.
It makes a full deployment of `sand` in a new Microsoft Entra tenant, in new Azure subscriptions,
and with a GitHub organization that has Enterprise Managed Users (EMU).
You need no knowledge of how the team built the system.

Status: parts of the procedure are "preview" (agent identities, installation tokens of the GitHub App,
credentials outside the sandbox). See [stable-surface.md](stable-surface.md).

Marks in this document:

- **Not confirmed: check before use.** The repository does not confirm the statement. Check it before you rely on it.
- **Gap.** The repository has no command or no text for this step. A person with the knowledge must fill it.

CAUTION: Never write a secret in this procedure, in a script, in a chat, or in an environment variable.
The procedure needs no secret from you. The only secrets are the private keys of the GitHub Apps (`.pem` files).
Each goes into Key Vault and then you delete it.

## 1. The values

Write down each value before you start. Do not put the values of a real tenant in this repository.

| Placeholder | Meaning | Where it comes from |
|---|---|---|
| `<tenant>` | The ID of the Entra tenant. | `az account show --query tenantId -o tsv` |
| `<subscription>` | The ID of the Azure subscription of the control plane. | The organization. |
| `<resource group>` | The resource group of the control plane. The script makes no resource group: it must exist. | You choose the name. |
| `<region>` | The region of the resource group. | You choose. The sandbox group must be in a region that has Azure Container Apps Sandboxes (Not confirmed: check before use which regions). |
| `<registry>` | The image registry, `ghcr.io/<owner>` (GitHub Container Registry, the owner of the repository). Nothing is made in Azure for it. | The GitHub owner of the repository. |
| `<prefix>` | The start of the names of the resources. Default `sand`. | You choose, or keep the default. |
| `<app name>` | The name of the Entra app registration of the API. The CLI app is `<app name>-cli`. Default `sand-control-plane`. | You choose, or keep the default. |
| `<sandbox group>` | The name of the sandbox group (Azure Container Apps Sandboxes). | You choose the name. |
| `<sandbox resource group>` | The resource group of the sandbox group. Default: `<resource group>`. | You choose. |
| `<sandbox region>` | The region of the sandbox group. Default: the region of the resource group. | You choose. |
| `<disk image>` | The name of the disk image in the sandbox group. Default `sand-base`. | You choose, or keep the default. |
| `<control plane URL>` | The address of the service, `https://...`. | The deploy script prints it. |
| `<vault>` | The name of the Key Vault. | The deploy script prints it ("Key Vault: ..."). |
| `<key name>` | The name of the App key in the vault. | You choose the name. |
| `<key identifier>` | `https://<vault>.vault.azure.net/keys/<key name>/<version>`. It is not the key. | Step 9. |
| `<blueprint name>` | The short name of a blueprint in the identities file, for example `dev`. | You choose. |
| `<blueprint client ID>` | The client ID of a blueprint. | Step 6. |
| `<identity>` | The name of an agent identity, for example `agent-<team>-dev`. | You choose. |
| `<identity client ID>` | The client ID of the agent identity. | Step 6. |
| `<engineer object ID>` | The Entra object ID of an engineer. | Entra. |
| `<identities file>` | The JSON file with the blueprints, the identities and the named GitHub Apps. One file for all environments. | Step 6. |
| `<GitHub org>` | The GitHub organization of the enterprise that owns the App. | The organization. |
| `<app name GitHub>` | The name of the default GitHub App. The installation token path shows `<app name GitHub>[bot]` as the pusher. | You choose the name. |
| `<GitHub client ID>` | The client ID of the default GitHub App. Not a secret. | The settings page of the App. |
| `<GitHub App ID>` | The App ID of the default GitHub App. Not a secret. | The settings page of the App. |
| `<App name>` | The short name of a named App in the table `gitApps` (lower-case letters, digits and hyphens), for example `team-a` or `read-all`. | You choose. |
| `<pem file>` | The private key file of an App. A secret. Short life: you delete it in step 9. | Step 9. |
| `<test repository>` | A repository with the App installed, for the tests: `<owner>/<name>`. | You choose. |
| `<other repository>` | A repository where the App is NOT installed. | You choose. |
| `<engineer>` | The name of the test engineer. | The organization. |

## 2. Prerequisites and roles

### 2.1 Tools

On the computer of the platform engineer:

| Tool | Version | Used for |
|---|---|---|
| Bun | 1.4.5 (the version of the CI and of the base image) | The deploy script and the `sand` CLI from source. |
| Git | Any current version | The script reads the commit for the image tag, so the repository must be a Git checkout. |
| Azure CLI (`az`) | Not confirmed: check before use which minimum version. | The deploy script runs `az`. It must be signed in. |
| Docker with Linux containers (x86-64) and buildx | Any current version | `sand image build`, local sandboxes, the push of the base image, and `--build local` (the service image with no CI, step 3.6). |
| `aca` (Azure Container Apps CLI) | Not confirmed: check before use which version. | The sandbox group and its disk image (step 4). |
| `gh` (GitHub CLI) | Optional | The deploy script tries `gh release download v<version>` for the `sand` programs. If this fails, the script builds the programs on the computer. |

Install the dependencies of the repository one time:

```
bun install
```

On Windows, the script calls `az` through `cmd /c`. Run the commands in this document in a terminal where `az` works.

### 2.2 Roles for each step

The code and the documents do not list the roles in one place. This table comes from what the script, the Bicep file and the documents do.

| Step | What happens | Role that the person needs |
|---|---|---|
| 3 (deploy, base resources) | The script makes resources in `<resource group>`. The Bicep file makes role assignments on the Key Vault and on the storage account. | Azure: "Owner" on `<resource group>`. Or "Contributor" together with "User Access Administrator" (or "Role Based Access Control Administrator"). |
| 3 (deploy, Entra) | The script makes the app registrations `<app name>` and `<app name>-cli`, sets a scope, makes service principals, and makes the service principal of the sandbox API (`az ad sp create`). | Entra: a role that can make app registrations and service principals. Not confirmed: check before use which role (candidates: "Application Developer", "Application Administrator", "Cloud Application Administrator"). The default of a tenant can forbid users to register applications. |
| 3 (deploy, sandbox group) | The script gives the identity of the service the role "Container Apps SandboxGroup Data Owner" on the sandbox group. | Azure: a role that can make role assignments on the sandbox group ("Owner" or "User Access Administrator"). |
| 3 (deploy, image) | The image `sand-control:<tag>` must be in the registry (`ghcr.io/<owner>`). CI pushes it with the `GITHUB_TOKEN`, or `--build local` builds it with the local `docker buildx` and pushes it (`docker login ghcr.io`). The deploy reads the tags. | GitHub: a token that can write packages of the owner (`write:packages`) for `--build local`. CI needs none beyond its `GITHUB_TOKEN`. |
| 3 (deploy, secrets and release) | The deployer writes the secrets in the Key Vault and the `sand` programs in Blob Storage. The Bicep file gives the deployer "Key Vault Secrets Officer" and "Storage Blob Data Contributor". | Nothing more. The role of a new vault or account can need some minutes: the script waits. |
| 4 (disk image) | The platform builds the disk image from the source (`aca sandboxgroup disk create --source`), or makes it from a public base image by digest (`--base-image-ref`, `aca sandboxgroup disk create --image`). No identity of the sandbox group. | Azure: a role that can make disk images in the sandbox group (the deployer). |
| 4 (sandbox group) | Make the group and the disk image. | Gap: the repository does not tell the role. |
| 5 (`sand signin`) | An engineer signs in. | An account in the tenant. No Azure role (requirement ID-1). |
| 6 (blueprints and agent identities) | `scripts/setup-identities.ts` makes the blueprints, their service principals and the agent identities. | Entra: "Agent ID Developer" or "Agent ID Administrator" (from the Microsoft documentation, not verified). The owner of a blueprint can make agent identities of it with no Agent ID role. The test tenant used "Global Administrator". |
| 6 (federated credentials) | The deploy script (step 10) makes a federated credential on each blueprint. | Entra: owner of each blueprint, or an administrator that can change app registrations. Not confirmed: check before use. |
| 6 (Azure roles of identities) | Give an Azure role to each agent identity. | Azure: "Owner" or "User Access Administrator" at the scope of the role. |
| 7 (model logins) | `sand login <provider>` | The license of the provider for the engineer. No Azure role. |
| 8 (GitHub App) | Make the App, give the permissions, make the key, install the App. | GitHub: owner of `<GitHub org>`. See section 4. |
| 9 (key import) | `az keyvault key import` | Azure data-plane role "Key Vault Crypto Officer" on the vault. The vault uses RBAC. "Owner" alone is not sufficient for data-plane actions. A new role assignment can need up to some minutes before it works (seen in practice). |
| 10 (second deploy) | The script gives the identity of the service "Key Vault Crypto User" on each App key (the default App and each App of `gitApps`), one assignment for each key. | Azure: a role that can make role assignments on the key or the vault ("Owner" or "User Access Administrator"). If the vault is in a different subscription, the script shows the `az role assignment create` command for a person with the access. |

### 2.3 What an Entra administrator can do ahead of time

Ask the Entra administrator for these items before the work starts. They are the usual wait.

1. The right to make app registrations and service principals for the person who runs the deploy script (see the table above).
2. The blueprints, their service principals and the agent identities (step 6), if your platform engineer has no role for them.
   The administrator can run `scripts/setup-identities.ts` and give the identities file to the platform engineer.
3. The service principal of the sandbox API (client ID `09038876-718e-488e-afe0-d9b02234cf6b`). The script tries `az ad sp create` for it. If this fails, the script prints a message and the CLI app has no permission for the sandbox API.
   With a control plane the engineers do not use that API directly.
4. Optional: a grant for the whole tenant for the permission of the sandbox API. `docs/control-plane.md` says that the sandbox API shows one approval page to each engineer, unless an administrator gives the approval for the tenant.
   See section 17 for a difference between this statement and the code.

The sign-in of the engineers needs no approval page for the control plane: the script pre-authorizes the Azure CLI and the `sand` CLI for the scope `sand.use`.

## 3. Base resources and the control plane

WARNING: Each deploy replaces the settings of the service. A deploy without `--identities` removes the agent identities.
A deploy without the three GitHub options removes the GitHub App settings. A flag that is absent removes that setting.
Thus each deploy must repeat all flags that you want to keep. A deploy takes approximately 12 minutes.

1. Sign in to Azure with the account of the platform engineer.

   ```
   az login --tenant <tenant>
   ```

2. Select the subscription.

   ```
   az account set --subscription <subscription>
   ```

3. Make the resource group. The script does not make it.

   ```
   az group create --name <resource group> --location <region>
   ```

4. Images: no Azure registry is made. The images go to `ghcr.io/<owner>` (GitHub Container Registry). Nothing to run here
   unless you use `--build local`: then sign in once with `docker login ghcr.io` (a token with `write:packages`).
   The service (and the relay of `--docker-relay`) pulls its image with no credential: the packages `sand-control`
   (and `iroh-relay`) must be public. GitHub makes a new package private. After the first push, open the package on
   GitHub (Package settings, "Change visibility") and make it public. Else the new revision cannot pull its image.

5. Make the sandbox group. Do it before step 3.6 if you use cloud sandboxes (the usual case). `mise install` in the
   checkout gives the `aca` CLI at the version of `mise.toml`.

6. Deploy the base resources and the control plane. This first deploy has no identities and no GitHub options.

   ```
   bun scripts/deploy-control.ts --subscription <subscription> --resource-group <resource group> --registry ghcr.io/<owner> --sandbox-group <sandbox group> --base-image-if-needed --allowed-users '["<engineer object ID>"]' --admin-users '["<your object ID>"]' --build local
   ```

   The deploy does not build images in Azure (no ACR Task). The service image `sand-control:<tag>` must be in the
   registry `ghcr.io/<owner>` before the first change in Azure: `<tag>` is the version for a checkout of the release tag `v<version>`,
   else the short commit. With no CI, `--build local` builds a missing image on this computer with `docker buildx`
   (linux/amd64) and pushes it after `docker login ghcr.io`; this needs Docker with buildx. With a GitHub Actions workflow
   (`.github/workflows/deploy-poc.yml`, job `image`, and `docs/deploy-github-actions.md`), CI builds and pushes the
   image of each tag, and the deploy only checks that it is there. Without the image and without `--build local`, the
   script stops before any change to Azure resources and says how to get the image. (The Entra app registrations come
   before this check: a new tenant keeps them, and the next deploy uses them.) With `--docker-relay`, the same holds for the relay
   image `iroh-relay:<version>-<digest>`.

   `--base-image-if-needed` makes the disk image of the sandboxes in the same deploy (section 4 tells more). A person in
   `--admin-users` can admit more engineers on the web page (Settings, "Users") with no new deploy. To get an object ID:
   `az ad signed-in-user show --query id -o tsv` (you) or `az ad user show --id <user name> --query id -o tsv`. In
   Windows PowerShell 5.1 a JSON value in an argument loses its quotes: use a `--config` profile there
   ([configuration.md](configuration.md)).

   Every deployment now requires `--allowed-users`, a nonempty JSON array of admitted Entra object IDs, or `allowedUsers` in a `--config` deployment profile. Repeat the complete list on redeploy. The service denies all other users and their sandbox credentials. Existing POC registration reuse and optional budgets are described in [control-plane.md](control-plane.md#owner-managed-poc-deployment).

   The script does these steps (it prints each one):
   - It makes the Entra app registrations and prints their client IDs.
   - It makes the base resources: managed identity, Key Vault (Azure RBAC), logs, Container Apps environment, storage account.
   - It makes the secrets `seal-key` and `link-key` in the Key Vault. It makes a secret only if it is not there. A new seal key would make all stored logins useless.
   - It gives the identity of the service the role on the sandbox group.
   - It uploads the `sand` programs for `sand update` (the GitHub Release `v<version>`, or a build on this computer).
   - It checks that the service image is in the registry (with `--build local`: builds and pushes it when it is not), then deploys the service.
   - It adds the address of the service as a redirect address of type "Single-page application" to `<app name>-cli`.

   Other options (all optional):

   | Option | Meaning |
   |---|---|
   | `--location <region>` | The region of the resources. Default: the region of the resource group. |
   | `--prefix <prefix>` | The start of the resource names. Default `sand`. |
   | `--app-name <app name>` | The name of the API app registration. Default `sand-control-plane`. |
   | `--sandbox-resource-group <name>`, `--sandbox-region <region>`, `--sandbox-image <disk image>` | Where the sandbox group is, and the default disk image. |
   | `--min-replicas 0\|1`, `--sync-interval <time>` | The store is SQLite with Litestream by default (`--store` takes only `sqlite`); the profile field `store: { "url": "https://<host>/<db>/" }` selects a sqliteless database, with its token in the environment variable `SAND_DB_TOKEN` ("The two stores"). `--min-replicas 0` (the default) scales to zero and has the lowest cost. See `docs/control-plane.md`. |
   | `--release-dir <folder>`, `--no-release` | The `sand` programs for `sand update`. |
   | `--no-web` | No web app and no terminals. |
   | `--build local` | Build a missing image (`sand-control`, and `iroh-relay` with `--docker-relay`) with the local `docker buildx` and push it. Without it, a missing image stops the deploy. |
   | `--apps-only` | Make only the Entra app registrations, print the `control` and `entra` values, and stop. |
   | `--plan` | Change nothing: show what the deploy would set on the service app, compared with the live app (the section "See what a deploy would change" after step 8). |

   The script is safe to run again.

7. Write down the output: `<control plane URL>`, `<vault>`, `<tenant>`, the client ID of the API, and the client ID of the CLI.
   The script prints the `control` and `entra` sections for `config.json` at the end.

8. Check that the service runs.

   ```
   curl https://<control plane host>/healthz
   ```

   Expected result after the store opens: `{"ok":true,"sessionStoreReady":true}` (`GET /healthz` needs no sign-in). During startup it may report `sessionStoreReady:false`; the first request after a sleep can take 30 seconds.

### See what a deploy would change (`--plan`)

Run the deploy with the same profile and flags, and add `--plan`:

```
bun scripts/deploy-control.ts --config <profile> --plan
```

The plan makes no change: no Azure or Microsoft Graph write, no image build or push, no upload, no role assignment,
no Entra change. It reads and checks the profile with the same code as the deploy (a profile that the deploy refuses,
the plan refuses too), and builds the same template parameters. Then it computes the service app as
`infra/control.bicep` makes it: the environment variables (values and secret references), the secrets, the image tag
of the checkout, the CPU and memory, the scale (minimum and maximum replicas), the ingress, the identities, the disk
and the probes. It reads the live app with `az containerapp show` and prints one line for each setting:

```
  same            image: ghcr.io/<owner>/sand-control:0.41.0
  changed         scale.minReplicas: 0 -> 1
  added           env SAND_PERSON_CLIENTS: ["<client ID>"]
  removed         env SAND_OLD_SETTING: <old value>
  same            env SAND_DB_URL: <secret, same>
  not comparable  secret sand-db-token: <secret, not comparable>
```

The full JSON of `SAND_SERVICES`, live and planned, follows (it has URLs and audiences, no secret). The last line is
`plan: N changes`, where N is the number of changed, added and removed settings; the exit code is 0.

- A secret value is never printed. A variable whose name ends in `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or
  `CONNECTION_STRING`, or whose value looks like a credential, is compared by its SHA-256 on this computer and shown as
  `<secret, same>` or `<secret, changed>`. `SAND_DB_URL` from the secret `SAND_STORE_URL` is shown the same way. A
  secret of the app with a value (`sand-db-token`, `platform-status-key`) cannot be read with `az containerapp show`:
  it is `<secret, not comparable>` and does not count as a change. A Key Vault reference is compared by its address.
- The values that come from the base resources (the vault, the storage account, the identity, the environment) are
  read with `show` and `list` commands. On a first deploy they are not there: the plan shows `(made by the deploy)`.
- Without `--entra-api-client-id`, the plan finds the registrations by name with a Graph read (`az ad app list`); with
  `--skip-entra` it makes no Graph call. The plan does not show changes of the registrations, the Key Vault secrets,
  the disk image, the release files or the relay container group: only the service app.
- The plan does not go with `--stage-image` or `--apps-only`. `--build local` and `--base-image` have no effect on it.

The plan is read only by construction: `scripts/deploy-plan.ts` imports no step of the deploy that writes, and each
Azure CLI call goes through a runner that refuses a command that is not a read (`show`, `list`, `exists`,
`get-access-token`, or `az rest --method GET`). `test/deploy-plan.test.ts` runs the script with `--plan` and a fake Azure
CLI and checks each command.

### Optional: connect a service to Sand

A service (for example a planner or a CI bot) calls Sand through the public API. Record the client ID of the service identity (for example a managed identity of the service) and, if the service has a web app, the client ID of that web app. The service identity is the service caller: its app-only token carries `Sand.Service`. The web app of the service is a person client.

The Sand API registration needs an enabled `Sand.Service` app role that allows `Application`. When the script makes the registration, it adds the role and keeps the existing app roles. When you reuse registrations (`--entra-api-client-id`), the script does not change their app roles: the owner of the registration adds `Sand.Service`. With a service of mode `app`, the deploy stops before a change if the reused registration does not have the role. The reuse path does not create registrations. It changes a reused registration only to add a value that is missing: the scope and the `http://localhost` redirect of the public client, and the pre-authorized applications of the API. An Entra operator assigns `Sand.Service` to the service identity. If the service has a web app, the operator also gives that app the delegated Sand scope and admin consent.

In the Sand `deploy-control.ts` profile, allow the service and the browser origin of its web app:

```json
{
  "services": [{ "appId": "<client ID of the service identity>", "mode": "app", "name": "planner" }],
  "personClients": ["<client ID of the service web app>"],
  "webOrigins": ["https://<service web host>"]
}
```

The deploy maps `services` to `SAND_SERVICES` and adds Sand's own CLI and web client IDs to `SAND_PERSON_CLIENTS`. `webOrigins` configures CORS for `/v1`. The URLs must be HTTPS. After the deploy and the Entra grants, each person grants the service in **Settings → Services**. The app-only service cannot act for that person before the grant, or after it is revoked or expires. See [service callers](service-callers.md).

### Optional: the relay for Docker (`--docker-relay`)

Off by default. With it, the Docker connections of a cloud sandbox go through a relay in a VNet of the deployment,
not through an exec stream of the control plane ([the Docker design](docker-design.md), "Slice 3 of the relay:
built"). It needs `--sandbox-group` and the image recipe 19 or later (`sand-iroh`).

```
bun scripts/deploy-control.ts ... --sandbox-group <group> --docker-relay [--relay-address-space 10.61.0.0/16]
```

Or `"dockerRelay": true` and `"relayAddressSpace": "10.61.0.0/16"` in the profile. The address space is a /16 to a
/23 that no network of the tenant uses (it is not peered; the sandboxes reach only the relay in it). The deploy:

1. makes the Key Vault secret `relay-token` (random, never printed) if it is not there;
2. checks that the image `iroh-relay:<version>-<digest>` is in the registry (one tag for each pinned version and
   content of `images/relay`: the release of n0, checked against its sha256, and the supervisor that stops the relay
   after 10 minutes with no client). CI builds and pushes it to `ghcr.io/<owner>` (job `image` of `deploy-poc.yml`); with no CI,
   `--build local` builds it with the local `docker buildx` and pushes it. No ACR Task;
3. makes, in the region of the sandbox group: the VNet `<prefix>-vnet` (the subnet `sandboxes`, a /24 delegated to
   `Microsoft.App/environments`, with the NSG `<prefix>-sandboxes-nsg`; the subnet `relay`, a /29 delegated to
   `Microsoft.ContainerInstance/containerGroups`), the container group `<prefix>-relay` (1 vCPU, 1 GB, a private IP,
   port 80, restart policy `OnFailure`; it pulls the public image with no credential), the custom role "Sand relay operator" (read, start, stop of
   the container group only) for the control plane, and the VNet connection `<prefix>-relay` of the sandbox group;
4. sets on the service `SAND_DOCKER_TUNNEL=relay`, `SAND_DOCKER_RELAY_URL`, `SAND_DOCKER_RELAY_ADDRESSES`,
   `SAND_DOCKER_RELAY_TOKEN` (a Key Vault reference), `SAND_DOCKER_RELAY_ID` and `SAND_AZURE_VNET_CONNECTION`.

The deployer needs `Microsoft.Authorization/roleDefinitions/write` (Owner or User Access Administrator) for the custom
role. Look first with a what-if: `az deployment group what-if` with the same parameters.

The control plane starts the relay at the first Docker connection (about 30 s) and stops it at the end of the last
grant. Sandboxes and Docker hosts made before stay on the exec tunnel until they get new compute.

The cost: the relay is about $0.054 an hour while it runs and $0 while it is stopped (Azure Container Instances,
1 vCPU and 1 GB). The VNet, the subnets, the NSG and the role cost nothing. Docker used 4 hours a day on work days:
about $5 a month; the relay running all the time: about $40 a month.

To turn it off: set `SAND_DOCKER_TUNNEL=exec` on the container app, or deploy again with no `--docker-relay` (the
Azure resources stay; delete them by hand if you want).

## 4. The base image and the cloud disk image

The base image has OMP, the Azure CLI, Git, the session keeper, the connection program, and the Docker client, the
Docker broker and the preloaded BuildKit image (an Azure Docker host runs the same disk image).
The recipe number is `IMAGE_VERSION` in `src/version.ts` (32 in 0.30.0; read it there, it grows with the releases). A sandbox with an older recipe does not work with all functions.

The sandbox group must exist first. Then the deploy script can make the disk image:

```
bun scripts/deploy-control.ts --config <profile> --base-image
```

With `--base-image` (or `"baseImage": true` in the profile), the script makes a new disk image with the name of `--sandbox-image` (default `sand-base`) and the labels `sand.recipe` and `sand.version`. The platform builds it from the committed files of the checkout (`git archive HEAD`, with `images/base/Dockerfile` at the root of the build context and the recipe written in): `aca sandboxgroup disk create --source`. There is no registry and no pull, so the sandbox group needs no managed identity. The service uses the newest disk image of that name. The build has no layer cache: it compiles the connection program and takes about 15 to 25 minutes. Uncommitted changes are not in the image: the script gives a warning for them.

#### From a base image in a registry (`--base-image-ref`)

With `--base-image-ref <registry>/<repository>@sha256:<digest>` (or `"baseImageRef"` in the profile), the script makes the disk image from that image instead: `aca sandboxgroup disk create --image <ref>`, with the same name, labels and "only when the recipe is newer" rule. The ref must name the image by digest (a tag is refused), and it must be the base image of the same recipe as the checkout: the script writes the recipe of the checkout in the label `sand.recipe`, it does not read it from the image. The image must be public: the script gives `aca` no `--username`, `--token` or `--identity`, so the sandbox group still needs no managed identity. With no ref, the script builds from the source as above.

The deploy-poc workflow does this: its job "image" builds the base image from the same build context (`bun scripts/images.ts base-context <folder>` writes it) with the GitHub Actions layer cache, pushes it to `ghcr.io/<owner>/sand-base` with the tags `recipe-<recipe>` and `<version>`, and gives the digest to the deploy. A recipe is built once: a run that finds the tag `recipe-<recipe>` only adds the version tag. To build and push the image from a computer instead (Docker with buildx, signed in to the registry):

```
D=$(mktemp -d)/base
bun scripts/images.ts base-context "$D"
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --tag ghcr.io/<owner>/sand-base:recipe-<recipe> --push "$D"
docker buildx imagetools inspect ghcr.io/<owner>/sand-base:recipe-<recipe>   # the digest
bun scripts/deploy-control.ts --config <profile> --base-image --base-image-ref ghcr.io/<owner>/sand-base@sha256:<digest>
```

A new GitHub Container Registry package is private. Make it public one time after its first push (GitHub > Packages > `sand-base` > Package settings > Change visibility > Public); the image has only open-source content. Until then the workflow gives a warning and the deploy builds from the source.

The sandbox group must have no managed identity. The platform gives each sandbox a token of an identity of the group (`IDENTITY_ENDPOINT`), and the code in the sandbox can read it. The deploy script gives a warning if the group has one. To remove it:

```
aca sandboxgroup identity remove --group <sandbox group> -g <sandbox resource group> --system-assigned
```

With `--base-image-if-needed` (or `"baseImageIfNeeded": true` in the profile), the script reads the label `sand.recipe` of the newest ready disk image and makes a new disk image only when there is none, or when its recipe is older than the recipe of the checkout (no label counts as older). Else it shows "not made again". If it cannot read the disk images, it stops before the service image: it does not make a disk image blind. The deploy-poc workflow uses this option, so a release with a new recipe makes its disk image.

With `--base-image` or `--base-image-if-needed`, the deployer gets the role "Container Apps SandboxGroup Data Owner" on the sandbox group: the disk images are data of the group, and an Owner of the resource group has no data role. A new role can need some minutes; the script waits for it. The script gives `aca` the region of the group (`--sandbox-region`, else the location of the group), so it needs no `aca config`.

With neither option, the script reads the label `sand.recipe` of the newest disk image and gives a warning if it is older than the recipe of the checkout. A disk image from before this change has no label, and the script gives a warning for it too.

To do the steps by hand (Git Bash, or a shell with `tar` and `sed`):

1. Make a build context from the committed files, with the Dockerfile at the root and the recipe of `IMAGE_VERSION` in `src/version.ts`:

   ```
   D=$(mktemp -d)
   git archive HEAD | tar -x -C "$D"
   sed "s/^ARG SAND_IMAGE_VERSION=0/ARG SAND_IMAGE_VERSION=<recipe>/" images/base/Dockerfile > "$D/Dockerfile"
   ```

2. Make the disk image. The platform builds it; the build needs access to the internet (Docker Hub, the Microsoft package repository, GitHub).

   ```
   cd "$D"
   aca sandboxgroup disk create --group <sandbox group> -g <sandbox resource group> --name <disk image> --source . --label sand.recipe=<recipe>
   ```

3. Delete the build context (`rm -rf "$D"`).

After a change of the base image recipe (a new `sand` version), build the image again and make a new disk image.

### Test a new disk image before everyone gets it

New sandboxes, the rolls of running cloud sandboxes (`docs/sandbox-updates-and-names.md`, part 2) and the Docker hosts
of sandboxes on the default image use the newest disk image of the default name: `--sandbox-image` of the deploy
(default `sand-base`), which the deploy gives the service as `SAND_AZURE_IMAGE`. So a new disk image under the default
name reaches everyone. To try a new recipe first:

1. From a checkout of the new version, stage the disk image under a test name, for example `sand-base-next`:

   ```
   bun scripts/deploy-control.ts --config <profile> --stage-image sand-base-next
   ```

   With `--stage-image <name>` (or `"stageImage": "<name>"` in the profile), the deploy makes a new disk image of the
   checkout under that name, as `--base-image` does (the platform builds it from the committed files, or makes it from
   the image of `--base-image-ref` when it is given, with the labels `sand.recipe` and `sand.version`; the deployer
   gets the data role on the sandbox group; a fresh Azure login before each step in GitHub Actions), and stops. The
   script prints how many minutes the disk image took. It runs no other step: no registration, no base resources, no release
   upload, no service image and no service update, so the settings of the service (`SAND_AZURE_IMAGE`) do not change
   and no sandbox gets the image unless it asks for it. `--base-image` and `--base-image-if-needed` are left out (a
   note says so). The name must not be the default name (`--sandbox-image`): that is `--base-image`. It needs
   `--sandbox-group` and the `aca` program, as `--base-image`. Do not use a deploy with `--sandbox-image
   sand-base-next` for this: that makes the name the default of the service, so each new sandbox gets it. Do not
   leave `stageImage` in a profile that a normal deploy uses: each deploy with it only stages.
2. Test it: `sand new <name> --backend azure --image sand-base-next`. A sandbox made with its own image does not roll
   to the default image, and its Docker host is made on the same disk image (the image of the sandbox comes before
   `SAND_DOCKER_HOST_IMAGE`, see [Docker design](docker-design.md), "The image"), so the broker and the engine of the
   new recipe are tested too. A sandbox made before the deploy of the control plane with this rule (or a Docker host
   made before it) keeps its Docker host until it is made again (`sand delete` and a new sandbox is the simple way).
   The control plane under test must be of a version with this rule; the service code of the new version is not
   staged: it reaches everyone with the deploy of step 3.
3. When it works, deploy the new version with the default name (`--base-image-if-needed`, or the deploy-poc
   workflow). The deploy makes the disk image of `sand-base` for the new recipe, and new sandboxes get it. To stage
   again, run step 1 again: the newest disk image of the name wins. A staged disk image that no sandbox uses any more
   can be deleted: find its ID with `aca sandboxgroup disk list --group <sandbox group> -g <sandbox resource group>`,
   then `aca sandboxgroup disk delete --group <sandbox group> -g <sandbox resource group> --id <ID>`.

The steps by hand above (with `--name sand-base-next`) still work, for a computer that cannot run the deploy script.

## 5. Sign in with Entra (`sand signin`)

Do these steps on each computer of an engineer. The platform engineer does them first, for the tests.

1. Install `sand`. From the repository:

   ```
   bun link
   ```

   Or use the page of the control plane (Settings, section "The sand CLI") and see `docs/guide.md`.

2. Give the address of the control plane to the CLI.

   ```
   sand config control <control plane URL>
   ```

   The command gets the settings with `GET /v1/setup` and writes the `control` and `entra` values to `~/.sand/config.json`.

3. Sign in.

   ```
   sand signin
   ```

   The browser opens. On a computer with no browser, use `sand signin --device`.

4. Check the sign-in and the connection.

   ```
   sand login
   ```

   Expected result: the lines `Control plane: <address>` and `Signed in as: <your account>`. (`sand version` does
   not check the sign-in: the control plane gives its version with no sign-in.)

## 6. Blueprints, agent identities, and the identities file

This step is optional. Skip it if no sandbox needs an identity for Azure. Then deploy without `--identities`.
See `docs/agent-identity.md` for the model. The rule: one identity for one team in one environment, and one blueprint for each environment.
One control plane and one identities file hold all environments and all identities.

1. Make one blueprint for each environment, its service principal, and one agent identity for each team in that environment.
   The script `scripts/setup-identities.ts` (draft) does this, and writes the identities file. Run it one time for each blueprint.
   First, run it with `--dry-run`. Then it sends only GET requests and prints each other request.

   ```
   az login --tenant <tenant>
   bun scripts/setup-identities.ts --tenant <tenant> --blueprint <blueprint display name> --blueprint-key <blueprint name> --identity <identity> --user <engineer object ID> --out <identities file> --dry-run
   ```

   Read the output. Then run the same command with no `--dry-run`.

   | Option | Meaning |
   |---|---|
   | `--blueprint <blueprint display name>` | The name of the blueprint in Entra, for example `sand-agents-dev`. The script finds the blueprint by this name, or makes it. |
   | `--blueprint-key <blueprint name>` | The short name of the blueprint in the identities file, for example `dev`. |
   | `--identity <identity>` | The name of an agent identity. Repeat the option for more identities. The name in Entra is the same. |
   | `--user <engineer object ID>` | An engineer that can use the identities. Repeat the option for more engineers. `*` permits each engineer of the tenant. |
   | `--sponsor <user object ID>` | The sponsor of a new blueprint and of a new identity. Default: the signed-in user. Entra needs a sponsor. |
   | `--local` | The identities permit a sandbox on the computer of an engineer. With no `--local`, a new identity is cloud only, and an existing entry keeps its value. |
   | `--out <identities file>` | Write or update the identities file. The script keeps the other entries, `gitApps` and each `git` policy. With no `--out`, the script prints the values. |
   | `--role <role> --scope <scope>` | Put the role and the scope in the printed role commands (see item 3). |
   | `--dry-run` | Send only GET requests. Print the other requests and the new file. Write nothing. |

   - The signed-in user becomes the owner of a new blueprint.
   - The script is safe to run again. A second run finds the objects by name and changes nothing.
   - The script stops with an error if an application with the blueprint name is not a blueprint,
     if an identity with the name belongs to a different blueprint, or if the file has a different client ID for the same name.
   - The script makes no credential on the blueprint. The deploy of step 10 makes the federated credential.
   - Status: a draft. The create requests are the same as the requests of the hand test in a test tenant on 2026-11-24.
     A dry run in a test tenant on 2026-11-24 verified the requests that find an object. Not verified: the script has not made an object in a tenant.
     See the header of the script for the source of each request, and the Graph permissions.
   - The Microsoft documentation says that blueprints made through Microsoft Graph must also be registered in the Agent 365 registry.
     The test tenant had no Agent 365 license and did not need it for the token flow. Not confirmed: check before use in your tenant.

2. Give each identity a sponsor. The script does this with `--sponsor`, or with the signed-in user.

3. Give each identity the Azure roles that its work needs, with a small scope (for example "Reader" on one resource group).
   The control plane gets no Azure role in the subscriptions of the environments.
   The script does not give roles. It prints one command for each identity. Run it as a person with the role "Owner" or "User Access Administrator" at the scope:

   ```
   az role assignment create --assignee-object-id <identity object ID> --assignee-principal-type ServicePrincipal --role <role> --scope <scope>
   ```

   The test of 2026-11-24 used `--assignee-principal-type ServicePrincipal`, and the role worked immediately.

4. Check the identities file `<identities file>`. It holds no secret. If you did not use `--out`, write it. The format is the JSON of `SAND_IDENTITIES`:

   ```json
   {
     "blueprints": { "<blueprint name>": "<blueprint client ID>" },
     "identities": [
       {
         "name": "<identity>",
         "blueprint": "<blueprint name>",
         "clientId": "<identity client ID>",
         "users": ["<engineer object ID>"],
         "local": true
       }
     ]
   }
   ```

   - `users`: object IDs. `["*"]` permits each engineer of the tenant. Groups do not work: the sign-in token has no group claim.
   - `local`: `true` permits a sandbox on the computer of an engineer. The default is `false` (cloud only).
   - Names use lower-case letters, digits and `-`, and start with a letter. The client IDs are GUIDs.
   - The control plane does not start if the file is not valid.

5. Optional (preview): add a Git policy for unattended work. The identity then gets installation tokens of the GitHub App, not the login of an engineer.

   ```json
   {
     "name": "<identity>",
     "blueprint": "<blueprint name>",
     "clientId": "<identity client ID>",
     "users": ["<engineer object ID>"],
     "git": {
       "github.com": { "repositories": ["<owner>/<name>"], "access": "read" }
     }
   }
   ```

   - `repositories`: 1 to 100 exact names `owner/name`. No wildcards.
   - `access`: `read` (clone and fetch) or `write` (also push). The default is `read`.
   - A policy needs the key of its GitHub App in the deploy (step 10). Without the key, the proxy refuses the Git requests of the identity.
   - A policy with no `app` uses the default App of the deployment. The field `app` names an App of the table `gitApps` (step 6.6).

6. Optional (preview): name more than one GitHub App. Section 8 tells which Apps to make. The identities file then gets the table `gitApps`, and a policy names its App with `app`.
   The value of a host can also be a list of 1 to 10 policies, each with its own App, repositories and access. A repository is in one policy of an identity at most.

   ```json
   {
     "blueprints": { "<blueprint name>": "<blueprint client ID>" },
     "gitApps": {
       "team-a": { "host": "github.com", "appId": "<App ID>", "key": "<key identifier of team-a>" },
       "read-all": { "host": "github.com", "appId": "<App ID>", "key": "<key identifier of read-all>" }
     },
     "identities": [
       {
         "name": "<identity>",
         "blueprint": "<blueprint name>",
         "clientId": "<identity client ID>",
         "users": ["<engineer object ID>"],
         "git": {
           "github.com": [
             { "app": "team-a", "repositories": ["<owner>/<team repository>"], "access": "write" },
             { "app": "read-all", "repositories": ["<owner>/<other repository>"], "access": "read" }
           ]
         }
       }
     ]
   }
   ```

   - The name of an App has lower-case letters, digits and hyphens only. The name `default` is for the default App of the deployment.
   - `host`: the Git host of the App. `appId`: the App ID or the client ID. `key`: the key identifier in Key Vault. These values are not secrets.
   - The control plane does not start if an App has a bad value or a name two times, or if a policy names an unknown App or an App of a different host.
   - A policy uses only its own App. If that App is not installed on a repository, the sandbox gets `403`. The proxy never uses a different App.
   - If the App has less permission than the access of the policy (for example the access `write` and an App with only "Contents: Read"), GitHub refuses the token. Give such an identity the access `read`.

7. The deploy of step 10 makes a federated credential on each blueprint. It trusts the managed identity of the service. Nothing else holds a secret.
   The blueprints and the agent identities must exist before that deploy.

## 7. Model provider logins

Each engineer does this one time. The control plane keeps the logins and refreshes them. A sandbox never holds a login.

1. Show the status.

   ```
   sand login
   ```

2. Log in to each provider that the organization permits.

   ```
   sand login github-copilot
   ```

   ```
   sand login anthropic
   ```

   The default providers of the service are `github-copilot` and `anthropic` (`SAND_PROVIDERS`).

3. Set the default models.

   ```
   sand config models github-copilot/<model>
   ```

Risk, from `docs/control-plane.md`: a provider can forbid the use of a subscription login outside its own tool. Get a decision for each provider before the tenant uses it.

## 8. The GitHub Apps

Do this with an owner of `<GitHub org>`. The organization uses `github.com` with Enterprise Managed Users (EMU). See section 14.

### 8.1 Which Apps to make

Make one App for each trust class. Do not make one App for each identity, and do not make one for each environment.
In GitHub, the permission level, the list of installations and the bot name are properties of an App. The limit for one identity is its Git policy in the identities file.

Example set (placeholders):

| App | Permissions | Installed on | Used by |
|---|---|---|---|
| The default App `<app name GitHub>` | "Contents" and "Pull requests": read and write. Device flow on. | The repositories of the engineers (the outer limit of the user token path). | The login `sand login github`, and each policy with no `app`. |
| One App for each team, for example `team-a` | "Contents" and "Pull requests": read and write. | Only the repositories of that team. | The identities of that team, with the access `write`. GitHub shows `<name of the App>[bot]` as the pusher. |
| One read-only App, for example `read-all` | "Contents": read. | All repositories, or many. | Identities that read the code of other teams, and a security agent. GitHub refuses a push with its tokens, also if a policy has the access `write`. |

The identities file expresses this with the table `gitApps` and a list of policies for one host (see step 6.6). The default App stays outside the table.

### 8.2 Make each App

1. In `<GitHub org>`, make a new GitHub App with its name.
2. Set these values:

   | Setting | Default App | Named App |
   |---|---|---|
   | Enable Device Flow | On | Not necessary |
   | Webhook (Active) | Off | Off |
   | Expire user authorization tokens | On | Not necessary |
   | Repository permission "Contents" | Read and write | Read and write, or Read for the read-only App |
   | Repository permission "Pull requests" | Read and write | Read and write, or No access for the read-only App |
   | Repository permission "Workflows" | No access | No access |
   | Where can this App be installed | Your choice. Start with the organization only. | Your choice. Start with the organization only. |

   `docs/git.md` names only "Enable Device Flow", "Contents: Read and write", and no webhook. The other values come from the practice of the test in a personal tenant. Sand itself does not use "Pull requests". If the same App is the `github-app` credential of switchboard for agent sessions, give it the permissions that the GitHub tools need (see `docs/git.md`, "GitHub from a sandbox").

3. Install each App on the repositories of its class. Do not select "All repositories" for an App that can write. The installation list is the outer limit of the identities that use the App.
4. Write down `<GitHub client ID>` and `<GitHub App ID>` of the default App, and the App ID of each named App, from the settings pages.

The default App (`--github-client-id`, `--github-app-id`, `--github-app-key`) also serves the device-flow login (`sand login github`). The control plane needs `--github-client-id` for the Git proxy of the host, also if all identities use named Apps.

Gap: the deploy script has no option for the client secret of the App (`SAND_GITHUB_CLIENT_SECRET`).
The service reads that variable "only if GitHub refuses a refresh without it" (`src/control/serve.ts`).
Not confirmed: check before use if the refresh of an expiring user token works without a client secret. The repository has no test against GitHub for the refresh.
Do not put the client secret in an environment variable by hand. Ask the owner of the project how to store it.

## 9. Import the App keys into Key Vault

WARNING: A `.pem` file is a secret. Keep it on one computer. Do not send it by chat or e-mail. Delete it after the import.

Each App needs its own key import (the default App and each named App). Do steps 1 to 6 for each App, with a `<key name>` for each App.
The Key Vault of the deployment exists after the first deployment (step 3). The App keys can go into it. The deploy script gives the role "Key Vault Crypto User" on each key (step 10).

1. In the settings page of the GitHub App, select "Generate a private key". GitHub gives a `.pem` file. This is `<pem file>`.
2. Make sure that you have the role "Key Vault Crypto Officer" on `<vault>`. If not, ask for it. The role can need up to some minutes before it works. If the import gives a 403 error after the role assignment, wait and try again.
3. Import the key as a key that cannot be exported.

   ```
   az keyvault key import --vault-name <vault> --name <key name> --pem-file <pem file> --protection software
   ```

   Do not give `--exportable` and do not give a release policy. Use `--protection hsm` in a Premium vault if your rules need a hardware key.

4. Check the result. The output must show `exportable: false` (the field `attributes.exportable`).
5. Delete `<pem file>` from the computer. Delete all copies. Keep no copy.
6. Get the key identifier, with the version.

   ```
   az keyvault key show --vault-name <vault> --name <key name> --query key.kid -o tsv
   ```

   This is the key identifier of that App. It is an address, not a secret. For a named App, write it as `key` in the table `gitApps`.

To change the key later: import a new version, deploy with the new key identifier, then delete the old key in GitHub.

## 10. The second deploy: identities and GitHub

Run the deploy script again. Repeat all flags of step 3 and add these. A flag that is absent removes that setting. The deploy takes approximately 12 minutes.
Each later change of the identities file (also a change of a Git policy) needs a new deploy of this kind.

```
bun scripts/deploy-control.ts --subscription <subscription> --resource-group <resource group> --registry ghcr.io/<owner> --sandbox-group <sandbox group> --allowed-users '["<engineer object ID>"]' --identities <identities file> --github-client-id <GitHub client ID> --github-app-id <GitHub App ID> --github-app-key <key identifier> --build local
```

The script gives these rules:

- `--github-app-id` and `--github-app-key` must be given together, with `--github-client-id` of the same App. Else the script stops with exit code 2.
- The script gives the identity of the service the role "Key Vault Crypto User" on each App key (the default key and the key of each App in `gitApps`), on the key and not on the vault. The named Apps have no flags: the identities file has the data.
- With `--identities`, the script makes a federated credential (name `<prefix>-control`) on each blueprint. The credential trusts the managed identity of the service.
- The script checks that the service image `sand-control:<tag>` is in the registry `ghcr.io/<owner>` (CI pushes it; with no CI, add `--build local`), then deploys a new revision.

If the vault is in a different subscription, the script shows an `az role assignment create` command. Give it to a person with the access.

To use only the user token path (no installation tokens), give only `--github-client-id <GitHub client ID>`.
If the identities file has `gitApps` and `--github-client-id` is absent, the script shows a warning: the service then has no Git proxy for GitHub.

### The repository list (`gitRepositories`)

With a Git host and no repository list, the script writes the warning "All repositories that a login can read are
open to sandboxes". To limit the repositories, set the list in the profile (or `--git-repositories '<JSON>'`):

```json
"gitRepositories": {
  "read": ["github.com/<owner>", "dev.azure.com/<organization>", "github.com/microsoft"],
  "write": ["github.com/<owner>", "dev.azure.com/<organization>"],
  "outside": "ask"
}
```

A pattern is a host and a path prefix on whole path parts (no wildcard). A `write` pattern also permits a read. The Git
proxy refuses each other repository. The rules and the approvals are in `docs/repository-approvals.md`. With egress
`open`, the list fully limits private repositories and pushes; reads of public repositories are fully limited only
with egress `deny`.

## 11. Log in to GitHub

Each engineer does this one time. The computer of the engineer gets no token.

```
sand login github
```

The control plane starts the device flow. Open the page that the command shows, type the code, and approve the App.
The control plane keeps the user token sealed and refreshes it.

## 12. Verification

Run these checks after the deploy. Use `<test repository>` (the App is installed) and `<other repository>` (the App is NOT installed).

### 12.1 User token path

Checked in a personal tenant on 2026-11-24. Repeat the checks in the new tenant.
Do each check in a local sandbox and in a cloud sandbox:

- Local: `sand new <name>`. With an `https://` control plane, the credentials are outside always (the mode follows the control plane address). This needs Docker and the base image recipe 4 or newer.
- Cloud: use a cloud sandbox created by Agent Plane through its service API; a person can no longer bind an identity with `sand new`.

| # | Check | Command | Expected result |
|---|---|---|---|
| 1 | Clone, commit and push to the test repository. | `sand exec <name> -- git clone https://github.com/<test repository>.git /workspace/test` then commit, then `git push` in that folder | Clone and push work. |
| 2 | Clone of a repository where the App is not installed. | `sand exec <name> -- git clone https://github.com/<other repository>.git /workspace/other` | The command fails with 403. |
| 3 | No token in a file. | `sand exec <name> -- cat /state/home/.sand/token` | The token in the file is the word `outside`. No real token. |
| 4 | No token in the environment. | `sand exec <name> -- env` | No variable holds a token. The variable `IDENTITY_HEADER` (with an identity) has the word `outside`. |
| 5 | Git direct to GitHub without the proxy has no credential. | `sand exec <name> -- env GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/<owner>/<repo>` | The command fails with "could not read Username". This was the result in the test of 2026-11-24. |
| 6 | GitHub shows the engineer. | Open the commit and the push in GitHub. | The pusher is `<engineer>`, not a bot and not a shared account. |

The file for check 3 is `~/.sand/token` in the home folder `/state/home` of the sandbox.

### 12.2 Installation token path (preview)

Results of 2026-11-24, in a personal tenant, with ONE App (the default App). Repeat the checks in the new tenant.
Put a Git policy on an identity (step 6.5): `<test repository>` with `access: "write"`. For checks 4 and 5, use a second policy or a second identity with `access: "read"`.
Create an agent-owned cloud sandbox through Agent Plane; `sand new --identity` is no longer available to a person.

| # | Check | Expected result | Result of 2026-11-24 |
|---|---|---|---|
| 1 | The control plane signs the App JWT with a Key Vault key that cannot be exported (`exportable: false` after `az keyvault key import ... --protection software`). | The sandbox gets a token. | Pass. |
| 2 | Clone and push to `<test repository>` with `access: "write"`. | Works. GitHub shows `<app name GitHub>[bot]` as the pusher. | Pass. |
| 3 | Clone of a repository that is not in the policy. | 403. | Pass (403). |
| 4 | Access `read`: clone. | Works. | Pass. |
| 5 | Access `read`: push. | 403. | Pass (403). |
| 6 | A policy that lists a repository where the App is not installed. | The other repository still works (the control plane asks for a token for the one repository). The repository without the installation gets 403. | Pass. |
| 7 | No token in a file and no token in an environment variable of the sandbox. | No real token. | Pass. |
| 8 | A refusal of Key Vault (for example no role on the key). | The sandbox gets 502. | Not tested. |

Not yet verified against real GitHub:

- Two Apps in one control plane (the table `gitApps`).
- A list of policies for one identity.
- The removal of a cached token after GitHub refuses it (`401`).
- A local Docker sandbox with the installation token path.
- Enterprise Managed Users.

The repository tests these parts only against a local copy of the GitHub API with a local key in place of Key Vault.

Gap: the audit record `git.push` should have `credential: "installation"` and the name of the identity.
The repository has no command and no API to read the audit record, thus the procedure has no check for it.

### 12.3 Azure identity

From `docs/agent-identity.md`. Give the identity the "Reader" role on one resource group `<identity resource group>` first.

| # | Check | Command | Expected result |
|---|---|---|---|
| 1 | The identity is available. | `sand identities` | The list has `<identity>`. |
| 2 | The Azure CLI in the sandbox uses the identity. | `sand exec <name> -- az group list` | The list shows only the resource group of the role. |
| 3 | A write is refused. | `sand exec <name> -- az group create --name <test group> --location <region>` | Azure refuses it. The message names the agent identity. |
| 4 | A sandbox created without an identity has no identity. | Make a sandbox without an identity. Run `sand exec <name2> -- az group list`. | No identity variables, and the Azure CLI is not signed in. |
| 5 | The same identity after a move (local sandbox). | `sand move <name> --to <backend>` | The sandbox uses the same identity with no new sign-in. A cloud-only identity (`local: false`) does not work after a move to Docker. |
| 6 | A delete revokes the access. | Keep the token of a sandbox (test only), then `sand delete <name>`, then use the endpoint. | The token endpoint gives 401. Not confirmed: check before use how to keep the token on a sandbox with the credentials outside. |

## 13. More than one environment

One control plane serves all environments (decision of the owner, 2026-11-24). For dev, test and production:

- Use one identities file for all environments, with one blueprint for each environment. A blueprint cannot get a token for an agent identity of a different blueprint.
- Make GitHub Apps for each trust class, not for each environment (section 8). The Git policy of an identity limits the repositories that it can use.
- Each App has its own key in the Key Vault of the deployment.
- A separate control plane for each environment is not the selected design.
- With one control plane, the engineers sign in and log in to the providers one time.

## 14. EMU and the GitHub organization

This section is about what differs from a personal account. The repository was tested only with a personal GitHub account and one App.
Each statement here is **Not confirmed: check before use**, unless it says that the repository confirms it.

- The GitHub App is owned by an organization of the enterprise, not by a person. Not confirmed: check before use.
- An organization owner installs the App on the repositories. The repository confirms that an administrator installs the App and that the list of repositories is the outer limit (`docs/git.md`). That an organization owner is the role is not confirmed.
- The user tokens belong to managed users: the `sand login github` flow gives the token of the managed user who approves the device flow. Not confirmed: check before use.
- A managed user can use the App only in the repositories that the organization policy allows for that user. Not confirmed: check before use.
- The device flow works for managed users, and the enterprise policy for GitHub Apps permits it. Not confirmed: check before use.
- The Git host name. This section assumes EMU on `github.com`, not a `ghe.com` host. The default host of the code is `github.com`, so the GitHub host setting needs no work. (If a `ghe.com` host or a GitHub Enterprise Server host is used later, the service has `SAND_GITHUB_HOST` and `SAND_GITHUB_API`. The deploy script and the Bicep file do not set them.)
- Where the App is visible in the enterprise, and who approves a new App, depend on the enterprise policy. Not confirmed: check before use.

Ask the owner of the project (or GitHub support) to confirm each item before the production deploy.

## 15. Known limits and open points

From the documents of this repository. No new claims.

**Status**

- Git proxy (clone, fetch, push) with the sandbox token: done, with a test of the real `git` program on the two sides.
- The GitHub login in the control plane (device flow, refresh): done against a local copy of the GitHub endpoints. It was not tested against GitHub until the test of 2026-11-24 for the user token path (see section 12.1). The refresh of a user token is not recorded as tested in this repository.
- Installation tokens: done against a local copy of the GitHub API. Tested on 2026-11-24 against GitHub and Key Vault in a personal tenant with one App (section 12.2). More than one App, a list of policies, and EMU are not tested against GitHub.
- Agent identities, installation tokens and credentials outside the sandbox are preview: they can change in any version.

**Git**

- One Git request has a body of 64 MB at most. A larger push must go in parts.
- Git LFS does not work yet.
- The Git proxy refuses pushes to `main`, `master`, and a non-empty repository's default branch. Use another branch and open a pull request.
- Agent-identity Git policies can restrict repositories and grant read-only access. Ordinary user-login access follows the person's Git permissions; those policy limits do not apply to every sandbox.
- `sand new` writes the Git login's `user.name` and `user.email` when available. If Sand cannot read the Git identity, it writes a warning for the engineer.
- Sand has no GitHub REST API path; the Git proxy permits only Git. GitHub API work from a sandbox goes through the MCP gateway (see [MCP](mcp.md)). An Azure DevOps pull-request API is not implemented.
- An engineer logs in again only if the refresh token gets no use for 6 months, or an administrator revokes the approval.

**Identities and credentials**

- Each change of the identities file (also a change of a Git policy) needs a deploy today. A deploy takes approximately 12 minutes.
- Each deploy must repeat all flags. A flag that is absent removes that setting.

- A cloud-only identity (`"local": false`) is not a hard wall. An engineer can read an access token in a cloud sandbox. The token stops after about 60 minutes. Use Azure roles with a small scope.
- A sandbox with the credentials outside can use the access through the proxy while it runs. It cannot get a child token.
- A reader of the Azure sandbox resource can read the egress policy. Since 0.32.0 it holds no sandbox token and no relay secret: it holds an egress ticket (`sbe_...`), which the control plane accepts for 8 hours from its making, only on the paths of the rules (the gateway, Git, the bridge, the relays, Docker, the identity endpoint and the forward paths, never `/v1`), and never to make a token. With a Docker grant it also holds relay grant tokens (`sr1.<grant>.<end>.<MAC>`) with the same end. The control plane renews both about every 6 hours while the sandbox runs. Give the role on the sandbox group only to the control plane and to the operators anyway. Never print a policy: use `aca sandbox list --query` with fields that hold no secret, not `-o json` (docs/upgrade.md).
- A Docker sandbox with the egress `open` (the default) has no egress firewall. It can reach all hosts directly. The modes `deny` and `allow-list` (`sand new --egress`) need the credentials outside.
- A sandbox with an older base image recipe does not trust the proxy certificate. Build the image again.
- The tests of an identity ran in a tenant with no Microsoft Agent 365 license. These functions need the license and were not tested: Conditional Access for agents, Identity Protection for agents, and the governance functions.
- Not built: a resource group for each session, groups in the policy, an end time for an identity on a sandbox, and budgets.

**Control plane**

- Scale to zero: with `--min-replicas 0` the refresh timer does not run. A login that nobody uses for longer than its grant life ends, and the engineer must log in again. The first request after a sleep can take 30 seconds.
- Claude logins end after about 30 days (an observation in the OMP source).
- Keep the maximum of the copies that can write at 1.
- The Key Vault of the base resources keeps deleted items for 7 days (soft delete).
- Service callers can create and manage their own sandboxes under the restrictions in [service callers](service-callers.md); Sand has no generic scheduler that automatically assigns work to child sandboxes.
- The OMP library changes fast and gives no promise for the modules that the gateway uses. The version is pinned.

**Releases and clients**

- The programs for `sand update` have no signature. Windows and macOS can block them. Nobody tested the macOS programs on a Mac.
- A built program cannot build the base image. A registry must give the image to the engineers (`sand image build` needs the repository).
- Not known: if the computers of the engineers permit a program that downloads a new program (application control).

**Web app**

- The owner POC verified real browser Entra sign-in, sandbox listing, shell execution, agent-terminal reconnect and fresh inference. Test sign-in separately in each tenant.
- The web app can start a cloud session with selected repositories and move a sandbox between backends; see [web](web.md) and the [user guide](guide.md).

## 16. Removal

The repository has no script that removes a deployment. This section lists what the code and the documents support.

### 16.1 Revoke access of one engineer or one sandbox

- `sand delete <name>` revokes the sandbox token and the tokens of its child sandboxes, and removes the cloud sandbox and its record. Do `sand pull <name>` first: a delete removes all files.
- `sand logout <provider>` removes a login of a provider from the control plane.
- `sand signout` removes the Entra sign-in from a computer.
- A deploy without `--identities` removes the setting `SAND_IDENTITIES`: then no sandbox gets an Azure token.
- A deploy without `--github-app-id` and `--github-app-key` removes the installation tokens.
- The engineer's GitHub login: the repository supports only that an administrator can revoke the approval of the App in GitHub. Not confirmed: check before use where and how.

### 16.2 Revoke the GitHub App

- Remove the installation of the App from the repositories in GitHub (the outer limit of all sandboxes). Not confirmed: check before use the steps in your enterprise.
- Delete the private key of the App in GitHub, and delete the key in the Key Vault.

### 16.3 What the deploy makes

Use this list if you remove the deployment. The deletion commands are not in the repository and were not tested.

| Item | Made by | Name |
|---|---|---|
| Entra app registrations | The script | `<app name>` and `<app name>-cli`, with their service principals |
| Federated credential on each blueprint | The script (`--identities`) | `<prefix>-control` |
| Role of the service on the sandbox group | The script | "Container Apps SandboxGroup Data Owner" |
| Role of the service on the App key | The script (`--github-app-key`) | "Key Vault Crypto User" on the key |
| The relay for Docker (`--docker-relay`) | The Bicep file | `<prefix>-vnet`, `<prefix>-sandboxes-nsg`, `<prefix>-relay` (container group and VNet connection of the sandbox group), the role "Sand relay operator (<prefix>, <resource group>)", the secret `relay-token`, the image `iroh-relay:<version>-<digest>` |
| Managed identity, Key Vault, Log Analytics workspace, Container Apps environment, storage account, Container App | The Bicep file | `<prefix>-control-id`, `<prefix>-kv-<unique>`, `<prefix>-logs`, `<prefix>-env`, `<prefix>st<unique>`, `<prefix>-control` |
| Role assignments of the Bicep file | The Bicep file | On the vault and the storage account |
| Container image of the service | CI (`deploy-poc.yml`, job `image`) or `--build local` | `sand-control:<version>` (a release tag) or `sand-control:<commit>` in `ghcr.io/<owner>` |
| The resource group, the sandbox group, the base image and the disk image | You (the steps above) | |
| Blueprints, their service principals and agent identities | `scripts/setup-identities.ts` (step 6) | The names that you gave |
| Azure roles of the agent identities | You (step 6, the printed commands) | |

The service holds the database (all logins, sealed) in the storage account. Deleting the storage account removes the logins and the audit record.
The Key Vault has soft delete (7 days). A new deploy with the same names can need the purge of the deleted vault. Not confirmed: check before use.

## 17. Differences between the documents and the code

The code is correct where it differs from a document. The differences found while this document was written:

1. `docs/control-plane.md` says that the sandbox API shows an approval page to each engineer at the first sign-in. In `src/cli/main.ts` the CLI asks for the audience of the sandbox API only when the configuration has no `control.url`. With a control plane, the sign-in asks only for the control plane audience. The script still adds the permission to the CLI app.
2. `docs/git.md` and `docs/control-plane.md` say the key identifier is `https://<vault>/keys/<name>/<version>`. The code (`parseKeyVaultKeyId`) accepts a key identifier with no version. The version is recommended.
3. `docs/git.md` lists the settings of the GitHub App without "expire user authorization tokens", "Workflows: no access" and "selected repositories only". Section 8 has them from the practice of the test.
4. The header of `scripts/deploy-control.ts` says that the sign-in needs to "change the resource group and make an app registration". The Bicep file and the script also make role assignments. They need a role that can write role assignments.
5. The deploy script and the Bicep file have no option for `SAND_GITHUB_HOST` and `SAND_GITHUB_CLIENT_SECRET`, but `docs/git.md` and `src/control/serve.ts` describe them (`docs/git.md` describes `SAND_GITHUB_API` and the host in the same way). For `github.com` with EMU the host setting is not needed.
6. `docs/git.md` says that a named App needs no device flow, but that the control plane needs `--github-client-id` for the Git proxy. The deploy script only shows a warning, and does not stop, if `gitApps` has data and `--github-client-id` is absent.

## 18. Open gaps in the repository

These gaps are in the repository, not only in this document:

- The script that makes the blueprint and the agent identities (step 6) is a draft. It has not made an object in a tenant.
  A dry run on 2026-11-24 verified only the requests that find an object. The script does not register a blueprint in the Agent 365 registry.
- The roles of the person who deploys are not complete (section 2.2): the Entra role for the app registrations and the role to make the sandbox group are not known.
  The Entra role for step 6 is from the Microsoft documentation only. The test tenant used "Global Administrator".
- No command reads the audit log. The checks of the audit record have no command.
- No script removes a deployment (section 16).
- Service callers are supported when `SAND_SERVICES` and the required Entra/client configuration are deployed; they are off by default. See [service callers](service-callers.md).
