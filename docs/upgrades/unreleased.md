---
version: unreleased
from: 0.26.0
deploy: same-flags
image-recipe: 28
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

Nothing to do. Each existing Docker host sandbox gets the feed rules of its sandbox at its next Docker use after the
deploy: the first Docker request of the sandbox makes the control plane check the Docker host (the restart of the
control plane empties its cache), and it sets the rules then, before the request goes on. A stopped Docker host gets
them when that request starts it. A Docker host that is not used keeps its old rules (it makes no request).

## Checks

- `GET /v1/version` gives the new version.
- In a sandbox with a feed with a credential, on Azure: a `docker build` with `RUN --mount=type=secret,id=sand-ca ...
  dotnet restore` (or `npm ci`) and `--secret id=sand-ca,src=/etc/ssl/certs/ca-certificates.crt` restores from the
  feed. The log of the control plane has `docker hosts: the Docker host of the sandbox <id> has the rules of its
  sandbox (<n> feed rules)` and `docker hosts: the authority of the Docker host of the sandbox <id>: same` (or
  `added`).

## Rollback

A deploy of 0.26.0 is possible.
