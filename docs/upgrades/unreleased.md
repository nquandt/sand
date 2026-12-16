---
version: unreleased
from: 0.41.1
deploy: same-flags
image-recipe: 46
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

## The deploy

The usual command.

## After the deploy

- Recipe 46 (the package `libatomic1`): the deploy makes the new disk image as for each new recipe. A cloud sandbox gets
  it at its next roll.
- Docker sandboxes: `sand new` and `sand move` to Docker pull `ghcr.io/nquandt/sand-base:recipe-46` once and tag it
  `sand-base:latest` (docs/upgrade.md, "The base image of local Docker sandboxes"). Nothing to do. A computer with no
  access to GHCR keeps its local image (a warning), or sets `SAND_BASE_IMAGE_REMOTE`.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.41.1 is possible.
