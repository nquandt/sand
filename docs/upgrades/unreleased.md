---
version: unreleased
from: 0.26.0
deploy: same-flags
image-recipe: 29
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

The image recipe is 29 (BuildKit: the builder allows a network namespace, so `# syntax=` frontends and
`RUN --network=none` work; the base image has the builder image as an archive, so the Azure Docker host needs no pull
of it; the `sand:` message of a builder that cannot run reaches buildx; `docker images` does not list the builder
image). The deploy makes the disk image of recipe 29 (`--base-image-if-needed`); sandboxes roll to it at their next
safe point, a Docker host when the control plane makes it again. A Docker host with recipe 28 keeps the limits of
0.26.0 until then.

Each builder is made once again at its next build (its entrypoint changed, so its settings hash changed); its cache
volume stays.

## The deploy

The usual command.

## After the deploy

Nothing to do. Each existing Docker host sandbox gets the feed rules of its sandbox at its next Docker use after the
deploy: the first Docker request of the sandbox makes the control plane check the Docker host (the restart of the
control plane empties its cache), and it sets the rules then, before the request goes on. A stopped Docker host gets
them when that request starts it. A Docker host that is not used keeps its old rules (it makes no request).

## Checks

- `GET /v1/version` gives the new version.
- In a sandbox with a feed with a credential, on Azure: a `docker build` with `RUN --mount=type=secret,id=sand-ca ...
  dotnet restore` (or `npm ci`) and `--secret id=sand-ca,src=/etc/ssl/certs/ca-certificates.crt` restores from the
  feed. The log of the control plane has `docker hosts: the Docker host of the sandbox <id> has the rules of its
  sandbox (<n> feed rules)` and `docker hosts: the authority of the Docker host of the sandbox <id>: same` (or
  `added`).
- In a sandbox with an Azure Docker host and the egress `deny`: `docker build` of a Dockerfile with no `# syntax=` line
  works (no pull of the builder image); with a public Docker Hub feed with `default: true`, a Dockerfile with
  `# syntax=docker/dockerfile:1` and `RUN --network=none` works.

## Rollback

A deploy of 0.26.0 is possible.
