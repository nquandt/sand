# The control plane service. Build from the repository root:
#   docker build -f images/control/Dockerfile -t sand-control .

# Litestream sends the SQLite file to Blob Storage. The image has the program
# and the VFS extension (for reads directly from Blob Storage).
FROM debian:bookworm-slim AS litestream
ARG LITESTREAM_VERSION=0.5.18
ARG LITESTREAM_SHA256=d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea
ARG LITESTREAM_VFS_SHA256=a187cbbfa786d689e74a32b19ccf3342c50f5d1ed03bcc2933192ce2f15a6549
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/litestream
RUN base=https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION} \
 && curl -fsSL -o program.tar.gz ${base}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz \
 && curl -fsSL -o vfs.tar.gz ${base}/litestream-vfs-v${LITESTREAM_VERSION}-linux-amd64.tar.gz \
 && echo "${LITESTREAM_SHA256}  program.tar.gz" | sha256sum -c - \
 && echo "${LITESTREAM_VFS_SHA256}  vfs.tar.gz" | sha256sum -c - \
 && tar xzf program.tar.gz litestream && tar xzf vfs.tar.gz litestream.so \
 && rm program.tar.gz vfs.tar.gz

# sand-link: the connection program (iroh). See link/src/main.rs.
FROM rust:1-bookworm AS link
WORKDIR /src
COPY link/Cargo.toml link/Cargo.lock ./
COPY link/src ./src
RUN cargo build --release --locked && cp target/release/sand-link /usr/local/bin/sand-link

# The web app (apps/sand-web). The control plane serves it under /app/.
# One lockfile for the repository: copy the root package.json, bun.lock and each workspace package.json first.
FROM oven/bun:1.3-slim AS web
WORKDIR /repo
COPY package.json bun.lock ./
COPY packages/contract/package.json ./packages/contract/package.json
COPY packages/client-core/package.json ./packages/client-core/package.json
COPY packages/ui-session/package.json ./packages/ui-session/package.json
COPY apps/sand-web/package.json ./apps/sand-web/package.json
COPY packages/entra/package.json ./packages/entra/package.json
COPY packages/handoff/package.json ./packages/handoff/package.json
COPY packages/repo-key/package.json ./packages/repo-key/package.json
RUN bun install --frozen-lockfile --filter sand-web
COPY apps/sand-web/index.html apps/sand-web/tsconfig.json apps/sand-web/vite.config.ts ./apps/sand-web/
COPY apps/sand-web/public ./apps/sand-web/public
COPY apps/sand-web/src ./apps/sand-web/src
COPY packages/client-core/src ./packages/client-core/src
COPY packages/ui-session/src ./packages/ui-session/src
# The docs site of the web app (routes/docs.tsx) puts the Markdown files of docs/ and README.md in the build.
COPY docs ./docs
COPY README.md ./README.md
WORKDIR /repo/apps/sand-web
RUN bun run build:control

FROM oven/bun:1.3-slim
# Litestream needs the certificates of the public authorities for Blob Storage.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=litestream /opt/litestream /opt/litestream
COPY --from=link /usr/local/bin/sand-link /usr/local/bin/sand-link
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/contract/package.json ./packages/contract/package.json
COPY packages/client-core/package.json ./packages/client-core/package.json
COPY packages/ui-session/package.json ./packages/ui-session/package.json
COPY apps/sand-web/package.json ./apps/sand-web/package.json
COPY packages/entra/package.json ./packages/entra/package.json
COPY packages/handoff/package.json ./packages/handoff/package.json
COPY packages/repo-key/package.json ./packages/repo-key/package.json
# Only the root workspace: the packages of the web app are in its build stage, not in this image.
RUN bun install --frozen-lockfile --production --filter sand
COPY src ./src
# The CLI code in src/ imports the API client (@sand/client-core); the control plane checks Entra tokens with @sand/entra
# and keeps its SQLite file with the handoff library (@sand/handoff).
COPY packages/client-core/src ./packages/client-core/src
COPY packages/entra/src ./packages/entra/src
COPY packages/handoff/src ./packages/handoff/src
COPY packages/repo-key/src ./packages/repo-key/src
COPY --from=web /repo/apps/sand-web/dist ./apps/sand-web/dist
# The OMP library writes its logs below the home directory.
ENV HOME=/tmp/home PORT=8080 PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so
USER bun
EXPOSE 8080
CMD ["bun", "src/control/serve.ts"]
