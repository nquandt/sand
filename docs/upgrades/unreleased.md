---
version: unreleased
from: 0.34.0
deploy: same-flags
image-recipe: 40
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

## The deploy

The usual command.

## After the deploy

Nothing. The control plane adds the tables `computers` and `computer_sandboxes`, and the unique index
`computers_endpoint_live` (one live computer per endpoint), at its start. Its host endpoint for
the local agent (`docs/host-agent.md`) has a key that comes from the link key: there is no new setting. The log
shows `the host endpoint of the service (computers) is <ID>`. A control plane with no link key has no computers.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.34.0 is possible. It does not use the tables `computers` and `computer_sandboxes`; they stay.
