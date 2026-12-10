---
version: unreleased
from: 0.27.0
deploy: same-flags
image-recipe: 29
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

Nothing.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.27.0 is possible.
