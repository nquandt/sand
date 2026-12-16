# The base image for sand sandboxes. Build from the repository root:
#   docker build -f images/base/Dockerfile -t sand-base .
# It has a non-root user, Git, a session keeper (sand-session), the connection
# program (sand-link) and the agent harnesses.
# sand-link: the connection program (iroh). See link/src/main.rs.
FROM rust:1-bookworm AS link
WORKDIR /src
COPY link/Cargo.toml link/Cargo.lock ./
COPY link/src ./src
RUN cargo build --release --locked && cp target/release/sand-link /usr/local/bin/sand-link

# sand-iroh: the TCP tunnel through the relay of the VNet (docs/docker-design.md, "The tunnel through a relay in the
# VNet (design)"; tools/sand-iroh). The pin is the locked source: Cargo.toml pins iroh =1.6.0 (the version of the
# relay), Cargo.lock pins each crate with its checksum, and --locked refuses any other.
FROM rust:1-bookworm AS iroh
WORKDIR /src
COPY tools/sand-iroh/Cargo.toml tools/sand-iroh/Cargo.lock ./
COPY tools/sand-iroh/src ./src
RUN cargo build --release --locked && cp target/release/sand-iroh /usr/local/bin/sand-iroh

# sand-bridge: the chat bridge, one compiled file. See src/bridge/main.ts.
FROM oven/bun:1.4.5 AS bridge
WORKDIR /src
COPY package.json bun.lock ./
COPY packages/contract/package.json ./packages/contract/package.json
COPY packages/client-core/package.json ./packages/client-core/package.json
COPY packages/ui-session/package.json ./packages/ui-session/package.json
COPY apps/sand-web/package.json ./apps/sand-web/package.json
COPY packages/entra/package.json ./packages/entra/package.json
COPY packages/handoff/package.json ./packages/handoff/package.json
COPY packages/repo-key/package.json ./packages/repo-key/package.json
RUN bun install --frozen-lockfile --production --ignore-scripts --filter sand
COPY src ./src
COPY packages/repo-key/src ./packages/repo-key/src
RUN bun build --compile --target=bun-linux-x64-baseline src/bridge/main.ts --outfile /usr/local/bin/sand-bridge
# sand-docker-broker: the Docker Engine API of a sandbox (docs/docker-design.md). Only the broker container of a
# Docker sandbox runs it; the sandbox itself has the Docker CLI with DOCKER_HOST at the broker.
RUN bun build --compile --target=bun-linux-x64-baseline src/docker-broker/broker.ts --outfile /usr/local/bin/sand-docker-broker
# sand-docker-ports: the port forwarder in a Docker sandbox. It listens on 127.0.0.1:<host port> for each published
# port of a container of the agent, so `localhost:5432` works in the sandbox, and it is the router of the names
# (http(s)://<name>.sand.localhost on ports 80 and 443). The sandbox container starts it.
RUN bun build --compile --target=bun-linux-x64-baseline src/docker-broker/forwarder.ts --outfile /usr/local/bin/sand-docker-ports
# sand-docker-tunnel: the Docker tunnel client of a cloud sandbox (docs/docker-design.md, section 4). It is also the port
# forwarder there (it uses forwarder.ts, thus it is compiled). The control plane starts it.
RUN bun build --compile --target=bun-linux-x64-baseline src/docker-host/tunnel.ts --outfile /usr/local/bin/sand-docker-tunnel

FROM ubuntu:26.04 AS build
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY images/base/sand-session.c /src/sand-session.c
RUN gcc -O2 -Wall -Wextra -Werror -static -o /usr/local/bin/sand-session /src/sand-session.c

# The BuildKit image of the builders, preloaded for the Azure Docker host (docs/docker-design.md, "The preloaded builder
# image"): moby/buildkit v0.35.2-rootless by the digest of its index (BUILDKIT_IMAGE of src/docker-broker/builder.ts;
# test/dockerfiles.test.ts checks that both are the same), linux/amd64, as a `docker load` archive with the name
# BUILDKIT_LOCAL_IMAGE. skopeo checks the index, the manifest and each layer against their digests (the signature
# policy is not used: the digest is the pin). The broker loads it into the engine of the Docker host, so the builder
# needs no pull, also with the egress deny. Agent sandboxes do not use it (one disk image for both).
FROM ubuntu:26.04 AS buildkit-image
ARG BUILDKIT_IMAGE=docker.io/moby/buildkit@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585
ARG BUILDKIT_LOCAL_IMAGE=sand-builder.invalid/moby/buildkit:v0.35.2-rootless
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends skopeo ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# By digest: skopeo checks the index, the amd64 manifest and each layer against it (the policy accepts any signature).
RUN echo '{"default":[{"type":"insecureAcceptAnything"}]}' > /tmp/policy.json \
    && skopeo --policy /tmp/policy.json --override-os linux --override-arch amd64 copy --quiet \
        "docker://${BUILDKIT_IMAGE}" "docker-archive:/buildkit-image.tar:${BUILDKIT_LOCAL_IMAGE}" \
    && gzip -9 /buildkit-image.tar \
    && ls -l /buildkit-image.tar.gz

FROM ubuntu:26.04

ARG OMP_VERSION=18.22.2
ARG OMP_SHA256=80a692c5adb9c71124bb11e77bd7edb3cf8fbbab6980db3206dcb6a4cb2905b5

# python3: the Python backend of the omp tool "eval". libicu78: .NET needs ICU for globalization.
# The toolchains of a project (for example the .NET SDK) are not in the image.
# libnss-myhostname: each name that ends with .localhost is 127.0.0.1 and ::1 for each program that uses the C
# library (curl, .NET, Node, Python, Git), so https://<name>.sand.localhost reaches the router of the names in the
# sandbox (docs/docker-design.md, "Slice 3b: HTTPS names"). openssl: the certificates of the names.

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        dtach \
        git \
        iptables \
        jq \
        less \
        libatomic1 \
        libicu78 \
        libnss-myhostname \
        openssh-client \
        openssh-server \
        openssl \
        procps \
        python3 \
        ripgrep \
        sudo \
        unzip \
        xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/ssh/ssh_host_* \
    && sed -i -E 's/^hosts:.*/hosts: files myhostname dns/' /etc/nsswitch.conf \
    && grep -q '^hosts: files myhostname dns$' /etc/nsswitch.conf

# The SSH service of "sand code" runs as the user sand on 127.0.0.1 (see sand-link-start).
# The image has no host key: each sandbox makes its own key in /state.

# The Azure CLI, from the package repository of Microsoft. A sandbox with an agent
# identity uses it (see docs/agent-identity.md).
RUN curl --fail --silent --show-error --location --retry 3 https://packages.microsoft.com/keys/microsoft.asc \
        --output /etc/apt/keyrings/microsoft.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/microsoft.asc] https://packages.microsoft.com/repos/azure-cli/ noble main" \
        > /etc/apt/sources.list.d/azure-cli.list \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends azure-cli \
    && rm -rf /var/lib/apt/lists/* \
    && az version --output none

# OMP (oh-my-pi), with a fixed version and checksum.
RUN curl --fail --location --retry 3 \
        "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/omp-linux-x64" \
        --output /usr/local/bin/omp \
    && echo "${OMP_SHA256}  /usr/local/bin/omp" | sha256sum --check --strict \
    && chmod 0755 /usr/local/bin/omp \
    && omp --version

# Bun, with a fixed version and checksum. The egress proxy of a Docker sandbox with the
# credentials outside runs on it, in a separate container (see docs/agent-identity.md).
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256=dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463
RUN curl --fail --location --retry 3 \
        "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" \
        --output /tmp/bun.zip \
    && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum --check --strict \
    && unzip -q -j /tmp/bun.zip '*/bun' -d /usr/local/bin \
    && rm /tmp/bun.zip \
    && chmod 0755 /usr/local/bin/bun \
    && bun --version

# mise, with a fixed version and checksum. It installs the toolchains of a project (for example
# the .NET SDK) in the home folder on /state, with no sudo. See the skill sand-tools (src/client/handoff.ts).
ARG MISE_VERSION=2026.11.5
ARG MISE_SHA256=7a5b051d6f17d335c502f8047a5175cf3103f347d91942771c60da4e302ebcb0
RUN curl --fail --location --retry 3 \
        "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64" \
        --output /usr/local/bin/mise \
    && echo "${MISE_SHA256}  /usr/local/bin/mise" | sha256sum --check --strict \
    && chmod 0755 /usr/local/bin/mise \
    && mise --version

# The Docker CLI, the Compose plugin and the buildx plugin, with fixed versions and checksums. DOCKER_HOST points to the
# Docker broker of the sandbox (docs/docker-design.md). A build uses BuildKit in the builder of the sandbox: the buildx
# builder "sand" (the remote driver; /etc/sand-env makes it), a rootless buildkitd that the broker runs on the sandbox
# network (docs/docker-design.md, "BuildKit in a sandbox"). The broker refuses the BuildKit of the engine.
# The engine (dockerd, containerd, runc; and iptables above) is for the Docker host sandbox of a cloud sandbox
# (docs/docker-design.md, section 4): the same image, thus one disk image. Nothing starts it in an agent sandbox.
ARG DOCKER_CLI_VERSION=29.10.1
ARG DOCKER_CLI_SHA256=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962
ARG DOCKER_COMPOSE_VERSION=5.8.1
ARG DOCKER_COMPOSE_SHA256=cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359
ARG DOCKER_BUILDX_VERSION=0.39.1
ARG DOCKER_BUILDX_SHA256=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4
RUN curl --fail --location --retry 3 \
        "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_CLI_VERSION}.tgz" \
        --output /tmp/docker.tgz \
    && echo "${DOCKER_CLI_SHA256}  /tmp/docker.tgz" | sha256sum --check --strict \
    && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 \
    && rm /tmp/docker.tgz \
    && chmod 0755 /usr/local/bin/docker /usr/local/bin/dockerd /usr/local/bin/containerd /usr/local/bin/runc \
    && mkdir -p /usr/local/lib/docker/cli-plugins \
    && curl --fail --location --retry 3 \
        "https://github.com/docker/compose/releases/download/v${DOCKER_COMPOSE_VERSION}/docker-compose-linux-x86_64" \
        --output /usr/local/lib/docker/cli-plugins/docker-compose \
    && echo "${DOCKER_COMPOSE_SHA256}  /usr/local/lib/docker/cli-plugins/docker-compose" | sha256sum --check --strict \
    && chmod 0755 /usr/local/lib/docker/cli-plugins/docker-compose \
    && curl --fail --location --retry 3 \
        "https://github.com/docker/buildx/releases/download/v${DOCKER_BUILDX_VERSION}/buildx-v${DOCKER_BUILDX_VERSION}.linux-amd64" \
        --output /usr/local/lib/docker/cli-plugins/docker-buildx \
    && echo "${DOCKER_BUILDX_SHA256}  /usr/local/lib/docker/cli-plugins/docker-buildx" | sha256sum --check --strict \
    && chmod 0755 /usr/local/lib/docker/cli-plugins/docker-buildx \
    && docker --version \
    && dockerd --version \
    && docker compose version \
    && docker buildx version

# Claude Code, from the official installer. The program goes to /usr/local/bin,
# because the home folder is on the /state volume.
RUN export HOME=/opt/claude-install \
    && mkdir -p "$HOME" \
    && curl --fail --silent --show-error --location https://claude.ai/install.sh | bash \
    && cp --dereference "$HOME/.local/bin/claude" /usr/local/bin/claude \
    && chmod 0755 /usr/local/bin/claude \
    && rm -rf "$HOME" \
    && claude --version
ENV DISABLE_AUTOUPDATER=1

# One non-root user. Its home folder is in /state, thus the harness data
# (sessions, logins) stays when the container stops or moves.
RUN userdel --remove ubuntu \
    && useradd --uid 1000 --create-home --home-dir /state/home --shell /bin/bash sand \
    && echo 'sand ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/sand \
    && chmod 0440 /etc/sudoers.d/sand \
    && mkdir -p /workspace /state/sand \
    && chown -R sand:sand /workspace /state

# The recipe number of the image (IMAGE_VERSION in src/version.ts). "sand image build" gives it.
ARG SAND_IMAGE_VERSION=0
LABEL sand.image.version="${SAND_IMAGE_VERSION}"
RUN echo "${SAND_IMAGE_VERSION}" > /etc/sand-image

COPY --from=build /usr/local/bin/sand-session /usr/local/bin/sand-session
COPY --from=link /usr/local/bin/sand-link /usr/local/bin/sand-link
COPY --from=iroh /usr/local/bin/sand-iroh /usr/local/bin/sand-iroh
COPY --from=bridge /usr/local/bin/sand-bridge /usr/local/bin/sand-bridge
COPY --from=bridge /usr/local/bin/sand-docker-broker /usr/local/bin/sand-docker-broker
COPY --from=bridge /usr/local/bin/sand-docker-ports /usr/local/bin/sand-docker-ports
COPY --from=bridge /usr/local/bin/sand-docker-tunnel /usr/local/bin/sand-docker-tunnel
COPY images/base/sand-harness-omp images/base/sand-harness-claude images/base/sand-workdir images/base/sand-link-start images/base/sand-bridge-start /usr/local/bin/
RUN chmod 0755 /usr/local/bin/sand-session /usr/local/bin/sand-link-start /usr/local/bin/sand-harness-omp /usr/local/bin/sand-harness-claude \
        /usr/local/bin/sand-bridge /usr/local/bin/sand-bridge-start /usr/local/bin/sand-docker-broker /usr/local/bin/sand-docker-ports \
        /usr/local/bin/sand-docker-tunnel /usr/local/bin/sand-iroh \
    && mkdir -p /state/sand/bridge /state/sand/programs && chown sand:sand /state/sand/bridge /state/sand/programs
# The egress proxy of a Docker sandbox with the credentials outside. Only the proxy container runs it.
COPY src/proxy/proxy.ts /usr/local/lib/sand/proxy.ts
# The byte bridge of the Docker tunnel in the Docker host sandbox (docs/docker-design.md, section 4; sand-docker-dial
# runs it). The client in the agent sandbox is sand-docker-tunnel (above).
COPY src/docker-host/dial.ts /usr/local/lib/sand/docker-dial.ts
COPY images/base/sand-docker-dial /usr/local/bin/sand-docker-dial
# The engine of the Docker host sandbox: its BuildKit grants no host network and no insecure (privileged) step, whatever a
# client asks (docs/docker-design.md, "Builds"). dockerd 29 grants network.host when the key is not set. The broker
# refuses the BuildKit of the engine too (builds go to the builder of the sandbox); this is the control of the engine.
COPY images/base/docker-daemon.json /etc/docker/daemon.json
# The preloaded BuildKit image (the stage buildkit-image above; BUILDKIT_ARCHIVE of src/docker-broker/builder.ts).
COPY --from=buildkit-image /buildkit-image.tar.gz /usr/local/lib/sand/buildkit-image.tar.gz
RUN chmod 0644 /usr/local/lib/sand/proxy.ts /usr/local/lib/sand/docker-dial.ts /etc/docker/daemon.json /usr/local/lib/sand/buildkit-image.tar.gz \
    && chmod 0755 /usr/local/bin/sand-docker-dial

# Each shell loads /etc/sand-env: a login shell, an interactive shell, and a
# Bash script (BASH_ENV). /usr/local/bin/az loads it for the Azure CLI.
COPY images/base/sand-env /etc/sand-env
COPY images/base/sand-az /usr/local/bin/az
RUN chmod 0644 /etc/sand-env && chmod 0755 /usr/local/bin/az \
    && echo '. /etc/sand-env' > /etc/profile.d/sand-env.sh \
    && echo '. /etc/sand-env' >> /etc/bash.bashrc

# The shims of mise are on the PATH, thus each process finds the tools, also with no shell.
# mise trusts the config files of the repositories in /workspace: the agent cloned them.
# The version of mise comes from the image: mise shows no update warning.
ENV HOME=/state/home \
    LANG=C.UTF-8 \
    BASH_ENV=/etc/sand-env \
    MISE_TRUSTED_CONFIG_PATHS=/workspace \
    MISE_DISABLE_UPDATE_WARNING=1 \
    PATH=/state/home/.local/bin:/state/home/.local/share/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER sand
WORKDIR /workspace
CMD ["sleep", "infinity"]
