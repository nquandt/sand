# The relay of the Docker tunnel (docs/docker-design.md, "Slice 3 of the relay: built"): n0's iroh-relay, the pinned
# release binary (tools/sand-iroh/fetch-relay.ts: RELAY_VERSION and the sha256 of RELAY_FILES["linux-x64"]).
# scripts/deploy-control.ts downloads the binary, checks its sha256, puts it next to this file as `iroh-relay`, and
# builds the image iroh-relay:<version>-<digest of images/relay> in the registry of the deployment, one time for each
# version and content of this folder.
# The binary is static (musl): the base image is the one of the POC.
FROM alpine:3.20
COPY iroh-relay /usr/local/bin/iroh-relay
COPY relay.toml /etc/iroh-relay.toml
COPY relay-supervise /usr/local/bin/relay-supervise
RUN chmod 0755 /usr/local/bin/relay-supervise
EXPOSE 80
# The access token comes from the secure environment variable IROH_RELAY_ACCESS_TOKEN of the container group.
# The supervisor runs iroh-relay and ends the container after RELAY_IDLE_SECONDS (default 600) with no connection: the
# group has the restart policy OnFailure, so it stops (no billing) until the control plane starts it again.
ENTRYPOINT ["/usr/local/bin/relay-supervise"]
