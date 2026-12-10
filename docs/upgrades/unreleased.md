---
version: unreleased
from: 0.25.0
deploy: same-flags
image-recipe: 26
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. The image recipe is 26 (the Docker broker removes the namespace `sand.invalid/<sandbox>/` from the streamed
answers: `docker build` says `Successfully tagged <name>`). The deploy makes the disk image of recipe 26
(`--base-image-if-needed`); sandboxes roll to it at their next safe point, a Docker host when the control plane makes
it again. Until then the old broker shows the engine names in those answers (cosmetic only).

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.25.0 is possible.
