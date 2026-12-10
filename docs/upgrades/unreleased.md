---
version: unreleased
from: 0.25.0
deploy: same-flags
image-recipe: 28
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

On each Linux host of the Docker backend that restricts unprivileged user namespaces
(`sysctl kernel.apparmor_restrict_unprivileged_userns` gives 1: Ubuntu 23.10 and later), load the AppArmor profile of
the builder once (`sudo apparmor_parser -r infra/apparmor/sand-builder`; copy it to `/etc/apparmor.d/` to keep it
after a reboot). Do not set the sysctl to 0. Docker Desktop and the Azure backend need nothing.

The image recipe is 28 (27: BuildKit; 28: `/etc/sand-env` makes the builder without a connection and sets
`BUILDX_BUILDER=sand`, and the builder trusts the proxy authority). Recipe 27: BuildKit in a sandbox (docs/docker-design.md, "BuildKit in a sandbox"). The image
has the buildx plugin; the Docker broker runs a rootless BuildKit builder per sandbox (`sand-builder`, the image
`moby/buildkit` v0.35.2-rootless by digest, pulled by the engine at the first build), takes `docker load` with the
names of the sandbox, and gives only the events of the sandbox. Recipe 26 also removed the namespace
`sand.invalid/<sandbox>/` from the streamed answers (`docker build` says `Successfully tagged <name>`). The deploy makes
the disk image of recipe 28 (`--base-image-if-needed`); sandboxes roll to it at their next safe point, a Docker host when
the control plane makes it again. Until then a sandbox has the classic builder only (`DOCKER_BUILDKIT=0`).

## The deploy

The usual command. Optional: `"buildkitMirror": true` in the profile copies the BuildKit image (by digest) into the
registry of the deployment (the job `image` of `deploy-poc.yml`, or `--build local`) and gives its name to the Docker
hosts; a Docker host that cannot pull it uses Docker Hub, as before (docs/docker-design.md, "The mirror of the builder
image"). Rollback: remove the option; the service then has no `SAND_DOCKER_BUILDKIT_IMAGE`.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- In a sandbox with Docker (local and Azure): `docker buildx ls` shows the builder `sand`; a `docker build` of a
  Dockerfile with `RUN --mount=type=cache`, a heredoc and `COPY --link` works, the image is in `docker images`, and its
  steps go through the egress of the sandbox (a host that the egress refuses fails).

## Rollback

A deploy of 0.25.0 is possible.
