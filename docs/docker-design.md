# Docker in a sandbox (design)

Status: accepted as the direction on 2026-12-07. Slices 1 to 5 of section 7 are built and
released: slice 1 (the broker), slice 2 (the Docker backend), slice 3 (the port forwarder), slice 3b (HTTPS names),
slice 3c (the scoped socket), slice 4 (Azure: the Docker host and the exec tunnel) and slice 5 (the smaller default
size, 0.21.0); see "Slice 2: decisions" to "Slice 5: decisions" below. The tunnel through a relay in the VNet (slice 6):
relay slices 1 to 3 are built and deployed on the POC (0.21.1; fixes in 0.22.0, recipe 21), with `--docker-relay`;
relay slice 4 (`relay` as the default; `SAND_DOCKER_TUNNEL` is `exec` when not set) and relay slice 5 (remove the exec
tunnel) are not built. "The audit of 2026-12-09" below lists what was tested where. BuildKit in a sandbox (a
rootless builder per sandbox, the local registry of the sandbox, the held dial of buildx) is built and released
(0.26.0 to 0.30.0, image recipe 32): see "BuildKit in a sandbox (design, 2026-12-10)" below.
The evidence is in [research/spike-containers-in-sandboxes.md](research/spike-containers-in-sandboxes.md).

## Goals

1. The agent uses the normal `docker` and `docker compose` commands, as a developer does: `docker compose up -d`,
   `docker run`, `docker build`, `docker exec`, and a test that connects to `localhost:5432`. The agent does not call
   a special tool. Sand hides how and where the containers run.
2. The same commands give the same result on the Docker backend and on the Azure backend, so `sand move` keeps them.
3. The containers of a sandbox have the life cycle of the sandbox: stop, resume and delete.
4. A sandbox cannot see or change the containers, volumes, networks or files of another sandbox or of the host.
5. The containers obey the egress mode of the sandbox and never get the sandbox token.
6. The agent sandbox can be smaller (1 CPU, 2 GiB by default), because the containers do not use its CPU and memory.

## Not in this design

- Kubernetes, swarm, plugins, secrets and configs of swarm, and `docker context` with other engines.
- GPU devices.
- Images pushed by the agent to a registry. `docker push` goes through the egress proxy as any other request.

## 1. The surface in the sandbox

The sandbox image has the Docker CLI and the Compose plugin, with no engine. Sand sets `DOCKER_HOST` in the
sandbox to an address of Sand:

| Backend | `DOCKER_HOST` | What answers |
|---|---|---|
| Docker | `tcp://sand-docker:2375` | The broker container of the sandbox, in the private network of the sandbox |
| Azure | `tcp://127.0.0.1:2375` | The tunnel client in the sandbox, to the Docker host sandbox |

A sandbox with no Docker use pays nothing: on Azure the Docker host starts at the first request (section 4).

## 2. The broker

The broker is a small HTTP proxy for the Docker Engine API. It is Sand code, outside the control of the agent. It
forwards one request on each connection and then pipes the bytes, so `attach`, `exec`, `logs -f` and `build` work
(the prototype showed that both sockets need half-open connections). `node:net` in Bun 1.3 ignores `allowHalfOpen` (a
server socket cannot write after the half-close of its peer; a client socket gets no data after its own `end()`), and
the Docker CLI 29 half-closes after the upgrade of each attach and exec. So the broker listens with `Bun.listen` and
pipes a stream to the engine with `Bun.connect` (`src/docker-broker/half-open.ts`). A Unix socket listener of Bun 1.3
still closes at the half-close of the client: on the scoped socket, the broker does not read the client of an attach
or exec with no stdin, and an attach or exec with stdin can lose the output that comes after the end of stdin. It
applies this policy:

| Request | Policy |
|---|---|
| `POST /containers/create` | Refuse `Privileged`, host PID, IPC, UTS, user and cgroup namespaces, the host network, devices, added capabilities and `unconfined` security options. Refuse bind mounts, except paths in the workspace (section 5). Refuse a volume driver other than `local` and volume driver options (`VolumeDriver`, `VolumeOptions.DriverConfig` of a mount). Add the label `sand.sandbox=<id>`. Cap the CPU and memory of each container. Put the container on the sandbox network. Remove host port bindings, record the published ports and give a free port to each port with no host port (section 3). Add the proxy variables of the sandbox. |
| `GET /containers/json`, `/volumes`, `/networks` | Add the label filter of the sandbox. |
| `/containers/<id>/...`, `/exec/<id>/...` | Refuse a container that does not have the label of the sandbox, with "no such container". |
| `POST /containers/<id>/exec` | Refuse `Privileged`. The user is not checked: a new container may run as any user. |
| `POST /containers/<id>/update` | Cap `NanoCpus`, `Memory`, `MemorySwap` and `PidsLimit` at the limits of the create ("unlimited" is the limit); drop the CPU quota and period; refuse the fields that a create refuses (devices, cgroup parent, `OomKillDisable`). |
| `POST /volumes/create`, `POST /networks/create` | Add the label, and a prefix `sand-<id>-` to the name. The broker translates the names in both directions, so Compose sees its own names. A volume: only the `local` driver with no driver options. |
| A volume mount of an existing volume | The volume must have the label of the sandbox, the `local` driver and no driver options (an older broker let options in: a bind of a host path, an NFS share). Else refuse. |
| `POST /networks/create` | Only the `bridge` driver, `Scope` `local`, and the options `com.docker.network.driver.mtu`, `com.docker.network.bridge.enable_icc` and `com.docker.network.container_iface_prefix`. Refuse each other option (`bridge.name`, the host binding address, IP masquerade, the gateway mode, trusted host interfaces), an IPAM driver, IPAM options or a fixed subnet, `ConfigFrom`, `ConfigOnly`, `Ingress` and `Attachable`. `Internal` is always `true`, whatever the agent sends. |
| `/swarm`, `/services`, `/nodes`, `/secrets`, `/configs`, `/plugins` | Refuse. |
| `/build` | The classic builder of the engine only (`DOCKER_BUILDKIT=0`): refuse `version=2`, `allow` (entitlements), `cgroupparent` and the host network. The steps run on the sandbox network with the proxy variables. Each tag `t` goes into the namespace of the sandbox (see "Image names"). The image gets the labels of the sandbox. A BuildKit build goes to the builder of the sandbox (next rows). |
| `/grpc`, `/session` (the BuildKit of the engine) | Refuse in each sandbox: the broker cannot read a BuildKit request, and the cache of the engine is shared. The message names the builder `sand`. The engine of the Docker host also denies the entitlements `network.host` and `security.insecure` (`/etc/docker/daemon.json`). |
| `/containers/sand-builder/...` (the BuildKit builder of the sandbox) | The broker makes the builder `sand-builder-<id>` at the first use (`src/docker-broker/builder.ts`, "BuildKit in a sandbox"). Only an inspect, the logs, and an exec of exactly `buildctl dial-stdio` (the buildx remote driver). Refuse each other request on it, and a container named `sand-builder`. |
| `POST /build/prune` | Refuse: the build cache of the engine is of all the sandboxes and has no sandbox labels. `docker buildx prune` prunes the cache of the builder of the sandbox. |
| `POST /images/load` | The archive goes through a tar rewriter (`src/docker-broker/load.ts`): the names in `manifest.json` and `index.json` go into the namespace of the sandbox, `repositories` goes. Refuse a compressed archive, a link or a second copy of a name file, an absolute path or `..`, a sparse file, and a name under `sand.invalid`. |
| `GET /events` | The label filter of the sandbox, and each event is checked again: only an event whose actor has the label `sand.broker=<id>`. `GET /system/df` is refused (it lists all the objects of the engine). |
| `/images/...`, `/commit` | Images are a shared cache, but a name that a sandbox writes (a build tag, `docker tag`, `docker commit`, `docker import`) goes into its namespace `sand.invalid/<id>/`, and a name that it reads (run, inspect, tag source, save, push, remove) is of its namespace first. A pull writes the shared name, from the registry. A run of a shared name with the label of another sandbox (an older broker wrote it), a push of an image of the namespace, and each name under `sand.invalid` are refused. `DELETE /images/<name>`: an image of the namespace, or a shared name with the label of the sandbox; `POST /images/prune` gets the label filter. |

Each request: the broker reads the path as the engine decodes it (an encoded slash outside an image name, or a dot
segment, is refused) and the JSON field names of the policy in any case, as the engine reads them (two names that
differ only in case, or a name that is not ASCII, are refused). A request whose policy reads the JSON body (a create,
an exec, an update, a network connect) must have a JSON body.

The broker accepts requests only from its own sandbox: on Docker it checks the source address (the sandbox
container), and on Azure only the tunnel reaches it.

## 3. Ports: `localhost` works

A developer starts Postgres with `ports: ["5432:5432"]` and connects to `localhost:5432`. The broker removes the host
binding, because on the Docker backend it would open the port on the host. It records the port instead. A small
forwarder in the sandbox (part of the Sand processes in the sandbox) listens on `127.0.0.1:<host port>` and connects
to the container on the sandbox network (Docker), or through the tunnel (Azure). The forwarder learns the ports from
the broker (`GET /sand/ports`, an extra route of the broker). The answers of inspect and list show the recorded
bindings, as a normal engine does, so Testcontainers finds the mapped port. See "Slice 3: decisions".

## 4. Where the containers run

### Docker backend

The broker runs in a container per placement, as the egress proxy does today (`sand-<name>-g<generation>-docker`,
network alias `sand-docker`). It is the only container that mounts the engine socket. The containers of the agent join
the private network of the placement. That network is `--internal` when the egress mode is not `open`, so the egress
proxy is the only way out.

### Azure backend

Azure sandboxes have no network between them (research, round 2). Sand starts one **Docker host sandbox** for an
agent sandbox at the first Docker request:

- It runs root `dockerd` (round 1: each check passed) and the broker.
- It has a size of its own (default 2 CPU, 4 GiB, 40 GiB disk), the egress policy of the agent sandbox and no token.
- It has the life cycle of the agent sandbox: Sand stops it when the agent sandbox stops, and after an idle time with
  no running container; Sand deletes it with the agent sandbox.
- It has no port. The tunnel goes through the control plane (below).

The tunnel. A port of a sandbox cannot carry it: the Entra protection of a port accepts only a browser sign-in (a
session cookie), not a bearer token of a service, and the only other choice is an anonymous port, which requirement
ID-7 forbids (research, "Port authentication", 2026-12-07). The control plane can already reach each sandbox with its
machine identity through the exec stream (`/sandboxes/<id>/exec/stream`). Thus:

1. The tunnel client in the agent sandbox listens on `127.0.0.1:2375` (and on the forwarded ports). For each
   connection it opens a WebSocket to the control plane, `/docker/v1/<port>`. The egress proxy adds the sandbox
   token, as on `/relay/*`; the sandbox holds no credential.
2. The control plane checks the sandbox token, finds (or starts) the Docker host sandbox of that sandbox, and opens
   an exec stream in it that runs a byte bridge to `127.0.0.1:<port>` (the broker, or a container port).
3. The control plane pipes the bytes in both directions.

The cost: the bytes go through the control plane, which has one replica. Test traffic is small; a large build context
or image layers do not pass, because the Docker host pulls images itself. See "Slice 4: decisions" for a first measure
with a fake of the exec stream.

## 5. Files

Compose files often bind the workspace: `.:/app`. On Docker, the broker maps a path in `/workspace` to the workspace
volume of the sandbox, with the same subpath; other host paths are refused. On Azure, the Docker host has no copy of
the workspace. The first version refuses the workspace binds on Azure with a clear message; `docker build` works,
because the CLI sends the context through the API. (Open item 2.)

## 6. Sizes

The containers run outside the agent sandbox (on Azure: on the Docker host, which has its own size), thus the default
of a new Azure agent sandbox is 1 CPU / 2 GiB / 20 GiB (it was 2 CPU / 4 GiB / 20 GiB), with Docker hosts on or off.
The Azure memory and disk defaults follow the CPU (at most 2 GiB of memory and 20 GiB of disk for each core), thus
`--cpus 2` gives 4 GiB. Explicit limits win. A sandbox made before keeps its size. The Docker host keeps its size
(`SAND_DOCKER_HOST_*`, default 2 CPU / 4 GiB / 40 GiB). See "Slice 5: decisions" for the test and the numbers.

## 7. Slices

1. The broker: the policy as a pure function, the proxy, and unit tests (no backend change).
2. Docker backend: the broker container per placement, `DOCKER_HOST`, the Docker CLI and Compose in the base image (a
   new image recipe), delete by label, and a conformance test with Compose and Postgres.
3. The port forwarder in the sandbox.
   3b. HTTPS names: `https://<service>.<project>.sand.localhost` for the containers of the agent.
   3c. The scoped socket: a container of the agent that binds the engine socket gets a socket of the broker (Ryuk).
4. Azure: the Docker host sandbox and the tunnel through the control plane (`/docker/v1/<port>` and the exec stream).
5. The smaller default size, after a test with a real project.
6. Azure: the tunnel through a relay in the VNet, not through the control plane (see "The tunnel through a relay in
   the VNet (design)", slices 1 to 5).

## Slice 2: decisions

What is built (base image recipe 17, `src/backends/docker.ts`, `src/docker-broker/broker.ts`):

- **When.** A Docker sandbox gets a broker when its image has the label `sand.image.version` 17 or more (the image
  has `/usr/local/bin/sand-docker-broker`, the Docker CLI 29.10.1 and Compose 5.8.1). An image of an older recipe,
  or an image that is not a sand image, gets no broker and no change. `SAND_DOCKER_BROKER=0` turns the broker off.
  `SAND_DOCKER_SOCKET` sets the engine socket on the engine host (default `/var/run/docker.sock`).
- **The network.** Each placement with a broker has the private network `sand-<name>-g<generation>`, also with no
  egress proxy (then the network is not internal, because the egress is open).
- **The broker container.** `sand-<name>-g<generation>-docker`, from the sandbox image, alias `sand-docker`. It is
  the only container with the engine socket: read-only, `--cap-drop ALL`, `no-new-privileges`, 256 MiB, 256
  processes, `--restart unless-stopped`. It has the labels of the proxy (`sand.proxy.sandbox`,
  `sand.proxy.generation`), so the removal of the placement removes it with the proxy and the network. The settings
  are in the label `sand.docker` of the sandbox container; `start` makes the broker again if it is gone.
- **Who may use it.** The sandbox container has the network alias `sand-sandbox`, and the broker gets
  `SAND_BROKER_ALLOW_FROM=sand-sandbox`. The broker resolves the name at each connection (the address can change at a
  restart). The broker removes each alias that starts with `sand-` and each fixed address from a container of the
  agent on the sandbox network, so a container cannot take the name of the sandbox, the proxy or the broker.
- **The labels.** Each object that the broker makes has `sand.sandbox=<id>` and `sand.broker=<id>`. The broker sees
  only the objects with `sand.broker`: the sandbox container and its volumes also have `sand.sandbox`, and the agent
  must not see, stop or mount them. The broker removes the `sand.*` labels that the agent gives. `sand list` does not
  show the containers with `sand.broker`.
- **The limits.** Each container of the agent gets the CPU and memory limits of the sandbox (default 2 CPU, 2 GiB),
  and 2048 processes.
- **The egress.** The containers of the agent get the proxy variables of the sandbox (not its certificate paths: the
  proxy does not read the requests to other hosts). `NO_PROXY` of the sandbox has `sand-docker`.
- **Builds.** (Since recipe 27 a build uses BuildKit in the builder of the sandbox: see "BuildKit in a sandbox". The
  text below is the decision of slice 2.) The image has no buildx, so `docker build` and `docker compose build` use the classic builder. The
  broker runs the steps of a classic build on the sandbox network, with the proxy variables as build arguments. The
  broker refuses BuildKit (`version=2`, `/grpc`, `/session`) in each sandbox (recipe 25; before, only a sandbox whose
  egress is not open): its steps run on the network of the engine, and its requests (entitlements, cache, outputs) go
  through a gRPC session that the broker cannot read.
- **Gap: image pulls.** The engine pulls the images itself, on the network of the engine host, not through the egress
  proxy of the sandbox. On the Docker backend the engine is the computer of the person, so the egress mode does not
  control the pulls.
- **Workspace binds (section 5).** A bind of a path in `/workspace` (also Compose `./x`, which is a path in
  `/workspace` in the sandbox) becomes a mount of the workspace volume `sand-<id>-workspace` with the same subpath
  (`VolumeOptions.Subpath`, Docker Engine 26 or later). The subpath must exist. Each other path stays refused.
- **Stop and start.** `stop` stops the containers of the agent first, and keeps their IDs in
  `/state/sand/docker-running` in the sandbox. `start` starts them again (only containers with `sand.broker` of the
  sandbox), as a computer that starts again. `suspend` and `resume` pause and unpause them.
- **Delete.** The delete removes the broker, and all containers, volumes and networks with `sand.broker=<id>`. The
  removal of one placement with the state kept (for example after a move) removes only the containers of the agent on
  the network of that placement; its volumes and networks stay with the state.

The tests: `test/docker-broker.test.ts` (the policy, and with a real engine Compose with Postgres, a workspace bind and
a classic build), `test/docker-backend-broker.test.ts` (the plan of the backend with a fake Docker client), and
`test/docker-sandbox.test.ts` (a whole Docker sandbox with the egress mode `deny`, with `SAND_TEST_DOCKER_SANDBOX=1`).

## Slice 3: decisions

What is built (base image recipe 17, released in 0.20.0: `src/docker-broker/forwarder.ts`, `src/docker-broker/broker.ts`,
`src/backends/docker.ts`):

- **The host ports.** The broker keeps the published ports of a new container in the label `sand.publish`, with no
  binding on the engine host. A port with no host port, or host port 0 (`-p 5432`, Testcontainers), gets the first
  free port of the port range of the sandbox: default 30000 to 32767, below the Linux ephemeral range
  (`SAND_BROKER_PORT_RANGE`). "Free" means: no other container of the sandbox has it. A host range (`-p 8000-8010:80`)
  takes a port of that range. `-P` publishes the exposed ports of the container and of its image. The creates go one
  at a time, so two random ports are never the same. The broker always writes the label: a label of the agent or of
  the image gives no ports.
- **A port conflict.** A start of a container whose host port another running container of the sandbox has gets the
  error of an engine: "port is already allocated".
- **The answers.** Inspect shows the bindings in `HostConfig.PortBindings`, and for a running container in
  `NetworkSettings.Ports`, as `0.0.0.0:<host port>`. A list shows them in `Ports`. Thus `docker port`, `docker ps` and
  Testcontainers see a normal engine.
- **The route.** `GET /sand/ports` of the broker gives the published ports of the running containers: the container
  name, its address on the sandbox network, the container port, the host port, the protocol, and the Compose service
  and project. Only the sandbox can use the broker (as for each request). The route is a long poll
  (`applied=<epoch>:<version>&wait=<ms>`, at most 5 seconds): it answers at once after a start, stop, kill, pause or
  remove through the broker, else after the wait. A container that stops by itself thus goes away in 2 seconds.
- **A start waits for the forwarder.** The answer of a start through the broker waits (at most 3 seconds) until the
  forwarder applied the new list. Thus a client can connect at once after `docker start` or `StartAsync`. With no
  forwarder (no request in the last 10 seconds), there is no wait.
- **The forwarder** is `sand-docker-ports`, a separate Bun program compiled into the image, as `sand-docker-broker`.
  It is not part of the bridge: the bridge runs only for a chat session, and the ports must work in each sandbox with
  the broker. The sandbox container of a Docker sandbox with the broker starts it in its command (a loop that starts
  it again if it stops), so it runs from each start of the sandbox. It listens on `127.0.0.1` and `[::1]` for each TCP
  port and pipes each connection to the container. When a container stops or goes away, it stops listening and closes
  the connections. A port in use in the sandbox gets one log line, and the forwarder tries again at each list. The log
  is `/tmp/sand-docker-ports.log` in the sandbox.
- **Generic routes.** A route has the address to listen on, the target (container, address, port) and the names
  (container, Compose service and project). The connection to the target is a function (`Dial`): the Docker backend
  connects on the sandbox network; the Azure backend (slice 4) connects through its tunnel. A later router by name
  can use the same table.
- **Ports below 1024.** The sandbox container has `net.ipv4.ip_unprivileged_port_start=0` (only in its own network
  namespace), so the forwarder listens on port 80 as the user of the sandbox.
- **Testcontainers.** The sandbox gets `TESTCONTAINERS_HOST_OVERRIDE=localhost` (the published ports are on localhost,
  not on the host of `DOCKER_HOST`). Slice 3 also set `TESTCONTAINERS_RYUK_DISABLED=true`, because the broker refused
  the engine socket that Ryuk mounts. Slice 3c removes it: Ryuk gets the scoped socket.
- **The HTTP of Docker.DotNet.** Docker.DotNet (Testcontainers for .NET) ends its header lines with LF only, and it
  sends the JSON body of a create in chunks. The engine accepts both. The broker now accepts both too: it finds the end
  of the head with LF or CRLF, and it reads a chunked JSON body whole and decodes it before the policy check.

The tests: `test/docker-broker.test.ts` (the host ports, the answers, the routes, the forwarder with a dial of its own,
and the broker with a fake engine: the long poll, a create, a start that waits for the forwarder, a conflict), and
`test/docker-sandbox.test.ts` (`docker run -p 5432:5432` and `-p 5432` with `psql -h localhost`, Compose on
localhost, and a .NET program with Testcontainers.PostgreSql that starts Postgres and runs a query). The test image of
`test/docker-sandbox.test.ts` has the .NET 8 SDK; the base image has none (a project installs it with mise).

Gaps: UDP ports are not forwarded. The forwarder listens only on the loopback of the sandbox, not on its other
addresses.

A fix from slice 4: Bun loses the data of a `node:net` socket that has no reader, also when the socket is paused. The
forwarder now reads the data of a new connection at once and keeps it until the dial is done. Before, a client that
speaks first (Redis, Postgres) lost its first bytes when the dial took some time (a tunnel).

## Slice 4: decisions

What is built (`src/control/docker-host.ts`, `src/control/docker-tunnel.ts`, `src/backends/azure-stream.ts`,
`src/docker-host/dial.ts`, `src/docker-host/tunnel.ts`, base image recipe 17):

- **The image.** The Docker host uses the base image, not an image of its own. The deploy builds and pushes one disk
  image, and the base image already has Bun, the broker and the Docker CLI. Recipe 17 adds the engine (`dockerd`,
  `containerd`, `runc` from the same static Docker tarball as the CLI), `iptables`, `sand-docker-dial` and the tunnel
  client. The engine does not run in an agent sandbox: nothing starts it there, and the agent user cannot start it
  without root. The disk image of a new Docker host: the image of its sandbox when the sandbox was made with one
  (`sand new --image <name>`, `spec.image` of the record), else `SAND_DOCKER_HOST_IMAGE`, else the default image
  (`SAND_AZURE_IMAGE`). The image of the sandbox comes first: the tunnel client of the sandbox and the broker of its
  Docker host are then of one recipe, and a disk image under a test name (the deploy option `--stage-image`) tests
  the broker and the engine too. `SAND_DOCKER_HOST_IMAGE` stays the image of the Docker hosts of the sandboxes on the
  default image. The record keeps the image of the Docker host (`cloud.dockerHost.image`; not there on one made
  before). A Docker host that is made again (gone, failed, or after a roll or a retirement of the sandbox) gets the
  image by the same rule: a sandbox with an image of its own keeps it in a roll, so its Docker host does too. A Docker
  host is not made again only because its image differs: one made before this rule keeps the default image until it
  is made again.
- **When and what.** The first request on `/docker/v1/<port>` makes the Docker host of the sandbox. It is an Azure
  sandbox with the label `sand.docker-host=<sandbox ID>` (not `sand.sandbox`, so it is not in the sandbox list), the
  owner label, the egress policy of the agent sandbox, no sandbox token, no environment of the agent, and no port. Its
  size: `SAND_DOCKER_HOST_CPUS` (2), `SAND_DOCKER_HOST_MEMORY_MB` (4096), `SAND_DOCKER_HOST_DISK_GB` (40).
  `SAND_DOCKER_HOSTS=0` turns the Docker hosts off: then `/docker/*` is a 404 and the egress rules have no `/docker/*`
  rule. The record of the agent sandbox keeps the reference in its cloud placement (`cloud.dockerHost`, JSON; no
  database change).
- **The tunnel route.** `GET /docker/v1/<port>`, a WebSocket. The egress proxy adds the sandbox token (a rule for
  `/docker/*`, next to `/relay/*`). The control plane accepts only a sandbox token, of a cloud sandbox that is not
  retired or lost. A request with no upgrade gets 426. The messages: binary data in each direction; the text `eof` is a
  half-close (the Docker CLI closes its side after an attach); the text `ready` and `error <message>` go to the
  sandbox.
- **The bridge.** For each WebSocket, the control plane opens one exec stream in the Docker host. It runs
  `/usr/local/bin/sand-docker-dial` (one program path: the exec stream takes no arguments), which runs
  `src/docker-host/dial.ts` as root (with `sudo -n` if the exec stream gives a different user). The program writes a
  magic line (`SAND-DOCKER-DIAL/1`), then frames: one byte for the kind, a 4-byte length, the data. The control plane
  skips each byte before the magic line, so a TTY echo or a shell message does no harm. The first frame from the
  control plane has the port, the sandbox ID, the egress mode and the limits (not the exec environment).
- **The engine.** `dial.ts` starts `dockerd`, then the broker, if the broker does not answer (one directory is the lock
  for parallel connections, as with Compose). The broker listens on `127.0.0.1:2375` of the Docker host and makes the
  network `sand-<sandbox ID>`; it is internal when the egress is not open. The containers cannot reach the loopback
  address of the Docker host, and the agent sandbox reaches the engine only through the broker. Before `dockerd`
  starts, `dial.ts` prepares cgroup v2 as the `docker:dind` image does when the processes are in the root cgroup with
  no controller on for the children (else runc cannot start a container); `SAND_DIAL_CGROUPS=0` turns this off.
- **The ports.** Port 2375 is the broker. Each other port must be a published port that the broker recorded (the
  label `sand.publish` of a running container with `sand.broker=<sandbox ID>`); the bridge connects to the address of
  the container on the sandbox network. With `?container=<ID>` on the route (the forwarder), the port is a container
  port of that container, and the container must have the port in `sand.publish` (also a port that the broker picked).
  Each other port gets the reason in `error <message>`.
- **The tunnel client.** `sand-docker-tunnel` (`src/docker-host/tunnel.ts`, compiled into the image) in the agent
  sandbox listens on `127.0.0.1:2375` (a loopback address only) and opens one WebSocket for each TCP connection. It
  reads the address of the control plane from the token file and sends no token when the file has `outside`. A
  connection to the broker that cannot open gets an HTTP 502 with a Docker API error, so `docker` shows the reason.
  The preparation of a cloud sandbox (the step `docker`) writes `~/.sand/docker.env` and starts the client; `sand-env`
  reads the file. A sandbox with an older image has no client: the step does nothing.
- **Published ports (the forwarder of slice 3).** The tunnel client is also the port forwarder: it uses `Forwarder` of
  `src/docker-broker/forwarder.ts` with a `Dial` through the tunnel (`tunnelDial`; the `Dial` interface of slice 3 does
  not change). It asks the broker for the ports with `GET /sand/ports` through the tunnel (a long poll of 5 s), and a
  route connects with `/docker/v1/<container port>?container=<ID>`. Thus `localhost:<port>` and Testcontainers work as
  on the Docker backend. The poll uses `?passive=1`: the control plane connects it only to a Docker host that runs
  now; it does not make or start one, and it is not a use (the idle stop stays). The poll starts with the client (from
  recipe 22, once the token file has an address: a watch of `~/.sand`, so a new sandbox logs no ENOENT) and
  after each Docker connection that gets an answer; it stops after 3 failures in sequence (the Docker host is stopped
  or gone). The routes stay until the next answer. A connection to a route is a use, as a Docker connection.
  `SAND_PORTS_LISTEN=off` turns the forwarder off.
- **The environment.** `~/.sand/docker.env` has `DOCKER_HOST=tcp://127.0.0.1:2375` and the Testcontainers settings of
  the Docker backend (`TESTCONTAINERS_HOST_OVERRIDE=localhost`; slice 3c: `TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED=false`
  and Ryuk on). Only a shell reads it (`/etc/sand-env`), thus the start script also makes the docker CLI context
  `sand` (`tcp://127.0.0.1:2375`) current when the current one is `default`: `docker` with no shell (`sand exec`, a
  harness tool) uses the tunnel too (`DOCKER_CONTEXT_SCRIPT`). The start script
  sets `net.ipv4.ip_unprivileged_port_start=0` with `sudo -n` if it can, so the forwarder can listen on a port below
  1024; with no sudo, such a port gets a log line.
- **Workspace binds.** The Docker host has no copy of the workspace. The broker refuses each bind of a path (also
  Compose `./x`) with the message of `SAND_BROKER_BIND_REFUSAL`: the containers run on a separate Docker host, which
  has no copy of `/workspace`; use a named volume, `docker build` or `docker cp`. Named volumes work. (Open item 2: a
  refusal.)
- **The life cycle.** A stop of the agent sandbox (also the automatic stop) stops the Docker host. A delete, the
  removal of the placement (roll, recreate, move) and a retirement remove it; the record loses the reference, and the
  next Docker request makes a new one. A request finds the Docker host stopped or gone and starts it or makes it
  again. A sweep every 60 s (on the writer instance) stops a Docker host when its agent sandbox is not running, or
  when it has no open tunnel and no running container for `SAND_DOCKER_HOST_IDLE_MINUTES` (30). The sweep removes a
  Docker host that no record knows. The Azure automatic suspend (900 s with no activity) stays on as a backstop; an
  open tunnel keeps the Docker host awake with an exec every few minutes.
- **One exec stream for each connection.** Compose and Testcontainers open some connections at the same time; each
  gets its own exec stream. A multiplex of connections on one stream is a later change if the open time is a problem.

The measure (open item 1). `bun scripts/measure-docker-tunnel.ts` measures the exec stream bridge with the fake of
the exec stream (`test/fake-docker-hosts.ts`: the JSON frames in base64 and `dial.ts` as a process) and a TCP echo, on
one computer. A first run on a Windows workstation: open (WebSocket to `ready`, with the start of the program) p50
105 ms; a 64-byte round trip p50 0.5 ms, p95 3 ms; 64 MiB through the tunnel and back, 34 MiB/s each way. These
numbers show the cost of the framing and the processes only. A real measure needs a Docker host on Azure: give the
script `SAND_MEASURE_EXEC_URL` and `SAND_MEASURE_EXEC_TOKEN` (the exec stream of the Docker host). It must measure
the open time of an exec stream (the program start and the Azure API), the round trip through the control plane and
the egress proxy (the whole path), the throughput of the control plane with some tunnels at the same time, and the
first request on a stopped Docker host (the resume and the start of `dockerd`).

The tests: `test/docker-azure.test.ts` (the frames, the bridge with the fake exec stream, the tunnel client, and the
whole path with the control plane: the first request, parallel connections, ports, the token, stop, delete, a gone
Docker host, the sweep; and a published port through the forwarder and the tunnel to a fake container, with a fake
broker and a fake engine for `dial.ts`: the passive poll before the first Docker request makes no Docker host, a
Docker request wakes the poll, `localhost:<port>` reaches the container, and a container that goes away closes its
port). `test/docker-host-engine.test.ts` (with `SAND_TEST_DOCKER_HOST=1` and an image of recipe 17
in `SAND_TEST_DOCKER_HOST_IMAGE`) uses a privileged container of the base image as the Docker host and `docker exec -i`
as the exec stream: the first connection starts the real `dockerd` and the broker, the broker listens only on the
loopback address, a bind is refused, and a published port of a busybox container is reachable while a different port
is not. It passed on Docker Desktop (WSL 2) with a volume for `/var/lib/docker` (overlay on overlay fails there).

What still needs a test on Azure:

1. The exec stream with `tty: false`: raw bytes, the end of stdin, large frames, and the user (root or not).
2. `dockerd` in the micro-VM: `iptables` (nft), the overlay storage driver, and a container with a published port.
3. The egress proxy: the rule on `/docker/*` adds the token to the WebSocket upgrade (the Transform header), and Bun
   in the sandbox trusts the certificate of the proxy for `wss://`.
4. The open time of the Docker host (create, start, the start of `dockerd`), and the first request after a stop.
5. The automatic suspend with an open tunnel, and with running containers and no tunnel.
6. Real throughput and latency (above), and the 40 GiB disk with 2 CPU.
7. The egress mode `deny`: the pulls of images fail; `open`: they pass.
8. Compose with Postgres, and Testcontainers for .NET: the forwarder polls through the tunnel, and
   `localhost:<port>` reaches the container.
9. `docker ps` as the user of `api.shell` in the Docker host (the count for the idle stop).
10. The tunnel on a control plane with a reader instance (the WebSocket can reach a reader).
11. The load of the passive poll on the control plane and the Azure API (one exec stream each 5 s for each sandbox
    with a running Docker host), and that the poll does not keep the Docker host awake past the idle stop.
12. A port below 1024: `sudo -n sysctl` as the user of the sandbox.

Where these stand: see "The audit of 2026-12-09" below (1 to 4, 6 to 8 and 12 are tested on Azure; 5, 9, 10 and 11
are not).

## Slice 5: decisions

What is built (`src/control/service.ts`, `src/backends/azure.ts`, `src/cli/main.ts`):

- **The default.** A new Azure sandbox of the control plane with no limits (`spec.limits` missing or `{}`) gets
  `AZURE_AGENT_DEFAULT_LIMITS`: 1 CPU, 2048 MiB, 20 GiB. This is so with Docker hosts on and off
  (`SAND_DOCKER_HOSTS=0`): an agent sandbox does not need 2 CPU / 4 GiB by default. Explicit limits stay as given (also
  a part, for example only `cpus`: the backend fills the rest, and the memory follows the CPU). The Docker backend gets
  no default limits (as before), and the Docker host size does not change.
- **Kept, not computed.** The control plane writes the default into the kept spec of the sandbox (`cloud.spec.limits`),
  as if the person gave it. A roll, a start after a retirement and new compute of lost compute use the kept spec, thus
  they keep 1 CPU. A later change of the default does not change the size of a sandbox that exists.
- **No silent shrink.** A sandbox made before has no limits in its kept spec. New compute (the `recreate` path of
  `createSandbox`) gives no default: the Azure backend uses its own default for no limits, which stays 2 CPU / 4 GiB
  (`azureResources`). Thus an existing sandbox keeps 2 CPU / 4 GiB on a roll. "Start fresh" (the web app, or
  `sand new --fresh`) makes a new sandbox: it gets the size of the old one if the old one has kept limits, else the new
  default.
- **No control plane.** The CLI on Azure directly (no `control.url`, an engineer setup) has no kept spec and no Docker:
  it keeps the backend default 2 CPU / 4 GiB.
- **The CLI.** `sand new <name> --cpus <n> --memory <MiB> --disk <GiB>` sets `spec.limits` (each option alone; an
  option wins over the size of the `--fresh` source). `--cpus 2` gives the old size. The web app has no size choice.

The test (2026-12-08, the POC on 0.20.2, image recipe 18, Central US). Two sandboxes with the same work: one with
1 CPU / 2048 MiB / 20 GiB and one with 2 CPU / 4096 MiB / 20 GiB (the old default), each with its own Docker host
(2 CPU / 4 GiB / 40 GiB). The project: the Sand repository (`git archive HEAD`, 22 MB, `sand cp`). The .NET test: an
xUnit project (`net8.0`) with Testcontainers.PostgreSql 4.4.0 and Npgsql 8.0.5, one test that starts
`postgres:16-alpine` (with Ryuk) and runs `select 1 + 1`; the .NET 8 SDK 8.0.428 from `dotnet-install.sh`. Compose:
`postgres:16-alpine` with a health check, `docker compose up --wait`, and a Bun client on `localhost:5432` (a table of
10,000 rows). Peak memory is the highest `used` of `free -m` each second (the VM shows 2218 MiB and 4163 MiB total).

| Step | 1 CPU / 2 GiB: time | peak used | 2 CPU / 4 GiB: time | peak used |
| --- | --- | --- | --- | --- |
| `bun install --frozen-lockfile` (empty cache) | 7.6 s | 598 MiB | 1.7 s | 599 MiB |
| `bun run typecheck` (first; again) | 28.1 s; 26.4 s | 1441 MiB | 10.0 s; 8.4 s | 1390 MiB |
| `bun test` without `test/docker.test.ts` and `DOCKER_HOST` (1137 tests) | 103.5 s | 909 MiB | 97.4 s | 929 MiB |
| `bun test` (all 1165 tests, with `DOCKER_HOST`) | 447.9 s | 855 MiB | did not end (killed at 817 s) | 752 MiB |
| `docker compose up --wait` (with the pull) | 18.1 s | 504 MiB | 33.8 s | 480 MiB |
| the Bun client through `localhost` | 1.3 s | 456 MiB | 20.1 s | 468 MiB |
| `dotnet-install.sh --channel 8.0` | 11.4 s | 445 MiB | 8.0 s | 528 MiB |
| `dotnet new xunit` + 2 packages (restore) | 13.3 s | 562 MiB | 9.5 s | 552 MiB |
| `dotnet build` | 4.1 s; 4.6 s | 615 MiB | 3.0 s; 1.2 s | 604 MiB |
| `dotnet test` (Testcontainers 4, Postgres, Ryuk) | 19.7 s; 21.7 s, passed | 637 MiB | failed (the tunnel) | 637 MiB |
| OMP chat: `sand send` a short prompt with a tool call | 10 s, done (omp 283 MiB RSS) | 534 MiB | not run | |

No OOM kill in either sandbox (`oom_kill 0` in `/proc/vmstat`, no OOM line in `dmesg`), no exit 137. The 1 CPU
sandbox used at most 1441 MiB of 2218 MiB (65 %), in `tsc`. The CPU-bound steps are slower on 1 CPU (`tsc` about 3
times, `bun install` with an empty cache 4.5 times but 7.6 s), the test suite is 6 % slower (it waits more than it computes), and the Docker steps run on the
Docker host and depend on the tunnel, not on the agent sandbox. The 4 failures of the full `bun test` on 1 CPU are the
Docker conformance test (it needs a local engine) and `test/utf8.test.ts` (no Git repository in the archive); the same
in both sizes.

What was acceptable: no OOM, peak use below 75 % of the memory, the agent chat works, and each step of an edit loop
(typecheck, a test run, a .NET build, a Compose start) within a minute, and `tsc` within about 3 times the 2 CPU time.
1 CPU meets this; a person who runs `tsc` on a large project many times can choose `--cpus 2`.

Found on the way (not about the size): in the 2 CPU sandbox, `bun test` with `DOCKER_HOST` stopped in
`test/cli.test.ts` twice (no CPU use, no progress), and after that the Docker tunnel of that sandbox failed often
with "the Docker tunnel ... failed (Connection ended)": `docker info` failed 1 time in 10, Compose and the client
needed retries, and Testcontainers failed at its first request 4 times in a row. The 1 CPU sandbox at the same time:
10 of 10. For about 10 minutes both sandboxes got the same error, then it passed again; the control plane log had no
line about it. An open item for the tunnel (one exec stream for each connection), not for this slice.

## Slice 3b: HTTPS names

The agent gets `https://<name>.sand.localhost` for each running container, with no `-p` and a certificate that
verifies. The approach is the one of [Kiri](https://github.com/libracoder/kiri) (a local router by name with its own
certificate authority); the code is new.

- **The names.** `<container>.sand.localhost` (the name that the sandbox sees, `hello`), `<service>.<project>.sand.localhost`
  (Compose), and the names of the label `sand.domain` (commas or spaces; a name with no suffix gets `.sand.localhost`,
  so `greet` is `greet.sand.localhost`). A name is lower case; other characters become `-`. Two containers with one
  name: the first by container name has it. The broker makes the names (`nameEntries`) and gives them at
  `GET /sand/ports` (the field `names`), next to the ports. Of the labels that start with `sand.`, the agent may set
  only `sand.domain` and `sand.http.port`; the broker removes the others, as before.
- **The port of a container.** The label `sand.http.port`; else its one TCP port (exposed or published); else the first
  usual web port of its ports (80, 8080, 8000, 3000, 5000, 5173, 4200, 8888, 9000); else 80.
- **Resolution: nss-myhostname.** The base image has `libnss-myhostname` and `hosts: files myhostname dns`. It gives
  127.0.0.1 and ::1 for each name that ends with `.localhost`, for each program that uses the C library (curl, .NET,
  Node, Python, Git). It needs no file that the agent writes and no server. The other ways: `/etc/hosts` lines that the
  forwarder writes (Docker owns the file and it is for root; each new name is a write), or a small DNS server (a change
  of `/etc/resolv.conf`, and one more process). Browsers and curl also resolve `*.localhost` to loopback by themselves.
  A static program that does not use the C library (for example a Go program with its own resolver) may not resolve
  the names. `NO_PROXY` has `.localhost`, so the names do not go to the egress proxy.
- **The router.** The forwarder (`sand-docker-ports`) also listens on 127.0.0.1 and ::1, ports 80 and 443. Port 80
  routes by the Host header. Port 443 reads the server name of the TLS ClientHello (SNI), makes the certificate of the
  name at its first use (kept in memory, a new one after 30 days), and sends the connection to a TLS server on
  127.0.0.1 (a free port) with that certificate. Bun does not call `SNICallback`; `addContext` works. TLS ends at the
  router: the container gets plain HTTP/1.1 (no ALPN, so the client uses HTTP/1.1). An unknown name gets a page with the
  names (404; `https://sand.localhost` gives it with 200). Only programs in the sandbox connect: the router listens
  only on the loopback. A container that publishes host port 80 or 443 has the port: the router stops on it then. The
  router uses the `Dial` of the forwarder, so the Azure backend can give a tunnel (slice 4).
- **One authority for each sandbox.** `sand-docker-ports ca` makes it in `/state/sand/names-ca` (EC P-256, ten years) if
  it is not there, and writes its certificate. Sand runs it at each create and start, as the user of the sandbox, and
  then adds the certificate to the system list (`/usr/local/share/ca-certificates/sand-names.crt`,
  `update-ca-certificates`, as for the proxy authority). It is in /state, so it stays at a stop and a move; the key
  has mode 0600 and the folder 0700. Why one for each sandbox and not one for the deployment: the key is in the
  sandbox, where the agent can read it (the user `sand` has sudo). A key of the deployment would be in each sandbox.
  The name constraints make a key that leaks of small value: the authority is `CA:true, pathlen:0` with
  `nameConstraints = critical, permitted;DNS:sand.localhost, excluded;IP:0.0.0.0/0.0.0.0, excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0`. A client
  refuses a certificate of it for `example.com` or for an IP address ("permitted subtree violation"); the tests show
  it. It is not the authority of the egress proxy, which has no name constraints.
- **Trust in the sandbox.** The system list has it, thus curl, .NET (OpenSSL), Git and Python
  (`REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`) trust it. Node takes one file in `NODE_EXTRA_CA_CERTS`: a sandbox with the
  broker sets it to the system list, which has the names authority and the proxy authority. `/etc/sand-env` does the
  same for shells.
- **Containers of the agent do not get the authority.** Their images are of all kinds (the trust store is in another
  place in each), and in a container `*.sand.localhost` is the loopback of that container, not the router. A container
  connects to another container by its Compose service name or its container name on the network, with plain HTTP.

The tests: `test/docker-names.test.ts` (the names, the port choice, the labels that the broker keeps, the server name of
a real ClientHello, the authority and its name constraints: a certificate for example.com, for an IP address, or for
both a good name and example.com fails `openssl verify`; the router by Host and by SNI with a dial of its own), and
`test/docker-sandbox.test.ts` (Compose with nginx and no `ports:`: `curl https://web.site.sand.localhost` and a .NET
HttpClient call verify the certificate; a container name and `sand.domain`; an unknown name; the authority stays after
a stop and a start). The test image is now Ubuntu 24.04 with `libnss-myhostname`, as the base image.

**On Azure (slice 4).** The names work in a cloud sandbox too:
- The tunnel client `sand-docker-tunnel` is also the router. It gets the names from the same passive poll of
  `/sand/ports` as the ports, and it uses the same dial: `/docker/v1/<container port>?container=<ID>`.
- `dial.ts` in the Docker host accepts more container ports for such a route (`containerTarget`). Before, it accepted
  only a port in `sand.publish`. Now it also accepts the port of the label `sand.http.port`, a TCP port that the
  container exposes, or 80. These are the ports that the router can choose, and all are ports of a running container
  of the sandbox. A different port of a container, a container of another sandbox, and a stopped container are still
  refused.
- `DOCKER_TUNNEL_START` runs `sand-docker-ports ca` (the authority in `/state` of the cloud sandbox). It adds the
  certificate to the system list with `sudo -n` before it starts the client.
- `~/.sand/docker.env` gets the certificate variables of `BROKER_SANDBOX_ENV`, and `.localhost` in `NO_PROXY` and
  `no_proxy`. So a name does not go to the egress proxy of the platform.
- With no sudo, the names work with HTTP, but HTTPS does not verify. The ports 80 and 443 also need the sysctl of
  slice 4 (`sudo -n`).
- This is tested with the unit tests (`containerTarget`, the start script) and with the router on the Docker backend,
  and on the POC on 2026-12-09 through the relay (see "The audit of 2026-12-09").

Gaps: no wildcard names (`*.web.sand.localhost`); HTTP/2 to the router is not offered (ALPN); a WebSocket upgrade passes (the
router pipes the connection after the first request head; not tested), but all requests of one connection go to the container of
the first request.

## Slice 3c: the scoped socket

Ryuk (the cleanup container of Testcontainers) binds the engine socket: `-v /var/run/docker.sock:/var/run/docker.sock`.
Other tools do the same (a CI runner, `docker:cli`). The broker now gives such a container a socket of its own, with the
policy and the scope of the sandbox. The real engine socket stays in the broker container.

- **The rewrite.** A bind (`Binds` or a `Mounts` entry of type `bind`) whose source is `/var/run/docker.sock`,
  `/run/docker.sock` or the socket path of the engine host (`SAND_BROKER_SOCKET_PATHS`) becomes a read-only mount of
  the file `docker.sock` in the socket volume (`VolumeOptions.Subpath`, Docker Engine 26 or later), at the target of
  the bind. The source path is normalized first (`//var/run//docker.sock/` is the socket). Each other path is a
  workspace path or a refusal, as before: `/var/run/docker.sock.real`, `/proc/1/root/var/run/docker.sock` and
  `/var/run` are refused. A broker with no socket volume refuses a bind of the engine socket.
- **How the broker serves it.** Each placement has a volume `sand-socket-<sandbox ID>-g<generation>` with the label
  `sand.socket.sandbox`. The backend makes it before the broker. The broker container mounts it at `/sand-socket` and
  listens on `/sand-socket/docker.sock` (`SAND_BROKER_SOCKET_LISTEN`, mode 0666) next to its TCP port. A request on
  the socket gets the same policy as a request of the sandbox. Only `GET /sand/ports` is not there: it is the route of
  the forwarder of the sandbox. A Unix socket has no address, so the socket has no `SAND_BROKER_ALLOW_FROM`. The access
  is the file.
- **Who gets it.** Only the broker mounts the volume in a container, at a create that it plans. Its name does not
  start with the prefix of the sandbox (`sand-<sandbox ID>-`). So the agent cannot name it: a volume
  `sand-socket-...` of the agent is `sand-<sandbox ID>-sand-socket-...` in the engine. The sandbox container does not
  have it. The mount is read-only. A client can connect to a socket on a read-only mount, but cannot replace the file.
  The engine socket is only in the broker container, as before.
- **The same rules for nested containers.** A container that Ryuk or `docker:cli` makes through the scoped socket
  goes through the same `planContainer`. It gets the labels, the limits, the sandbox network, the egress and the
  proxy variables. It can get the scoped socket too.
- **What the socket shows.** `docker ps` shows only the containers of the agent. The sandbox, the broker and the
  proxy have no label `sand.broker`, so the broker answers 404 for them, as for a container that does not exist. A
  `docker stop` of them fails.
- **Ryuk.** `TESTCONTAINERS_RYUK_DISABLED` is gone, from the Docker backend and from `~/.sand/docker.env` on Azure.
  Testcontainers for .NET makes Ryuk privileged by default, and the broker refuses a privileged container. So the
  sandbox gets `TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED=false`. Ryuk does not need the privilege: it only uses the
  socket. Ryuk publishes port 8080 with no host port. The broker gives it a port of the range of the sandbox, and
  Testcontainers connects to `localhost:<port>` through the forwarder (slice 3). When the test program stops (also with `kill -9`), Ryuk removes its containers about 10 seconds later. Then it
  stops, and the engine removes it.
- **Stop, start and delete.** The volume belongs to the placement, as the broker does. A stop keeps it. A delete of
  the placement removes it after the containers of the agent and the broker. A start of the broker makes the socket
  file again (a new file). A container of the agent that runs at that time keeps the old file until its next start.
  The start of the sandbox starts the containers of the agent after the broker, so they get the new file. After a
  restart of the engine (`--restart unless-stopped`), a running container can have the old file. Ryuk lives only for
  one test run, so this does not matter for it.
- **On Azure (slice 4).** The broker runs on the Docker host sandbox as a process, not in a container. The
  dial program (`sand-docker-dial`, src/docker-host/dial.ts) starts it. Before that, it makes the engine volume
  `sand-socket-<sandbox ID>` with the label `sand.socket.sandbox` (`POST /volumes/create`; the engine gives the
  volume again if it is there). The broker listens on `docker.sock` in the folder of that volume on the Docker host
  (`/var/lib/docker/volumes/<name>/_data`). `SAND_BROKER_SOCKET_PATHS` is the engine socket of the Docker host. The
  volume has no generation: each sandbox has its own Docker host, and the delete of the sandbox removes the Docker
  host with the volume. If the volume cannot be made, the broker starts with no socket, and a bind of the engine
  socket is refused (as before slice 3c). Tested on the POC: .NET Testcontainers with Ryuk (slice 5 test, exec
  tunnel; and on 2026-12-09 through the relay, with a `kill -9` and a `docker:cli` container; see "The audit of
  2026-12-09").

The tests:
- `test/docker-broker.test.ts`:
  - the rewrite, also for another target and for a `Mounts` entry;
  - other paths stay as before;
  - the engine socket under another name is refused;
  - with no socket volume, the bind is refused;
  - the settings;
  - the broker on a Unix socket: a request works, `/sand/ports` gives 404, and the policy refuses swarm.
- `test/docker-backend-broker.test.ts`: the volume, the mount and the variables of the broker, and the delete by label.
- `test/docker-azure.test.ts`: the settings of the broker of the Docker host with and with no socket volume, the mount
  of Ryuk, and `~/.sand/docker.env` with no `TESTCONTAINERS_RYUK_DISABLED`.
- `test/docker-sandbox.test.ts`:
  - .NET Testcontainers with Ryuk on. The engine shows the scoped mount of Ryuk.
  - A `kill -9` of the test program: Ryuk removes Postgres in about 30 seconds.
  - A `docker:cli` container with `-v /var/run/docker.sock:/var/run/docker.sock`:
    - `docker ps -a` shows only itself;
    - it cannot see the broker, and cannot stop the broker, the proxy or the sandbox;
    - a host path is refused;
    - in the engine, its only mount is the read-only socket volume.

Gaps:
- The socket file is not the same after a restart of the broker (see above).
- The scoped socket gives the agent nothing more than `DOCKER_HOST` gives: it has the same scope.
- An image prune of Ryuk (`/images/prune` with a label filter) goes to the engine as before. Images are not
  scoped (slice 2).

## The tunnel through a relay in the VNet (design)

Status: the owner approved the direction (2026-12-08): one relay for the deployment, stopped when nobody uses it,
with a cold start the agent waits for. The relay is n0's `iroh-relay` 1.6.0. Relay slices 1 to 3 are built and
deployed on the POC with `--docker-relay` (see "Slices" below); slices 4 and 5 are not built.

The problem. On Azure (section 4, slice 4) each Docker connection of the agent is a WebSocket to the control plane
and an exec stream in the Docker host. Thus each `docker` command, each published-port connection and each passive
poll of the ports is a request to the control plane (one replica, 0.5 CPU) and to the Azure exec API. A `docker ps`
takes about 840 ms; `docker cp` of 100 MB takes 4.7 s in and 12.1 s out. The bytes of a test run pass through the
control plane.

The idea. A small relay in a virtual network (VNet) of the deployment. Both sandboxes dial out to it over HTTP on port
80 (a WebSocket upgrade); the relay pairs them and copies bytes. The control plane only starts and stops the relay,
says who may connect, and puts the credential in the egress rules of the two sandboxes. The relay is a generic
connector of sandboxes: the Docker tunnel is its first user (see "Grants and capabilities (future)").

### Findings (POC, 2026-12-07 and 2026-12-08)

1. **A sandbox accepts no inbound connection.** Not from another sandbox, not from the VNet, not over UDP. A sandbox
   has only `169.254.0.2/24` behind a NAT.
2. **A port of a sandbox is HTTP only**, with Entra protection for a browser sign-in or anonymous. A program cannot use
   an Entra-protected port with a bearer token, and an anonymous port breaks requirement ID-7. Rejected for the tunnel.
3. **iroh over the public n0 relays is rejected; iroh with our own `iroh-relay` in the VNet works.** Between two
   sandboxes iroh stays on a relay (a symmetric NAT on one side, a port-restricted filter on the other; no UDP at all in
   mode `deny`). The public n0 relays limit each endpoint to about 0.1 MiB/s (`docker cp` of 5 MB: 47 s), and a sandbox
   in mode `deny` cannot reach them. `iroh-relay` 1.6.0 in the VNet, on plain HTTP port 80, works in mode `deny` with
   the same kind of rule as our own relay, at about the same speed (second POC, below).
4. **A VNet connection of the sandbox group gives outbound access to the VNet only.** `aca sandboxgroup network create
   --group <g> --name <conn> --vnet-subnet-id <subnet delegated to Microsoft.App/environments>`; a sandbox chooses it
   at create (`customerVnetConnectionName`) and cannot change it later. The sandbox still sees `169.254.0.2`; its
   address in the subnet is a NAT that changes on stop and resume. Sandbox to a VM in the VNet: TCP, UDP and ICMP
   work, RTT 0.39 ms, about 1.25 Gbit/s. Internet egress does not change.
5. **Egress in mode `deny` allows only HTTP on port 80 to one host.** With `defaultAction: Deny` raw TCP and UDP are
   blocked and no rule can allow them. HTTP on port 80, with a WebSocket upgrade, works with a rule for one IP address
   or one host name (an address range is refused). In mode `open` raw TCP works, but ports 80 and 443 go through the
   egress proxy. Thus the tunnel uses HTTP on port 80 in every mode (one code path).
6. **The egress proxy adds a header on the WebSocket upgrade** (a `Transform` rule, as for `/docker/*` today). The
   sandbox never holds the credential of the relay. A request to another path of the relay gets no header (403).
7. **An NSG on the sandbox subnet applies to sandbox traffic.** With "allow TCP 80 to the relay subnet, deny the rest of
   the VNet" a sandbox in mode `open` reaches the relay and nothing else in the VNet (port 81 of the relay: a timeout);
   the internet is not affected.
8. **What can change at runtime.** The egress policy of a running sandbox: yes (`POST /sandboxes/<id>/egresspolicy`;
   the rule applied in about 1 to 3 s, as Sand already does). A port of a running sandbox: yes (`POST
   /sandboxes/<id>/ports/add` and `ports/remove`), with `auth.entraId` limited to `tenantIds` and `objectIds` (or
   `emails`). Note: `aca sandbox port add` with no option makes an **anonymous** port; Sand must always send the Entra
   block. The VNet connection: no, it is fixed at create.
9. **A VM as the Docker host is rejected.** It would start in minutes, not seconds, and it loses what the sandbox
   gives: the egress policy and its proxy, the disk images and the life cycle of Sand.
10. **Fixed rules through a /29 work.** ACI accepts a /29 subnet (`10.61.1.0/29`). Azure keeps 5 addresses, so 3 are
    usable: `.4`, `.5` and `.6`. A sandbox in mode `deny` accepts several `Transform` rules, one for each address (and
    two rules for one address with different paths). The proxy adds the header for whichever address the relay has. 3
    stops and starts of the relay gave `.4` → `.5` → `.6` → `.5`, and `docker ps` worked each time with **no change of
    the egress rules** (below).
11. **The address after a delete and a create.** A delete, then a create of the same group: `.5` → `.4` and `.4` → `.6`
    (68 and 38 s); with a second group on `.5`, `.6` → `.6`. With the subnet full (the relay, `iroh-relay` and a third
    group on all 3 addresses), a stop and a start of the relay got its own address back (`.6`, 29 s): a stopped group
    does not hold its address, and a start does not need a spare one. A fourth group in the full subnet did not fail:
    it waited in `Creating` ("Waiting to run", address `0.0.0.0`) and took `.4` 41 s after the filler group stopped.
    Thus a stopped relay can lose its address to another group that waits, and its start would then wait too: the
    subnet holds only the relay (one group, at most two during a replacement).

### The relay: which Azure service

A relay copies bytes: little CPU, little memory. Prices for Central US, pay-as-you-go, from the Azure Retail Prices
API (`https://prices.azure.com/api/retail/prices`, 2026-12-08; the pricing pages show no figures today):

| Option | 730 h (24/7) | 60 h (2 h a day) | 174 h (8 h each weekday) | Stopped |
| --- | --- | --- | --- | --- |
| **Container Instances (ACI), billed as 1 vCPU / 1 GB** | 39.37 | 3.24 | 9.38 | 0 |
| Container Apps (ACA) consumption, 0.25 vCPU / 0.5 GiB, scale to zero, in a VNet environment | 19.71 + 21.90 | 1.62 + 21.90 | 4.70 + 21.90 | 21.90 |
| VM B1ls, deallocated when idle, S4 disk (reference) | 6.09 | 1.91 | 2.63 | 1.54 |

USD a month. Sources and notes:

- ACI: $0.0486 per vCPU-hour and $0.00533 per GB-hour (Linux, Standard). A container group is billed for at least
  1 vCPU and 1 GB ("rounded up to the nearest whole number",
  https://azure.microsoft.com/en-us/pricing/details/container-instances/,
  https://learn.microsoft.com/en-us/azure/container-instances/container-instances-container-groups), thus
  $0.0539/h. A stopped group is deallocated and not billed
  (https://learn.microsoft.com/en-us/azure/container-instances/container-instances-stop-start). The docs ask for a NAT
  gateway for outbound access in a VNet (about $36.50 a month,
  https://learn.microsoft.com/en-us/azure/container-instances/container-instances-virtual-network-concepts); the relay
  needs no outbound access, and both POCs pulled the image from a registry with no NAT gateway. The image comes from
  the registry of the deployment (no new cost).
- ACA: active $0.000024 per vCPU-second and $0.000003 per GiB-second; no cost at zero replicas; the monthly free grant
  (180,000 vCPU-s, 360,000 GiB-s) is shared with the control plane and not counted here
  (https://learn.microsoft.com/en-us/azure/container-apps/billing). An environment in our own VNet bills a Standard
  load balancer and a public IP, about $21.90 a month even when every app is at zero
  (https://learn.microsoft.com/en-us/azure/container-apps/custom-virtual-networks). `sand-env` has no VNet, and an
  environment cannot get one after it is made (https://learn.microsoft.com/en-us/azure/container-apps/networking).
  Thus the relay cannot run in the control plane or in `sand-env`. A cold start of a scaled-to-zero app is 12 to 30 s
  by reports (https://github.com/microsoft/azure-container-apps/issues/997); whether a WebSocket upgrade wakes it was
  not tested, because the fixed cost already loses.
- VM: B1ls $0.00624/h, S4 disk (32 GiB, the smallest for a marketplace image) $1.54 a month, deallocated: disk only.
  A new VNet has no default outbound access, so a VM needs its own way to get its software, and an OS to patch.
- Traffic inside one VNet is free (https://azure.microsoft.com/en-us/pricing/details/virtual-network/).

**The choice: ACI, stopped when idle.** It costs nothing while Docker is not used, about 5 cents an hour while it is,
and needs no fixed network resource. A B1ls is cheaper above about 50 hours a month, but it always bills its disk, it
needs an OS to patch and a way to get its software with no outbound access (its start time was not measured). If use
grows to most of the day, the same relay can move to a B1ls or to a Dedicated host with no change of the protocol.

### The relay program

**Now (0.32.0): `sand-relay`** (`tools/sand-relay`): the server of the `iroh-relay` crate 1.6.0 (pinned in `Cargo.lock`) with
one change: its access check. It admits a relay grant token of a live grant (see "Authentication") and, during the upgrade
from 0.31.0, the master secret itself (`SAND_RELAY_LEGACY_TOKEN`, on unless `0`). The settings are those of the
configuration below (plain HTTP on `SAND_RELAY_BIND`, default `0.0.0.0:80`; no QUIC; metrics on `SAND_RELAY_METRICS`,
default `0.0.0.0:9090`), and `IROH_RELAY_ACCESS_TOKEN` is the master secret. The image build compiles it (`images/relay/Dockerfile`,
a `rust:1-alpine` stage; GitHub Actions, no registry task). The text below is the design of the release binary that 0.31.0 ran.

**First: n0's `iroh-relay`, a pinned release.** The second POC ran `iroh-relay` 1.6.0 (the release binary
`iroh-relay-v1.6.0-x86_64-unknown-linux-musl.tar.gz`, sha256
`273c04f3d7c1d6367276b6b08c84fc573c519233d3bfd6ae826d4b03e8d61167`, 10.6 MB static, in an `alpine` image) with this
configuration:

```toml
http_bind_addr = "0.0.0.0:80"       # plain HTTP: no `tls` section, no `--dev` needed
enable_relay = true
enable_quic_addr_discovery = false  # QUIC needs TLS and UDP; neither reaches the relay from a sandbox
enable_metrics = true
metrics_bind_addr = "0.0.0.0:9090"  # not reachable from sandboxes (the NSG allows port 80 only)
[access]
shared_token = ["placeholder"]      # replaced by IROH_RELAY_ACCESS_TOKEN (a secure environment variable)
```

- **It works in mode `deny`.** The relay checks `Authorization: Bearer <token>`; the egress proxy adds the header in a
  `Transform` rule for `http://<relay>/relay*` (the WebSocket) and `http://<relay>/ping*` (the latency probe of
  iroh; without it the endpoint has no home relay and waits about 3 s). The sandbox never holds the token. A wrong
  token: "The relay denied our authentication (not authorized)".
- **No relay code of our own.** The pairing, the flow control, the keep-alive and the end-to-end encryption (QUIC over
  the relay) are n0's. Sand pins the version and the sha256 and uploads one image for each version to the registry of
  the deployment, as for the vetted harness tools.
- **A node key for each sandbox, scoped to its own grants.** Each sandbox makes an iroh secret key at its first start
  (it stays in the sandbox; the control plane gets the public endpoint ID). The listener (the Docker host side)
  accepts only the endpoint IDs that the control plane names for its grants; the relay token only admits a sandbox to
  the relay. A sandbox cannot speak for another: the QUIC handshake proves the key.
- **It covers the later raw-TCP-from-a-laptop case**: a laptop with the same tool connects to a grant as an endpoint,
  through a relay URL that the laptop can reach (an Entra-protected route, not designed here).
- **Access checks.** `access` can be `everyone`, `allowlist` or `denylist` (endpoint IDs, fixed in the file),
  `shared_token`, or `http`: the relay POSTs to a URL with the header `X-Iroh-Endpoint-Id` (and an optional bearer token)
  for each endpoint that connects, and admits it on `200` with the body `true`. Thus the relay could ask the control
  plane whether an endpoint has a live grant, but: the check is per connection to the relay, not per pair; it needs a
  way from the VNet to the control plane (outbound access: a NAT gateway, about $36.50 a month, or a private endpoint);
  and a revoked grant needs the connection closed. The design uses `shared_token` plus the allowlist in the listener;
  `http` is a later option.

The sandbox side. A small static binary in the image (the POC used `dumbpipe` 0.40.3 with a 16-line patch: a custom
relay URL, no address lookup, and an option to drop the IP transports; 7.8 MB, musl). Sand would ship its own small
tool on the iroh crate (`sand-iroh`, a pinned build like the vetted tools): `listen` (forward to `127.0.0.1:<port>`
for the allowed endpoint IDs) and `connect` (listen on `127.0.0.1:<port>`, dial an endpoint ID through the relay URL).
It uses **relay only** (no IP transports, no address lookup, no n0 service): in a sandbox no direct path can work, and
the attempt costs about 3 s at each start (measured: first `docker ps` 3.2 to 3.6 s after the start of the tool, 0.3 s
in relay-only mode).

**The alternative: our own relay in Rust**, if `iroh-relay` does not fit later (a release that drops plain HTTP, or a
need it cannot meet). A WebSocket pairer by grant ID with flow control (the POC relay in Bun has none), one static
binary, about 300 lines, and the tunnel client in `sand-docker-dial`. It was a little faster for `docker cp` in (0.3 s
against 1.0 s for 100 MB; the measures below).

### The design

1. **One relay for the deployment.** One ACI container group (`<prefix>-relay`) in the subnet `relay` (a /29) of the
   VNet of the deployment, with a private IP only, port 80, 1 vCPU / 1 GB, the image `iroh-relay:<version>` from the
   registry of the deployment, `IROH_RELAY_ACCESS_TOKEN` from Key Vault. It serves every grant of the deployment: the
   relay pairs endpoints by their keys, and each grant is a pair of endpoints. It has no state on disk, no outbound
   access, and it never calls the control plane.
2. **Find or start.** The tunnel client asks the control plane: `POST /docker/v1/connect` (the egress proxy adds the
   sandbox token, as on `/docker/*` today). The control plane:
   - finds or starts the Docker host (as on the first `/docker/v1/<port>` today);
   - finds or starts the relay, at the same time (the ARM action `start` on the container group, with its managed
     identity; it polls the state itself, see "The start and the stop");
   - makes the grant of the Docker host for this sandbox (one a sandbox; it lives as long as the Docker host) and
     records the endpoint IDs of both sides;
   - sets the relay rules in the egress policy of the agent sandbox and of the Docker host (below), if they are not
     already there;
   - when the relay runs, starts the listener in the Docker host with one exec (`sand-iroh listen --relay <url>
     --allow <agent endpoint ID> --to 127.0.0.1:2375`, and the published ports) and answers `{ mode: "relay", url,
     endpoint }`. While the relay starts, the request waits (see the cold start).
3. **Connect.** The tunnel client runs `sand-iroh connect` with the relay URL and the endpoint ID of the Docker host; each
   TCP connection on `127.0.0.1:2375` or on a forwarded port is a QUIC stream through the relay. The listener runs the
   existing target check (the broker port, or a port that the broker recorded for a container of the sandbox).
4. **Ports.** The tunnel client keeps the passive long poll of `GET /sand/ports`, now as a stream through the relay to
   the broker. It costs the control plane nothing.
5. **Use and keep-alive.** The control plane does not see the relay traffic, and Azure does not count it as activity
   of the Docker host. The tunnel client sends `POST /docker/v1/use` each 4 minutes while it has an open connection
   other than the poll, or while the poll shows a running container; the control plane then sets `lastUse` and runs
   the keep-alive, as today. The 30-minute idle stop of the Docker host does not change.
6. **The end of a grant.** A grant ends when its Docker host stops or is deleted, when its agent sandbox stops, or at
   a roll. The control plane removes the relay rules of both sandboxes, stops the listener, and, **when it was the last
   grant of the deployment, stops the relay at once** (no idle wait).
7. **Rollback.** `SAND_DOCKER_TUNNEL=exec` sends each client to the exec tunnel, as today. A sandbox with no VNet
   connection (made before the deploy change) also uses the exec tunnel.

### The start and the stop

The control plane keeps the state of the relay in one place (the writer only): `stopped`, `starting`, `running`,
`stopping`. The rules:

- **Start on use.** A use while `stopped` starts the relay; a use while `starting` waits for the same start.
- **Stop when the last grant ends**, never while `starting`: if the last grant ends during a start, the stop waits for
  the start to finish (a stop sent during a start broke the group in the first POC, below).
- **A use during a stop waits for the stop**, then starts the relay again.
- **A start that is not done in 10 minutes** is an error in the activity of the sandbox; the answer is `exec` until the
  next Docker use after 5 minutes.
- The control plane reads the address after each start (`ipAddress.ip` of the container group) and gives it to both
  sides (in the answer of `/docker/v1/connect` and in the exec of the listener). The egress rules do not change: they
  name all 3 usable addresses of the /29.

- **The relay also stops itself** (built after the audit of 2026-12-09; "The idle stop of the relay" below): its
  supervisor ends the container after 10 minutes with no client connection. The control plane can be scaled to zero
  (min replicas 0): its sweep is not the only stop.

**The cold start is accepted: about 40 s, and the agent waits.** The first Docker use after the relay stopped holds the
`docker` command until the relay runs (the tunnel client holds the TCP connection on `127.0.0.1:2375`); the command
then goes on. There is no "always on" setting. A warm start (start the relay when an agent sandbox with the `docker`
capability starts, before the first Docker use) is a later option.

Measured, polling the state each 2 s: the relay was running with an address after 28 to 33 s (5 runs), and the
first `docker ps` through it came 33 to 42 s after the start call. More findings:

- **The address changes at each start** (7 of 7 in the first POC; in the /29, 3 of 3 stops and starts).
- **A stop during a start breaks the group.** A stop sent while a start was running cancelled it, and the next start
  stayed in `Pending` and then `Creating` with the address `0.0.0.0` for more than 14 minutes (then deleted).
- **A slow tail.** One create (a delete, then a create with the same spec) took 367 s; the other creates took 33 to
  68 s. The blocking `az container start` returns only at its 30 s poll (32 or 62 s), thus the control plane polls
  itself.

### Authentication

- **The relay secret.** A master secret of the deployment (Key Vault, `relay-token`), given to the relay as
  `IROH_RELAY_ACCESS_TOKEN` (a secure environment variable) and to the control plane as `SAND_DOCKER_RELAY_TOKEN`. It is
  in no egress rule since 0.32.0.
- **The relay grant token.** For each grant the control plane derives a token from the secret:
  `sr1.<grant ID>.<end in Unix seconds>.<MAC>`, where the MAC is the base64url HMAC-SHA256 with the secret of
  `sand-relay-grant-v1\n<grant ID>\n<end>` (`src/control/relay-token.ts`; `tools/sand-relay/src/token.rs` checks it; both
  test the same vector). The end is the end of the egress ticket of the agent sandbox (8 hours), so the token is renewed with the
  ticket (about every 6 hours; docs/agent-identity.md, "What the egress policy holds") on both sides of the grant: the agent
  sandbox and its Docker host. The relay keeps no state: it checks the MAC and the end at each connection; a token admits a
  sandbox to the relay, nothing more. A reader of a policy sees only this token, of use for its grant and until its end.
- **The old form.** The relay also admits the secret itself, which the rules of 0.31.0 hold, while
  `SAND_RELAY_LEGACY_TOKEN` is not `0`. Turn it off, and remove the code, in the release after 0.32.0: once 0.32.0 has run 8 hours,
  each running sandbox has new rules and a stopped one gets them at its start. A secret that could be known: set a new
  `relay-token` and deploy again.
- **The sandboxes never hold them.** The control plane puts the grant token in `Transform` rules of the egress policy (see "The fixed
  egress rules").
- **The grant is the pair of endpoint IDs.** Each sandbox has its own iroh key (made in the sandbox, never sent). The
  control plane records the endpoint ID of each sandbox, and the listener admits only the endpoint IDs of its grants.
  The source IP is not used: the NAT address of a sandbox changes.
- **Revocation.** The end of a grant removes the rules and restarts the listener without the endpoint ID; a grant token
  ends by itself; the relay secret can be rotated with a restart of the relay (a new secure variable) and a deploy of the control plane.
- **What a sandbox can still do.** A process in the agent sandbox can use the grant of its own Docker host, as it can
  use `127.0.0.1:2375` today. A container on the Docker host can reach the relay (the rules of the Docker host), but it
  has no key of a granted endpoint. In mode `open`, the NSG limits a sandbox to the relay port in the VNet.

### The fixed egress rules

The relay subnet is a /29: 3 usable addresses (`.4`, `.5`, `.6`). Each sandbox with a grant gets, for each of the 3
addresses, a `Transform` rule for `http://<address>/relay*` and one for `http://<address>/ping*`, each adding
`Authorization: Bearer <relay grant token>` (6 rules). The rules join the rule table of `requestRules` in
src/control/service.ts (with `/gateway/*`, `/git/*`, `/bridge/*`, `/docker/*`) while the sandbox has a grant.
`toAzureRule` already accepts `http` on port 80. The addresses come from the subnet setting, so a start of the relay
changes no rule: this replaces the rule update at each start and the private DNS zone of the first draft. The Docker
host gets its first rules: only the relay rules (it has no token). In mode `deny` the rules also allow the requests; in
mode `open` they only add the header.

### The VNet connection of new sandboxes

Each new Azure sandbox (agent and Docker host) gets the VNet connection at create, when the deployment has one
(`SAND_AZURE_VNET_CONNECTION`). It is inert: outbound only, the NSG allows only the relay, and the egress policy
allows nothing new until a rule says so. An existing sandbox keeps no connection (it cannot be added) and uses the exec
tunnel; a roll or a new Docker host moves it to the relay.

### The Docker backend

The local Docker backend does not change: the broker is on the network of the placement; there is no tunnel.

### Deploy changes

infra/control.bicep (and the deploy script):

- a VNet (parameter, default `10.61.0.0/16`) with two subnets: `sandboxes` (delegated to
  `Microsoft.App/environments`, a /24) and `relay` (delegated to `Microsoft.ContainerInstance/containerGroups`, a
  /29: only the relay is in it);
- an NSG on `sandboxes`: allow TCP 80 to the `relay` subnet, deny the rest of `VirtualNetwork` outbound;
- the relay container group (private IP, port 80, restart policy `OnFailure` since the idle stop, first `Always`; the
  image `iroh-relay:<version>-<digest>` from the
  registry pulled with the identity of the deployment, `IROH_RELAY_ACCESS_TOKEN` from Key Vault);
- a role for the control plane on the container group only: read, start, stop
  (`Microsoft.ContainerInstance/containerGroups/read`, `/start/action`, `/stop/action`);
- the VNet connection of the sandbox group (`Microsoft.App/sandboxGroups/vnetConnections`, or `aca sandboxgroup network
  create` in the deploy script);
- settings: `SAND_DOCKER_TUNNEL=exec|relay`, `SAND_RELAY_ID` (the resource ID of the container group),
  `SAND_RELAY_ADDRESSES` (the 3 usable addresses of the subnet), `SAND_AZURE_VNET_CONNECTION`.

All new resources are off when the parameter `relay` is false (the default at first).

### Rollback

`SAND_DOCKER_TUNNEL=exec` (the default until slice 4) sends each client to the exec tunnel; it needs no new image. The
exec tunnel stays as the fallback while the setting exists, and at least one release after `relay` is the default.

### Measures (POC, 2026-12-08)

Two test sandbox groups with a VNet connection (`10.61.0.0/24`), two sandboxes each (`ubuntu` disk, 2 vCPU): a Docker
host (dockerd 29.1.3, mode `open`) and an agent in mode `deny` (`defaultAction: Deny`, `trafficInspection: Full`,
only the relay rules). The agent reached nothing else (`https://example.com`: 403; a relay path with no rule: 403).
The relays ran in ACI, 1 vCPU / 1 GB, images from a test registry. First POC: the relay subnet a /24, one rule. Second
POC: a /29 with the fixed rules (3 addresses, 9 rules on the agent: our relay and `iroh-relay` side by side).
Milliseconds, p50 / p95.

| Measure | Exec tunnel (today) | Our relay, first POC | Our relay, second POC (2 runs) | `iroh-relay` 1.6.0 (2 runs) | `iroh-relay`, relay only (2 runs) |
| --- | --- | --- | --- | --- | --- |
| `docker ps` (20 runs) | 840 / 1100 | 29 / 41 | 31 / 54; 26 / 47 | 25 / 31; 23 / 35 | 28 / 39; 21 / 24 |
| `docker version` (20 runs) | 870 / 1134 | 32 / 45 | 35 / 59; 32 / 54 | 28 / 35; 30 / 35 | 36 / 61; 27 / 31 |
| `docker run --rm alpine true` (5 runs), p50 | 3411 | 284 | 325; 380 | 344; 342 | 358; 347 |
| `docker cp` 100 MB in (3 runs) | 4716 | 313 to 443 | 436 to 757; 253 to 358 | 955 to 1115; 929 to 998 | 1631 to 2322; 1286 to 1601 |
| `docker cp` 100 MB out (3 runs) | 12108 | 2290 to 2364 | 2434 to 2604; 2355 to 2517 | 2728 to 2998; 2475 to 2545 | 3341 to 3417; 2632 to 2746 |
| First `docker ps` after the tunnel tool starts | | | not measured | 3153; 3636 | 285; 337 |
| Relay CPU while measuring (per minute, average) | | | 53 millicores | 63 to 82 millicores (max 99) | |
| Control plane requests | one per connection | none | none | none | none |

Notes: "our relay" is the POC program in Bun (no flow control). `iroh-relay` was used through `dumbpipe` 0.40.3 with a
patch for a custom relay; "relay only" drops the IP transports. The `docker run` p95 had single outliers of 1.5 to
3.3 s on every relay (the Docker host, not the tunnel). `docker cp` in through `iroh-relay` is about 3 times slower
than our relay (about 100 MB/s against 300 MB/s); the relay counted 868 dropped packets out of 650,000 (QUIC retransmits
them). Every other measure is about the same. iroh tries direct paths when it has IP transports: the ticket of the
Docker host named `172.17.0.1` (its Docker bridge); no direct path came up in mode `deny`, and the attempt delays the
first connection by about 3 s.

The relay in the /29 (our relay; the egress rules never changed):

| Event | Address | Running after | First `docker ps` |
| --- | --- | --- | --- |
| stop and start 1 | `.4` → `.5` | 31.5 s | 34.9 s |
| stop and start 2 | `.5` → `.6` | 31.4 s | 34.7 s |
| stop and start 3 | `.6` → `.5` | 30.0 s | 33.2 s |
| delete and create 1 | `.5` → `.4` | 68 s | |
| delete and create 2 | `.4` → `.6` | 38 s | |
| delete and create, `iroh-relay` on `.5` | `.6` → `.6` | | |
| stop and start, subnet full (`.4` a filler, `.5` `iroh-relay`) | `.6` → `.6` | 29 s | |
| a fourth group in the full subnet | `0.0.0.0`, waiting | no failure; it took `.4` 41 s after the filler stopped | |

Cold start of the relay in the first POC (ARM `start`, the state polled each 2 s; with a rule change and a restart of
both sides):

| Run | Relay running with an address | First `docker ps` through the relay | Address |
| --- | --- | --- | --- |
| 1 | 27.9 s | 36.8 s | changed |
| 2 | 32.8 s | 42.1 s | changed |
| 3 | 31.4 s | 40.4 s | changed |

With the blocking `az container start` (3 runs) the first `docker ps` came after 71.3, 40.8 and 71.8 s (its poll is
30 s). A create of the container group instead of a start: 33, 35, 45 and once 367 s. While stopped, the group has no
compute and is not billed (Azure docs, above); its state was `Stopped` with no address.

### Grants and capabilities (future)

The relay is a generic connector; the Docker tunnel is its first user. The first slices keep the words general so
that later users need no change of the relay:

- **A grant** is owned by the control plane: a source (a sandbox ID and a port, or a Docker host and a container
  port), an audience (a sandbox ID), an expiry, a revocation and an audit row. On the relay a grant is a pair of
  endpoint IDs; identities are sandbox IDs (and their endpoint IDs), never IP addresses. The Docker tunnel is a grant
  with the Docker host as source and its agent sandbox as audience.
- **Later users.** An agent offers a port (a dev server in the agent sandbox, or a container port on the Docker host)
  to another sandbox: for example, in Orchestra a worker agent runs the build of a pull request and a reviewer agent
  connects to it. Perhaps later a sandbox for each container.
- **Capabilities** come from the profile and are off by default: `docker`, `expose` (may offer a port), `connect` (may
  use a grant). A tool call can ask for a grant; the policy says "allow" or "ask" (an elicitation or a form for the
  person). This design adds only the hooks (the grant record, the check of the capability, the audit row), not the
  approval UX.
- **The rules only while needed.** Every new sandbox has the VNet connection, but the control plane adds the relay
  rules only while the sandbox has a grant that needs them, and removes them after.
- **People do not use the relay from a browser.** A person who opens a dev server or a container web port in a
  browser gets an Azure sandbox port with Entra protection limited to the object ID of that person
  (`auth.entraId.objectIds`, added at runtime for a grant with a person as audience). No anonymous port: ID-7 holds.
- **Raw TCP for a laptop** (for example Postgres) is a later item. With `iroh-relay` it is an iroh endpoint on the
  laptop (the `sand` CLI with the same tool) and a grant with the person as audience; the way from the laptop to the
  relay (an Entra-protected route) is not designed here.

### Open items

1. The NAT gateway that the ACI docs ask for in a VNet: not needed for the relay (no outbound access); confirm that a
   start still pulls the image with no NAT gateway after the retirement of default outbound access.
2. Mode `allow-list` (not on Azure yet): the relay rules join it as the token rules do (slice 2, tested with the fake
   backend).
3. ACA scale to zero with a WebSocket wake: not tested, because the environment costs about $21.90 a month at zero.
4. A warm start before the first Docker use (when an agent sandbox with the `docker` capability starts) to hide the
   40 s. Later.
5. The tail of the ACI start (one create of 367 s, one stuck start after a cancelled one): watch it in the POC; if it
   repeats, the control plane can delete and create the group (it then needs write access to it). The /29 has room for
   a second group during a replacement.
6. `iroh-relay` releases: pin each version, read its changes (plain HTTP and `shared_token` must stay), and test
   `docker cp` in, the one measure where it is slower. The `http` access check is a later option (it needs a way from
   the VNet to the control plane).
7. A relay map with all 3 addresses in the tool (iroh picks the one that answers), so the sides need no new address
   after a start: not tested; the design passes the address.

### Slices

Each slice can merge alone; until slice 4 `exec` stays the default.

1. **The tunnel tool and the protocol, behind the setting** (M, a small Rust tool and about 300 lines of TypeScript
   with tests). `sand-iroh` (`listen` with an allowlist of endpoint IDs, `connect`; relay only, a custom relay URL, no
   n0 service; pinned build, sha256 in the image recipe), the key of each sandbox and its endpoint ID; the tunnel client
   and `sand-docker-dial` use it; the control plane gets `POST /docker/v1/connect` (answers `exec` unless
   `SAND_DOCKER_TUNNEL=relay`) and `POST /docker/v1/use`. Tests with a local `iroh-relay` (the same pinned version).
   **Built** (recipe 19); see "Slice 1 of the relay: built" below.
2. **The grant and the rules** (M, about 300 lines). The grant record and audit row (the endpoint IDs of both sides),
   the fixed relay rules in `requestRules`, the first rules of the Docker host, the removal at the end of a grant.
   Tests with the fake backend. **Built**; see "Slice 2 of the relay: built" below.
3. **Deploy and the relay life cycle** (M, Bicep and about 250 lines). The VNet, the subnets (the relay a /29), the
   NSG, the relay container group with the pinned `iroh-relay` image, the role, the VNet connection;
   `customerVnetConnectionName` at create; the relay state (start on use, the wait of the client, stop at the last
   grant, never stop while starting, a use during a stop waits), the address after a start. POC check in modes `open`
   and `deny`. **Built**, deployed on the POC (0.21.1; the POC check and its fixes: 0.22.0); see "Slice 3 of the
   relay: built" and "The POC check of the relay" below.
4. **`relay` as the default** (S). After a POC week; `exec` stays a setting. Not built.
5. **Remove the exec tunnel** (S). One release after slice 4: `/docker/v1/<port>`, the WebSocket code, the passive
   poll by exec. Not built.

### Slice 1 of the relay: built

Behind `SAND_DOCKER_TUNNEL=relay` (default `exec`). No Azure resource exists yet, so no deployment uses it before
slice 3.

- **`sand-iroh`** (`tools/sand-iroh`, Rust, the crate `iroh = "=1.6.0"`: the same release as `iroh-relay` 1.6.0).
  - Relay only: `presets::Minimal`, `RelayMode::custom([url])`, `clear_ip_transports()`, no discovery, no n0 service.
    The remote address is the endpoint ID plus the relay URL.
  - The ALPN is `sand/tcp/1`. Each TCP connection is one QUIC stream that starts with `sand-iroh/1\n`.
  - The key: `$HOME/.sand/iroh/key` (or `--key`, or `SAND_IROH_KEY`), 32 bytes, made on first use. The file has mode
    0600 and its folder 0700; a key file with an open mode is refused. The key is never printed: `sand-iroh id` prints
    only the endpoint ID (64 hexadecimal characters).
  - `listen --relay <url> (--allow <id>)... [--allow-file <path>] --to 127.0.0.1:<port>` closes the connection of
    any other endpoint ("not allowed"). It reads the allow file again at each connection.
  - `connect --relay <url> --endpoint <id> --listen 127.0.0.1:<port>` keeps one QUIC connection and opens one stream
    for each TCP connection.
  - Both addresses must be loopback.
  - The image builds it in the stage `FROM rust:1-bookworm AS iroh` with `cargo build --release --locked`, as for
    `sand-link`. The pin is Cargo.toml (`=1.6.0`) plus Cargo.lock (each crate and its checksum). Nothing is downloaded
    when a sandbox runs.
- **The Docker host side.**
  - `sand-docker-dial serve --sandbox <id> --egress open|deny` runs as root on 127.0.0.1:2390.
  - Each connection starts with the frame `s` `{ port, container?, passive? }`. The server answers `r` (connected) or
    `e` (the reason); then raw bytes pass, with a half-close in each direction.
  - The sandbox and the egress come from the arguments of the server, not from the stream. The target check is the
    check of the exec bridge.
  - `passive` (the poll of the ports) does not start `dockerd` or the broker.
  - In front of it: `sand-iroh listen --allow-file ~/.sand/iroh/allow --to 127.0.0.1:2390`.
- **The control plane.**
  - `POST /docker/v1/connect` `{ endpoint }` needs a sandbox token (the `/docker/*` rule adds it). It answers
    `{ mode: "exec", reason }` unless `SAND_DOCKER_TUNNEL=relay`.
  - In relay mode it makes or starts the Docker host and runs `RELAY_LISTEN_START` with one exec. The script:
    - starts the server and the listener if they do not run, and again if the relay URL, the sandbox or the egress
      changed;
    - writes the allow file (the endpoint of the caller);
    - waits until `<relay>/ping` answers 200 through the egress proxy, then until the listener is online at the relay;
    - prints the endpoint ID of the Docker host.
  - The answer is `{ mode: "relay", url, endpoint, grant }`. The URL is `SAND_DOCKER_RELAY_URL` (required with
    `relay`).
  - An image with no `sand-iroh`, or a listener that does not start, gives `exec` (and a log line).
  - `POST /docker/v1/use` `{ grant }` sets the last use of the Docker host and sends one keep-alive request. The
    answer `{ running }` tells the client when to ask `connect` again.
  - The grant is `docker:<sandbox ID>` for now; slice 2 makes it a record. The protocol already carries the grant and
    both endpoint IDs.
- **The client** (`src/docker-host/relay.ts`, in `sand-docker-tunnel`).
  - With no `/usr/local/bin/sand-iroh` it uses exec and asks nothing.
  - It asks `connect` at the first connection that is not the passive poll. Then it runs one `sand-iroh connect` and
    opens each connection as a TCP connection to it, with the frame `s`.
  - An answer `exec` is kept for 5 minutes.
  - A connection that fails before the Docker host answers asks `connect` again, one time; a second failure uses the
    exec tunnel for 30 s. An `e` frame is an answer (for example a port that is not published), as with the exec tunnel.
  - The passive poll uses the relay only when the client has a session.
  - Every 4 minutes it posts `use` if a connection is open, if there was one since the last post, or if the poll shows
    a port or a name.
  - `SAND_DOCKER_RELAY=0` turns the relay off in the client.
- **The relay token.** (Since 0.32.0 a relay grant token, see "Authentication".) It is not in `sand-iroh` or in the sandbox: the egress proxy adds
  `Authorization: Bearer <token>` (slice 2 adds the rules). The tests use a TCP proxy that adds the header, as the
  rule will.
- **Tests.**
  - `test/docker-relay.test.ts` tests the settings, the routes in both modes (the fake cloud answers the start script),
    the server behind the relay, and the fallback of the client.
  - With the binaries it also runs a local relay (since 0.32.0 `sand-relay`, before the release binary of `iroh-relay` 1.6.0)
    behind the header proxy, which adds a grant token as the rule will:
    a round trip, 2 MiB, 8 streams at once, an endpoint that is not allowed, no token, an ended token, a token of another
    grant, end or secret (refused), the secret itself (admitted until `SAND_RELAY_LEGACY_TOKEN=0`), and the whole path
    (control plane, client, `sand-iroh`, relay, `sand-iroh`, `sand-docker-dial serve`).
  - Those tests skip, and give the reason, when the binaries are missing. To get them: `cargo build --release` in
    `tools/sand-iroh` and in `tools/sand-relay` (or `SAND_RELAY_BIN`).
  - `cargo test` in `tools/sand-iroh` tests the arguments, the key file and the allow file.
- **For slices 2 and 3.**
  - The allow file holds the endpoints of the live grants; today there is one, the agent. A grant record replaces
    `docker:<sandbox ID>`, and `use` checks it.
  - The start script must run again when the relay URL changes: it restarts the listener.
  - The client asks `connect` again after a failure. A cold start of the relay can wait there.
  - `sand-iroh` makes no IP path. The relay is the only path, so the NSG needs only port 80.

### Slice 2 of the relay: built

Still behind `SAND_DOCKER_TUNNEL=relay`. In the exec mode the control plane makes no grant record and no relay rule
(a test checks it). Platform ADR 0012: a connection to a sandbox is a grant.

- **The grant record** (`ConnectionGrant` in `src/control/store.ts`; the table `connection_grants` in SQLite, made
  by the usual `CREATE TABLE IF NOT EXISTS` at the start).
  - The fields: `id` (`grt_` and 24 hexadecimal characters), the owner, `kind` (`docker` now; `expose` and `connect`
    later), `source` (`{ sandboxId, dockerHost?, port? }`), `audience` (`{ kind: "sandbox", id }`), the endpoint IDs
    of both sides (`sourceEndpoint`, `audienceEndpoint`), `createdAt`, `expiresAt` (null: it lives as long as its
    source), `revokedAt` and `endReason`.
  - A Docker grant has the agent sandbox as source (with the ref of its Docker host) and as audience. An `expose`
    grant later has `source.port` and another sandbox as audience; a person as audience is a new `audience.kind`.
  - An audit row `grant.create` (actor `sandbox:<id>`) and `grant.end` (with the reason). The rows have the grant ID,
    kind, source and audience; never a token or a key.
  - The store has `putConnectionGrant`, `getConnectionGrant`, `openConnectionGrants(user?, sandbox?)` (the source or
    the audience) and `revokeConnectionGrant(id, at, reason)`.
- **`connect`** (`src/control/relay-grants.ts`) makes or starts the Docker host, keeps a live grant of the same
  endpoint and Docker host (a second `connect` changes nothing), and ends one of another endpoint or Docker host
  (`replaced`). It sets the rules before the listener starts, because the listener goes online at the relay through
  the egress proxy. A listener that fails ends the new grant (exec, as before).
- **`use`** needs a grant ID that is live, of the kind `docker`, of the caller as audience, and of the Docker host that
  the caller has now. Else 404 (also the old form `docker:<id>`).
- **The allow file** of the listener has the audience endpoints of the live grants of that Docker host (one line
  each). A revocation writes it with the endpoints that remain (empty: nobody), through the exec path
  (`RELAY_ALLOW_SET`), and stops `sand-iroh listen`, so the open connections close. The next `connect` starts it again.
  With one grant for each Docker host (today) that is right; with more grants on one host, the stop also closes the
  connections of the others, and their clients ask `connect` again. A later `sand-iroh` can close only the
  connections of an endpoint.
- **The relay rules.** `SAND_DOCKER_RELAY_ADDRESSES` (the private addresses of the relay, comma separated) and
  `SAND_DOCKER_RELAY_TOKEN` (the master secret of the relay; never logged, in no rule, no answer and no audit row) are
  required with `relay`, and the host of `SAND_DOCKER_RELAY_URL` must be one of the addresses (an `http://` URL). For
  each address there are 2 rules: `http://<address>/relay*` and `http://<address>/ping*` with
  `Authorization: Bearer <token>`.
  - The agent sandbox has them in its token rules while it has a live grant. A change of the grants changes the shape
    of the rules, so the existing mechanism gives a new sandbox token and sets the rules (the old token is revoked,
    its children move). The tunnel client reads the token at each request, so this is not seen.
  - The Docker host gets the relay rules as its only rules (it has no sandbox token). They are set while it has a grant,
    again when the grant token is due (with the ticket of the agent sandbox, since 0.32.0), and set to none when its last grant ends.
  - Mode `open`: the policy is `defaultAction: Allow` with partial inspection and the Transform rules (as for the token
    rules today); the proxy reads port 80 of a host with a rule, so the header is added there and other traffic passes
    as before. Mode `deny`: the same rules also allow the requests. Mode `allow-list`: as `deny` plus its hosts (tested
    with the fake backend; not on Azure yet).
- **The end of a grant.** A stop of the agent sandbox (`sandbox stopped`), its delete (`sandbox removed`), a roll or
  retirement (`sandbox retired`), a Docker host that the sweep finds stopped or stops (`docker host stopped`), one
  that it removes (`docker host removed`), a new endpoint (`replaced`), and the expiry (the sweep; `expired`). A side
  that is gone gets no change. A failed rule change is logged; the next token request sets the rules again.
- **Tests.** `test/docker-relay.test.ts` ("the relay grants (slice 2)", "the exec mode makes no grant") and
  `test/store.test.ts` (the grant record in SQLite).
- **For slice 3.** The deploy sets `SAND_DOCKER_TUNNEL=relay`, `SAND_DOCKER_RELAY_URL=http://<first address>`,
  `SAND_DOCKER_RELAY_ADDRESSES` (all the addresses the relay can get in its /29, or the ones it has) and
  `SAND_DOCKER_RELAY_TOKEN` from Key Vault (a secret reference in the container app, as the other secrets), the same
  value as `shared_token` of the relay. A change of the addresses or the token changes the shape of the rules: the
  next token request of each sandbox with a grant sets them again; the rules of a Docker host are set again after a
  restart of the control plane (at its next grant).

### Slice 3 of the relay: built

Off by default: a deploy with no `--docker-relay` changes nothing (a what-if of rg-sand with the feature off shows no
new resource). With `--docker-relay` (profile `"dockerRelay": true`, needs `--sandbox-group`) the deploy makes the
relay and sets `SAND_DOCKER_TUNNEL=relay`. Not yet deployed: the first deploy is the POC check below.

- **The Bicep** (`infra/relay.bicep` and `infra/relay-network.bicep`, used by `infra/control.bicep` when
  `dockerRelay` is true, in the second pass, in the region of the sandbox group):
  - the VNet `<prefix>-vnet` (`relayAddressSpace`, default `10.61.0.0/16`) with the subnet `sandboxes` (the first
    /24, delegated to `Microsoft.App/environments`, with the NSG `<prefix>-sandboxes-nsg`: allow TCP 80 to the relay
    subnet, deny the rest of `VirtualNetwork` outbound) and the subnet `relay` (the first /29 of the second /24,
    delegated to `Microsoft.ContainerInstance/containerGroups`). The 3 usable addresses (`.4`, `.5`, `.6` of the /29;
    `10.61.1.4` to `10.61.1.6` with the default) are computed in the Bicep (`cidrHost`);
  - the container group `<prefix>-relay`: 1 vCPU, 1 GB, Linux, restart policy `Always` (`OnFailure` since the idle
    stop), a private IP with port 80, the image `ghcr.io/<owner>/iroh-relay:<version>` (since the idle stop
    `iroh-relay:<version>-<digest>`, below), pulled with its own identity `<prefix>-relay-id` (the container never gets
    a token of the control plane; the identity has no role on a registry, since the images are in GHCR), and `IROH_RELAY_ACCESS_TOKEN` as a
    secure environment variable (the Key Vault secret `relay-token`, read by the deploy script and passed as a
    `@secure` parameter, as the database password);
  - the custom role "Sand relay operator (`<prefix>`, `<resource group>`)" with only
    `Microsoft.ContainerInstance/containerGroups/read`, `/start/action` and `/stop/action` (assignable in the resource
    group), assigned to the identity of the control plane on the container group only. No create, no delete, no
    change;
  - the VNet connection `<prefix>-relay` of the sandbox group (`Microsoft.App/sandboxGroups/vnetConnections@2026-07-01`
    with `properties.subnetId`: the body of `aca sandboxgroup network create --vnet-subnet-id`), in the resource
    group of the sandbox group;
  - the settings of the service: `SAND_DOCKER_TUNNEL=relay`, `SAND_DOCKER_RELAY_URL=http://<first address>`,
    `SAND_DOCKER_RELAY_ADDRESSES` (the 3 addresses), `SAND_DOCKER_RELAY_TOKEN` (a Key Vault reference to
    `relay-token`), `SAND_DOCKER_RELAY_ID` (the resource ID of the container group) and `SAND_AZURE_VNET_CONNECTION`
    (the name of the VNet connection). The names differ from the first plan above (`SAND_RELAY_ID`,
    `SAND_RELAY_ADDRESSES`): all the relay settings start with `SAND_DOCKER_RELAY_`.
- **The deploy script** (`scripts/deploy-control.ts`): the secret `relay-token` (32 random bytes, hexadecimal) if it is
  not there; the image `iroh-relay:<RELAY_VERSION>-<hash of its files>` (since 0.32.0 `sand-relay` compiled from `tools/sand-relay`
  in `images/relay/Dockerfile`; before, the pinned release of n0 with `images/relay/relay.toml`), built by GitHub Actions (the job `image` of `deploy-poc.yml`) or with `--build local`
  (no ACR Task since the change "images built in GitHub Actions"); a tag that is there is not built again); and the container group
  only when it is not there or has another image (`relayDeployGroup`): a PUT of a container group can restart it, and
  a restart gives it a new address.
- **The life cycle** (`src/control/relay-life.ts`, `RelayLife`), only with `SAND_DOCKER_RELAY_ID` and the relay mode,
  only in the writer copy of the control plane:
  - the states `stopped`, `starting`, `running`, `stopping` (and `unknown` before the first read, `failed` after a
    start that did not finish). The control plane uses ARM with its managed identity: `GET` of the group, `POST
    .../start` (it returns at once) and `POST .../stop`, API version `2025-09-01`; it never uses the blocking `az
    container start`. ACI states: `Running` with an address is running; `Stopped`, `Succeeded`, `Failed` and
    `Terminated` can start; `Pending`, `Creating`, `Updating`, `Repairing` (or `Running` with no address, or
    `0.0.0.0`) are starting;
  - **start on use**: `connect` asks for the relay and for the Docker host at the same time; the relay part sends
    `start` if the group is stopped and reads the state each 2 s until it runs with an address. Only then are the
    rules set and the listener started (the listener goes online at the relay, so the relay must run
    first). Concurrent connects wait for the same start: one `start` for many sandboxes. The tunnel client in the
    sandbox waits for this answer (one question at a time, and its connections wait for it; the request has a limit
    of 15 minutes), so the first `docker` command after a stop of the relay takes about 30 s more;
  - **the address of the run**: the relay gets one of the 3 addresses at each start. The URL in the answer of `connect`
    and for the listener is `SAND_DOCKER_RELAY_URL` with the address of this run. An address outside
    `SAND_DOCKER_RELAY_ADDRESSES` is refused (exec): the egress rules would not cover it. A new URL restarts the
    listener of a Docker host (the script compares the URL). A running state older than 30 s is read again at a
    connect;
  - **stop at the last grant**: the end of each grant, and the end of each connect, ask for a stop; the relay stops
    when no connect waits for it and no grant of the deployment is live. A docker grant lives as long as its Docker
    host, so the relay runs while a Docker host with a grant runs, and stops at once when the last one stops (idle
    stop of the Docker host: 30 minutes);
  - **never a stop while starting**: no stop is sent while a start is in progress, and the stop reads the state first
    and sends nothing unless the group runs (a stop during a start broke the group in the POC);
  - **a use during a stop** waits for the stop (polled until `Stopped`, at most 2 minutes), then starts the relay;
  - **a start that does not finish in 150 s** is logged; that connect and the connects of the next 5 minutes answer
    `exec` (the client then uses the exec tunnel, and asks again after 5 minutes). No stop is sent. 150 s keeps the answer under the request limit of the ingress of Container Apps (240 s);
    the client waits up to 15 minutes. The control plane never deletes or recreates the group (open item 5);
  - **after a restart** the state is read from Azure: at the start of the writer and each minute with the Docker host
    sweep. A group that runs with no live grant is stopped; a group that starts is left alone.
- **New compute in the VNet.** With `SAND_AZURE_VNET_CONNECTION`, the Azure backend puts
  `customerVnetConnectionName` in the manifest of each new sandbox and Docker host, and the control plane records it
  (`cloud.network`, `cloud.dockerHost.network`). **An older sandbox stays on exec**: `connect` answers `exec`, with no
  grant and no relay start, when the agent sandbox or its Docker host has no record of the connection (made before the
  setting). Such a sandbox gets the VNet with new compute (a roll, or a start after a retirement); its Docker host gets
  it when the control plane makes it again.
- **Rollback**: `SAND_DOCKER_TUNNEL=exec` on the container app (or a deploy with no `--docker-relay`, which removes the
  settings; the Azure resources stay and cost nothing while the relay is stopped). The relay then gets no start; one
  that runs stops at the next sweep only in the relay mode, so stop it once by hand (`az container stop`).
- **The cost**: ACI 1 vCPU / 1 GB is about $0.054 an hour while it runs and $0 while it is stopped. The VNet, the
  subnets, the NSG and the role cost nothing. The registry holds one more small image (about 15 MB). With Docker used
  4 hours a day on work days the relay costs about $5 a month; running all the time, about $40.
- **Tests.** `test/relay-life.test.ts` (the state machine with a fake group: the start, the polls and the address; the
  stop at the last grant; never a stop while starting; a use during a stop; a start time limit and exec; the state
  after a restart; one start for concurrent connects; a copy that is not the writer; the ARM calls against a local
  server), `test/docker-relay.test.ts` ("the relay life cycle and the VNet connection (slice 3)": through the routes,
  with the grants), `test/azure-vnet.test.ts` (the manifest field), `test/deployment-config.test.ts` (the options).
- **The POC check** (done with 0.21.1; see "The POC check of the relay" below). Deploy with `--docker-relay`; then in a new sandbox with
  Docker, in modes `open` and `deny`: `docker ps` goes through the relay (`~/.sand/iroh` in the Docker host has
  `listen.url` with the address of the run), the relay stops when the Docker host stops, and a second use starts it
  again with a new address.
- **Open items of this slice.**
  1. The body of the VNet connection (`properties.subnetId`) is from the strings of the `aca` CLI; the what-if accepts
     it, but no deploy has made it yet. If it fails, make it with `aca sandboxgroup network create --vnet-subnet-id`
     and deploy again.
  2. The first create of the container group can fail to pull the image if the new AcrPull role of `<prefix>-relay-id`
     is not active yet; a second deploy fixes it.
  3. Azure starts the container group when it is made; the control plane stops it at its next sweep (at most a minute
     after the start of the writer) if no grant needs it.
  4. A restart of the relay by Azure (a host move) while grants live gives it a new address: the open listeners keep
     the old URL until the next `connect` of their client (after a failed relay connection the client asks
     again, and uses the exec tunnel for 30 s if that fails).
  5. During a deploy two revisions run together; only the writer (the blob lease) starts or stops the relay; a
     connect that reaches the other one answers exec.
  6. A new relay token (a change of the secret) needs a new deploy of the container group (`relayDeployGroup` is set
     only for a new image): delete the container group, then deploy.
  7. The relay image is from `alpine:3.20` (the base of the POC). The binary is static; a `scratch` image is possible
     later.

### The POC check of the relay (0.21.1, recipe 19): bugs and fixes

The check of 0.21.1 with `--docker-relay` found these. The fixes are in the next version (image recipe 21).

- **The first connection of a new Docker host.** The first `connect` of each new Docker host answered `exec`: the
  listener in the Docker host exited with "no connection to the relay http://10.61.1.4/ in 15 s"; the egress log of
  a host in mode `deny` showed `/ping` allowed 3 times and no `/relay`. Cause, from 5 new sandboxes with a probe loop
  in the Docker host (`curl --max-time 2 http://10.61.1.4/...` from the boot) and the times of `listen.log`:
  - on a new sandbox, the first requests to the relay through the egress proxy are accepted by the proxy ("allowed")
    and then get nothing for about 5 s (seen on 3 of 5 new hosts; the TCP connect to the proxy is immediate). After
    that every request answers at once. The two hosts that failed started the listener inside that window (about 9 s
    after the boot); the others started it after the window, or had none;
  - iroh 1.6.0 takes its home relay only from a net report that reached the relay with an HTTP GET of `/ping` (the
    relay has no QUIC address discovery, and the endpoint has no IP transport). Its first report sends its 3 probes
    within 0.4 s, each with a 3 s timeout: all of them fall in the window and fail. The next report comes from a timer
    of 20 to 26 s, after the 15 s of `sand-iroh listen`. No home relay, so no `/relay` and the listener exits; the
    grant ends, and the client uses the exec tunnel for 5 minutes. A second `connect` works (the path is ready);
  - the rules of a host in mode `deny` reach its egress proxy 1 to 3 s after the control plane sets them (a 403
    before): the same kind of path that is not ready yet.

  Fixes: (1) the start script (RELAY_LISTEN_START, control plane; works with recipe 19) waits until `<relay>/ping`
  answers 200 through the egress proxy before it starts the listener: at most 10 tries of 2 s with 0.5 s between,
  then it starts the listener all the same; (2) `sand-iroh listen` (recipe 21) sets the same relay again each second
  while it is not online: a change of the relay map makes iroh run a new net report at once (after the one in
  progress), so a probe that hung no longer waits for the timer of 20 to 26 s. `network_change()` does not do it: the
  network monitor sees no change and runs no report.
- **The first connect after `sand stop` and `sand start`** failed with "The socket connection was closed
  unexpectedly". The tunnel client posts to the control plane with `fetch`, which keeps the connection for the next
  request. The sandbox resumes with that socket open, but the path behind it forgot it, and fetch does not retry a
  POST. The client now posts on a new connection each time (`keepalive: false`; a connect, and a use report each 4
  minutes). Not a retry: a connect makes or replaces a grant, so a blind second POST is not the fix.
- **A revocation left an open connection for about 30 s** (the QUIC idle timeout): the revoke script stops the
  listener with SIGTERM, and `sand-iroh` exited with no QUIC close. `sand-iroh listen` and `connect` now close their
  connections on SIGTERM and SIGINT (`Endpoint::close`, at most 3 s) and then exit (recipe 21).
- **The first connection after a stop of the listener waited 20 s** (found by the tests, not on the POC). After the
  QUIC close of a listener that stopped (a revocation stops it, also for the other grants of the Docker host), the next
  TCP connection of `sand-iroh connect` made a new QUIC connection to an endpoint that had just left and waited the
  20 s of `CONNECT_TIMEOUT`; only then did the tunnel client ask the control plane, which starts the listener again.
  The relay does not tell a sender that an endpoint is gone (iroh-relay 1.6.0 drops the packets), but the close of the
  listener says it: `sand-iroh connect` (recipe 21) now drops a connection that the listener closed, and the next TCP
  connection fails at once with "the listener closed the connection (it stopped)"; the one after makes a new
  connection. A stream that had bytes when the close came (an open `docker logs -f`) is the end of a connection that
  worked: it does not count as that failure.
- **The error of a listener that does not get online had no cause.** "no connection to the relay ... in 15 s" now adds
  the cause from iroh: "the relay denied the authentication (...)" (no token from the egress proxy, or a wrong one),
  the last error of the relay connection, or "no home relay" (no answer to the probes). The listener still waits the
  15 s after a denial: on Azure the rule of the egress proxy that adds the token can arrive 1 to 3 s after the listener
  starts, and iroh tries again with a backoff. The wait is the option `--online-timeout <seconds>` (default 15; the
  start script waits 20 s for "ready"); the tests use 2 s (recipe 21). The cause is the last failure that the wait saw,
  not the status at its end: each new attempt of iroh sets the status to "connecting", so a deadline in the middle of
  an attempt (a slow path to the relay) gave "the relay connection did not complete" in place of the denial.
- **An answer `exec` had no reason.** The answer is now `{ mode: "exec", reason }`; the client logs "the control plane
  answers exec (<reason>)", and in the relay mode the control plane logs "the sandbox <ID> gets the exec tunnel:
  <reason>".
- **The upgrade checks used `ss`**, which the image does not have. They read /proc/net/tcp now (state `08` is
  `CLOSE_WAIT`; port 2375 is `0947`).
- **Not fixed (notes):** `sand new` has no option for the egress mode (a sandbox in mode `deny` needs the API or the
  web app); `sand cp` into a cloud sandbox in mode `deny` fails with "Service 'dns' failed ... TXT record".
- **Tests.** `test/docker-relay.test.ts`: the start script waits for a 200 (a fake curl that answers 000, then 403);
  with the local relay, a proxy that holds the first 3 `GET /ping` (the old `sand-iroh` fails with the error of the
  POC; the new one is ready); a listener stopped with SIGTERM closes the TCP connection through it at once (Linux);
  a server that closes a kept connection at its second request (the old client fails with the error of the POC); the
  reason of an exec answer, in the answer and in the log.

## The audit of 2026-12-09

What is built, and where it is tested. "Local" is the Docker backend with a real engine (Docker Desktop 28.5.1,
WSL 2); "Azure" is the POC (0.22.0, recipe 21, `--docker-relay`).

| Slice | Built | Local, real engine | Azure (POC) |
| --- | --- | --- | --- |
| 1 The broker | #194 | `test/docker-broker.test.ts`, `docker-broker-half-close.test.ts` (unit) | the broker of each Docker host |
| 2 The Docker backend | #198 | `test/docker-sandbox.test.ts` (Compose with Postgres, egress `deny`, stop and start, delete), `docker.test.ts` | not applicable |
| 3 The port forwarder | #203 | `docker-sandbox.test.ts` (`localhost:5432`, .NET Testcontainers) | 2026-12-08 (exec tunnel, slice 5 test); 2026-12-09 (relay) |
| 3b HTTPS names | #205 | `docker-sandbox.test.ts` (curl and .NET) | 2026-12-09 (relay): `https://web.audit.sand.localhost` verifies, HTTP too |
| 3c The scoped socket, Ryuk | #206, #211 | `docker-sandbox.test.ts` (Ryuk after `kill -9`, `docker:cli`) | 2026-12-08 (exec); 2026-12-09 (relay): Ryuk mounts `sand-socket-<id>` read-only, removes a held Postgres 11 s after `kill -9`; `docker:cli` sees only the containers of the agent |
| 4 The Docker host, exec tunnel | #204, #208, #209, #213, #215 | `test/docker-host-engine.test.ts` (real `dockerd`), `docker-azure.test.ts` (fakes) | 0.20.x and the slice 5 test (2026-12-08) |
| 5 The smaller default size | #216 | `test/azure-default-size.test.ts` | the slice 5 test (2026-12-08): 1 CPU / 2 GiB, no OOM |
| Relay 1 `sand-iroh`, connect and use | #219, #229, #239 | `test/docker-relay.test.ts` with a local `iroh-relay` 1.6.0 (CI on main, Linux) | 0.21.1 POC check, 0.22.0 checks |
| Relay 2 Grants and rules | #220 | `docker-relay.test.ts`, `store.test.ts` (fakes) | modes `open` and `deny` |
| Relay 3 Deploy and life cycle | #221, #223 | `relay-life.test.ts` (fake ACI) | deployed 0.21.1; first connect, `sand stop` and `sand start` (0.22.0) |
| Relay 4 `relay` as the default | not built | | |
| Relay 5 Remove the exec tunnel | not built | | |

The checks of 2026-12-09 on the POC, through the relay, in one new sandbox (1 CPU, 2 GiB):

- Mode `open`: the first `docker version` of a new sandbox took 42 s (a new Docker host and `dockerd`); the tunnel log
  says "relay mode". `docker run`, `run -i`, `docker build`; `docker compose up --wait` with Postgres and nginx (6 s);
  `compose exec psql`; `localhost:5432` answers the Postgres SSL request; `https://web.audit.sand.localhost` (no `-p`,
  a certificate that verifies); `docker cp` of 64 MiB in 0.5 s and out 1.4 s with the same SHA-256; a bind of
  `/workspace` is refused with the message; .NET Testcontainers 4.4.0 with Postgres and Ryuk passes in 4 s; Ryuk
  removes the containers of a test program after `kill -9`; a container reaches the internet.
- `sand stop`: the relay went to `Stopped` (no other grant was live). `sand start`: the containers of Compose still
  ran, the names and `localhost:5432` answered, and the next Docker command started the relay again (40 s).
- Mode `deny` (made with the API; `sand new` has no egress option): `docker version` through the relay works; a pull
  gets 403 from the egress proxy, as designed (`deny` has no registry).
- The idle stop (mode `deny`, no container, no open tunnel): the agent sandbox and its Docker host were `Stopped`
  about 26 minutes after the last Docker command (Azure suspended them; the control plane had scaled to zero, min
  replicas 0, so its sweep did not run). The relay kept running until the control plane woke 8 minutes later; then the
  sweep ended the grant and the relay stopped within a minute. The removal of the relay rules failed with 409
  `SandboxNotRunning` on both sandboxes (logged; the next token request sets the rules again). Thus the relay stop
  depends on a control plane that runs: with min replicas 0 the relay can run (about $0.054 an hour) until the next
  request wakes the control plane.
- Still true on 0.22.0: `sand new` has no option for the egress mode, and `sand cp` into a sandbox in mode `deny` fails
  with "Service 'dns' failed ... Failed to resolve TXT record" (the connection program `sand-link` needs the DNS of its
  discovery, which `deny` blocks).

The fixes of these findings (after 0.22.0; "The fixes of the audit" below): the relay stops itself; `sand new --egress`;
`sand cp` through the file API when the egress is not open; a 409 `SandboxNotRunning` at the removal of the relay rules
is pending, not an error.

## The fixes of the audit (after 0.22.0)

### The idle stop of the relay

The finding: the control plane stops the relay only from its sweep, and the control plane has min replicas 0. An idle
relay ran until the next request woke the control plane (8 minutes in the audit; it can be hours, at about $0.054 an
hour).

The fix: **the relay stops itself.** The entry point of the image is `relay-supervise` (`images/relay/relay-supervise`,
POSIX `sh` and BusyBox `awk`). It starts `iroh-relay` and counts the established TCP connections on port 80 each 15 s
(`/proc/net/tcp` and `/proc/net/tcp6`, state `01`). Each client of the relay (a `sand-iroh` listener on a Docker host,
a `sand-iroh connect` of an agent) holds one connection while it runs. After 10 minutes with none (`RELAY_IDLE_SECONDS`,
default 600) the supervisor stops `iroh-relay` (SIGTERM) and exits 0. A relay that ends by itself makes the supervisor
exit with a code that is not 0 (1 for an exit 0 of the relay): ACI then restarts it.

The restart policy of the container group is `OnFailure` (it was `Always`, which restarts a container after an exit
0). The facts of Azure that this relies on (Microsoft Learn, 2026-12-09):

- "Container restart policy" (`container-instances-restart-policy`): `OnFailure` restarts a container only when it
  fails (a code that is not 0); a container that ends is `Terminated`; "you're only charged for the compute resources
  used while the container executing your task is running".
- "Manually stop or start containers" (`container-instances-stop-start`): a stopped group has its resources
  deallocated and is not billed; "When a container group is stopped—either because the containers terminated on their
  own or you manually stopped the group—you can start the containers"; a start is a new deployment, and the IP can
  change. (A stop of a group whose containers ended, state `Succeeded`, does nothing.)
- "Update containers" (`container-instances-update`): the restart policy is one of the properties that need a delete
  of the group; a redeploy with a new policy is refused.
- The pricing page: a group is billed from the image pull until it stops.

The control plane needs no new start path: `aciState` (`src/control/relay-life.ts`) reads `Succeeded`, `Stopped`,
`Failed` and `Terminated` as `stopped`, and the next Docker connect sends the start action, as after a stop of the
control plane. A connect within 30 s of the last read can use a `running` that is no longer true; its listener then
fails, the connect answers `exec` (the agent tries the relay again after 5 minutes), and `RelayLife.forget` makes the
next connect read the state of Azure. The control plane keeps its own stop (the last grant ends, the sweep) and is not
kept awake.

The cost of the idle time: at most 10 minutes and one check (15 s) after the last client, about $0.009 at $0.054 an
hour. A Docker host that runs keeps its listener, and thus the relay: the relay stops after the Docker host stops (its
idle stop, about 25 minutes, or `sand stop`).

The image tag is now `iroh-relay:<version>-<digest>`: `<digest>` is the first 12 hexadecimal digits of a SHA-256 over
the files of `images/relay` (`relayImageTag` in `scripts/deployment-config.ts`). A change of the supervisor makes a
new tag, thus a new image and a new container group. The deploy script deletes the group once when its restart policy
is not `OnFailure` (`relayGroupPlan`), and the Bicep makes it again with the same name and identity.

Tested: `test/relay-supervise.test.ts` runs the supervisor with a virtual clock (an injected `sleep` and `date`) and
files in the format of `/proc/net/tcp` (no wall-clock wait); the image built locally with the pinned `iroh-relay`
1.6.0 exits 0 after the idle time, stays up while a `sand-iroh listen` holds its connection, exits 0 about 20 s after
the listener stops (with `RELAY_IDLE_SECONDS=20`), and exits 0 on SIGTERM (`docker stop`). `test/relay-life.test.ts`:
a group that stopped by itself starts again at the next connect, with no stop of the control plane.

### `sand new --egress`

`sand new <name> --egress open|deny|allow-list [--allow-host <host>]...` sets `spec.egress` (`{mode, allowHosts}`),
through the same API as the web. `--fresh` keeps the egress of the old sandbox; `--egress` wins over it. The Azure
backend has `open` and `deny` only.

### `sand cp` in mode `deny`

The cause, checked on the POC (one sandbox in mode `deny`, deleted after): the local `sand-link put` looks up the TXT
record `_iroh.<z-base-32 of the endpoint ID>.dns.iroh.link` (the address lookup of the n0 discovery that
`presets::N0` sets). The record does not exist (NXDOMAIN): the sandbox publishes it with an HTTPS PUT to
`dns.iroh.link`, and its egress proxy answers 403. The public relays of n0 get 403 too, thus an address given another
way would not help: sand-link cannot reach a sandbox whose egress is not open.

The fix: `sand cp` (and the workspace bundles of `sand new --from` and `sand pull`) of a sandbox whose egress is not
`open` goes through the file API of the backend (the control plane for a cloud sandbox), with no change of the egress
and no new image: the CLI packs a tar archive, `putFile` writes it to `/tmp`, and a script in the sandbox unpacks it
with GNU `tar` next to the target and moves it there with one rename; a copy out packs in the sandbox and `getFile`
reads it. The rules of sand-link stay (`src/client/file-copy.ts`). The archive is in memory on the computer and in the
control plane: the path for files of a moderate size.

### The first copy of a new sandbox (the Azure E2E of 0.26.0)

The finding: `sand new <name> --backend azure --from <dir>` (egress `open`) failed in the copy with "Service 'dns'
failed ... Failed to resolve TXT record", and left a sandbox that ran with no `~/.sand/token`. The cause:
`sand-link-start` prints the endpoint ID of the sandbox at once and starts `sand-link serve` in the background; the
sandbox publishes the TXT record of its address (`presets::N0`, an HTTPS PUT to `dns.iroh.link`) only after it has a
home relay, a few seconds later (more on Azure, where the first requests through the egress proxy can hang). The local
`sand-link put` of the first bundle comes before that and finds no record. `sand new` copies the `--from` checkouts
before it registers the sandbox and gives it its token (the control plane takes the remotes of the checkouts with the
record), thus the error stopped `sand new` before the token step.

The fix, in the CLI only (no image change):

- A copy that sand-link could not start (no DNS record, or "cannot connect to the sandbox": no byte went) is a
  `LinkUnreachableError` (`src/client/link.ts`). The workspace bundles of `sand new --from` and `sand pull` then go
  through the file API of the backend (`putFile`, `getFile`), as for an image with no stream protocol; `sand cp` goes
  through `fileApiCopy` and prints a note. Each other error of the copy stays an error.
- A failed `--from` copy removes the new sandbox (`removeOnFailure` in `src/client/workspace.ts`; the control plane
  revokes its tokens) and says so: the person runs the same `sand new` again. Removal rather than an early token step:
  the token step needs the record with the remotes of the checkouts and the repository grants, and a sandbox with a
  part of its checkouts is not what the person asked for. If the removal fails too, the error names `sand delete`.

A later option (an image change, not done): `sand-link-start` could print the relay URL of the sandbox with its ID,
and `sand-link put` could take `<endpoint ID>@relay=<URL>`, so the first dial needs no DNS lookup.

### 409 `SandboxNotRunning` at the end of a grant

The removal of the relay rules of a sandbox that does not run (Azure: 409 `SandboxNotRunning`) is pending, not an
error: a log line, no error line. The agent sandbox gets its rules at its next token request (its record keeps the
shape of the old rules). The entry of a Docker host goes, thus the next connect sets its rules before it starts the
listener.

Not tested on Azure: the automatic suspend with an open tunnel or with running containers and no tunnel (slice 4
item 5), `docker ps` as the user of `api.shell` for the idle count (9), a reader instance (10), the load of the passive
poll (11), mode `allow-list` with the relay, and an Azure restart of the relay while grants live (relay slice 3, open
item 4).

## The follow-ups of the broker fixes (recipe 25)

Five findings after the fixes of 2026-12-09 (#260), each checked in the code first, each real:

1. **Shared image names.** The engine is shared (on the Docker backend, by all the sandboxes of a computer), and a
   build tag, `docker tag`, `docker load` or a pull of one sandbox could put an image under a name that another sandbox
   runs or builds FROM.
2. **BuildKit and the host network.** An open sandbox could use BuildKit through `/grpc` and `/session`, and ask for
   the entitlements `network.host` and `security.insecure`. dockerd 29.10.1 grants `network.host` when its
   configuration does not set the key (checked with `docker:29.10.1-dind`: a build with `RUN --network=host` and
   `--allow network.host` succeeds).
3. **Network create.** The broker passed each driver option and IPAM setting on: `com.docker.network.bridge.name`
   (an existing bridge of the host), the host binding address, a subnet of the host network.
4. **`POST /build/prune`** passed on as it was, and removed the build cache of the whole engine.
5. **Existing volumes with driver options**, made before #260, could still be mounted.

### Decision: image names (option A, a namespace)

Two options were safe to compare: A, the names that a sandbox writes go into a namespace of the sandbox; B, a write
is refused when the name holds an image with the label `sand.broker` of another sandbox. B is not safe on a shared
engine: a sandbox can take a free name first (`postgres:16`, before any pull), and another sandbox then runs it or
builds `FROM` it, because a run and a classic build use a local image before they pull, and the broker cannot read the
`FROM` lines of a build context. So the broker uses A:

- A name that the sandbox writes is `sand.invalid/<sandbox>/<name>`: `myapp:1` is `sand.invalid/<id>/myapp:1`,
  `ghcr.io/org/app:1` is `sand.invalid/<id>/ghcr.io/org/app:1`, `localhost:5000/app` is
  `sand.invalid/<id>/localhost__5000/app` (`src/docker-broker/images.ts`). The domain `.invalid` never resolves
  (RFC 6761): no pull, push or login can reach it, and a name under it from the agent is refused.
- A name that the sandbox reads is the name of its namespace if the engine has it, else the shared name. The answers
  (list, inspect, remove, a container) show the names without the namespace, and leave out the names of other
  sandboxes. The streamed answers (the JSON messages of a classic build, a pull, an import, a push and a commit, the
  events, `docker history`, `docker system df`) lose the exact prefix `sand.invalid/<this sandbox>/`
  (`NamespaceStream`, images.ts): `Successfully tagged app:1`. A chunked body is decoded and coded again (a chunk can
  end in the middle of the name); a body with a `Content-Length` gets its new length. A name with a port keeps the
  engine form of its domain there (`localhost__5000/app`). Not changed: an archive (`docker save`; its sizes would
  change) and the hijacked streams (attach, exec, logs).
- Only a pull writes a shared name, with the content of the registry for that name. A run of a shared name with the
  label of another sandbox is refused: an older broker (recipe 24 or older, on the same engine) wrote it.
- `docker load` is refused (an archive names its own images); a push of an image of the namespace is refused (its
  name in the registry would be a shared name).

Limits: a classic build (`DOCKER_BUILDKIT=0`) resolves `FROM` in the engine, so `FROM <an image built in this
sandbox>` finds the shared name (or pulls it), not the image of the namespace; use a multi-stage Dockerfile, or `FROM
sand.invalid/<sandbox>/<name>`. A BuildKit build (the default) resolves it through the local registry of the sandbox
("The local registry of the sandbox"). Images stay readable by each sandbox (a pull cache): the namespace stops writes, not
reads. Until each broker on a shared engine runs recipe 25, an older broker still writes shared names.

### BuildKit, the build cache, network create, volumes

- The BuildKit of the engine is refused in each sandbox, and `allow` and `cgroupparent` of a classic build too (since
  recipe 27 a build uses the builder `sand` of the sandbox instead: "BuildKit in a sandbox"). The engine of the Docker
  host has `images/base/docker-daemon.json` as `/etc/docker/daemon.json`:
  `{"builder": {"entitlements": {"network-host": false, "security-insecure": false}}}`. Checked with
  `docker:29.10.1-dind`: with the file, `--allow network.host` fails with "granting entitlement network.host is not
  allowed by build daemon configuration"; without it, the build succeeds. A wrong key (`network_host`) is accepted by
  `dockerd --validate` and does nothing, so the check is a build, not the validation. On the Docker backend the engine
  is the engine of the person: its configuration is theirs, and the broker refusal is the control.
- `POST /build/prune` is refused: it prunes the BuildKit cache of the engine, whose records have no labels of the sandbox, so a
  filter cannot scope the prune.
- Network create: the options of the table above. `Internal: true` stays forced.
- A mount of an existing volume checks the driver and the options (`checkExistingVolume`); the upgrade note gives the
  command that lists the old volumes.

## BuildKit in a sandbox (design, 2026-12-10)

The goal: a plain `docker build`, `docker buildx build` and `docker compose build` work in a sandbox with BuildKit
(`RUN --mount=type=cache|secret|ssh`, heredocs, `COPY --link`, parallel stages, `# syntax=` frontends), with the
security of today: no privileged or insecure steps, no host network, the egress of each step and pull through the
egress of the sandbox, no access to the images or the build cache of other sandboxes, images in the namespace of the
sandbox, CPU, memory and disk limits, and one behavior on the Docker backend and on Azure.

Facts (checked 2026-12-10):

- The classic builder is deprecated since Docker Engine 23, with no removal date; `DOCKER_BUILDKIT=0` "will no longer
  be possible in a future release" (docs.docker.com/engine/deprecated). Thus the classic builder is not a base to keep.
- buildx v0.39.1 (2026-11-19) is the current release; BuildKit v0.35.2 (2026-12-10) is the current release, with fixes
  for advisories about malicious clients and build contexts (github.com/moby/buildkit/releases).
- The buildx `remote` driver connects to an existing buildkitd, also with `docker-container://<container>`, which runs
  `buildctl dial-stdio` through `docker exec`; `default-load=true` loads the result into the engine with
  `docker load` (docs.docker.com/build/builders/drivers/remote).
- Rootless buildkitd (moby/buildkit `docs/rootless.md`, v0.35.2): it needs the seccomp, AppArmor and system paths
  confinement off, or `--oci-worker-no-process-sandbox` instead of the system paths (then a step can kill or ptrace
  the buildkitd of its container); the network mode of the steps is always the network namespace of buildkitd
  ("host") unless the step asks for `none`; Ubuntu 24.04 needs `kernel.apparmor_restrict_unprivileged_userns=0` on the host (Sand does not: see
  "AppArmor and user namespaces").
- buildkitd refuses the entitlements `security.insecure` and `network.host` unless `insecure-entitlements` lists them
  (off by default).

### Decision: option A, a rootless buildkitd per sandbox, made by the broker

The broker of each sandbox makes, on first use, one BuildKit container for the sandbox, on the engine it already
uses. The code is the broker, so the Docker backend and Azure (the broker on the Docker host) are the same.

- **The container.** `moby/buildkit:v0.35.2-rootless` pinned by digest (overridable with `SAND_BROKER_BUILDKIT_IMAGE`).
  Engine name `sand-builder-<id>`, a name that the agent cannot make (as `sand-socket-<id>`). Label `sand.builder=<id>`,
  no `sand.broker` (the agent does not list, prune, stop or exec into it) and no `sand.sandbox` (`sand list` does not
  read it as a sandbox). On the sandbox network (internal when the egress is not open), with the proxy variables of the
  sandbox in its environment, so the pulls of buildkitd (`FROM`, frontends) and the steps go through the egress of the
  sandbox. The CPU, memory and process limits of the sandbox. No privilege, no added capabilities.
- **The DNS of a step.** buildkitd itself resolves names with the DNS of the engine (127.0.0.11 of the sandbox
  network). A step does not: BuildKit drops a loopback name server from the resolv.conf of a step and puts 8.8.8.8
  and 8.8.4.4, which an internal network does not reach (found by the CI job). So the Docker backend writes the proxy
  of the builds (`proxies.default`) with the IP of the proxy on the sandbox network, not `sand-proxy`; it writes it at
  each create and start of the sandbox. A step then reaches only the proxy (the hosts go to the proxy by name). With
  an open egress and no proxy, a step uses the public name servers.
- **The confinement.** A seccomp profile of Sand: the default profile of moby (docker-v29.10.1) and the calls that
  rootless BuildKit needs for its user and mount namespaces (`mount`, `umount2`, `pivot_root`, `setns`,
  `sethostname`, the new mount API), and `unshare` and `clone` with any namespace, a network namespace included
  ("Network namespaces in the builder"). On an engine with AppArmor: `apparmor=unconfined`, or the profile
  `sand-builder` on a host that restricts user namespaces ("AppArmor and user namespaces"). The entrypoint is
  `rootlesskit --net=host --port-driver=none buildkitd`, and buildkitd runs
  `--oci-worker-no-process-sandbox --oci-worker-net=host`, with no insecure entitlements: buildkitd itself refuses
  `security.insecure` and `network.host`.
- **The control is the container, not the gRPC.** The broker does not read the BuildKit requests; it does not need to.
  Each request is served by the buildkitd of the sandbox, in a container that has only what the sandbox has. A step
  that escapes into buildkitd (kill, ptrace) is in the same container: the same network, limits, egress and cache.
- **The client.** The base image has buildx. The sandbox has a builder `sand` (the `remote` driver,
  `docker-container://sand-builder`, `default-load=true`) as the default. The broker maps the name `sand-builder` to
  `sand-builder-<id>` and allows on it only an inspect and an exec of exactly `buildctl dial-stdio` (and the start,
  resize and inspect of that exec). The connection is the exec stream that the broker already serves (on Azure through
  the tunnel): no new port or route. `/etc/sand-env` writes the two files of buildx (`buildx/instances/sand`, and
  `buildx/current` as `docker buildx use --global sand` writes it) instead of running `docker buildx create`, which
  connects to the builder (the broker would start one at each new sandbox) and waits up to 20 s for it. It also exports
  `BUILDX_BUILDER=sand`: the Docker CLI hands `docker build` to buildx with the builder of the Docker context
  (`default`, the BuildKit of the engine, refused) unless `BUILDX_BUILDER` is set; the global builder of `buildx use`
  serves only `docker buildx build` (found by the CI job, Docker CLI 29.9.3 and buildx 0.39.1).
- **Images.** `default-load` sends the image to `POST /images/load`. The broker now allows a load: it reads the tar
  stream, rewrites the names of `manifest.json` and `index.json` into the namespace of the sandbox (`sand.invalid/<id>/`,
  "Image names"), refuses a reserved name, links or odd entries at those names, `..` paths and a compressed archive,
  and passes the layers on as they are. `docker load` works with the same rewrite. The broker does not half-close
  the engine connection at the end of the archive: the HTTP server of dockerd reads that as a client that went away
  and cancels the load (buildx then says "context canceled"; found by the CI job).
- **Cache.** The cache is in the volume `sand-builder-<id>`, of one sandbox. `docker buildx prune` prunes it.
  `POST /build/prune` on the engine stays refused, with a hint to `docker buildx prune`.
- **Disk.** buildkitd garbage collects at a cap (`--oci-worker-gc-keepstorage`, 10 GB by default,
  `SAND_BROKER_BUILDKIT_KEEP_MB`). The local volume driver has no hard quota: the cap is a target, as for the volumes
  of the agent.
- **Lifecycle.** The broker makes or starts the builder at the first `sand-builder` request, and makes it again when
  its configuration changes (a label with a hash of the image, network and limits). The Docker backend stops it with
  the sandbox, removes the container with a placement and the volume with the sandbox. On Azure the Docker host goes
  with the sandbox; the idle count of the Docker host counts only the containers of the agent.
- **The classic builder** stays for `DOCKER_BUILDKIT=0`, with its policy, until Docker removes it.

### AppArmor and user namespaces

Ubuntu 23.10 and later (the `ubuntu-24.04` runners of GitHub, and the Linux hosts of the Docker backend that run
Ubuntu) set `kernel.apparmor_restrict_unprivileged_userns=1`: an unconfined program cannot make a user namespace. The
builder then stops at once (`[rootlesskit:parent] error: failed to start the child: fork/exec /proc/self/exe:
permission denied`), and buildx waits until "context deadline exceeded" (found by the CI job).

Sand does not set the sysctl to 0: that opens user namespaces to every program of the host. It ships the AppArmor
profile `infra/apparmor/sand-builder`: `flags=(unconfined)` (what the builder had: the default profile of the engine
refuses the mounts of rootless BuildKit) plus the one permission `userns`. Only the builder container runs under it.
The builder keeps the rest of its confinement: the seccomp profile of Sand, no privilege, no added capability, the
sandbox network and the limits.

- The host administrator loads it once per boot (`sudo apparmor_parser -r infra/apparmor/sand-builder`), or copies it
  to `/etc/apparmor.d/` so that the boot loads it.
- The broker reads `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` when the engine is on its host (a Unix
  socket; a sysctl of the kernel, thus also right in the broker container). With `1` and an engine with AppArmor, the
  builder gets `apparmor=sand-builder`; else `apparmor=unconfined` as before. `SAND_BROKER_BUILDKIT_APPARMOR` names
  another profile.
- A host that restricts user namespaces with no profile loaded: the start of the builder fails, and the build shows a
  `sand:` message that names the profile and the command ("Errors of the builder").
- Docker Desktop (its own Linux VM) has no such restriction. The Azure Docker host (checked in the POC with 0.26.0,
  2026-12-10) has no AppArmor (kernel 6.12 of the platform, Ubuntu 24.04 in the container, the engine's seccomp
  `builtin`) and allows user namespaces (`user.max_user_namespaces` 16620): the builder starts with
  `apparmor` not set.

### The certificate authority of the sandbox

The egress proxy of a sandbox reads the HTTPS requests to the hosts with rules (credentials: package feeds, registries
with a credential) with its own authority; the egress proxy of the platform (Azure) can read all.

- **buildkitd** (the pulls of `FROM` and of `# syntax=` frontends) trusts the authority: the broker puts it in the
  builder container at `/etc/ssl/certs/sand-ca.crt` before its start (`PUT /containers/{id}/archive`; Go reads each
  file of `/etc/ssl/certs`), and the hash of the builder settings includes it. The Docker backend gives the broker the
  authority of the proxy of the sandbox (`SAND_BROKER_BUILDKIT_CA`); on the Azure Docker host `sand-docker-dial` gives
  the authority of the platform proxy (`/etc/ssl/certs/adc-egress-proxy-ca.crt`) if the host has it. CI checks it: a
  rule of the proxy on `auth.docker.io` makes each pull of the builder go through the authority.
- **A `RUN` step** gets the proxy variables (buildx sends `proxies.default` of `~/.docker/config.json` as build
  arguments), so `dotnet restore` or `npm ci` reach a feed through the proxy, and the proxy adds the credential of the
  feed. The step does not trust the authority: BuildKit has no way to add a certificate to the steps, and buildx has
  no default secret. A step to a host that the proxy reads needs one line in the Dockerfile and one flag. The secret is
  the CA list of the sandbox, which has the authority (Sand adds it to the system list):

  ```dockerfile
  RUN --mount=type=secret,id=sand-ca \
      if [ -f /run/secrets/sand-ca ]; then export SSL_CERT_FILE=/run/secrets/sand-ca NODE_EXTRA_CA_CERTS=/run/secrets/sand-ca; fi; \
      dotnet restore
  ```

  ```sh
  docker build --secret id=sand-ca,src=/etc/ssl/certs/ca-certificates.crt .
  ```

  With Compose: a top-level `secrets: { sand-ca: { file: /etc/ssl/certs/ca-certificates.crt } }` and
  `build: { secrets: [sand-ca] }` in the service. The line changes nothing outside Sand (no secret: no file, no
  variable), and nothing stays in the image (a secret mount is not in a layer). `SSL_CERT_FILE` serves OpenSSL (.NET on
  Linux, curl, Python `ssl`); `NODE_EXTRA_CA_CERTS` serves Node (npm). CI checks the line with curl: the step fails
  without the secret and works with it. .NET and npm are not run in CI.
- A step to a host with no rule (a public feed) needs nothing: the proxy does not read it.
- **On Azure** a step and a container go out through the egress of the Docker host sandbox. The Docker host has the
  feed rules of its sandbox (docs/package-feeds.md, 4.5), so the platform proxy of the Docker host reads the request to
  a feed and adds the credential of the sandbox. It reads with the platform authority of the Docker host. Before the
  first use of the rules the control plane checks that the CA list of the agent sandbox has that authority, and adds
  it if not (the log says `same` or `added`). So the same line and the same flag work on both backends: the secret
  `sand-ca` is `/etc/ssl/certs/ca-certificates.crt` of the agent sandbox in both.
- **A container** (`docker run`) that calls a feed needs the same CA list. A bind mount of a sandbox file does not
  work on Azure (the engine is in another sandbox), so copy the file into the container before its start. This works
  on both backends:

  ```sh
  docker create --name app -e SSL_CERT_FILE=/tmp/sand-ca.crt -e NODE_EXTRA_CA_CERTS=/tmp/sand-ca.crt <image> dotnet restore
  docker cp /etc/ssl/certs/ca-certificates.crt app:/tmp/sand-ca.crt
  docker start -a app
  ```

  An image that you build yourself can also take the list in a step (`COPY` it from the build context into
  `/usr/local/share/ca-certificates/` and run `update-ca-certificates`), but then it is in a layer of the image: do
  that only in an image that does not leave the sandbox.

### The mirror of the builder image

The image of the builder comes from Docker Hub by default (`moby/buildkit@sha256:0d706fe3...`, `BUILDKIT_IMAGE` in
`src/docker-broker/builder.ts`). A deployment can keep a copy in its own registry: the profile option
`"buildkitMirror": true` (flag `--buildkit-mirror`). Then:

- The job `image` of `deploy-poc.yml` copies the image with `docker buildx imagetools create` (manifests and layers,
  no build, no ACR Task) to `ghcr.io/<owner>/moby/buildkit:v0.35.2-rootless`, once, and checks that the copy has
  the same digest (the sha256 of the raw manifest). `--build local` does the same from the computer of the operator
  (`copyBuildkitImage` in `scripts/images.ts`).
- The deploy gives the service `SAND_DOCKER_BUILDKIT_IMAGE=ghcr.io/<owner>/moby/buildkit@<digest>` (bicep
  `buildkitImage`). The control plane puts it in the start frame of each dial of a Docker host (exec tunnel) and in the
  arguments of the relay server (relay tunnel); the bridge checks that it is an image by digest and gives it to the
  broker (`SAND_BROKER_BUILDKIT_IMAGE`).
- The broker pulls the mirror first. When the engine cannot pull it, and the mirror has the digest of the pinned
  image, the broker pulls the pinned image of Docker Hub (`builderImages`). The builder is the same either way: the
  settings hash of the builder counts the digest, not the registry, so a fallback does not make the builder again.
  Another image (another digest) has no fallback.

Since recipe 29 the Azure Docker host pulls neither: it loads the builder image from the archive in the base image
("The preloaded builder image"), also with the egress `deny`. The mirror counts only where there is no archive (the
Docker backend, a Docker host with an older disk image, or another image). Not verified: the Docker host pulls with no
registry credential, and a Docker host with the egress `deny` reaches only the hosts of its rules, so a pull of the
mirror can fail on Azure (a GHCR package that is not public, or no rule for `ghcr.io`); the builder then
comes from Docker Hub, as without the mirror.

### Network namespaces in the builder

BuildKit runs a step with `RUN --network=none`, and each `# syntax=` frontend (a frontend container has the network
`none`), in a new network namespace with only a loopback device. 0.26.0 refused that (`unshare` and `clone` with
`CLONE_NEWNET`), so both failed with `exit code: 1` and no message (the POC with 0.26.0). Since recipe 29 the seccomp
profile of the builder allows `unshare` and `clone` with any namespace flag (`clone3` stays refused, as in the default
profile of the engine: glibc then falls back to `clone`).

Why a network namespace does not open a way out:

- The namespace is made by a process in the user namespace of rootlesskit, so it belongs to that user namespace. In it
  the process has `CAP_NET_ADMIN` over the new namespace only. A new network namespace has a loopback device and
  nothing else: no route, no interface to another namespace.
- To link it to the outside a process needs a device in the network namespace of the container (a veth pair, a
  macvlan), and that needs `CAP_NET_ADMIN` in the container's network namespace, which belongs to the user namespace
  of the engine (not of rootlesskit). The builder has no capability there (no `CapAdd`, no privilege).
- A step can also bring its own user-mode network (slirp4netns or pasta, as rootlesskit can): that relays through a
  socket in the namespace of the container, so its packets leave on the sandbox network, to the same egress as any
  other step (the proxy, or the internal network with no route out).
- The network modes are pinned. buildkitd runs `--oci-worker-net=host`: the default network of a step is the network
  of buildkitd (the container, on the sandbox network), and `none` is the new empty namespace. No CNI bridge (the
  image has the CNI plugins; only `--oci-worker-net=cni` or `bridge` uses them). rootlesskit runs `--net=host
  --port-driver=none` (its defaults, set in the entrypoint so a later image cannot change them): no slirp4netns or
  lxc-user-nic of its own, no port forward. `RUN --network=host` needs the entitlement `network.host`, which
  buildkitd refuses.
- What it costs: a step can reach the kernel's network code for a namespace it owns (nf_tables, virtual devices such
  as veth, bridge or tun inside that namespace). That is kernel attack surface that the profile closed before: a
  kernel bug there could be a way out of the container. The same holds for any rootless container engine and for
  `unshare -rn` on a desktop. The builder runs with no privilege, in its own container, with the limits of the sandbox,
  on the Azure Docker host in a sandbox of its own.

CI checks it (`test/buildkit-engine.test.ts`): a Dockerfile with `# syntax=docker/dockerfile:1.29.0@sha256:...` and a
step `RUN --network=none` that sees one network device and where `curl` to Docker Hub fails.

### The preloaded builder image

The Azure Docker host uses the base image, so the base image has the builder image as an archive
(`/usr/local/lib/sand/buildkit-image.tar.gz`, recipe 29): the stage `buildkit-image` of `images/base/Dockerfile`
copies `moby/buildkit@sha256:0d706fe3...` (the digest of `BUILDKIT_IMAGE`) for linux/amd64 with skopeo, which checks
the index, the manifest and each layer against the digests, and writes a `docker load` archive with the name
`sand-builder.invalid/moby/buildkit:v0.35.2-rootless` (`BUILDKIT_LOCAL_IMAGE`). `test/dockerfiles.test.ts` checks that
the stage and the broker name the same digest, name and path.

- `sand-docker-dial` gives the broker the path (`SAND_BROKER_BUILDKIT_ARCHIVE`; `SAND_DIAL_BUILDKIT_ARCHIVE` changes
  it, empty for none). When the builder image has the pinned digest (from Docker Hub or the mirror), the broker looks
  for the local name; when the engine does not have it, it loads the archive (`POST /images/load`), once per engine.
  The builder then runs the local name, and the engine does not contact a registry. The settings hash counts the
  digest, so a builder made from a pull is not made again.
- The name is in the domain `.invalid`: no registry has it, so no pull can replace it, and it is outside the
  namespace of each sandbox (`sand.invalid/<id>/`), so an agent cannot tag, load or remove it.
- With no archive, a failed load, or another image (`SAND_BROKER_BUILDKIT_IMAGE` with another digest), the broker
  pulls as before. The Docker backend has no archive: it pulls.
- The archive is 123 MB (gzip) in the disk image of each sandbox (one disk image); an agent sandbox does not use it.
- `docker images` in a sandbox does not list the builder image (the pinned image, its mirror or the local name).

`# syntax=` frontends are pulled by buildkitd, not preloaded: with the egress `deny` they need the hosts of Docker
Hub. A public Docker Hub feed with `default: true` opens them (docs/package-feeds.md); with no such feed, use a
Dockerfile with no `# syntax=` line (the built-in frontend has the heredocs, `COPY --link` and the `RUN --mount`
kinds).

### The local registry of the sandbox

`docker build -t mybase -f Dockerfile.base .` and then a build with `FROM mybase` work as on a laptop (since recipe 30).
Before, the builder (a remote buildkitd) did not read the images of the engine and looked for
`docker.io/library/mybase`.

**Design: a read-only registry served by the broker** (`src/docker-broker/registry.ts`), from the images of the
engine in the namespace of the sandbox, that the builder asks first:

- **The builder configuration.** The broker puts `/etc/sand-buildkitd.toml` in the builder before its start
  (`--config`), with the local registry (plain HTTP) as the first mirror of each host of `REGISTRY_MIRRORS`
  (`src/docker-broker/builder.ts`): `docker.io`, `ghcr.io`, `mcr.microsoft.com`, `quay.io`, `gcr.io`,
  `public.ecr.aws`, `registry.k8s.io`, `localhost` and `localhost:5000`. buildkitd asks the mirror, then the host of
  the name: a 404 of the mirror (or no answer) goes on to the host. So the order is the one of a laptop: a local image
  with that name wins; else the registry of the name (Docker Hub, MCR, a feed through the egress proxy). The ACR
  `buildkitMirror` is not in this order: it is the image of the builder itself, which the engine pulls (or the
  preloaded archive), not a `FROM` image.
- **The names.** buildkitd adds the query parameter `ns=<host>` to each request to a mirror. The registry resolves
  `<ns>/<name>:<tag>` to `sand.invalid/<sandbox>/<name>:<tag>` with the rules of "Image names" (`myorg/app:1` on
  docker.io is `sand.invalid/<id>/myorg/app:1`, `ghcr.io/x/y:dev` is `sand.invalid/<id>/ghcr.io/x/y:dev`,
  `localhost:5000/app` is `sand.invalid/<id>/localhost__5000/app`), and answers only when the engine has that exact
  tag (`isOwnImage`). Thus each name that `docker build -t`, `docker tag`, `docker load`, `docker commit` or Compose
  wrote in the sandbox is there at once, with no push: the registry reads the engine at each manifest request.
- **The content.** At the first request for an image ID, one `docker save` of it (`GET /images/{id}/get`, an OCI
  layout since Docker Engine 25, from the classic and from the containerd image store) goes into a cache folder:
  each blob is checked against its digest and kept as `blobs/sha256/<hex>`; then the registry serves the manifest of
  `index.json`, and each blob of that image (a `Range` too). The next requests and builds read the cache, not the
  engine: a save is per image ID, not per request. The cache has a cap (`SAND_BROKER_REGISTRY_CACHE_MB`, 8 GB by
  default; the least recently used images go first), and a new start of the broker empties it. Docker backend: the
  socket volume of the placement (`/sand-socket/registry`; the agent's containers mount only the socket file of that
  volume). Azure: the state folder of the Docker host (`/run/sand-docker/registry`).
- **Where it listens.** Docker backend: in the broker container (its only network is the sandbox network), port 5000;
  the builder reaches it at `sand-docker:5000` (`sand-docker` is already in `NO_PROXY`). Azure Docker host: the broker
  is a program of the Docker host; the registry listens on the gateway address of the sandbox network (the bridge of
  the Docker host), port 5000, and the builder uses that address. The broker adds the host to `NO_PROXY` and
  `no_proxy` of the builder when the sandbox has a proxy, so buildkitd reaches it directly.

Why not a registry container (the fallback of the decision): a `registry` image per sandbox would need a pinned and
preloaded image, a push after each build, tag and load (a copy of each image, and a classic engine push from the
engine host, which cannot reach a container on an internal sandbox network), and its own lifecycle. The facade has
no extra container, no push, no pull in mode `deny`, and is always in sync with `docker images`.

**Isolation.**

- Only the builder of the sandbox: the registry answers 403 to each address that is not the address of the container
  `sand-builder-<sandbox>` (with the label `sand.builder=<sandbox>`) on the sandbox network, read from the engine. On
  the Docker backend the registry is on the sandbox network only; on Azure each Docker host is of one sandbox, and the
  address check also refuses another container or a peer of the Docker host. The address cannot be forged: an answer
  goes to the real owner of the address.
- Only the namespace of the sandbox: a tag resolves only to `sand.invalid/<this sandbox>/...`; a host or path under
  `.invalid`, a shared name (a pull of any sandbox) and a name of another sandbox get 404. A manifest or blob by digest
  is served only when it is in the cache of this broker, which has only images of this namespace. So sandbox B never
  reads an image of sandbox A: its builder asks its own registry, which looks only in namespace B, and the registry of A
  refuses B's address. A `FROM <a tag of A>` in B gets the answer of Docker Hub (`failed to resolve source metadata
  for docker.io/library/<name>:latest: ... not found`, or `pull access denied`), as on a laptop with no such image.
- No new way out: the registry is read-only (GET and HEAD; each other method gets 405) and reads only the engine; it
  makes no request to the network. A `RUN` step shares the network of buildkitd, so it can read the images of its own
  sandbox there, which the agent can read anyway (`docker save`).
- The shared names stay out on purpose: a pulled `alpine` is a cache of the registry, and `FROM alpine` reads the
  registry as before (with the egress `deny` it needs a feed, as `docker pull`). To build from a pulled image with no
  registry, tag it: `docker tag alpine mybase` and `FROM mybase`.

**Behaviour.**

- `--pull`: buildkitd resolves the name again, and the mirror still comes first, so a local image still wins (a laptop
  with the `docker` driver skips local images with `--pull`). To read the registry, remove the local tag
  (`docker rmi mybase`) or use another name.
- `--no-cache`: the steps run again; `FROM` resolves as without it (the local image wins). A re-tag is seen at the next
  build: the registry reads the engine at each manifest request.
- A digest (`FROM mybase@sha256:...`): served from the cache when the registry has served that image; else the
  registry of the name.
- Covered names: each name on a host of `REGISTRY_MIRRORS` (the short Docker Hub names first). Not covered: other hosts
  (`myregistry.example.com/app`, `localhost:5001/app`, a feed host): buildkitd.toml has no wildcard host, so a mirror
  is per host. Use a short name or a covered host for a local image, or a named context.
- Existing builders: the settings hash of the builder counts the configuration file, the `--config` flag and
  `NO_PROXY`, so each builder is made again once at its next build; its cache volume stays.
- With no `SAND_BROKER_REGISTRY_LISTEN` (an older control plane or Docker backend), or when the registry cannot start
  (the broker logs `no local registry`), the builder has no mirror and the builds work as before.

### Errors of the builder

buildx (remote driver, `docker-container://sand-builder`) reaches the builder with
`docker exec -i sand-builder buildctl dial-stdio`. When that exec fails, the docker CLI writes the error on its stderr,
which buildx keeps only in its debug log, and the BuildKit client retries a broken connection until its 20 s deadline:
0.26.0 showed `[internal] waiting for connection: context deadline exceeded` and no reason.

Since recipe 29 the broker answers a builder that cannot run (the image cannot be pulled or loaded, the AppArmor
profile is missing, the start fails) with an exec of its own:

- The inspect of `sand-builder` answers 200 with the message in `State.Error`; the exec create answers an exec ID of
  the broker (`sand-builder-failed-...`), and the engine gets nothing.
- Its start writes the message on stderr. For an exec with stdin (buildx), stdout is a small HTTP/2 server
  (`src/docker-broker/dial-error.ts`) that answers each gRPC request with the status `FAILED_PRECONDITION` and the
  message. The BuildKit client does not retry that status, so buildx shows the message at once. A `docker exec`
  with no stdin gets the message only.
- The inspect of the exec answers the exit code 1.

CI checks it with a builder image that no registry has (a digest of zeros). buildx shows:

```
ERROR: failed to build: FailedPrecondition: sand: the BuildKit builder of the sandbox needs the image moby/buildkit@sha256:0000000000000000000000000000000000000000000000000000000000000000, and the engine cannot pull it: manifest for moby/buildkit@sha256:0000000000000000000000000000000000000000000000000000000000000000 not found: manifest unknown: manifest unknown
```

It shows at once (the step `[internal] waiting for connection` fails with the same text), not after 20 s.

### A slow start of the builder

Found by the Azure E2E of 0.28.0: the first `docker build` of a sandbox whose Docker host was cold failed with
`[internal] waiting for connection: context deadline exceeded`; a `docker buildx inspect --bootstrap` first, or a
second build, worked. The build makes the builder (the load of the preloaded image, the volume, the container, the
start of rootless buildkitd), and on a Docker host that has just started that takes longer than buildx waits:

- The BuildKit client of buildx (grpc-go) gives the connect of `buildctl dial-stdio` 20 s, and that connect needs the
  HTTP/2 handshake of the server (its SETTINGS frame). Until recipe 30 the inspect and the exec create of the dial
  waited for the builder (the broker made it there), so no byte came back before the builder ran.
- When the first connect fails, buildx bootstraps the builder: it waits for its workers with a fixed 20 s deadline
  (`driver.Bootstrap` of buildx, no setting). A start that takes more than about 40 s in all fails.

Since recipe 31 the broker holds the dial instead (`src/docker-broker/broker.ts`, "the held dial"):

- When the builder must be made, the inspect of `sand-builder` answers at once (the container is there, not running),
  and the exec create answers an exec ID of the broker (`sand-builder-starting-...`). The engine gets the requests of
  the start only. A builder that only waits for a start (it is there and stopped) is not held: that is fast.
- The start of that exec answers 101 at once, and stdout gets the SETTINGS frame of an HTTP/2 server
  (`h2Settings`, `src/docker-broker/dial-error.ts`): the gRPC connect of buildx is done, and its first request
  (`ListWorkers`, which has no deadline) waits. The broker keeps each byte of the client.
- When the builder runs, the broker makes the real exec of `buildctl dial-stdio` in the builder, starts it, gives it
  the kept bytes, and then pipes both ways. buildkitd sends its own SETTINGS; the broker takes out the ACK of the
  client for the SETTINGS of the broker (`SettingsAckFilter`), so buildkitd gets a normal client preface. The exec
  inspect answers from the engine, with the ID of the broker.
- When the start fails, the dial gets the answer of "Errors of the builder" (the `sand:` message on stderr, and
  `FAILED_PRECONDITION` for each gRPC request), and a later inspect has the message in `State.Error`.
- A second request during the start joins the same start (it does not queue behind it).

So the first build works with no step of the person and with no warm-up of the Docker host at each sandbox start
(rejected: the Docker host costs while it runs, and most sandboxes do not build). Another option was a longer deadline
(not a setting of buildx).

With recipe 31 alone the held dial started when the broker answered: the cold start of the Docker host itself (the
tunnel waits for the Docker host and its broker) still counted in the 20 s of the first connect. Since recipe 32 the
tunnel client of the sandbox (`sand-docker-tunnel`, `src/docker-host/tunnel.ts`) holds the dial too, in front of the
Docker host (`src/docker-host/held-dial.ts`):

- The tunnel reads the head of the first request of each connection (the Docker API is plain HTTP on
  127.0.0.1:2375). It answers here only the requests of the dial of buildx, and only while the Docker host does not
  answer: the ping (`/_ping`, with the API version of the last ping of the broker, else 1.52, the API of Docker 29),
  the inspect of `sand-builder` (there, not running), the exec create of `buildctl dial-stdio` (the command that the
  broker checks, with stdin; an exec ID of the tunnel, `sand-dial-held-...`), its inspect and its start. Each other
  request (a `docker exec` of a person too) waits for the Docker host, as before.
- "Does not answer": the connection of the tunnel has no "ready" yet (the exec tunnel: the control plane sends it when
  the port in the Docker host is connected; the relay: the connection is there). A request waits up to 1.5 s for it
  (less than the 2.5 s of the first ping of the docker CLI); after one such wait with no answer, the next requests of
  the dial are answered at once until a connection is ready. A Docker host that runs is never answered for.
- The start answers 101 at once with the SETTINGS frame of an HTTP/2 server, and the tunnel keeps each byte of the
  client. When the Docker host answers, the tunnel sends the exec create of the client to the broker and starts that
  exec with the header `X-Sand-Dial: answered`, then gives it the kept bytes and pipes both ways. The broker holds it
  as above if the builder must be made.
- The hold has a limit of 5 minutes. A Docker host that cannot start, an exec that the broker refuses, or the end of
  the limit gives the answer of "Errors of the builder": the `sand:` message on stderr and `FAILED_PRECONDITION`.
- The Docker host still starts at the first connection (the control plane starts it for the tunnel; the closed
  connection of an answered request does not stop that). No warm-up at the sandbox start.

The two layers never send two SETTINGS frames or take out two ACKs. The layer that sends the SETTINGS takes out the ACK
of the client for it (`SettingsAckFilter`):

- The tunnel answered the start: it sent the SETTINGS and takes out its ACK. Its start to the broker has
  `X-Sand-Dial: answered`, so the broker sends no SETTINGS (also not in the answer of a failed builder) and takes
  out nothing. buildkitd gets the client preface with no ACK; the ACK for the SETTINGS of buildkitd goes on.
- The Docker host answered (it runs): the tunnel passes the bytes, and the broker holds as in recipe 31.
- A broker of recipe 31 (a Docker host not made again yet) does not know the header: it sends its own SETTINGS and
  takes out the first ACK that it sees. The client sends its ACKs in the order of the SETTINGS frames, so the tunnel
  takes out the ACK of its own SETTINGS and the broker the ACK of its own; buildkitd still gets no ACK. No double
  filter.

What remains: a Docker host (and its builder) that takes more than 5 minutes fails with the `sand:` message. The docker
CLI of the dial must reach the tunnel (`DOCKER_HOST=tcp://127.0.0.1:2375`); the Docker backend has no tunnel, and its
broker answers at once. buildx must dial with `docker exec -i sand-builder buildctl dial-stdio` (the builder `sand` of
`/etc/sand-env`); another builder of the person is not held.

CI (`buildkit`, sandbox E) puts a slow engine in front of the engine: it delays the start of the builder container by
45 s (more than 20 s and 20 s). The first `docker build` works, with no `context deadline exceeded`, and the delay was
there once. Sandbox F runs the tunnel client with the held dial (in the test process) in front of its broker; its fake
Docker host answers 50 s after the first connection. The first `docker build` works, and the tunnel held the dial
once. Unit tests (`test/docker-broker-buildkit.test.ts`) hold the start of the fake engine until the test opens it,
check the bytes that buildkitd gets, and run both layers together; `test/docker-tunnel-held-dial.test.ts` checks the
tunnel (the exec tunnel and the relay, a Docker host that runs, a failed start, the limit, a broker of recipe 31).

### Tested on a real engine (CI)

The job `buildkit` of `.github/workflows/ci.yml` (`test/buildkit-engine.test.ts`, `SAND_TEST_BUILDKIT=1`) runs the
broker in front of the engine of the runner (`ubuntu-24.04`, AppArmor with the user namespace restriction), with the
Docker client of the base image (its pinned docker, compose and buildx), the egress proxy of Sand in mode allow-list
for sandbox A, and a second sandbox B with an open network. It checks `/etc/sand-env` (no output, no connection), a
build with a cache mount, a heredoc, `COPY --link` and stages, `docker images` and `docker run` of the result, the
builder container (no privilege, the network, seccomp, AppArmor, limits, proxy), `docker compose build` and `up` of 2
services (one `FROM` the other through `additional_contexts`), the egress of the steps (allowed, refused with 403,
no direct way), the authority (pulls and a step), the refusals, and that sandbox B cannot reach the builder or the
images of sandbox A. Since recipe 29 also a `# syntax=` frontend with `RUN --network=none`, the `sand:` message of a
builder that cannot run (sandbox C), and the preloaded image (sandbox D: the archive of the stage `buildkit-image`,
loaded and run with no pull; `docker images` does not list it). Since recipe 30 also the local registry (each broker
serves it on the gateway of its network, as the Azure Docker host does): two plain builds, the second `FROM` the tag
of the first; `docker pull` and `docker tag` of alpine, then `FROM` the tag; a local `busybox:1.36` that wins over
Docker Hub; the Compose `FROM` with and without `additional_contexts`; and in sandbox B, `FROM` a tag of A fails with
the answer of Docker Hub, and a step of B that asks the registry of A is refused. Since recipe 31 also a slow start of
the builder (sandbox E: a slow engine in front of the engine delays the start of the builder container by 45 s): the
first `docker build` works. Since recipe 32 also a slow start of the Docker host (sandbox F: the tunnel client of the
sandbox with the held dial, and a Docker host that answers after 50 s): the first `docker build` works.

### Refused

- `--allow security.insecure` and `--allow network.host` (refused by buildkitd, no insecure entitlements), and
  `RUN --network=host` (the "host" of the builder is the sandbox network: no host network).
- A buildx `docker-container` or `kubernetes` builder: a container with privilege or with seccomp off is refused by
  the broker as before (`sand: privileged containers are not allowed`); the message names the builder `sand`.
- `/grpc` and `/session` (the BuildKit of the engine) and `POST /build?version=2`: refused, with a hint to the builder
  `sand`.
- A remote builder that the agent reaches on the network (`tcp://`): allowed by the egress of the sandbox, as any
  other network service; it is not a way around the egress.

### Rejected options

- **B, the BuildKit of the engine, with the broker in the gRPC stream.** The cache mount IDs come from the frontend
  inside the engine, so a `--mount=type=cache,id=x` of two sandboxes is one cache on a shared engine (the Docker
  backend), and the broker cannot rewrite them; the steps run on the network of the engine host, not the sandbox
  network; entitlements and exports are in gRPC messages. Safe on Azure alone (one engine per sandbox), not at parity.
- **The broker translates `/session`, the engine keeps the `docker` driver.** buildkitd has no `moby` exporter, and the
  translation is large and fragile.
- **The buildx `docker-container` driver, as is.** It needs a privileged container or seccomp off, made by the agent.
- **A rootful privileged buildkitd per sandbox.** An escape from a step on the Docker backend is root in the virtual
  machine of Docker Desktop of the person.
- **BuildKit's proxy network (`proxyNetwork`, new in 2026).** It intercepts TLS with an injected authority; the
  rootless behavior is not clear yet. A later option for the egress of steps.

### Limits

- `FROM <an image built in this sandbox>` resolves through the local registry of the sandbox since recipe 30 ("The
  local registry of the sandbox"), for the names on the hosts of `REGISTRY_MIRRORS`. Other hosts, and a shared
  (pulled) name with no tag of the sandbox, are read from their registry. A named build context still works (Compose
  `additional_contexts: { base: "service:base" }`, bake `contexts = { base = "target:base" }`).
- A loaded image has no `sand.broker` label: `docker image prune` (label filter) does not remove it; `docker rmi`
  does. A label on load would change the config of the image, thus the digests of the config, the manifest and the
  index, in the stream of the load: not a small change, left for later.
- `# syntax=` frontends are pulled from Docker Hub: with the egress `deny` they need a public Docker Hub feed with
  `default: true` ("The preloaded builder image"). `FROM` images too, as for `docker pull`.
- The preloaded image is linux/amd64 only (the Azure Docker host). The Docker backend pulls the builder image.
- The first build on a cold Docker host waits for the start of the Docker host and of its builder up to 5 minutes
  (the held dial, "A slow start of the builder"); a longer start fails with the `sand:` message.
- A `RUN` step or a container to a host that the proxy reads needs the secret line or the copy above (the authority).
  Not verified yet on Azure: that the authority of the Docker host is the authority of the agent sandbox (the log line
  of the check says it; the check adds it when it is not).
- A Docker host with an older disk image keeps the limits of its recipe until the control plane makes it again. The
  limits that are fixed: `RUN --network=none` and `# syntax=` frontends (`exit code: 1` before recipe 29), the pull of
  the builder image in mode `deny` (recipe 29), a builder error shown as `context deadline exceeded` (recipe 29), a
  feed that answered 401 to a step or a container on Azure (0.27.0: the Docker host gets the feed rules of its
  sandbox), `FROM` an image built or tagged in the sandbox (recipe 30), and the first build on a cold Docker host
  (recipes 31 and 32).

## Open items

1. The throughput and latency of the exec stream for the tunnel: a first measure with a fake is in "Slice 4:
   decisions"; a measure on Azure, against the relay, is in "The tunnel through a relay in the VNet (design)". (The port token is answered:
   a port accepts no service token, so the design uses no port.)
2. Workspace binds on Azure: refused in slice 4. A sync of the workspace to the Docker host can come later.
3. The cost of the Docker host sandbox, and its idle time.
4. The images cache: shared on the Docker backend (the host engine). A private registry mirror for pulls can come
   later (the local registry of the sandbox serves only the images of its namespace).
