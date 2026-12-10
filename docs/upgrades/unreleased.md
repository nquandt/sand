---
version: unreleased
from: 0.23.2
deploy: same-flags
image-recipe: 25
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. The image recipe is 25 (the Docker broker security fixes of 24 and their follow-ups, with the feed changes
of 23: see the CHANGELOG). The deploy makes the disk image of recipe 25 (`--base-image-if-needed`). Sandboxes on an
older recipe roll to it at their next safe point; a Docker host gets it (with its new `/etc/docker/daemon.json`) when
the control plane makes it again. Until then the old broker runs there. On the Docker backend each sandbox of a
computer shares one engine: an older broker on it still writes shared image names until its sandbox rolls to 25.

Behaviour changes for the agent in a sandbox: `docker volume create` with `--driver` (other than `local`) or `--opt`,
Compose volumes with `driver_opts`, `docker exec --privileged`, and `docker rmi` of an image that the sandbox did not
build with the classic builder are refused; `docker update` is capped at the limits of the sandbox. With recipe 25:

- BuildKit is refused in each sandbox (buildx, `DOCKER_BUILDKIT=1`, `docker builder prune`); `docker build` and
  `docker compose build` use the classic builder (no buildx in the image). A client that forces BuildKit gets a 403
  that says to use `DOCKER_BUILDKIT=0`.
- The names that a sandbox builds, tags, commits or imports are its own: in the engine they are
  `sand.invalid/<sandbox>/<name>`, and the sandbox sees `<name>`. `docker load` and a push of an image built in the
  sandbox are refused. A Dockerfile `FROM` an image built in the same sandbox finds the shared name, not the own one
  (use a multi-stage Dockerfile). An image built by a recipe-24 broker under a shared name stays shared; a run of it
  from another sandbox is refused (pull it again).
- `docker network create` takes only the options mtu, icc and the interface prefix, no subnet and no IPAM driver.
- A volume with driver options or another driver, made before recipe 24, is no longer mounted.

## Volumes made before recipe 24

A volume of a sandbox with driver options (a bind of a host path, an NFS or CIFS share) or a plugin driver could be
made through the broker before recipe 24. The broker of recipe 25 refuses to mount it. To find them on an engine (the
computer of each person on the Docker backend; on Azure the Docker host is made again with the new recipe, so its old
volumes are gone):

```sh
docker volume ls -q --filter label=sand.broker \
  | xargs -r docker volume inspect --format '{{.Name}} {{.Driver}} {{json .Options}}' \
  | awk '$2 != "local" || ($3 != "null" && $3 != "{}")'
```

Remove each listed volume (`docker volume rm <name>`) after a copy of its data if it is needed. A volume with a host
path keeps the files of that path: a remove of the volume does not remove them.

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

- `GET /v1/version` gives the new version and image recipe 25.
- In a new sandbox with Docker: `docker volume create -o type=tmpfs x` and `docker exec --privileged <container> true`
  are refused with a `403`; `docker volume create x` and `docker exec <container> true` work.
- In a new sandbox with Docker: `docker build -t myapp .` then `docker run --rm myapp` works, and `docker images`
  shows `myapp`; `docker load -i x.tar`, `DOCKER_BUILDKIT=1 docker build .` (with buildx) and
  `docker network create -o com.docker.network.bridge.name=docker0 n` are refused with a `403`.
- On a Docker host (Azure): `cat /etc/docker/daemon.json` shows the `builder.entitlements` keys.

## Rollback

A deploy of 0.23.2 is possible.
