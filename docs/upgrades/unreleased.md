---
version: unreleased
from: 0.28.0
deploy: same-flags
image-recipe: 31
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

The image recipe is 31 (the broker holds the dial of buildx while it makes the builder, so the first `docker build`
on a cold Docker host works; the `sand:` prefix on the refusals of container fields; `docs/docker-design.md`, "A slow
start of the builder"). The deploy makes the disk image of recipe 31 (`--base-image-if-needed`); sandboxes roll to it
at their next safe point, a Docker host when the control plane makes it again. The broker of the Docker backend (a
container of the base image) gets it at its next start with the new image. A Docker host or broker with recipe 30
keeps the bug until then (the workaround: `docker buildx inspect --bootstrap`, or a second build).

The builders are not made again (no new settings hash).

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- In a new sandbox whose Docker host is cold (stopped, or never made) and has recipe 31: the first `docker build` of a
  Dockerfile works with no `docker buildx inspect --bootstrap` first, and shows no `context deadline exceeded`. Note
  the time of the cold start: `time docker version` in another new sandbox (the Docker host start alone). If that is
  near or above 20 s, the first build depends on the 20 s of the bootstrap of buildx for the builder start (the limit
  in "A slow start of the builder"); report it.
- `docker run --rm --privileged alpine true` in a sandbox answers `sand: privileged containers are not allowed`.

## Rollback

A deploy of 0.28.0 is possible.
