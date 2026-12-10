# Spike: containers for the agent in a sandbox

Status: open. Two test rounds (2026-11-29, 2026-12-07) and a proposal; no decision and no product code.

## The need

An agent must often start containers: a database for the tests, a Compose stack for an app, or a build. Today Sand gives no way to do this. The base image has no container runtime, the Docker backend does not mount a Docker socket, and Sand has no operation for containers.

The behavior must be the same on Azure and on Docker, so that `sand move` keeps it.

## Test results (2026-11-29, Azure sandbox, base image recipe 10)

The workload: run `alpine`, container egress, a build, Compose with Postgres and nginx and a health check, a call from the agent to the published port, `psql` in a container, and `--memory 64m`.

| Runtime | Result |
|---|---|
| Docker Engine 29.1.3, root daemon through `sudo` | Each check passes (12 s) |
| Docker Engine 29.1.3, rootless (RootlessKit, slirp4netns) | Each check passes, but the memory limit is ignored (cgroup driver `none`) |
| Podman 4.9.3, rootless (CNI and netavark 1.4) | Run, egress and build pass. Compose networks fail. Limits are ignored |
| nerdctl 2.4.2, rootless | Each container fails at the CNI network step |
| Kiri 0.3.0 (`kiri-lite`), root | Run, Compose, port and limit pass. DNS in the container and the build fail (66 s) |

Facts about the Azure sandbox:

- It is a micro-VM with its own kernel (`6.12.115-adc.6`), a block disk, no seccomp filter, and PID 1 `tini` (no systemd).
- Root (through `sudo`) has the full capability set. User namespaces and overlay in a user namespace work.
- The kernel does not have `CONFIG_NETFILTER_XT_MATCH_COMMENT`, `XT_MATCH_MARK` or `XT_MATCH_MULTIPORT`. The CNI and netavark rules of Podman and nerdctl need `comment`. Docker does not.
- The default size is 2 CPUs, 4 GiB memory and a 20 GiB disk. The containers share it with the agent.
- Microsoft does not document nested containers as a feature of this sandbox. They work because root in the VM has the full capabilities.

The Docker backend was not tested: the local Docker Desktop engine did not answer.

## Options to investigate

1. Docker Engine in the sandbox (root daemon in the micro-VM). Works on Azure now. On the Docker backend it needs a VM boundary (for example Docker Sandboxes, `sbx`), because a plain container needs `--privileged`, which Sand must not use.
2. Sandbox-scoped containers: Sand starts extra containers for one sandbox through an explicit operation, and deletes them with the sandbox. The containers get the egress mode of the sandbox and no tokens. On Docker they can run on the private network of the sandbox. On Azure, it is not known if two sandboxes can reach each other.
3. Azure Container Instances serverless sandboxes (preview). They document nested containers through a CRI gateway API. Open: header or token injection in the egress, a Docker interface, cost, and the GA date.

## Do not

- Do not mount the host Docker socket into a sandbox. It gives root on the host and goes around the egress proxy and the token isolation. A broker socket (below) is the alternative.
- Do not ignore a limit or an egress mode with no error.

## Second round (2026-12-07)

The owner's goal: the agent uses the normal `docker` and `docker compose` commands, as a developer does, on both backends. Sand can hide how it runs them. The agent sandbox can then be smaller (1 CPU, 2 GiB), and the support containers have the life cycle of the sandbox.

### Test 1: a Docker API broker (Docker backend, Docker Desktop 28.5.1)

The prototype is [spike-containers-broker.mjs](spike-containers-broker.mjs), about 150 lines. The test is [spike-containers-broker-test.sh](spike-containers-broker-test.sh). The broker holds the engine socket and serves a socket of its own. The "sandbox" container mounts only the broker socket and has the plain `docker:cli` image.

The broker does these things:

- It reads one request on each connection and then pipes the bytes. Attach, exec and `logs -f` work. Both sockets need `allowHalfOpen`, because the CLI half-closes the hijacked connection.
- On `POST /containers/create`, it refuses `Privileged`, host PID/IPC/UTS/user/cgroup namespaces, the host network, bind mounts of host paths, devices, added capabilities and `unconfined` options. It adds the label `sand.sandbox=<id>`, caps each container at 1 CPU and 1 GiB, and puts the container on the network `sand-<id>`. It renames the CLI's `default` endpoint to that network.
- It adds the sandbox label filter to `GET /containers/json` (both filter forms: list and map). It refuses a container or an exec instance of another sandbox with "no such container".
- It refuses the swarm, plugin, service, secret and node APIs.

Results: each check passed.

| Command in the sandbox | Result |
|---|---|
| `docker run --rm alpine echo ...` | Output comes back |
| `docker run --privileged`, `-v /:/host`, `--network host`, `--pid host` | Refused with a clear message |
| `docker compose up -d --wait` (Postgres with a health check, nginx `depends_on` healthy) | Both healthy |
| `docker compose exec -T db psql -c 'select 1'` | Answers |
| `docker compose run web wget http://web` | Service names resolve |
| `docker build`, then `docker run` of the image | Works |
| `docker ps` | Only the containers of the sandbox |
| `docker logs <other>` | "no such container" |
| `docker compose down -v` | Removes the volume and the network |

Gaps of the prototype:

- Named volumes are not scoped. A sandbox can mount a volume of another sandbox by its name. The broker must add a prefix or a label check.
- The containers do not use the egress mode of the sandbox. On Docker, the sandbox network must be `internal` with the egress proxy of the sandbox as the only way out.
- A bind mount of the workspace (`.:/app`, common in Compose files) is refused. The broker can translate a path in the workspace to the workspace volume of the sandbox.
- The agent cannot use `localhost:<published port>` yet. A small forwarder in the sandbox must listen on the published ports.
- The delete of a sandbox must delete its containers, volumes, networks and images by the label.

### Test 2: separate sandboxes for the containers (Azure, `aca 1.0.0-preview.5`)

| Question | Answer |
|---|---|
| Private network between two sandboxes | **No.** Each sandbox has the same address `169.254.0.2/24` behind its own gateway. There is no DNS name. Each sandbox leaves through a different public IP, and the public IP of B refuses A. |
| Expose a port | **HTTP(S) only**, `https://<id>--<port>.<region>.adcproxy.io`. Raw TCP gets 400 or 502. The CLI `aca sandbox port add` makes the port **anonymous by default** (requirement ID-7 forbids this). Entra auth (`entraId.tenantIds`) works, and the URL then returns 401 with no token. We did not find which token audience it accepts. |
| WebSocket through the port | **Yes.** After `101`, raw bytes pass in both directions. Handshake 49 ms, then 2.3 ms median round trip from A to B. A TCP tunnel over WebSocket is possible. |
| Start from a public OCI image | **Yes.** `aca sandboxgroup disk create --image docker.io/library/redis:7-alpine` was ready in 6 s. A sandbox from it reached Running in 1.8 s, and the image CMD ran (`redis-cli ping` gives `PONG`). |
| Sizes | CPU is n × 250m (0.25 to 16). Memory is at most 2 GiB per core. The disk is at most 20 GiB per core. 1 CPU/2 GiB, 0.5/1 GiB and 0.25/512 MiB start in about 2 s. |
| Stop and resume (1 CPU) | Stop 3.1 s. Resume 1.4 s, then 1.0 s to the first exec. `uptime` showed a fresh boot. |

Finding for Sand: `azure.ts` always asks for a 20 GiB disk. Below 1 CPU the API refuses it, so a smaller sandbox needs a disk size that follows the CPU.

### Conclusion and proposal

On Azure, sandboxes have no private network. Each container in its own sandbox would need an authenticated WebSocket tunnel for each connection, between the agent and each service and between the services. That is a large amount of new code for each Compose feature.

The proposal is the same surface on both backends: **a Docker broker socket in the sandbox, and a Docker host outside the agent sandbox.**

1. In each sandbox, `DOCKER_HOST` points to a socket of Sand. The agent runs `docker` and `docker compose` as usual.
2. **Docker backend:** the broker runs in the control plane, outside the sandbox. It applies the policy above to the local engine. Each sandbox gets its own `internal` network with the egress proxy.
3. **Azure backend:** at the first `docker` call, Sand starts one **Docker host sandbox** for the agent sandbox. It has root `dockerd` (round 1: each check passed), a size of its own, the egress policy of the agent sandbox, and the same life cycle (stop, resume, delete). The agent sandbox reaches it through **one** WebSocket tunnel through an Entra-protected port. The tunnel carries the Docker API and the published ports to `localhost`. Compose networks, builds and service names work in the Docker host, because it is a normal Docker engine.
4. The agent sandbox default can then go to 1 CPU / 2 GiB. A sandbox with no Docker use pays nothing more.

Open items before an ADR:

- Which token the Entra-protected port accepts, and how the tunnel in the agent sandbox gets one without a credential in the sandbox. Sand can give it through the egress proxy, as for the other tokens.
- The build context and workspace bind mounts on Azure: the Docker host does not have the agent's files. A sync of the workspace, or `docker build` with the context sent through the API (it works through the broker), can be enough.
- The cost of a second sandbox while the agent waits. The Docker host can stop when no container runs.
- A test of the same shape with a real project (Compose with Postgres, plus the project tests) at 1 CPU / 2 GiB for the agent sandbox.

### Test 3: port authentication (Azure, 2026-12-07)

The question: can a service (not a person) call an Entra-protected port of a sandbox?

- With no token, the port answers `401` with `WWW-Authenticate: Bearer realm="centralus.adcproxy.io"` and no resource or authority. With `Accept: text/html` it redirects to `auth.centralus.adcproxy.io/auth/entra`, then to a user sign-in (code flow, `scope=openid profile email`, a client of the platform that is not in our tenant). The sign-in leaves a session cookie.
- Bearer tokens for `https://management.azuredevcompute.io`, `https://management.azure.com` and the client of the sign-in all get `401`. Entra issues no token for the `adcproxy.io` hosts. Tokens in a query, a cookie or other headers also get `401`.
- The port auth fields are `anonymous`, `entraId {enabled, tenantIds, emails, emailSuffixes, objectIds}` and `github {enabled, usernames, usernameSuffixes}`. Unknown fields (`clientIds`, `audiences`) are dropped. `sourceCidrs` alone is refused.
- An egress rule of the calling sandbox with `Transform` and `Set Authorization` adds the header (the decisions log shows the rule), also on a WebSocket upgrade. The port still refuses the token.

Conclusion: a sandbox port has no authentication for a service. Only a person in a browser, or anonymous access (ID-7 forbids it). The design therefore sends the tunnel through the control plane and the exec stream of the Docker host sandbox, with no port.
