---
version: unreleased
from: 0.37.1
deploy: same-flags
image-recipe: 41
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing for the default store: a profile without `store` (or with `store: "sqlite"`) deploys the same app as before.

The second store is optional (docs/control-plane.md, "The two stores"). To use a sqliteless database:

1. Make the database in the sqliteless service, and its bearer token.
2. Put the token in the GitHub secret `SAND_DB_TOKEN` of the `poc` environment (or in the environment variable `SAND_DB_TOKEN` for a deploy by hand). The token is never in the profile: a profile with `store.token` is refused.
3. Set the profile field `store` to `{ "url": "https://<host>/<db>/" }`.

The data of the file store does not move by itself: the new store starts empty. Engineers log in again, and the sandboxes and sessions of the file store are not in it.

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- With the sqliteless store: the log of the start says `the store is the remote database <host> (SAND_DB_URL)`, and the app has no `SAND_DB`, `SAND_REPLICA_*` or `LITESTREAM_REPLICA_URL` variable.

## Rollback

A deploy of 0.37.1 is possible. From the sqliteless store: remove `store` from the profile and deploy; the app restores the file store from its replica in Blob Storage, as it was before the change of the store. The writes made in the sqliteless database are not in it.
