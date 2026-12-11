---
version: unreleased
from: 0.27.1
deploy: same-flags
image-recipe: 30
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

The image recipe is 30 (BuildKit: the local registry of the sandbox, so `FROM <an image built or tagged in this
sandbox>` works; `docs/docker-design.md`, "The local registry of the sandbox"). The deploy makes the disk image of
recipe 30 (`--base-image-if-needed`); sandboxes roll to it at their next safe point, a Docker host when the control
plane makes it again. The broker of the Docker backend (a container of the base image) gets it at its next start with
the new image. A Docker host or broker with recipe 29 keeps the limit until then (a `FROM` of a local image reads
Docker Hub).

Each builder is made once again at its next build (its configuration file and `--config` are in its settings hash);
its cache volume stays.

## The deploy

The usual command.

## After the deploy

Nothing.

## Checks

- `GET /v1/version` gives the new version.
- In a sandbox with an Azure Docker host of recipe 30 (also with the egress `deny`): `docker build -t mybase` of a
  Dockerfile, then a build of `FROM mybase` works and `docker run` of it shows the content of `mybase`; `docker pull
  alpine && docker tag alpine mybase2` and `FROM mybase2` works; a local `docker tag mybase busybox:1.36` wins over
  Docker Hub in `FROM busybox:1.36`. The log of the broker on the Docker host has `local registry <gateway>:5000`, and
  the builder has `/etc/sand-buildkitd.toml` with that address.
- In a second sandbox, `FROM` a tag of the first fails (`pull access denied` or `not found`).

## Rollback

A deploy of 0.27.1 is possible.
