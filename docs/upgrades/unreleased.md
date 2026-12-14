---
version: unreleased
from: 0.35.0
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

The usual command. At the start the control plane makes the new table `session_pull_requests` and the new column
`pull_request` of `service_events` (`CREATE TABLE IF NOT EXISTS` and `ADD COLUMN`, SQLite; no backfill). This is not a
step for the operator.

At its first good handover, the writer makes the table `handoff_position` (one row) and the metadata `handover` of the
lock blob (docs/control-plane.md, "The handover record"). The new variable `SAND_DB_ACCEPT_BEHIND` is optional: do not
set it in the deploy. It is only for a restore that the log reports as behind the handover record.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.35.0 is possible. It ignores the new table and the new column: sessions then show no `pullRequests`,
and the feed has no `pull_request.opened` rows. It ignores the table `handoff_position`, and its first writer removes
the metadata `handover` of the lock blob (no check).
