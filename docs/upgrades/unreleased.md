---
version: unreleased
from: 0.44.0
deploy: same-flags
image-recipe: 48
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

## The deploy

The usual command. The deploy makes a new sandbox disk (recipe 48: the omp converter of the bridge names the tool
that a device write `xd://<tool>` or a gateway `call_tool` really calls). Docker sandboxes pull
`ghcr.io/nquandt/sand-base:recipe-48` once. A sandbox of an older recipe still works; its transcript keeps the generic
names until it moves to the new image, and the web page shows the device name for a stored device write.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.44.0 is possible.
