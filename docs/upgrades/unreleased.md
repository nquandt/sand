---
version: unreleased
from: 0.30.0
deploy: same-flags
image-recipe: 32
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

Nothing is required.

- A sandbox made with an image of its own (`sand new --image <name>`) now gets a Docker host on that image, not on
  `SAND_DOCKER_HOST_IMAGE` or `SAND_AZURE_IMAGE`. The image must be a sand base image of recipe 17 or later (each
  disk image that the deploy makes is). A Docker host that is there keeps its image until it is made again (it is
  gone or failed, or its sandbox rolls or is retired). Sandboxes on the default image are not changed.
- The deploy has a new option `--stage-image <name>` (profile `"stageImage"`): a disk image under a test name, with no
  other change (`docs/deploy-new-tenant.md`, "Test a new disk image before everyone gets it"). Do not leave
  `stageImage` in the profile of a normal deploy: a deploy with it only stages.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.30.0 is possible.
