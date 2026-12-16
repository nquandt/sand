---
version: unreleased
from: 0.42.0
deploy: same-flags
image-recipe: 47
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

The deploy makes a new sandbox disk (recipe 47: the new `sand-bridge-start`). A sandbox of recipe 47 downloads the
chat bridge as a JavaScript bundle (about 0.1 MB) in place of the compiled bridge (about 100 MB). An older sandbox
keeps the compiled bridge until it moves to the new image.

## Checks

- `GET /v1/version` gives the new version.
- In a new sandbox, `/state/sand/bridge/<session>/bridge.log` names `bridgejs-<version>/sand-bridge.js`.

## Rollback

A deploy of 0.42.0 is possible.
