---
version: unreleased
from: 0.24.0
deploy: same-flags
image-recipe: 25
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. The image recipe is 25 (the follow-ups of the Docker broker security fixes: see the CHANGELOG). The deploy
makes the disk image of recipe 25 (`--base-image-if-needed`). Sandboxes on an older recipe roll to it at their next
safe point; a Docker host gets it (with its new `/etc/docker/daemon.json`) when the control plane makes it again. Until
then the old broker runs there. On the Docker backend each sandbox of a computer shares one engine: an older broker on
it still writes shared image names until its sandbox rolls to 25.

Behaviour changes for the agent in a sandbox:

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

Package feeds (`docs/package-feeds.md`, section 5.2): a sandbox gets each feed with a credential that its owner can
use, with no selection. Check the catalog before the deploy:

- A person's sandbox now gets every feed with a `person` or `shared` credential (before: only the selected ones and
  those with `default: true`). An agent sandbox gets the feeds that its identity names in `identities[].feeds`.
  To limit a session, use `policy.feeds`.
- `default: true` matters only for a public feed. `configure` stays opt-in: set `configure: true` only for a feed
  whose client settings Sand must write; else the project's own `nuget.config` or `.npmrc` names the feed.
- The profile key `feeds`, `sand new --feed` and `--no-default-feeds` are deprecated (a warning; they change only
  the public feeds). Remove them from the profiles: `sand profile unset <profile> feeds`.
- The workflow `deploy-poc.yml` gives the Deploy step `SAND_LOGIN_CLIENT_ID` and `SAND_LOGIN_TENANT_ID` (the same
  secrets or variables as `azure/login`). A fork with its own workflow adds them to log in again after a disk image.

## The deploy

The usual command.

## After the deploy

Nothing for the service. On the Docker backend, each person can look for old volumes (below).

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

## Checks

- `GET /v1/version` gives the new version and image recipe 25.
- In a new sandbox with Docker: `docker build -t myapp .` then `docker run --rm myapp` works, and `docker images`
  shows `myapp`; `docker load -i x.tar`, `DOCKER_BUILDKIT=1 docker build .` (with buildx) and
  `docker network create -o com.docker.network.bridge.name=docker0 n` are refused with a `403`.
- On a Docker host (Azure): `cat /etc/docker/daemon.json` shows the `builder.entitlements` keys.

## Rollback

A deploy of 0.24.0 is possible.
