---
version: unreleased
from: 0.39.0
deploy: same-flags
image-recipe: 45
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

The new column `sessions.switchboard_profile` (nullable) is added at the start; a session from before has no profile.
`POST /v1/sessions` takes the new optional field `switchboardProfile`, and the relay then sends `x-sand-profile`
(docs/service-callers.md, "The Switchboard profile of a session"). A caller that does not send the field sees no change.

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.39.0 is possible. It ignores the column `sessions.switchboard_profile` and sends no `x-sand-profile`.
