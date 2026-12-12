---
version: unreleased
from: 0.33.0
deploy: same-flags
image-recipe: 40
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

## The deploy

The usual command. The park fix of the bridge (CHANGELOG "Fix (elicitation E8a)") produces base image recipe 40 (the
deploy builds it). Its bridge reports the feature `park.2`; the control plane parks only such a bridge. A sandbox with
the bridge of 0.33.0 (feature `park`) gets `409 park_unsupported` until it has the new bridge (`sand roll`, or the
bridge update of a sandbox with no running turn); it waits for its answer in memory, as before E8a.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- E8a (a cloud sandbox on recipe 40): `sand new --prompt "ask me which database to use, with the ask tool"`, then
  `POST /v1/sessions/<id>/park` gives `parked: true` (not `resumed: true`); `sand requests <name>` still shows the
  question open; `sand answer` starts the sandbox, and `sand wait` returns the result with the answer.

## Rollback

A deploy of 0.33.0 is possible. Its control plane does not know the feature `park.2` and refuses a park
(`409 park_unsupported`); a parked session stays parked until its answer, which then resumes it as in 0.33.0.
