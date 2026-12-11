---
version: unreleased
from: 0.29.0
deploy: same-flags
image-recipe: 32
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

The image recipe is 32 (the tunnel client of the sandbox, `sand-docker-tunnel`, holds the dial of buildx while the
Docker host starts, so the first `docker build` works when the cold start of the Docker host itself is longer than 20 s;
`docs/docker-design.md`, "A slow start of the builder"). The deploy makes the disk image of recipe 32
(`--base-image-if-needed`); sandboxes roll to it at their next safe point, a Docker host when the control plane makes it
again. A sandbox with recipe 31 keeps the 0.29.0 behaviour until it rolls. A sandbox of recipe 32 with a Docker host of
recipe 31 works (the old broker sends its own SETTINGS and filters its own ACK; see "the two layers" in the design).

The builders are not made again (no new settings hash).

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- Start 3 or more new sandboxes with recipe 32 at the same moment (each with a cold Docker host, never made), and run
  the first `docker build` of a Dockerfile in each at once, with no `docker buildx inspect --bootstrap` first: each
  works and shows no `context deadline exceeded`. Note the time of each build and of `time docker version` in one
  more new sandbox (the Docker host start alone); report a build that takes near 5 minutes (the limit of the hold).
- In one of them, `docker version` while the Docker host starts waits for it (it is not answered by the tunnel), and
  a second build answers at once.

## Rollback

A deploy of 0.29.0 is possible.
