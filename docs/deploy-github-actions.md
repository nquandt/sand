# Deploy from GitHub Actions

The workflow `.github/workflows/deploy-poc.yml` runs `scripts/deploy-control.ts` for the POC. A tag `v<version>` runs it
(`release.yml` calls it), and it runs by hand (Actions > deploy-poc > Run workflow), on GitHub-hosted runners (`ubuntu-24.04`).
It signs in to Azure with OIDC: there is no Azure secret in GitHub.

Sand deploys alone (platform ADR 0008). Sand's deploy app, `sand-deploy`, trusts only this repository and its
environment `poc`, and has roles only in Sand's resource group `rg-sand`. A role assignment outside `rg-sand`, or a
federated credential for another repository, is a defect. Another product deploys with its own app into its own group.

The workflow uses the registrations of the profile as they are (`--skip-entra`): it makes no Microsoft Graph call.
Thus the identity of the workflow needs no Graph permission and no admin consent. A deploy from your computer
(without `--skip-entra`) must have set the registrations up first, and it must run again if the URL of the service changes,
because only that deploy adds the SPA redirect addresses.

## Set up once

1. An Entra app registration for the workflow (or a user-assigned managed identity): `sand-deploy` (its name was
   `sand-poc-deploy` before 0.18.1; the client ID did not change). Add one federated credential to it, for this repository only:
   - Issuer: `https://token.actions.githubusercontent.com`
   - Subject: the `sub` claim of the GitHub token. This repository uses the format with IDs:
     `repo:<owner>@<owner id>/sand@<repository id>:environment:poc` (for example `repo:contoso@12345678/sand@987654321:environment:poc`).
     A repository with the older format has `repo:<owner>/sand:environment:poc`. The log of the step `azure/login`
     prints the subject ("subject claim"): if the sign-in fails with AADSTS700213, copy it from there.
   - Audience: `api://AzureADTokenExchange`

   ```bash
   az ad app create --display-name sand-deploy --query appId -o tsv
   az ad sp create --id <appId>
   az ad app federated-credential create --id <appId> --parameters '{"name":"github-poc","issuer":"https://token.actions.githubusercontent.com","subject":"<subject>","audiences":["api://AzureADTokenExchange"]}'
   ```

2. Roles of its service principal, all in the resource group of the POC (`rg-sand`) and nowhere else:
   - "Owner" on the resource group of the POC. The deploy makes role assignments (Key Vault, storage) and changes the
     Container App. The images are in the GitHub Container Registry (`ghcr.io/<owner>`), not in Azure: the job `image`
     pushes them with the `GITHUB_TOKEN`. "Contributor" with "Role Based Access Control Administrator" is the smaller
     choice.
   - The sandbox group is in the same resource group. A sandbox group in another group of the same deployment needs
     "Owner" (or "Role Based Access Control Administrator") there too; that group then belongs to Sand.

   ```bash
   az role assignment create --assignee <appId> --role Owner --scope /subscriptions/<subscription>/resourceGroups/<resource group>
   ```

3. In GitHub, Settings > Environments, make the environment `poc`. In a public repository, limit it to the tags `v*`
   (deployment branches and tags) and add a required reviewer.

4. Environment secrets for the Azure IDs. They are not secret, but GitHub masks a secret in the logs, and a public
   repository has public logs. The workflow also reads them from environment variables of the same names (the
   step "Mask the Azure IDs" then masks them after its own header, which shows them once).

   | Name | Value |
   | --- | --- |
   | `AZURE_CLIENT_ID` | The client ID of the registration of step 1 |
   | `AZURE_TENANT_ID` | The tenant ID |
   | `AZURE_SUBSCRIPTION_ID` | The subscription of the POC |

5. Environment secrets:

   | Name | Value |
   | --- | --- |
   | `SAND_POC_PROFILE` | The whole JSON of your profile (for example `~/.sand/poc-deploy.json`). The workflow removes `releaseDir` and `identities`, because their paths are on your computer, and sets `registry` to `ghcr.io/<owner>` (the owner of the repository). |
   | `SAND_POC_IDENTITIES` | Optional. The JSON of the identities file (`--identities`). With no value, the deploy removes the agent identities (as a deploy with no `--identities` does). |

   ```bash
   gh secret set SAND_POC_PROFILE --env poc --repo <owner>/sand < ~/.sand/poc-deploy.json
   gh secret set SAND_POC_IDENTITIES --env poc --repo <owner>/sand < ~/.sand/identities-poc.json
   ```

6. Optional: the platform dashboard (platform ADR 0009, `dashboard/README.md` of `nquandt/platform`). With none of
   these, the deploy and the service do not change.

   | Name | Kind | Value |
   | --- | --- | --- |
   | `PLATFORM_STATUS_KEY` | secret | The key of the service's status endpoint: `openssl rand -hex 32`. Keep it: the endpoint ID comes from it. |
   | `PLATFORM_DASHBOARD_IDS` | variable | The `endpointId` of the dashboard's `GET /v1/version`. With the key, the deploy gives both to the service. |
   | `PLATFORM_DASHBOARD_URL` | variable | The dashboard. With it, the workflow registers each deploy after it (a failure does not fail the deploy). |
   | `PLATFORM_DASHBOARD_AUDIENCE` | variable | The dashboard's app ID URI (`api://<client ID>`). The registration of step 1 needs the app role `Platform.Register` on that app. |
   | `SAND_POC_CONTROL_URL` | variable | Optional. The URL of the control plane (`https://<app>.<environment>.<region>.azurecontainerapps.io`) for the registration when the deploy step gives no URL. |

## Run

A tag `v<version>` deploys the POC: the release workflow (`release.yml`) makes the GitHub Release, then calls deploy-poc
for the tag. Do the steps of `## Before the deploy` of the upgrade notes (for example a change to the secret
`SAND_POC_PROFILE`) before you push the tag. If you add a protection rule to the environment `poc`, it must allow the
tags `v*`.

By hand (for example to deploy an earlier version again): Actions > deploy-poc > Run workflow, and select a tag in
"Use workflow from". From a terminal, give the tag as the ref:

```bash
gh workflow run deploy-poc.yml --repo <owner>/sand --ref v<version>
```

A run on a branch fails (the step "Tag only"), and the environment `poc` accepts only the tags `v*`: the POC runs
only tagged versions. The input `release` (on by default) uploads the `sand` programs
of the version of the checkout: from its GitHub Release, or a build on the runner if there is no release. Turn it off for a
service-only deploy (`--no-release`).

The runner needs `bun`, `aca` and the Azure CLI. `jdx/mise-action` installs `bun` and `aca` (the Azure Container Apps
sandboxes CLI) at the versions of `mise.toml`. The Azure CLI is on the `ubuntu-24.04` image.
The images are built by GitHub Actions and pushed to the GitHub Container Registry (`ghcr.io/<owner>`), not built in
a registry (no ACR Task). The job `image` runs on a GitHub-hosted runner (`ubuntu-24.04`), with the same
environment `poc`: it logs in to `ghcr.io` with `docker/login-action` and the `GITHUB_TOKEN`, and builds and
pushes with `docker/build-push-action` (linux/amd64, layer cache in the GitHub Actions cache). It pushes
`sand-control:<version>` when the tag is not in the registry, and `iroh-relay:<version>-<digest>` when the profile has
`dockerRelay` and the tag is not there. When the profile has `buildkitMirror`, it copies the pinned BuildKit image
by digest into the registry (no build). The deploy job needs it and then only checks that the images are there. The
platform builds the disk image from the source, so the deploy job needs no Docker.

The deploy signs in to Azure again during the run. The federated assertion of the OIDC login lives about 5 minutes,
and some steps take longer (the upload of the programs, a new disk image). So `scripts/deploy-control.ts` makes a fresh
login (when the last one is 4 minutes old or older) before each Azure step that can come after a long step: before
and after the release upload, before the read of the feed IDs and the disk image list, in the wait for the data role,
before and after a disk image build, and before the relay and the service (`freshLogin` in
`scripts/deployment-config.ts`). A deploy from a computer (the `az login` of a person) does not do this.

The workflow deploys with `--base-image-if-needed`: when the newest disk image of the sandbox group has an older recipe
than the tag (or there is none), the deploy makes a new one; else it shows "not made again". The job "image" builds the
base image `ghcr.io/<owner>/sand-base` for a new recipe (GitHub Actions layer cache, tags `recipe-<recipe>` and
`<version>`) and gives its digest to the deploy (`--base-image-ref`), so the platform makes the disk image from that
image, not from the source. The package must be public (one time, after its first push: GitHub > Packages > `sand-base`
> Package settings > Change visibility); until then the job "image" gives a warning and the deploy builds the disk image
from the source (about 25 minutes more). The
sign-in of the workflow gets the role "Container Apps SandboxGroup Data Owner" on the sandbox group for it
(`docs/deploy-new-tenant.md`, section 4).

## Limits

- The workflow deploys with `--skip-entra`, so it makes no Graph call. With `SAND_POC_IDENTITIES`, the blueprints must
  already trust the identity of the service: do one deploy with `--identities` from your computer first. A new blueprint
  also needs that deploy.
- A run waits for the one before it. It does not stop a running deploy.
- The IDs of the Azure Artifacts feeds (`docs/package-feeds.md`, section 5.1): the deploy reads them with the Azure
  DevOps token of the sign-in, and the identity of the workflow is not in Azure DevOps (by design), so in the workflow
  this read fails (HTTP 401). Keep the ID path of each Azure Artifacts feed in `paths` of the feed in
  `SAND_POC_PROFILE`: one step for each new feed. Get it once from your computer (a deploy there adds it and prints
  it, or `az rest --resource 499b84ac-1321-427f-aa17-267ca6975798 --url
  "https://feeds.dev.azure.com/<org>/<project>/_apis/packaging/feeds/<feed>?api-version=7.1"`: `project.id` and `id`
  give `/<org>/<project ID>/_packaging/<feed ID>/<kind path>/`). A feed with the path gets a line "nothing is
  missing" in the log; a feed without it gets a warning with the path to add. The symptom of a missing path: NuGet
  downloads of the feed in the sandboxes fail with 401 (the service index of the feed names its resources by ID).
