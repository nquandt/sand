# CI

The workflow `.github/workflows/ci.yml` runs the job `test` on a GitHub-hosted runner (`ubuntu-24.04`) for each push to
`main`, each pull request, and by hand. All workflows of this repository run on GitHub-hosted runners: a self-hosted
runner on a public repository would run the code of each pull request.

## Limits

- The tests with a real Docker engine do not run in the job `test` (`SAND_TEST_DOCKER=0`). Run `bun test` on your
  computer for those. The job `buildkit` is the exception: see below.
- The runner tests only Linux.
- The Rust work runs only when the relay code changes. An early step of the `test` job ("relay changes") sets
  `relay=true` when a pull request changes one of these paths (`git diff --name-only HEAD^1 HEAD`: on a pull request
  the checkout is the merge commit, and its first parent is the base):
  - `tools/sand-iroh/**` (sand-iroh, its toolchain, and `fetch-relay.ts`) and `tools/sand-relay/**` (the relay)
  - `images/relay/**` (the relay image)
  - `src/docker-host/**` (the client and the server of the tunnel)
  - `src/control/docker-host.ts`, `src/control/relay-grants.ts`, `src/control/relay-life.ts`, `src/control/relay-token.ts`
  - `test/docker-relay.test.ts`, `test/fake-docker-hosts.ts`
  - `.github/workflows/ci.yml`

  These are the imports of `test/docker-relay.test.ts` that exist only for the relay. Its shared imports
  (`src/control/service.ts`, `store.ts`, `identity.ts`, the contract, the fake backend) are left out: nearly every
  change touches them. A push to main and a manual run always have `relay=true`, so a shared change that breaks the
  relay fails on main. Add a path here and in the step when the relay tests load a new relay-only module.
- With `relay=true` the job installs Rust (rustup-init 1.29.3, sha256 pinned; the toolchain of
  `tools/sand-iroh/rust-toolchain.toml`), runs `cargo test --locked` and `cargo build --release --locked` for
  sand-iroh, and `cargo test --locked` and `cargo build --locked` for sand-relay (the relay with the grant tokens). The
  cargo crates and the `target` folders of both are cached, keyed on their `Cargo.lock` files. `bun test` then has `SAND_RELAY_TESTS=required`: the
  tests with a local relay in `test/docker-relay.test.ts` run, and a missing binary fails them. With `relay=false`
  those steps are skipped and the tests with a local relay skip with a warning (as they do locally with no binaries).
  The check is `test` in both cases.

## The job `test-sqliteless`

The full suite with the second store (docs/control-plane.md, "The two stores"): two service containers, Azurite and
sqliteless (`ghcr.io/nquandt/sqliteless`, pinned to the tag of the version the tests were run on), in open mode with no
token. The step "Wait for sqliteless" waits until the database answers (at most 60 seconds); then `bun test` runs with
`SAND_TEST_SQLITELESS_URL=http://localhost:7775/app/` and `SAND_TEST_DOCKER=0`. With that URL the store, session store,
egress ticket and `Db` tests also run on the remote database (`test/test-db.ts`). To run them on your computer, start the
same two containers (the compose file of sqliteless) and set the variable. The tests reset the database: use a database
for the tests only.

## The job `base-image`

Builds the base image of the sandboxes (`images/base/Dockerfile`) and does not push it, so a broken Dockerfile fails CI
and not the deploy. The build context is the one of the deploy (`bun scripts/images.ts base-context <folder>`: the
committed files, the Dockerfile at the root, the recipe written in), and the layer cache is the one of deploy-poc.yml
(`type=gha`, scope `sand-base`). A step "base image changes" builds only when an input changed (against `HEAD^1`, as
"relay changes"): a file of the recipe digest (`bun scripts/base-recipe.ts inputs`, the list of
`test/base-recipe.test.ts`), the dependency manifests that the Dockerfile copies, `.dockerignore`, the scripts that
write the context, or `ci.yml`. A push to main builds too, so the cache of main (which pull requests and tag deploys can
read) has the layers. A manual run always builds.

## The job `buildkit`

BuildKit in a sandbox on a real engine (`docs/docker-design.md`, "Tested on a real engine (CI)"): the engine of the
runner (`ubuntu-24.04`), the broker as a process in front of it, and `test/buildkit-engine.test.ts` with
`SAND_TEST_BUILDKIT=1`. The steps:

- The Docker client of the base image: docker, compose and buildx at the versions and sha256 of
  `images/base/Dockerfile`, checked, in `/usr/local/bin` and `/usr/local/lib/docker/cli-plugins`.
- "engine host": the kernel, the security options of the engine and the user namespace sysctls, in the log.
- "AppArmor profile of the builder": `sudo apparmor_parser -r infra/apparmor/sand-builder`, the step of a host
  administrator (the runner restricts user namespaces). The sysctl stays 1.
- "preloaded builder image": builds the stage `buildkit-image` of `images/base/Dockerfile` (skopeo copies the pinned
  `moby/buildkit` by digest into a `docker load` archive) and gives its path to the test
  (`SAND_TEST_BUILDKIT_ARCHIVE`), which loads it as the base image of an Azure Docker host does. The step takes
  `moby/buildkit` from the GHCR package `sand-test-images` by the digest of the Dockerfile (`--build-arg
  BUILDKIT_IMAGE=...`) and the `ubuntu:26.04` of the stage from the same package by its pin (`--build-context`). If
  the stage changes its Ubuntu, the step fails: change the pin here and in `.github/workflows/test-images.yml`.

The test waits on signals (the log lines of the proxy and the brokers, the exit of each command), with no sleep and no
retry. The delays are in fakes ("A slow start of the builder" in docs/docker-design.md): the slow engine of sandbox E
holds the start of its builder container for 45 s (a slow builder on a Docker host that runs), and the fake Docker host
of sandbox F answers 50 s after the first connection of its tunnel (`src/docker-host/tunnel.ts` with the held dial, in
the test process: a new Azure Docker host). The first build of each must work. It pulls pinned images (alpine, oven/bun,
moby/buildkit, docker/dockerfile, all by digest) from one public GHCR package, `ghcr.io/<owner>/sand-test-images`,
with the same digests as Docker Hub, and the Alpine packages. `.github/workflows/test-images.yml` copies the pinned
images into the package (one tag for each image) and checks each digest; run it when a pin changes. No image comes
from Docker Hub or a Docker Hub mirror: a slow Docker Hub timed out a pull of the engine, and `mirror.gcr.io` answered
"429 Too Many Requests"; both failed the job. The brokers get the builder image as the mirror of a deployment
(`SAND_BROKER_BUILDKIT_IMAGE`), the egress allow list of sandbox A is `ghcr.io`, the blob host of GHCR
(`pkg-containers.githubusercontent.com`) and the Alpine packages, and the proxy of sandbox A reads the HTTPS of
`ghcr.io` (the pulls of buildkitd trust the authority of the sandbox). The tokens and manifests are on `ghcr.io`, so
the manifest HEADs of buildkitd go through the proxy too: they need the
upstream `Content-Length` on a HEAD answer (`answerHeaders` in `src/proxy/proxy.ts`). The one request
to Docker Hub left is in sandbox B: `FROM` a tag of sandbox A falls through the local registry to Docker Hub, which
answers "pull access denied" (no image is pulled). It runs in about 4 minutes.
