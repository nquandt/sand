---
version: unreleased
from: 0.37.0
deploy: same-flags
image-recipe: 41
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

## The deploy

The usual command. The bridge fix (CHANGELOG "Fix (bridge)") produces base image recipe 41 (the deploy builds it). The
control plane fix (CHANGELOG "Fix (egress ticket)") needs no new bridge: it protects each sandbox at once. A sandbox
gets the new bridge by `sand roll`, or by the bridge update of a sandbox with no running turn.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- A cloud sandbox whose agent starts Docker for the first time (the Docker relay starts and the rules change) keeps its turn: no `401 the egress ticket is not valid` in its bridge log.

## Rollback

A deploy of 0.37.0 is possible.
