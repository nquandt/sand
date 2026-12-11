# The relay of the Docker tunnel (docs/docker-design.md, "The relay program"): sand-relay (tools/sand-relay), the
# iroh-relay server of n0 (the crate 1.6.0, the release of the binary that 0.31 ran) with the check of the relay grant
# tokens of Sand. scripts/images.ts (`relay-context`) writes the build context: this file and relay-supervise at the
# root, and the locked source of tools/sand-relay in sand-relay/. The image is iroh-relay:<version>-<digest of those
# files> in the registry of the deployment, built one time for each content (GitHub Actions or `--build local`).
FROM rust:1-alpine AS build
RUN apk add --no-cache gcc musl-dev
WORKDIR /src
COPY sand-relay/rust-toolchain.toml sand-relay/Cargo.toml sand-relay/Cargo.lock ./
COPY sand-relay/src ./src
# The toolchain of rust-toolchain.toml (rustup installs it). A static musl binary.
RUN cargo build --release --locked && cp target/release/sand-relay /usr/local/bin/sand-relay

FROM alpine:3.20
COPY --from=build /usr/local/bin/sand-relay /usr/local/bin/sand-relay
COPY relay-supervise /usr/local/bin/relay-supervise
RUN chmod 0755 /usr/local/bin/relay-supervise
EXPOSE 80
# The master secret comes from the secure environment variable IROH_RELAY_ACCESS_TOKEN of the container group; the
# relay admits a grant token made with it (src/control/relay-token.ts) and, while SAND_RELAY_LEGACY_TOKEN is not "0",
# the secret itself (the egress rules of 0.31 and before). Plain HTTP on port 80; metrics on 9090 (not reachable from
# sandboxes: the NSG allows port 80 only).
# The supervisor runs sand-relay and ends the container after RELAY_IDLE_SECONDS (default 600) with no connection: the
# group has the restart policy OnFailure, so it stops (no billing) until the control plane starts it again.
ENTRYPOINT ["/usr/local/bin/relay-supervise"]
