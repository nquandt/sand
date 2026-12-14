---
version: unreleased
from: 0.33.1
deploy: same-flags
image-recipe: 40
database: none
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

The images are in GitHub Container Registry, `ghcr.io/<owner>`. The deploy pushes them with the workflow token (job `image` of `deploy-poc`, `packages: write`); the profile's registry is set to `ghcr.io/<owner>` by the workflow. After the first push of each package (`sand-control`, `iroh-relay`, `moby/buildkit`), make it public, because the apps pull with no credential:

```
gh api -X PATCH user/packages/container/<package> -f visibility=public
gh api user/packages/container/<package> --jq .visibility
```

For `moby/buildkit`, the package name is `moby%2Fbuildkit` in the path.

## The deploy

The usual command.

## After the deploy

The control app has no registry (`properties.configuration.registries` is empty) and the images are `ghcr.io/...`. The Azure Container Registry of the deployment is no longer used by Sand's own images. Delete it only after this version is verified; a rollback to 0.33.1 needs its image in the registry.

## Checks

- `GET /v1/version` gives the new version.

## Rollback

A deploy of 0.33.1 is possible while its images are in the registry. Its images are in the Azure Container Registry: keep it until this version is verified.
