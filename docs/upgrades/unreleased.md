---
version: unreleased
from: 0.25.0
deploy: same-flags
image-recipe: 27
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. The image recipe is 27: BuildKit in a sandbox (docs/docker-design.md, "BuildKit in a sandbox"). The image
has the buildx plugin; the Docker broker runs a rootless BuildKit builder per sandbox (`sand-builder`, the image
`moby/buildkit` v0.35.2-rootless by digest, pulled by the engine at the first build), takes `docker load` with the
names of the sandbox, and gives only the events of the sandbox. Recipe 26 also removed the namespace
`sand.invalid/<sandbox>/` from the streamed answers (`docker build` says `Successfully tagged <name>`). The deploy makes
the disk image of recipe 27 (`--base-image-if-needed`); sandboxes roll to it at their next safe point, a Docker host when
the control plane makes it again. Until then a sandbox has the classic builder only (`DOCKER_BUILDKIT=0`).

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- In a sandbox with Docker (local and Azure): `docker buildx ls` shows the builder `sand`; a `docker build` of a
  Dockerfile with `RUN --mount=type=cache`, a heredoc and `COPY --link` works, the image is in `docker images`, and its
  steps go through the egress of the sandbox (a host that the egress refuses fails).

## Rollback

A deploy of 0.25.0 is possible.
