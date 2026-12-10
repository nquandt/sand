---
version: unreleased
from: 0.23.2
deploy: same-flags
image-recipe: 24
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. The image recipe is 24 (the Docker broker security fixes, with the feed changes of 23: see the CHANGELOG). The
deploy makes the disk image of recipe 24 (`--base-image-if-needed`). Sandboxes on an older recipe roll to it at their next safe point; a Docker host
gets it when the control plane makes it again. Until then the old broker runs there.

Behaviour changes for the agent in a sandbox: `docker volume create` with `--driver` (other than `local`) or `--opt`,
Compose volumes with `driver_opts`, `docker exec --privileged`, and `docker rmi` of an image that the sandbox did not
build with the classic builder are refused; `docker update` is capped at the limits of the sandbox.

## The deploy

The usual command.

## After the deploy

Nothing. Package feeds (optional, `docs/package-feeds.md`): the profile key `feeds` sets `SAND_FEEDS`. The service
adds the columns `sandboxes.feeds` and `sandbox_policies.feeds` at its start; a rollback ignores them. The image
recipe is 23: the egress proxy of a Docker sandbox lets out the egress hosts of the feeds (`allowHosts` of its rules
file). The deploy makes the disk image of recipe 23 (`--base-image-if-needed`); sandboxes on recipe 22 roll to it at
their next safe point. A sandbox on recipe 22 works, with no egress host of a public feed in `deny` or `allow-list`. A feed with `person: "azure-devops"` needs the Azure
DevOps login of the control plane (`azureDevOpsOrgs`); the deploy reads the IDs of each Azure Artifacts feed with
your `az` login (Azure DevOps scope) and adds its ID path, so run the deploy as a reader of the feeds. Agent work (optional): `feedsIdentity: true` makes `<prefix>-feeds-id`;
an administrator of Azure DevOps adds it (Stakeholder, feed Reader, project Readers). Put each secret that the
catalog names in the Key Vault of the deployment before the deploy. No new Azure role: the service already has
"Key Vault Secrets User" on its vault.

## Checks

- `GET /v1/version` gives the new version and image recipe 24.
- In a new sandbox with Docker: `docker volume create -o type=tmpfs x` and `docker exec --privileged <container> true`
  are refused with a `403`; `docker volume create x` and `docker exec <container> true` work.

## Rollback

A deploy of 0.23.2 is possible.
