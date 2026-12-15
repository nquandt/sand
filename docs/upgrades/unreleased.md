---
version: unreleased
from: 0.40.0
deploy: same-flags
image-recipe: 45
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

- The POC (deploy-poc workflow): the job "image" pushes the base image to the GitHub Container Registry package
  `ghcr.io/<owner>/sand-base` the first time. A package that the workflow token pushes from a public repository gets
  the visibility of the repository (as `sand-control` and `iroh-relay`), so it is public. Check it once (GitHub >
  Packages > `sand-base`); if it is private, change it in Package settings > Change visibility > Public (the image has
  only open-source content). While it is private, the job "image" gives a warning and a deploy that needs a new disk
  image builds it from the source, as before (about 25
  minutes). Nothing else changes: a deploy with no `--base-image-ref` (docs/deploy-new-tenant.md) works as before.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.40.0 is possible.
