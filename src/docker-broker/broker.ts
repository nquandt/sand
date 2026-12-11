/**
 * sand-docker-broker: the Docker Engine API of one sandbox (docs/docker-design.md). The agent in the sandbox runs the
 * normal `docker` and `docker compose` commands with DOCKER_HOST at this broker. The broker holds the engine socket;
 * the sandbox does not. It forwards each request to the engine with a policy:
 *
 * - The names of the containers, volumes and networks of the sandbox get the prefix `sand-<sandbox>-` in the engine.
 *   The broker adds it to the requests and removes it from the answers, so two sandboxes can both have a Compose
 *   project "workspace" on one engine.
 * - Each container, volume and network of the sandbox gets the label `sand.sandbox=<sandbox>`. A list shows only
 *   them. A request for another object gets 404, as for an object that does not exist.
 * - A new container: no privileged mode, no host namespaces, no host paths, no devices, no added capabilities, no
 *   unconfined security options. CPU, memory and process limits. It joins the sandbox network, which gives it the
 *   egress of the sandbox, and gets the proxy variables. Host port bindings are removed and kept in the label
 *   `sand.publish`. A port with no host port (or 0) gets a free port of the port range of the sandbox. The port
 *   forwarder in the sandbox (forwarder.ts) reads them at `GET /sand/ports`, so `localhost:<port>` works there. The
 *   answers of inspect and list show these bindings, as a normal engine does (Testcontainers reads them).
 * - `GET /sand/ports` also gives the names of the running containers (names.ts): the router of the forwarder serves
 *   them at http(s)://<name>.sand.localhost. Of the labels that start with `sand.`, the agent may set only
 *   `sand.domain` and `sand.http.port`.
 * - A network of the agent is internal: the only way out for a container is the sandbox network.
 * - A bind of the engine socket (for example `-v /var/run/docker.sock:/var/run/docker.sock`, as Ryuk of
 *   Testcontainers asks) becomes a read-only mount of the scoped socket: a Unix socket that this broker serves, with
 *   the same policy and scope. The real engine socket never goes into a container.
 * - Swarm, services, nodes, secrets, configs, plugins, `system df`, the build cache prune of the engine and the BuildKit
 *   of the engine (`/grpc`, `/session`, `/build?version=2`: the broker cannot read its requests) are refused.
 * - BuildKit runs in the builder of the sandbox (builder.ts): a rootless buildkitd container `sand-builder` that the
 *   broker makes at the first use, on the sandbox network, with the limits and the proxy variables. The agent reaches
 *   it only with `buildctl dial-stdio` (the buildx remote driver); its cache is in its own volume. When the builder
 *   cannot run, the broker answers that exec itself with a gRPC error that buildx prints (dial-error.ts). While it
 *   starts (a new builder: the image, the container), the inspect and the exec answer at once, and the broker holds
 *   the dial (it answers the gRPC handshake, then gives the bytes to buildctl when the builder is there), so the 20 s
 *   connection deadline of buildx does not count the start. The image of the builder is not in the image list of the
 *   sandbox.
 * - `docker load`: the names of the archive go into the namespace of the sandbox on the way (load.ts).
 * - The local registry of the sandbox (registry.ts): a read-only registry for the builder only, of the images of the
 *   namespace of the sandbox; the builder asks it first, so `FROM <an image built or tagged here>` works.
 * - The events are of the sandbox only: the label filter of the engine, and each event is checked again.
 * - Images are of the whole engine. A name that the sandbox writes (build, tag, commit, import) goes into the namespace
 *   of the sandbox, and a name that it reads is of its namespace first (images.ts): no sandbox can put an image under
 *   a name that another sandbox runs.
 *
 * The file uses only Bun, the built-in modules, names.ts, images.ts, builder.ts (with seccomp-default.ts), load.ts,
 * registry.ts and dial-error.ts,
 * thus it compiles with no other file of sand.
 *
 * Settings (environment):
 * - SAND_BROKER_SANDBOX: the sandbox ID (required).
 * - SAND_BROKER_NETWORK: the sandbox network (required). SAND_BROKER_CREATE_NETWORK=1 makes it if it is missing.
 * - SAND_BROKER_LISTEN: "<port>" or "<host>:<port>" (default 2375), or a Unix socket path.
 * - SAND_BROKER_ENGINE: the engine socket (default /var/run/docker.sock), or "tcp://<host>:<port>".
 * - SAND_BROKER_ALLOW_FROM: optional, the addresses that may connect (commas). Other addresses get 403.
 * - SAND_BROKER_CPUS (default 2), SAND_BROKER_MEMORY_MB (default 2048), SAND_BROKER_PIDS (default 2048): the limits
 *   of one container.
 * - SAND_BROKER_ENV: optional, a JSON object of variables for each container (the proxy variables).
 * - SAND_BROKER_WORKSPACE_VOLUME: optional, the workspace volume of the sandbox. A bind of a path in
 *   SAND_BROKER_WORKSPACE_DIR (default /workspace) becomes a mount of this volume, with the same subpath. Without it,
 *   each bind of a path is refused.
 * - SAND_BROKER_EGRESS: "open" (default) or "closed" (the egress of the sandbox is not open). The policy no longer
 *   reads it: the BuildKit of the engine (whose steps run on the network of the engine) is refused in each sandbox.
 * - SAND_BROKER_BUILDKIT_IMAGE: optional, the image of the builder (default: moby/buildkit v0.35.2-rootless, by digest).
 *   A mirror of the default (the same digest at another name) falls back to the default when the engine cannot pull it.
 * - SAND_BROKER_BUILDKIT_ARCHIVE: optional, a `docker load` archive of the default builder image (the base image has
 *   it; sand-docker-dial gives it on an Azure Docker host): the broker loads it and runs it, with no pull.
 * - SAND_BROKER_BUILDKIT_KEEP_MB: optional, the build cache that the builder keeps (default 10240).
 * - SAND_BROKER_BUILDKIT_APPARMOR: optional, the AppArmor profile of the builder (default: `sand-builder` on a host
 *   that restricts unprivileged user namespaces, else `unconfined`; builder.ts).
 * - SAND_BROKER_BUILDKIT_CA: optional, the certificate authority (PEM) of the egress proxy of the sandbox: the builder
 *   trusts it for its pulls.
 * - SAND_BROKER_REGISTRY_LISTEN: optional, the local registry of the sandbox (registry.ts): "<port>" (all addresses),
 *   "<host>:<port>" or "gateway:<port>" (the gateway of the sandbox network). The builder has it as its first mirror, so
 *   `FROM <an image of this sandbox>` works. Not set: no local registry.
 * - SAND_BROKER_REGISTRY_ADDRESS: the address of the local registry for the builder ("<host>:<port>"; required with
 *   "<port>"; default the listen address). SAND_BROKER_REGISTRY_CACHE: its cache folder (default
 *   <tmp>/sand-registry-<sandbox>). SAND_BROKER_REGISTRY_CACHE_MB: the cap of the cache (default 8192).
 * - SAND_BROKER_PORT_RANGE: "<first>-<last>" (default 30000-32767), the host ports for a published port with no host
 *   port. The ports are in the sandbox (its own network namespace), not on the engine host.
 * - SAND_BROKER_BIND_REFUSAL: optional, the message for a bind of a path (the Azure Docker host has no workspace).
 * - SAND_BROKER_SOCKET_LISTEN: optional, the path of the scoped socket in the broker container. Any process that can
 *   open this file uses the broker as the sandbox (no SAND_BROKER_ALLOW_FROM), but not `GET /sand/ports`.
 * - SAND_BROKER_SOCKET_VOLUME and SAND_BROKER_SOCKET_FILE (default docker.sock): the engine volume that holds the
 *   scoped socket, and the name of the socket in it. Without the volume, a bind of the engine socket is refused.
 * - SAND_BROKER_SOCKET_PATHS: optional, more paths of the engine socket (commas), next to /var/run/docker.sock and
 *   /run/docker.sock: for example the socket path of the engine host.
 *
 * The objects that the broker makes have two labels: `sand.sandbox=<sandbox>` and `sand.broker=<sandbox>`. Only the
 * second one makes an object of the sandbox for the broker: the sandbox container and its volumes also have
 * `sand.sandbox`, and the agent must not see or change them.
 */
import { connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connectHalfOpen, listenHalfOpen, type HalfOpenSocket } from "./half-open.ts";
import { lookup } from "node:dns/promises";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { tmpdir } from "node:os";
import { hostNames, httpPort, LABEL_DOMAIN, LABEL_HTTP_PORT } from "./names.ts";
import { IMAGE_DOMAIN, isReserved, namespaceOf, NamespaceStream, ownEvent, parseImageName, sandboxImage, sandboxRepository, streamsImageNames, visibleImage, visibleImages } from "./images.ts";
import { BUILDER_APPARMOR_PROFILE, BUILDER_CA_DIR, BUILDER_CONFIG_DIR, BUILDER_CONFIG_FILE, BUILDER_NAME, BUILDKIT_DIGEST, BUILDKIT_LOCAL_IMAGE, type BuilderSettings, builderAppArmor, builderConfig, builderContainer, builderImages, certificateArchive, imageDigest, isBuilderImage, isCertificate, builderExec, builderName, DEFAULT_BUILDER, fileArchive, LABEL_BUILDER, LABEL_BUILDER_CONFIG } from "./builder.ts";
import { REGISTRY_CACHE_MB, startRegistry } from "./registry.ts";
import { GrpcRefusal, h2Settings, SettingsAckFilter, stdFrame } from "./dial-error.ts";
import { ChunkedBody, ChunkEncoder, LengthBody, LoadRefusal, LoadRewriter } from "./load.ts";

export const LABEL_SANDBOX = "sand.sandbox";
/** On each object that the broker makes. The broker sees only the objects with this label. */
export const LABEL_BROKER = "sand.broker";
export const LABEL_PORTS = "sand.publish";

export interface BrokerScope {
  sandbox: string;
  network: string;
  nanoCpus: number;
  memoryBytes: number;
  pidsLimit: number;
  env: Record<string, string>;
  /** The workspace volume of the sandbox, and the path of the workspace in the sandbox. */
  workspace?: { volume: string; dir: string };
  /** The egress of the sandbox is not open. */
  closed?: boolean;
  /** The host ports for a published port with no host port (first and last). Default DEFAULT_PORT_RANGE. */
  portRange?: [number, number];
  /** Optional: the message for a bind of a path (a Docker host with no copy of the workspace). */
  bindRefusal?: string;
  /**
   * The scoped socket: the engine volume with the socket that the broker serves, and the name of the socket in it.
   * `paths`: the paths of the engine socket that a bind can name (ENGINE_SOCKET_PATHS and more).
   */
  socket?: { volume: string; file: string; paths: string[] };
  /** The BuildKit builder of the sandbox (builder.ts). Default DEFAULT_BUILDER. */
  builder?: BuilderSettings;
}

/** The usual paths of the engine socket. A bind of one of them gets the scoped socket. */
export const ENGINE_SOCKET_PATHS = ["/var/run/docker.sock", "/run/docker.sock"];

/** The host ports for a published port with no host port. Below the Linux ephemeral range (32768 to 60999). */
export const DEFAULT_PORT_RANGE: [number, number] = [30000, 32767];

/** A published port of a container (the label `sand.publish`). `host` "" or "<a>-<b>": the broker picks the port. */
export interface PublishedPort {
  /** "<port>/<protocol>", for example "5432/tcp". */
  container: string;
  host: string;
}

/** The published ports in the label of a container (an empty list for a bad value). */
export function publishedPorts(labels: Record<string, string> | null | undefined): PublishedPort[] {
  try {
    const value = JSON.parse(labels?.[LABEL_PORTS] ?? "[]") as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((port): port is PublishedPort => typeof port?.container === "string" && typeof port?.host === "string");
  } catch {
    return [];
  }
}

/** "5432" is "5432/tcp". */
function portKey(port: string): string {
  return port.includes("/") ? port.toLowerCase() : `${port}/tcp`;
}

/** The refusal of a bind of a path. */
function pathRefusal(scope: BrokerScope, source: string, hint = ""): Refusal {
  if (scope.bindRefusal) return new Refusal(403, `sand: ${scope.bindRefusal} ("${source}")`);
  return new Refusal(403, `sand: bind mounts of paths are not allowed in a sandbox ("${source}"); use a named volume${hint}`);
}

/** The labels that start with `sand.` that the agent may set: the names of a container and its port for them. */
const AGENT_LABELS = new Set([LABEL_DOMAIN, LABEL_HTTP_PORT]);

/** The labels of a new object: the labels of the agent with no other `sand.` label, and the labels of the sandbox. */
function ownLabels(scope: BrokerScope, labels: unknown, extra: Record<string, string> = {}): Record<string, string> {
  return { ...agentLabels(labels), ...extra, [LABEL_SANDBOX]: scope.sandbox, [LABEL_BROKER]: scope.sandbox };
}

export class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// == Names

export function prefixOf(scope: BrokerScope): string {
  return `sand-${scope.sandbox}-`;
}

/** The engine name of an object of the sandbox. */
export function engineName(scope: BrokerScope, name: string): string {
  const clean = name.replace(/^\//, "");
  return clean.startsWith(prefixOf(scope)) ? clean : `${prefixOf(scope)}${clean}`;
}

/** The name that the sandbox sees. Names of other objects stay as they are. */
export function sandboxName(scope: BrokerScope, name: string): string {
  const slash = name.startsWith("/") ? "/" : "";
  const clean = name.replace(/^\//, "");
  if (clean === scope.network) return `${slash}bridge`;
  return clean.startsWith(prefixOf(scope)) ? `${slash}${clean.slice(prefixOf(scope).length)}` : name;
}

/** An engine ID (or a short one), not a name. */
export function looksLikeId(ref: string): boolean {
  return /^[0-9a-f]{12,64}$/.test(ref);
}

/** The engine reference of a container, volume or network that the sandbox names. */
export function engineRef(scope: BrokerScope, ref: string): string {
  return looksLikeId(ref) ? ref : engineName(scope, ref);
}

// == The container policy

/** The refusals of a new container. Each refused field and the reason (the refusal is `sand: <reason>`). */
const REFUSED_HOST_FIELDS: [string, (value: unknown) => boolean, string][] = [
  ["Privileged", (v) => v === true, "privileged containers are not allowed (for a BuildKit builder, use the builder \"sand\" of the sandbox: docker buildx use sand)"],
  ["PidMode", (v) => v === "host", "the host PID namespace is not allowed"],
  ["IpcMode", (v) => v === "host", "the host IPC namespace is not allowed"],
  ["UTSMode", (v) => v === "host", "the host UTS namespace is not allowed"],
  ["UsernsMode", (v) => v === "host", "the host user namespace is not allowed"],
  ["CgroupnsMode", (v) => v === "host", "the host cgroup namespace is not allowed"],
  ["NetworkMode", (v) => v === "host", "the host network is not allowed"],
  ["Devices", (v) => Array.isArray(v) && v.length > 0, "devices are not allowed"],
  ["DeviceRequests", (v) => Array.isArray(v) && v.length > 0, "device requests (GPUs) are not allowed"],
  ["DeviceCgroupRules", (v) => Array.isArray(v) && v.length > 0, "device cgroup rules are not allowed"],
  ["CapAdd", (v) => Array.isArray(v) && v.length > 0, "added capabilities are not allowed"],
  ["CgroupParent", (v) => typeof v === "string" && v !== "", "a cgroup parent is not allowed"],
  ["MaskedPaths", (v) => v !== undefined && v !== null, "a change of the masked paths is not allowed"],
  ["ReadonlyPaths", (v) => v !== undefined && v !== null, "a change of the read-only paths is not allowed"],
  ["OomKillDisable", (v) => v === true, "OomKillDisable is not allowed"],
  ["Runtime", (v) => typeof v === "string" && v !== "" && v !== "runc", "a runtime other than runc is not allowed"],
];

/** The volume drivers that a sandbox may use: the local driver with no options (a plain named volume). */
function isLocalDriver(driver: unknown): boolean {
  return driver === undefined || driver === null || driver === "" || driver === "local";
}

function hasEntries(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== "object" || Object.keys(value).length > 0);
}

/**
 * The driver and its options of a new volume (`POST /volumes/create`, a volume mount, `--volume-driver`). Only the
 * local driver with no options: options of the local driver mount a path of the engine host or a network share, and
 * another driver is a plugin of the engine.
 */
export function checkVolumeDriver(driver: unknown, options: unknown): void {
  if (!isLocalDriver(driver)) throw new Refusal(403, `the volume driver "${String(driver)}" is not allowed in a sandbox; use the local driver`);
  if (hasEntries(options)) throw new Refusal(403, "volume driver options are not allowed in a sandbox; use a plain named volume");
}

/** The labels of the agent with no label that starts with `sand.` other than AGENT_LABELS. */
function agentLabels(labels: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries((labels as Record<string, string> | null | undefined) ?? {}).filter(([key]) => !key.startsWith("sand.") || AGENT_LABELS.has(key)),
  );
}

/** A volume mount of the agent: no driver and no driver options (an anonymous volume too), no `sand.` labels. */
function volumeMount(mount: Record<string, unknown>): Record<string, unknown> {
  const options = mount.VolumeOptions as Record<string, unknown> | null | undefined;
  if (!options) return mount;
  const driver = options.DriverConfig as Record<string, unknown> | null | undefined;
  if (driver) checkVolumeDriver(driver.Name, driver.Options);
  return { ...mount, VolumeOptions: { ...options, ...(options.Labels ? { Labels: agentLabels(options.Labels) } : {}) } };
}

/**
 * The policy of `POST /containers/<id>/exec`: no privileged exec (it gives the process all capabilities and the
 * devices, as a privileged container). The user is not checked: a new container can run as any user (root too), with
 * the capabilities of the container. The exec API has no capability fields.
 */
export function planExec(spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.Privileged === true) throw new Refusal(403, "sand: a privileged exec is not allowed");
  return spec;
}

/**
 * The policy of `POST /containers/<id>/update`: the limits of the sandbox, as at the create (NanoCpus, Memory,
 * PidsLimit and MemorySwap at most the limit; "unlimited" is the limit), and the refused fields of a new container.
 * A value of 0 for NanoCpus or Memory is "no change". The CPU quota and period, and the real-time CPU fields, go (the
 * container has NanoCpus).
 */
export function planUpdate(scope: BrokerScope, spec: Record<string, unknown>): Record<string, unknown> {
  for (const [field, refused, reason] of REFUSED_HOST_FIELDS) {
    if (refused(spec[field])) throw new Refusal(403, `sand: ${reason}`);
  }
  const { CpuQuota: _quota, CpuPeriod: _period, CpuRealtimePeriod: _rtPeriod, CpuRealtimeRuntime: _rtRuntime, ...rest } = spec;
  const capped = (value: unknown, limit: number, zeroIsNoChange: boolean): number => {
    const number = Number(value);
    if (zeroIsNoChange && number === 0) return 0;
    return number > 0 ? Math.min(number, limit) : limit;
  };
  const body: Record<string, unknown> = { ...rest };
  const present = (field: string) => spec[field] !== undefined && spec[field] !== null;
  if (present("NanoCpus")) body.NanoCpus = capped(spec.NanoCpus, scope.nanoCpus, true);
  if (present("Memory")) body.Memory = capped(spec.Memory, scope.memoryBytes, true);
  // At the create MemorySwap is not set: the engine gives a swap of the memory, a total of twice the memory.
  if (present("MemorySwap")) body.MemorySwap = capped(spec.MemorySwap, 2 * scope.memoryBytes, true);
  if (present("PidsLimit")) body.PidsLimit = capped(spec.PidsLimit, scope.pidsLimit, false);
  return body;
}

/**
 * The driver options of a new network that a sandbox may set: each acts only inside the network. The other bridge
 * options reach the host: `com.docker.network.bridge.name` (an existing bridge of the host), the host binding address,
 * IP masquerade, the gateway mode (`routed` opens the network to the host), the trusted host interfaces.
 */
export const NETWORK_OPTIONS = new Set(["com.docker.network.driver.mtu", "com.docker.network.bridge.enable_icc", "com.docker.network.container_iface_prefix"]);

/**
 * The policy of `POST /networks/create`: the bridge driver, the options of NETWORK_OPTIONS, no IPAM driver, options or
 * fixed subnets (a subnet of the host network would take its route on the host), no swarm fields. The network is
 * internal (`Internal: false` of the agent does not win): the only way out of a container is the sandbox network.
 */
export function planNetwork(scope: BrokerScope, spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.Driver !== undefined && spec.Driver !== null && spec.Driver !== "" && spec.Driver !== "bridge") {
    throw new Refusal(403, `the network driver "${String(spec.Driver)}" is not allowed`);
  }
  if (spec.ConfigFrom || spec.ConfigOnly || spec.Ingress || spec.Attachable) throw new Refusal(403, "this network option is not allowed");
  if (spec.Scope !== undefined && spec.Scope !== null && spec.Scope !== "" && spec.Scope !== "local") {
    throw new Refusal(403, `the network scope "${String(spec.Scope)}" is not allowed`);
  }
  const options = spec.Options;
  if (options !== undefined && options !== null && !isPlainObject(options)) throw new Refusal(400, "the network options must be an object");
  for (const key of Object.keys(options ?? {})) {
    if (!NETWORK_OPTIONS.has(key)) throw new Refusal(403, `the network option "${key}" is not allowed in a sandbox`);
  }
  const ipam = spec.IPAM;
  if (ipam !== undefined && ipam !== null) {
    if (!isPlainObject(ipam)) throw new Refusal(400, "the IPAM of a network must be an object");
    if (ipam.Driver !== undefined && ipam.Driver !== null && ipam.Driver !== "" && ipam.Driver !== "default") {
      throw new Refusal(403, `the IPAM driver "${String(ipam.Driver)}" is not allowed`);
    }
    if (hasEntries(ipam.Options)) throw new Refusal(403, "IPAM options are not allowed in a sandbox");
    if (hasEntries(ipam.Config)) throw new Refusal(403, "a fixed subnet is not allowed in a sandbox (it can take a route of the host); the engine gives one");
  }
  return {
    ...spec,
    Name: engineName(scope, String(spec.Name ?? "")),
    // The only way out of a container is the sandbox network.
    Internal: true,
    Labels: ownLabels(scope, spec.Labels),
  };
}

// == Image names (images.ts)

function reservedName(name: string): Refusal {
  return new Refusal(400, `the image name "${name}" is reserved: the names under ${IMAGE_DOMAIN} are the image names of the sandboxes`);
}

/** The engine name of a name that the sandbox writes (`docker build -t`): in the namespace of the sandbox. */
export function writeImage(scope: BrokerScope, name: string): string {
  const parsed = parseImageName(name);
  if (!parsed || parsed.digest !== undefined) throw new Refusal(400, `"${name}" is not a valid image name with a tag`);
  if (isReserved(parsed)) throw reservedName(name);
  const engine = sandboxImage(scope.sandbox, parsed);
  if (!engine) throw new Refusal(400, `the image name "${name}" is too long`);
  return engine;
}

/** The `repo` and `tag` of a tag, a commit or an import: the repository in the namespace of the sandbox. */
function writeRepository(scope: BrokerScope, query: URLSearchParams): void {
  const repo = query.get("repo");
  if (!repo) return;
  const parsed = parseImageName(repo);
  if (!parsed || parsed.digest !== undefined) throw new Refusal(400, `"${repo}" is not a valid repository name`);
  if (isReserved(parsed)) throw reservedName(repo);
  const repository = sandboxRepository(scope.sandbox, parsed);
  if (!repository) throw new Refusal(400, `the image name "${repo}" is too long`);
  query.set("repo", repository);
  query.set("tag", query.get("tag") || parsed.tag || "latest");
}

/** A name that the sandbox reads: refused under IMAGE_DOMAIN (the namespace of another sandbox). */
function readImage(name: string): string {
  const parsed = parseImageName(name);
  if ((parsed && isReserved(parsed)) || name.toLowerCase().startsWith(`${IMAGE_DOMAIN}/`)) throw reservedName(name);
  return name;
}

/** The reference filters of an image list: each also matches the same name in the namespace of the sandbox. */
function addReferenceFilter(scope: BrokerScope, query: URLSearchParams): void {
  const raw = query.get("filters");
  if (!raw) return;
  const filters = JSON.parse(raw) as Record<string, string[] | Record<string, boolean>>;
  const references = filters.reference;
  if (!references) return;
  const patterns = Array.isArray(references) ? references : Object.keys(references).filter((key) => references[key]);
  const added = patterns.flatMap((pattern) => {
    const parsed = parseImageName(pattern);
    if (!parsed || parsed.digest !== undefined || isReserved(parsed)) return [];
    const repository = sandboxRepository(scope.sandbox, parsed);
    return repository ? [parsed.tag ? `${repository}:${parsed.tag}` : repository] : [];
  });
  if (Array.isArray(references)) references.push(...added);
  else for (const name of added) references[name] = true;
  query.set("filters", JSON.stringify(filters));
}

export interface ContainerPlan {
  body: Record<string, unknown>;
  /** The engine names of the named volumes that the container uses: each must be of the sandbox or new. */
  volumes: string[];
  /** The engine names of the networks other than the sandbox network: each must be of the sandbox. */
  networks: string[];
  /** The containers that the new container refers to (network or volumes of another container). */
  containers: string[];
  /** The published ports. A port with host "" (or a range) gets its host port in assignPorts. */
  ports: PublishedPort[];
  /** `-P`: each exposed port (of the container and of its image) gets a host port. */
  publishAll: boolean;
}

/**
 * A bind of a path in the workspace of the sandbox: a mount of the workspace volume with the same subpath (Docker
 * Engine 26 or later). Each other path is refused: it is a path of the engine host.
 */
export function workspaceMount(scope: BrokerScope, source: string, target: string, readOnly: boolean): Record<string, unknown> {
  const refused = pathRefusal(scope, source, scope.workspace ? `, or a path in ${scope.workspace.dir}` : "");
  if (!scope.workspace || source.includes("\\") || source.includes("\0")) throw refused;
  const dir = posix.normalize(scope.workspace.dir).replace(/\/$/, "");
  const path = posix.normalize(source).replace(/\/$/, "");
  if (path !== dir && !path.startsWith(`${dir}/`)) throw refused;
  const subpath = path.slice(dir.length + 1);
  return {
    Type: "volume",
    Source: scope.workspace.volume,
    Target: target,
    ReadOnly: readOnly,
    ...(subpath ? { VolumeOptions: { Subpath: subpath } } : {}),
  };
}

/**
 * A bind of the engine socket: a read-only mount of the scoped socket (a file in the socket volume, Docker Engine 26
 * or later), at the same target. Null: the source is not a path of the engine socket. With no socket volume, a bind
 * of the engine socket is refused.
 */
export function socketMount(scope: BrokerScope, source: string, target: string): Record<string, unknown> | null {
  if (source.includes("\\") || source.includes("\0")) return null;
  const path = posix.normalize(source).replace(/\/$/, "");
  const paths = new Set([...ENGINE_SOCKET_PATHS, ...(scope.socket?.paths ?? [])].map((item) => posix.normalize(item)));
  if (!paths.has(path)) return null;
  if (!scope.socket) throw new Refusal(403, `sand: the engine socket ("${source}") is not available in this sandbox`);
  return { Type: "volume", Source: scope.socket.volume, Target: target, ReadOnly: true, VolumeOptions: { Subpath: scope.socket.file } };
}

/**
 * The endpoint of a container on the sandbox network: no fixed address and no alias that starts with "sand-". An
 * alias such as "sand-proxy" or "sand-sandbox" would take the requests of the sandbox, or the access to the broker.
 */
function sandboxEndpoint(endpoint: unknown): Record<string, unknown> {
  const { IPAMConfig: _ipam, IPAddress: _ip, GlobalIPv6Address: _ip6, ...rest } = (endpoint ?? {}) as Record<string, unknown>;
  const aliases = ((rest.Aliases as string[] | null | undefined) ?? []).filter((alias) => !/^sand-/i.test(alias));
  const { Aliases: _aliases, ...others } = rest;
  return { ...others, ...(aliases.length > 0 ? { Aliases: aliases } : {}) };
}

/** The policy of `POST /containers/create`. Throws a Refusal; else the changed body and the objects to check. */
export function planContainer(scope: BrokerScope, spec: Record<string, unknown>): ContainerPlan {
  const host = ((spec.HostConfig as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  for (const [field, refused, reason] of REFUSED_HOST_FIELDS) {
    if (refused(host[field])) throw new Refusal(403, `sand: ${reason}`);
  }
  const securityOpt = (host.SecurityOpt as string[] | undefined) ?? [];
  if (securityOpt.some((option) => /unconfined|label[:=]disable/i.test(option))) {
    throw new Refusal(403, "sand: unconfined security options are not allowed");
  }
  const sysctls = Object.keys((host.Sysctls as Record<string, string> | undefined) ?? {});
  if (sysctls.some((name) => !name.startsWith("net."))) throw new Refusal(403, "sand: only net.* sysctls are allowed");
  // `--volume-driver`: the driver of each volume that the engine makes for the container.
  checkVolumeDriver(host.VolumeDriver, undefined);

  const volumes: string[] = [];
  const containers: string[] = [];
  /** The binds of the workspace, as mounts of the workspace volume. */
  const workspaceMounts: Record<string, unknown>[] = [];
  const binds: string[] = [];
  for (const bind of (host.Binds as string[] | undefined) ?? []) {
    const [source, ...rest] = bind.split(":");
    if (source?.startsWith("/") && rest[0]) {
      const options = (rest[1] ?? "").split(",");
      workspaceMounts.push(socketMount(scope, source, rest[0]) ?? workspaceMount(scope, source, rest[0], options.includes("ro")));
      continue;
    }
    if (!source || source.startsWith("/") || source.startsWith(".") || source.includes("\\") || /^[A-Za-z]$/.test(source)) {
      throw pathRefusal(scope, String(source));
    }
    const name = engineName(scope, source);
    volumes.push(name);
    binds.push([name, ...rest].join(":"));
  }
  const mounts = ((host.Mounts as Record<string, unknown>[] | undefined) ?? []).map((mount) => {
    if (mount.Type === "bind" && typeof mount.Source === "string" && typeof mount.Target === "string") {
      return socketMount(scope, mount.Source, mount.Target) ?? workspaceMount(scope, mount.Source, mount.Target, mount.ReadOnly === true);
    }
    if (mount.Type === "bind" || mount.Type === "npipe" || mount.Type === "cluster") {
      throw pathRefusal(scope, String(mount.Source));
    }
    if (mount.Type === "volume") {
      const checked = volumeMount(mount);
      if (typeof mount.Source !== "string" || mount.Source === "") return checked;
      const name = engineName(scope, mount.Source);
      volumes.push(name);
      return { ...checked, Source: name };
    }
    return mount;
  });
  const volumesFrom = ((host.VolumesFrom as string[] | undefined) ?? []).map((entry) => {
    const [ref, mode] = entry.split(":");
    const name = engineRef(scope, ref!);
    containers.push(name);
    return mode ? `${name}:${mode}` : name;
  });
  const links = ((host.Links as string[] | undefined) ?? []).map((entry) => {
    const [ref, alias] = entry.split(":");
    const name = engineRef(scope, ref!);
    containers.push(name);
    return alias ? `${name}:${alias}` : name;
  });

  // Networks: the default network is the sandbox network; a named network is one of the sandbox.
  const networks: string[] = [];
  let networkMode = (host.NetworkMode as string | undefined) ?? "";
  const toEngineNetwork = (name: string) => {
    if (name === "" || name === "default" || name === "bridge" || name === scope.network) return scope.network;
    const engine = engineRef(scope, name);
    networks.push(engine);
    return engine;
  };
  const shared = networkMode.startsWith("container:");
  if (shared) {
    const name = engineRef(scope, networkMode.slice("container:".length));
    containers.push(name);
    networkMode = `container:${name}`;
  } else if (networkMode !== "none") {
    networkMode = toEngineNetwork(networkMode);
  }
  const networking = (spec.NetworkingConfig as { EndpointsConfig?: Record<string, unknown> } | undefined)?.EndpointsConfig ?? {};
  const endpoints: Record<string, unknown> = {};
  for (const [name, endpoint] of Object.entries(networking)) endpoints[toEngineNetwork(name)] = endpoint;
  // Each container is on the sandbox network: its way out (the egress of the sandbox), and the way in for the forwarder.
  if (!shared && networkMode !== "none") endpoints[scope.network] = sandboxEndpoint(endpoints[scope.network]);

  // Published ports: no binding on the engine host. The label keeps them for the forwarder in the sandbox. A port
  // with no host port (or 0) gets one in assignPorts, as an engine gives a random port.
  const portBindings = (host.PortBindings as Record<string, { HostIp?: string; HostPort?: string }[] | null> | undefined) ?? {};
  const ports: PublishedPort[] = [];
  for (const [containerPort, bindings] of Object.entries(portBindings)) {
    for (const binding of bindings ?? []) {
      const hostPort = (binding.HostPort ?? "").trim();
      ports.push({ container: portKey(containerPort), host: hostPort === "0" ? "" : hostPort });
    }
  }

  const env = [...((spec.Env as string[] | undefined) ?? [])];
  for (const [name, value] of Object.entries(scope.env)) {
    if (!env.some((entry) => entry.startsWith(`${name}=`))) env.push(`${name}=${value}`);
  }

  const nanoCpus = Math.min(Number(host.NanoCpus) || scope.nanoCpus, scope.nanoCpus);
  const memory = Math.min(Number(host.Memory) || scope.memoryBytes, scope.memoryBytes);
  const pids = Math.min(Number(host.PidsLimit) > 0 ? Number(host.PidsLimit) : scope.pidsLimit, scope.pidsLimit);
  const { CpuQuota: _quota, CpuPeriod: _period, MemorySwap: _swap, ...hostRest } = host;
  return {
    body: {
      ...spec,
      Env: env,
      // Always the label: a label of the image must not give ports.
      Labels: ownLabels(scope, spec.Labels, { [LABEL_PORTS]: JSON.stringify(ports) }),
      HostConfig: {
        ...hostRest,
        Binds: binds,
        Mounts: [...mounts, ...workspaceMounts],
        VolumesFrom: volumesFrom,
        Links: links,
        NetworkMode: networkMode,
        PortBindings: {},
        PublishAllPorts: false,
        NanoCpus: nanoCpus,
        Memory: memory,
        PidsLimit: pids,
      },
      ...(shared || networkMode === "none" ? {} : { NetworkingConfig: { EndpointsConfig: endpoints } }),
    },
    volumes: [...new Set(volumes)],
    networks: [...new Set(networks)],
    containers: [...new Set(containers)],
    ports,
    publishAll: host.PublishAllPorts === true,
  };
}

/**
 * Give each published port of a new container its host port, and write the label. `used`: the host ports of the
 * other containers of the sandbox ("<port>/<protocol>"). `imageExposed`: the exposed ports of the image (for `-P`).
 * A port with no host port gets the first free port of the port range of the sandbox; "<a>-<b>": of that range.
 */
export function assignPorts(scope: BrokerScope, plan: ContainerPlan, used: Iterable<string>, imageExposed: string[] = []): PublishedPort[] {
  const wanted = [...plan.ports];
  if (plan.publishAll) {
    const exposed = Object.keys((plan.body.ExposedPorts as Record<string, unknown> | undefined) ?? {});
    for (const port of [...exposed, ...imageExposed].map(portKey)) {
      if (!wanted.some((entry) => entry.container === port)) wanted.push({ container: port, host: "" });
    }
  }
  const taken = new Set(used);
  for (const entry of wanted) {
    if (/^\d+$/.test(entry.host)) taken.add(`${entry.host}/${entry.container.split("/")[1]}`);
  }
  const [first, last] = scope.portRange ?? DEFAULT_PORT_RANGE;
  const result = wanted.map((entry) => {
    if (/^\d+$/.test(entry.host)) return entry;
    const protocol = entry.container.split("/")[1]!;
    const range = /^(\d+)-(\d+)$/.exec(entry.host);
    const [from, to] = range ? [Number(range[1]), Number(range[2])] : [first, last];
    for (let port = from; port <= to; port++) {
      if (!taken.has(`${port}/${protocol}`)) {
        taken.add(`${port}/${protocol}`);
        return { container: entry.container, host: String(port) };
      }
    }
    throw new Refusal(500, `no free host port for ${entry.container} in ${from}-${to}`);
  });
  (plan.body.Labels as Record<string, string>)[LABEL_PORTS] = JSON.stringify(result);
  return result;
}

/** The host ports of the published ports ("<port>/<protocol>"). */
export function hostPortKeys(ports: PublishedPort[]): string[] {
  return ports.filter((port) => /^\d+$/.test(port.host)).map((port) => `${port.host}/${port.container.split("/")[1]}`);
}

// == Requests

/** What the broker does with one request. */
export interface RequestPlan {
  method: string;
  /** The path and the query for the engine. */
  target: string;
  /** The new body (JSON), or undefined: the body goes on as it is. */
  body?: Record<string, unknown>;
  /** The objects that must be of the sandbox before the request goes on. */
  owned: { kind: "container" | "exec" | "volume" | "network" | "image"; ref: string }[];
  /** The policy reads the JSON body: a body that is not JSON is refused (the engine also takes a body with no type). */
  json?: boolean;
  /** For a new container: the volumes to make (or check), the networks and containers to check. */
  container?: ContainerPlan;
  /** The answer is JSON with names to change back. */
  answer?: "container" | "containers" | "volume" | "volumes" | "network" | "networks" | "image" | "images" | "removed";
  /**
   * A change of the running containers (the ports of the forwarder). "start": a start, restart or unpause; the broker
   * checks the host ports first. "change": a stop, kill, pause or remove.
   */
  lifecycle?: "start" | "change";
  /** The image names that the sandbox reads: the broker finds each in the engine before the request goes on. */
  images?: ImageReads;
  /**
   * A request for the BuildKit builder of the sandbox (`sand-builder`, builder.ts): the broker makes or starts it
   * first. "inspect": the answer gets the name `sand-builder`; "exec": the checked exec of `buildctl dial-stdio`.
   */
  builder?: "inspect" | "exec" | "logs";
  /** `docker load`: the archive gets the names of the sandbox on its way (load.ts). */
  load?: boolean;
}

/**
 * The image names of a request that the sandbox reads (images.ts). Each is the name in the namespace of the sandbox if
 * the engine has it, else the name as it is. `use`: "run" (a new container: a shared image that another sandbox built
 * is refused), "push" (an image of the namespace is refused), "remove" or "read".
 */
export interface ImageReads {
  names: string[];
  use: "read" | "run" | "push" | "remove";
  /** Put the engine names (in the order of `names`) in the plan. */
  apply: (engineNames: string[]) => void;
}

const START_ACTIONS = new Set(["start", "restart", "unpause"]);
const STOP_ACTIONS = new Set(["stop", "kill", "pause"]);

function addLabelFilter(scope: BrokerScope, query: URLSearchParams): void {
  const filters = JSON.parse(query.get("filters") || "{}") as Record<string, string[] | Record<string, boolean>>;
  const labels = filters.label ?? {};
  const value = `${LABEL_BROKER}=${scope.sandbox}`;
  if (Array.isArray(labels)) labels.push(value);
  else labels[value] = true;
  filters.label = labels;
  query.set("filters", JSON.stringify(filters));
}

/** The first API version of the engine with `VolumeOptions.Subpath` (Docker Engine 26). */
export const SUBPATH_API = "1.45";

/** True: a version prefix of a path (`/v1.41`) is older than `minimum`. No prefix: the engine uses its own version. */
export function olderApi(prefix: string, minimum: string): boolean {
  if (!prefix) return false;
  const [major = 0, minor = 0] = prefix.slice(2).split(".").map(Number);
  const [needMajor = 0, needMinor = 0] = minimum.split(".").map(Number);
  return major < needMajor || (major === needMajor && minor < needMinor);
}

function hasSubpath(body: Record<string, unknown>): boolean {
  const host = body.HostConfig as { Mounts?: { VolumeOptions?: { Subpath?: unknown } }[] } | undefined;
  return (host?.Mounts ?? []).some((mount) => typeof mount?.VolumeOptions?.Subpath === "string" && mount.VolumeOptions.Subpath !== "");
}

/**
 * The field names that the policy reads. The engine (Go encoding/json) also takes a field name in another case
 * ("privileged" for "Privileged"), so the broker gives each of these names its own case before the policy reads it.
 */
const POLICY_FIELDS = [
  "HostConfig", "Privileged", "PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode", "NetworkMode", "Devices",
  "DeviceRequests", "DeviceCgroupRules", "CapAdd", "CgroupParent", "MaskedPaths", "ReadonlyPaths", "OomKillDisable",
  "Runtime", "SecurityOpt", "Sysctls", "Binds", "Mounts", "Type", "Source", "Target", "ReadOnly", "VolumeOptions",
  "DriverConfig", "Subpath", "Name", "Options", "VolumesFrom", "Links", "NetworkingConfig", "EndpointsConfig",
  "IPAMConfig", "IPAddress", "GlobalIPv6Address", "Aliases", "PortBindings", "HostPort", "HostIp", "PublishAllPorts",
  "ExposedPorts", "Env", "Image", "Labels", "NanoCpus", "Memory", "MemorySwap", "PidsLimit", "CpuQuota", "CpuPeriod",
  "CpuRealtimePeriod", "CpuRealtimeRuntime", "Driver", "DriverOpts", "ClusterVolumeSpec", "ConfigFrom", "ConfigOnly",
  "Ingress", "Attachable", "Internal", "Container", "User", "VolumeDriver", "Volumes", "StorageOpt", "Tmpfs",
  "Annotations", "Config", "IPAM", "Scope",
];
const POLICY_NAMES = new Map(POLICY_FIELDS.map((field) => [field.toUpperCase(), field]));
/** The fields whose value is a map: its keys are data (label names, network names, ports), not field names. */
const MAP_FIELDS = new Set(["Labels", "Sysctls", "ExposedPorts", "Volumes", "PortBindings", "EndpointsConfig", "DriverOpts", "Options", "StorageOpt", "Tmpfs", "Annotations", "Config"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A JSON body with the field names of the policy in their own case. Refused: a field name with a character other than
 * ASCII (the engine also folds some of them to ASCII letters), and two field names that differ only in case (the
 * engine takes the last one).
 */
export function canonicalBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalBody);
  if (!isPlainObject(value)) return value;
  // Entries, then fromEntries: a key "__proto__" stays an own field (an assignment would set the prototype).
  const out: [string, unknown][] = [];
  const seen = new Set<string>();
  for (const [key, child] of Object.entries(value)) {
    if (/[^\x20-\x7e]/.test(key)) throw new Refusal(400, `the field name "${key}" has a character other than ASCII`);
    const folded = key.toUpperCase();
    if (seen.has(folded)) throw new Refusal(400, `the field "${key}" is given twice, in different cases`);
    seen.add(folded);
    const name = POLICY_NAMES.get(folded) ?? key;
    out.push([
      name,
      MAP_FIELDS.has(name) && isPlainObject(child)
        ? Object.fromEntries(Object.entries(child).map(([entry, item]) => [entry, canonicalBody(item)]))
        : canonicalBody(child),
    ]);
  }
  return Object.fromEntries(out);
}

/** The segments of a path, decoded as the engine decodes them before it routes the request. */
function decodePath(pathname: string): { raw: string[]; decoded: string[] } {
  const raw = pathname.split("/").slice(1);
  try {
    return { raw, decoded: raw.map(decodeURIComponent) };
  } catch {
    throw new Refusal(400, "the path of the request is not valid");
  }
}

const REFUSED_PREFIXES = ["/swarm", "/services", "/nodes", "/secrets", "/configs", "/plugins", "/tasks", "/system/df"];

/** The plan of one request. `body` is the parsed JSON body when the request has one (else undefined). */
export function planRequest(scope: BrokerScope, method: string, target: string, rawBody: Record<string, unknown> | undefined): RequestPlan {
  const body = rawBody === undefined ? undefined : (canonicalBody(rawBody) as Record<string, unknown>);
  const url = new URL(target, "http://docker");
  // The policy reads the path as the engine routes it: decoded. A segment with an encoded slash would be two segments
  // for the engine (only an image name has a slash); a dot segment would be a parent.
  const segments = decodePath(url.pathname);
  const versioned = segments.raw.length > 1 && /^v[\d.]+$/.test(segments.decoded[0]!);
  const version = versioned ? `/${segments.decoded[0]}` : "";
  const parts = ["", ...segments.decoded.slice(versioned ? 1 : 0)];
  if (parts[1] !== "images" && parts[1] !== "distribution" && parts.some((part) => part.includes("/"))) {
    throw new Refusal(400, "an encoded slash in the path is not allowed");
  }
  const path = parts.join("/");
  if (path.split("/").some((part) => part === "." || part === "..")) throw new Refusal(400, "a dot segment in the path is not allowed");
  /** The path as the client sent it (with no version): the engine decodes it to `path`. */
  const rawPath = `/${segments.raw.slice(versioned ? 1 : 0).join("/")}`;
  const query = url.searchParams;
  const out = (newPath: string, extra: Partial<RequestPlan> = {}): RequestPlan => {
    const search = query.toString();
    return { method, target: `${version}${newPath}${search ? `?${search}` : ""}`, owned: [], ...extra };
  };
  const segment = (value: string) => encodeURIComponent(value);

  if (REFUSED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    throw new Refusal(403, `${path} is not available in a sandbox`);
  }

  // The BuildKit builder of the sandbox (builder.ts): an inspect, the logs, and an exec of `buildctl dial-stdio`.
  if (parts[1] === "containers" && parts[2] === BUILDER_NAME) {
    const target = `/containers/${segment(builderName(scope.sandbox))}`;
    if (method === "GET" && parts.length === 4 && parts[3] === "json") return out(`${target}/json`, { builder: "inspect" });
    if (method === "GET" && parts.length === 4 && parts[3] === "logs") return out(`${target}/logs`, { builder: "logs" });
    if (method === "POST" && parts.length === 4 && parts[3] === "exec") {
      let checked: Record<string, unknown>;
      try {
        checked = builderExec(body ?? {});
      } catch (error) {
        throw new Refusal(403, `sand: ${(error as Error).message}`);
      }
      return out(`${target}/exec`, { builder: "exec", body: checked, json: true });
    }
    throw new Refusal(403, BUILDER_REFUSED);
  }
  // Containers
  if (path === "/containers/create" && method === "POST") {
    if (query.get("name")?.replace(/^\//, "") === BUILDER_NAME) throw new Refusal(409, BUILDER_NAME_REFUSED);
    if (query.get("name")) query.set("name", engineName(scope, query.get("name")!));
    const container = planContainer(scope, body ?? {});
    const plan = out(path, { body: container.body, container, json: true });
    // The image: the name of the sandbox first (images.ts).
    if (typeof container.body.Image === "string" && container.body.Image !== "") {
      plan.images = { names: [readImage(container.body.Image)], use: "run", apply: ([engineName]) => (container.body.Image = engineName!) };
    }
    // A mount with a subpath (the workspace or the scoped socket) needs API 1.45: with an older version in the path
    // (Docker.DotNet of .NET Testcontainers sends 1.41), the engine refuses "VolumeOptions.Subpath".
    if (hasSubpath(container.body) && olderApi(version, SUBPATH_API)) plan.target = `/v${SUBPATH_API}${plan.target.slice(version.length)}`;
    return plan;
  }
  if (path === "/containers/json") {
    addLabelFilter(scope, query);
    return out(path, { answer: "containers" });
  }
  if (path === "/containers/prune") {
    addLabelFilter(scope, query);
    return out(path);
  }
  if (parts[1] === "containers" && parts[2]) {
    const ref = engineRef(scope, parts[2]);
    const rest = parts.slice(3).map(segment).join("/");
    if (parts[3] === "rename" && query.get("name")?.replace(/^\//, "") === BUILDER_NAME) throw new Refusal(409, BUILDER_NAME_REFUSED);
    if (parts[3] === "rename" && query.get("name")) query.set("name", engineName(scope, query.get("name")!));
    const action = parts.length === 4 && method === "POST" ? parts[3]! : parts.length === 3 && method === "DELETE" ? "remove" : "";
    // An exec and an update: the policy reads the JSON body, and the engine gets the checked body (not the bytes).
    const checked = action === "exec" ? planExec(body ?? {}) : action === "update" ? planUpdate(scope, body ?? {}) : undefined;
    return out(`/containers/${segment(ref)}${rest ? `/${rest}` : ""}`, {
      owned: [{ kind: "container", ref }],
      ...(checked ? { body: checked, json: true } : {}),
      answer: parts.length === 4 && parts[3] === "json" ? "container" : undefined,
      lifecycle: START_ACTIONS.has(action) ? "start" : STOP_ACTIONS.has(action) || action === "remove" ? "change" : undefined,
    });
  }
  if (parts[1] === "exec" && parts[2]) {
    const rest = parts.slice(3).map(segment).join("/");
    return out(`/exec/${segment(parts[2])}${rest ? `/${rest}` : ""}`, { owned: [{ kind: "exec", ref: parts[2] }] });
  }
  if (path === "/commit") {
    if (!query.get("container")) throw new Refusal(400, "a commit needs a container");
    const ref = engineRef(scope, query.get("container")!);
    query.set("container", ref);
    writeRepository(scope, query);
    return out(path, { owned: [{ kind: "container", ref }] });
  }

  // Volumes
  if (path === "/volumes" || path === "/volumes/prune") {
    addLabelFilter(scope, query);
    return out(path, { answer: path === "/volumes" ? "volumes" : undefined });
  }
  if (path === "/volumes/create" && method === "POST") {
    const spec = body ?? {};
    checkVolumeDriver(spec.Driver, spec.DriverOpts);
    if (spec.ClusterVolumeSpec) throw new Refusal(403, "cluster volumes are not allowed in a sandbox");
    const name = typeof spec.Name === "string" && spec.Name !== "" ? engineName(scope, spec.Name) : undefined;
    return out(path, {
      body: { ...spec, ...(name ? { Name: name } : {}), Labels: ownLabels(scope, spec.Labels) },
      answer: "volume",
      json: true,
    });
  }
  if (parts[1] === "volumes" && parts[2]) {
    const ref = engineName(scope, parts[2]);
    return out(`/volumes/${segment(ref)}`, { owned: [{ kind: "volume", ref }], answer: method === "GET" ? "volume" : undefined });
  }

  // Networks
  if (path === "/networks" || path === "/networks/prune") {
    addLabelFilter(scope, query);
    return out(path, { answer: path === "/networks" ? "networks" : undefined });
  }
  if (path === "/networks/create" && method === "POST") {
    return out(path, { body: planNetwork(scope, body ?? {}), json: true });
  }
  if (parts[1] === "networks" && parts[2]) {
    const ref = engineRef(scope, parts[2]);
    const owned: RequestPlan["owned"] = [{ kind: "network", ref }];
    let newBody: Record<string, unknown> | undefined;
    if ((parts[3] === "connect" || parts[3] === "disconnect") && body?.Container) {
      const container = engineRef(scope, String(body.Container));
      owned.push({ kind: "container", ref: container });
      newBody = { ...body, Container: container };
    }
    const rest = parts.slice(3).map(segment).join("/");
    return out(`/networks/${segment(ref)}${rest ? `/${rest}` : ""}`, {
      owned,
      body: newBody,
      json: parts[3] === "connect" || parts[3] === "disconnect" ? true : undefined,
      answer: method === "GET" && parts.length === 3 ? "network" : undefined,
    });
  }

  // Events: only the objects of the sandbox.
  if (path === "/events") {
    addLabelFilter(scope, query);
    return out(path);
  }
  // Build: BuildKit runs in the builder of the sandbox (builder.ts; the buildx builder "sand"). On the engine, only the
  // classic builder (DOCKER_BUILDKIT=0): its steps run on the sandbox network (its egress) with the proxy variables,
  // and no host network. The BuildKit of the engine (version=2, /grpc, /session) is refused: its requests go through a
  // gRPC session that the broker cannot read, its cache is of the whole engine, and its steps run on the network of
  // the engine. The engine of the Docker host also denies the entitlements (images/base/docker-daemon.json).
  if (path === "/build/prune") throw new Refusal(403, BUILD_PRUNE_REFUSED);
  if (path === "/build") {
    if (query.get("version") === "2") throw new Refusal(403, BUILDKIT_REFUSED);
    const mode = query.get("networkmode") ?? "";
    if (/^host$/i.test(mode)) throw new Refusal(403, "a build with the host network is not allowed");
    for (const entitlement of query.getAll("allow").flatMap((value) => value.split(","))) {
      if (entitlement.trim() !== "") throw new Refusal(403, `the build entitlement "${entitlement.trim()}" is not allowed in a sandbox`);
    }
    if (query.get("cgroupparent")) throw new Refusal(403, "a build with a cgroup parent is not allowed in a sandbox");
    // The tags go into the namespace of the sandbox (images.ts).
    const tags = query.getAll("t");
    query.delete("t");
    for (const tag of tags) query.append("t", writeImage(scope, tag));
    // The image gets the labels of the sandbox.
    query.set("labels", JSON.stringify(ownLabels(scope, JSON.parse(query.get("labels") || "{}"))));
    const owned: RequestPlan["owned"] = [];
    if (mode === "" || mode === "default" || mode === "bridge" || mode === scope.network) query.set("networkmode", scope.network);
    else if (mode !== "none") {
      const ref = engineRef(scope, mode);
      owned.push({ kind: "network", ref });
      query.set("networkmode", ref);
    }
    const buildArgs = JSON.parse(query.get("buildargs") || "{}") as Record<string, string>;
    for (const [name, value] of Object.entries(scope.env)) if (!(name in buildArgs)) buildArgs[name] = value;
    if (Object.keys(buildArgs).length > 0) query.set("buildargs", JSON.stringify(buildArgs));
    return out(path, { owned });
  }
  // buildx (and `docker build` with BuildKit) talks to BuildKit through /grpc and /session.
  if (path === "/grpc" || path === "/session") throw new Refusal(403, BUILDKIT_REFUSED);

  // Images are of the whole engine. A name that the sandbox writes goes into its namespace; a name that it reads is of
  // its namespace first (images.ts). Only an image with the label of the sandbox (built here) may be removed, and a
  // prune removes only those.
  if (parts[1] === "images") return planImages(scope, version, method, parts, query, out);
  // Ping, version, info, auth, distribution, events: as they are.
  return out(rawPath);
}

const BUILDKIT_REFUSED = "sand: the BuildKit of the engine (/grpc, /session, the buildx driver \"docker\") is not available in a sandbox: builds use the BuildKit builder of the sandbox, the buildx builder \"sand\" (docker buildx use sand, or docker build --builder sand)";
const BUILD_PRUNE_REFUSED = "sand: the build cache of the engine is of all the sandboxes: docker builder prune on the engine is not available; docker buildx prune prunes the cache of this sandbox (the builder \"sand\")";
const BUILDER_REFUSED = `sand: ${BUILDER_NAME} is the BuildKit builder of the sandbox: docker buildx uses it (inspect, logs and buildctl dial-stdio only); docker buildx prune clears its cache`;
const BUILDER_NAME_REFUSED = `sand: the name ${BUILDER_NAME} is the BuildKit builder of the sandbox`;

/** A part of an image name in a path: ":" and "@" stay (the engine reads both forms). */
function imagePathPart(part: string): string {
  return encodeURIComponent(part).replace(/%3A/gi, ":").replace(/%40/g, "@");
}

/** The image routes (`/images/...`). `parts`: the decoded path, with "" first. */
function planImages(
  scope: BrokerScope,
  version: string,
  method: string,
  parts: string[],
  query: URLSearchParams,
  out: (newPath: string, extra?: Partial<RequestPlan>) => RequestPlan,
): RequestPlan {
  const path = parts.join("/");
  // A load: the names of the archive go into the namespace of the sandbox on the way (load.ts).
  if (path === "/images/load" && method === "POST") return out(path, { load: true });
  if (path === "/images/prune" && method === "POST") {
    addLabelFilter(scope, query);
    return out(path);
  }
  if (path === "/images/json") {
    addReferenceFilter(scope, query);
    return out(path, { answer: "images" });
  }
  if (path === "/images/search") return out(path);
  if (path === "/images/create" && method === "POST") {
    // A pull writes the shared name, with the content of the registry. An import (fromSrc) writes a name of the sandbox.
    if (query.get("fromImage")) readImage(query.get("fromImage")!);
    if (query.get("fromSrc") !== null) writeRepository(scope, query);
    return out(path);
  }
  if (path === "/images/get") {
    const names = query.getAll("names").filter(Boolean).map(readImage);
    const plan = out(path);
    plan.images = {
      names,
      use: "read",
      apply: (engineNames) => {
        query.delete("names");
        for (const name of engineNames) query.append("names", name);
        plan.target = out(path).target;
      },
    };
    return plan;
  }
  // /images/<name>[/<action>]: a name can have slashes.
  const action = method === "DELETE" ? "" : parts[parts.length - 1]!;
  const name = (method === "DELETE" ? parts.slice(2) : parts.slice(2, -1)).join("/");
  if (name === "") throw new Refusal(404, `page not found: ${method} ${path}`);
  readImage(name);
  const plan = (suffix: string, use: ImageReads["use"], extra: Partial<RequestPlan> = {}): RequestPlan => {
    const target = (engineName: string) => {
      const search = query.toString();
      return `${version}/images/${engineName.split("/").map(imagePathPart).join("/")}${suffix}${search ? `?${search}` : ""}`;
    };
    const result: RequestPlan = { method, target: target(name), owned: [], ...extra };
    result.images = {
      names: [name],
      use,
      apply: ([engineName]) => {
        result.target = target(engineName!);
        // A remove: an image of the namespace is of the sandbox; a shared name must have the label of the sandbox.
        if (use === "remove") result.owned = engineName!.startsWith(namespaceOf(scope.sandbox)) ? [] : [{ kind: "image", ref: engineName! }];
      },
    };
    if (use === "remove") result.owned = [{ kind: "image", ref: name }];
    return result;
  };
  if (method === "DELETE") return plan("", "remove", { answer: "removed" });
  if (action === "tag" && method === "POST") {
    writeRepository(scope, query);
    return plan("/tag", "read");
  }
  if (action === "push" && method === "POST") return plan("/push", "push");
  if (action === "json" && method === "GET") return plan("/json", "read", { answer: "image" });
  if ((action === "history" || action === "get") && method === "GET") return plan(`/${action}`, "read");
  throw new Refusal(404, `page not found: ${method} ${path}`);
}

// == Answers

type Json = Record<string, unknown>;

function renameKeys(scope: BrokerScope, map: unknown): unknown {
  if (!map || typeof map !== "object") return map;
  return Object.fromEntries(Object.entries(map as Json).map(([key, value]) => [sandboxName(scope, key), value]));
}

/** The address of a published port in the answers: the forwarder listens on the loopback of the sandbox. */
export const PUBLISHED_HOST_IP = "0.0.0.0";

/**
 * The published ports in an answer, as a normal engine gives them: inspect (`HostConfig.PortBindings`, and
 * `NetworkSettings.Ports` of a running container) and list (`Ports` of a running container). Testcontainers and
 * `docker port` read them.
 */
function publishedAnswer(copy: Json): void {
  const inspect = copy.Config !== undefined;
  const labels = (inspect ? (copy.Config as Json).Labels : copy.Labels) as Record<string, string> | null | undefined;
  if (!labels || labels[LABEL_PORTS] === undefined) return;
  const ports = publishedPorts(labels).filter((port) => /^\d+$/.test(port.host));
  const bindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const port of ports) (bindings[port.container] ??= []).push({ HostIp: PUBLISHED_HOST_IP, HostPort: port.host });
  if (inspect) {
    const running = (copy.State as Json | undefined)?.Running === true;
    if (copy.HostConfig) copy.HostConfig = { ...(copy.HostConfig as Json), PortBindings: bindings };
    const settings = copy.NetworkSettings as Json | undefined;
    if (running && settings) copy.NetworkSettings = { ...settings, Ports: { ...((settings.Ports as Json | null) ?? {}), ...bindings } };
    return;
  }
  if (copy.State !== "running") return;
  const published = new Set(ports.map((port) => port.container));
  const kept = ((copy.Ports as Json[] | null) ?? []).filter((entry) => !published.has(`${entry.PrivatePort}/${entry.Type}`));
  copy.Ports = [
    ...kept,
    ...ports.map((port) => {
      const [privatePort, type] = port.container.split("/");
      return { IP: PUBLISHED_HOST_IP, PrivatePort: Number(privatePort), PublicPort: Number(port.host), Type: type };
    }),
  ];
}

function containerAnswer(scope: BrokerScope, container: Json): Json {
  const copy: Json = { ...container };
  publishedAnswer(copy);
  // The image name of the container: the name that the sandbox gave (images.ts).
  if (typeof copy.Image === "string") copy.Image = visibleImage(scope.sandbox, copy.Image) ?? copy.Image;
  const config = copy.Config as Json | undefined;
  if (config && typeof config.Image === "string") copy.Config = { ...config, Image: visibleImage(scope.sandbox, config.Image) ?? config.Image };
  if (typeof copy.Name === "string") copy.Name = sandboxName(scope, copy.Name);
  if (Array.isArray(copy.Names)) copy.Names = (copy.Names as string[]).map((name) => sandboxName(scope, name));
  if (Array.isArray(copy.Mounts)) {
    copy.Mounts = (copy.Mounts as Json[]).map((mount) => (typeof mount.Name === "string" ? { ...mount, Name: sandboxName(scope, mount.Name) } : mount));
  }
  const settings = copy.NetworkSettings as Json | undefined;
  if (settings?.Networks) copy.NetworkSettings = { ...settings, Networks: renameKeys(scope, settings.Networks) };
  const host = copy.HostConfig as Json | undefined;
  if (host) {
    copy.HostConfig = {
      ...host,
      ...(typeof host.NetworkMode === "string" ? { NetworkMode: sandboxName(scope, host.NetworkMode) } : {}),
      ...(Array.isArray(host.Binds) ? { Binds: (host.Binds as string[]).map((bind) => sandboxName(scope, bind)) } : {}),
    };
  }
  return copy;
}

/** The JSON answer with the names that the sandbox sees. */
export function rewriteAnswer(scope: BrokerScope, kind: NonNullable<RequestPlan["answer"]>, answer: unknown): unknown {
  switch (kind) {
    case "container":
      return containerAnswer(scope, answer as Json);
    case "containers":
      return (answer as Json[]).map((container) => containerAnswer(scope, container));
    case "volume": {
      const volume = answer as Json;
      return typeof volume.Name === "string" ? { ...volume, Name: sandboxName(scope, volume.Name) } : volume;
    }
    case "volumes": {
      const list = answer as { Volumes?: Json[] | null };
      return { ...list, Volumes: (list.Volumes ?? []).map((volume) => rewriteAnswer(scope, "volume", volume)) };
    }
    case "network": {
      const network = answer as Json;
      return { ...network, ...(typeof network.Name === "string" ? { Name: sandboxName(scope, network.Name) } : {}) };
    }
    case "networks":
      return (answer as Json[]).map((network) => rewriteAnswer(scope, "network", network));
    case "image": {
      const image = answer as Json;
      return { ...image, RepoTags: visibleImages(scope.sandbox, image.RepoTags), RepoDigests: visibleImages(scope.sandbox, image.RepoDigests) };
    }
    case "images":
      // An image with only the names of other sandboxes is not in the list, nor the image of the builder (Sand's).
      return (answer as Json[]).flatMap((image) => {
        const names = [image.RepoTags, image.RepoDigests].flatMap((list) => (Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : []));
        if (isBuilderImage(scope.builder ?? DEFAULT_BUILDER, names)) return [];
        const changed = rewriteAnswer(scope, "image", image) as Json;
        const had = Array.isArray(image.RepoTags) && image.RepoTags.length > 0;
        return had && Array.isArray(changed.RepoTags) && changed.RepoTags.length === 0 ? [] : [changed];
      });
    case "removed":
      // The answer of a remove: [{Untagged: "<name>"}, {Deleted: "<id>"}].
      return (answer as Json[]).flatMap((entry) => {
        if (typeof entry.Untagged !== "string") return [entry];
        const visible = visibleImage(scope.sandbox, entry.Untagged);
        return visible === null ? [] : [{ ...entry, Untagged: visible }];
      });
  }
}

// == The engine

export interface EngineAddress {
  path?: string;
  host?: string;
  port?: number;
}

export function engineAddress(value: string | undefined): EngineAddress {
  if (!value) return { path: "/var/run/docker.sock" };
  const tcp = /^tcp:\/\/([^:]+):(\d+)$/.exec(value);
  return tcp ? { host: tcp[1]!, port: Number(tcp[2]) } : { path: value.replace(/^unix:\/\//, "") };
}

function openEngine(address: EngineAddress): Socket {
  return address.path ? connect({ path: address.path, allowHalfOpen: true }) : connect({ host: address.host!, port: address.port!, allowHalfOpen: true });
}

/** A connection to the engine for a piped stream: a half-close of the client goes on, and the answer still comes. */
function openEngineStream(address: EngineAddress): HalfOpenSocket {
  return connectHalfOpen(address.path ? { unix: address.path } : { hostname: address.host!, port: address.port! });
}

interface Response {
  status: number;
  headers: string[];
  body: Buffer;
}

/** The largest chunked JSON body that the broker reads whole. */
const MAX_JSON_BODY = 16 * 1024 * 1024;

/** True if the data has the whole chunked body (up to the last chunk, of size 0, and its empty line). */
export function chunkedComplete(data: Buffer): boolean {
  let offset = 0;
  while (offset < data.length) {
    const lineEnd = data.indexOf("\r\n", offset);
    if (lineEnd < 0) return false;
    const size = Number.parseInt(data.subarray(offset, lineEnd).toString(), 16);
    if (Number.isNaN(size)) return false;
    if (size === 0) return data.indexOf("\r\n\r\n", lineEnd) >= 0;
    offset = lineEnd + 2 + size + 2;
  }
  return false;
}

/** Decode a body with chunked transfer encoding. */
export function dechunk(data: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    const lineEnd = data.indexOf("\r\n", offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(data.subarray(offset, lineEnd).toString(), 16);
    if (!size) break;
    parts.push(data.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/** One whole request to the engine, and the whole answer (for the JSON answers and the checks). */
export function engineRequest(address: EngineAddress, method: string, target: string, body?: unknown, headers: string[] = []): Promise<Response> {
  return new Promise((resolve, reject) => {
    const socket = openEngine(address);
    // A Buffer is a tar archive (PUT /containers/{id}/archive); any other body is JSON.
    const archive = Buffer.isBuffer(body);
    const payload = body === undefined ? Buffer.alloc(0) : archive ? body : Buffer.from(JSON.stringify(body));
    const head = [
      `${method} ${target} HTTP/1.1`,
      "Host: docker",
      ...headers.filter((header) => !/^(host|connection|content-length|content-type|transfer-encoding|accept-encoding):/i.test(header)),
      ...(body === undefined ? [] : [archive ? "Content-Type: application/x-tar" : "Content-Type: application/json"]),
      `Content-Length: ${payload.length}`,
      "Connection: close",
    ];
    // No half-close after the request: the engine (a Go HTTP server) can take it as a closed client and not answer.
    socket.write(Buffer.concat([Buffer.from(`${head.join("\r\n")}\r\n\r\n`), payload]));
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    // "end", not "close": with allowHalfOpen the socket stays open until this side ends it too.
    socket.on("end", () => {
      socket.end();
      const all = Buffer.concat(chunks);
      const end = all.indexOf("\r\n\r\n");
      if (end < 0) return reject(new Error("the engine closed the connection with no answer"));
      const [statusLine, ...answerHeaders] = all.subarray(0, end).toString().split("\r\n");
      const raw = all.subarray(end + 4);
      const chunked = answerHeaders.some((header) => /^transfer-encoding:\s*chunked/i.test(header));
      resolve({ status: Number(statusLine!.split(" ")[1]), headers: answerHeaders, body: chunked ? dechunk(raw) : raw });
    });
  });
}

// == The server

function send(client: Duplex, status: number, headers: string[], body: Buffer): void {
  const kept = headers.filter((header) => !/^(content-length|transfer-encoding|connection):/i.test(header));
  client.end(Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status} ${status < 400 ? "OK" : "Error"}\r\n${[...kept, `Content-Length: ${body.length}`, "Connection: close"].join("\r\n")}\r\n\r\n`),
    body,
  ]));
}

function sendError(client: Duplex, status: number, message: string): void {
  send(client, status, ["Content-Type: application/json"], Buffer.from(JSON.stringify({ message })));
}

interface IncomingHead {
  method: string;
  target: string;
  headers: string[];
  /** The body bytes that came with the head. */
  rest: Buffer;
  length: number;
  chunked: boolean;
}

/**
 * The end of a request head: the index of the empty line and the length of the separator. A line can end with LF
 * only, as the engine (a Go HTTP server) accepts: Docker.DotNet (Testcontainers for .NET) sends such lines.
 */
export function headEnd(buffer: Buffer): { end: number; separator: number } | null {
  const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
  return match ? { end: match.index, separator: match[0].length } : null;
}

/** The client ended its data before a whole request (a probe: connect, then close). It gets no answer. */
class ClientGone extends Error {
  constructor() {
    super("the client ended its data before a whole request");
  }
}

function readHead(client: Duplex): Promise<IncomingHead> {
  return new Promise((resolveHead, reject) => {
    let buffer = Buffer.alloc(0);
    // The connection is half-open (allowHalfOpen): with no answer and no close, it stays in CLOSE_WAIT, and Bun polls
    // it with no end (one CPU at 100 %). sand-docker-dial probes the broker this way at each connection.
    const onEnd = () => reject(new ClientGone());
    const resolve = (head: IncomingHead) => {
      client.off("end", onEnd);
      resolveHead(head);
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const found = headEnd(buffer);
      if (!found) {
        if (buffer.length > 64 * 1024) reject(new Refusal(431, "the request head is too large"));
        return;
      }
      const { end, separator } = found;
      const [requestLine, ...headers] = buffer.subarray(0, end).toString().split(/\r?\n/);
      const [method, target] = requestLine!.split(" ");
      const lengthHeader = headers.find((header) => /^content-length:/i.test(header));
      const length = lengthHeader ? Number(lengthHeader.split(":")[1]) : 0;
      const chunked = headers.some((header) => /^transfer-encoding:\s*chunked/i.test(header));
      const rest = buffer.subarray(end + separator);
      // A chunked JSON body (Docker.DotNet sends one) is read whole and decoded: the broker must read the policy fields.
      if (chunked && isJson(headers)) {
        if (!chunkedComplete(rest)) {
          if (rest.length > MAX_JSON_BODY) reject(new Refusal(413, "the JSON body is too large"));
          return;
        }
        const decoded = dechunk(rest);
        client.off("data", onData);
        client.pause();
        const plain = headers.filter((header) => !/^(transfer-encoding|content-length):/i.test(header));
        return resolve({ method: method!, target: target!, headers: [...plain, `Content-Length: ${decoded.length}`], rest: decoded, length: decoded.length, chunked: false });
      }
      // A JSON body is read whole; a streamed body (a build context, an archive, chunked) goes on as it is.
      if (chunked || rest.length >= length || !isJson(headers)) {
        client.off("data", onData);
        client.pause();
        resolve({ method: method!, target: target!, headers, rest, length, chunked });
      }
    };
    client.on("data", onData);
    client.once("end", onEnd);
    client.on("error", reject);
  });
}

function isJson(headers: string[]): boolean {
  return headers.some((header) => /^content-type:\s*application\/json/i.test(header));
}

export interface BrokerOptions {
  scope: BrokerScope;
  engine: EngineAddress;
  allowFrom?: string[];
}

async function isOwned(options: BrokerOptions, kind: RequestPlan["owned"][number]["kind"], ref: string): Promise<boolean> {
  const { engine, scope } = options;
  if (kind === "image") {
    const image = await engineRequest(engine, "GET", `/images/${encodeURIComponent(ref)}/json`);
    if (image.status === 404) throw new Refusal(404, `No such image: ${ref}`);
    if (image.status !== 200) return false;
    const labels = (((JSON.parse(image.body.toString()) as Json).Config as Json | undefined)?.Labels ?? null) as Record<string, string> | null;
    return labels?.[LABEL_BROKER] === scope.sandbox;
  }
  if (kind === "exec") {
    const exec = await engineRequest(engine, "GET", `/exec/${encodeURIComponent(ref)}/json`);
    if (exec.status !== 200) return false;
    const container = String((JSON.parse(exec.body.toString()) as Json).ContainerID ?? "");
    // An exec in the builder of the sandbox: the broker made it (only `buildctl dial-stdio`, builder.ts).
    return (await isOwned(options, "container", container)) || (await isBuilder(options, container));
  }
  const path = kind === "container" ? `/containers/${encodeURIComponent(ref)}/json` : `/${kind}s/${encodeURIComponent(ref)}`;
  const found = await engineRequest(engine, "GET", path);
  if (found.status !== 200) return false;
  const object = JSON.parse(found.body.toString()) as Json;
  const labels = (kind === "container" ? (object.Config as Json | undefined)?.Labels : object.Labels) as Record<string, string> | null | undefined;
  return labels?.[LABEL_BROKER] === scope.sandbox;
}

/** True if the container is the BuildKit builder of the sandbox (its name and its label). */
async function isBuilder(options: BrokerOptions, ref: string): Promise<boolean> {
  if (ref === "") return false;
  const found = await engineRequest(options.engine, "GET", `/containers/${encodeURIComponent(ref)}/json`);
  if (found.status !== 200) return false;
  const container = JSON.parse(found.body.toString()) as Json;
  const labels = ((container.Config as Json | undefined)?.Labels ?? {}) as Record<string, string>;
  return container.Name === `/${builderName(options.scope.sandbox)}` && labels[LABEL_BUILDER] === options.scope.sandbox;
}

/** The message of a failed engine request: the `message` of its JSON body, else the status. */
function engineMessage(answer: Response): string {
  try {
    const message = (JSON.parse(answer.body.toString()) as Json).message;
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // Not JSON.
  }
  return `status ${answer.status}`;
}

/** The first error of a JSON message stream (a pull). */
export function streamError(body: Buffer): string | null {
  for (const line of body.toString().split("\n")) {
    if (line.trim() === "") continue;
    try {
      const message = JSON.parse(line) as Json;
      if (message.error !== undefined || message.errorDetail !== undefined) {
        return String(message.error ?? (message.errorDetail as Json | undefined)?.message ?? "an error");
      }
    } catch {
      // A line that is not JSON.
    }
  }
  return null;
}

/**
 * Make, or start, the BuildKit builder of the sandbox (builder.ts): its volume, its image (a pull of the pinned
 * image), its container. A container with other settings (the network, the limits, the image) is made again; the
 * volume (the cache) stays. One at a time (builderStart). `slow` is called when the builder must be made (the image,
 * the volume, the container): the long part, which the inspect and the exec do not wait for.
 */
export async function ensureBuilder(engine: EngineAddress, scope: BrokerScope, slow?: () => void): Promise<void> {
  const name = builderName(scope.sandbox);
  const settings = scope.builder ?? DEFAULT_BUILDER;
  const info = await engineRequest(engine, "GET", "/info");
  const securityOptions = info.status === 200 ? (((JSON.parse(info.body.toString()) as Json).SecurityOptions ?? []) as unknown[]) : [];
  const engineHasAppArmor = securityOptions.some((option) => typeof option === "string" && /^name=apparmor(,|$)/.test(option));
  const apparmor = builderAppArmor(settings, engineHasAppArmor, engineHasAppArmor && usernsRestricted(engine));
  const body = builderContainer(scope, settings, apparmor);
  const config = (body.Labels as Record<string, string>)[LABEL_BUILDER_CONFIG];
  const failed = (what: string, answer: Response) => new Refusal(502, `sand: the BuildKit builder of the sandbox: ${what}: ${engineMessage(answer)}`);

  const found = await engineRequest(engine, "GET", `/containers/${encodeURIComponent(name)}/json`);
  if (found.status === 200) {
    const container = JSON.parse(found.body.toString()) as Json;
    const labels = ((container.Config as Json | undefined)?.Labels ?? {}) as Record<string, string>;
    if (labels[LABEL_BUILDER] === scope.sandbox && labels[LABEL_BUILDER_CONFIG] === config) {
      if ((container.State as Json | undefined)?.Running === true) return;
      const started = await engineRequest(engine, "POST", `/containers/${encodeURIComponent(name)}/start`);
      if (started.status >= 300 && started.status !== 304) throw failed("the start failed", started);
      return;
    }
    // Other settings: the container goes (not the volume).
    const removed = await engineRequest(engine, "DELETE", `/containers/${encodeURIComponent(name)}?force=1`);
    if (removed.status >= 300 && removed.status !== 404) throw failed("the old container cannot be removed", removed);
  } else if (found.status !== 404) throw failed("the engine did not answer", found);
  slow?.();

  // The image: the preloaded image (an Azure Docker host), else the one of the settings, else (a mirror that the engine
  // cannot pull) the pinned Docker Hub image.
  const errors: string[] = [];
  let chosen: string | null = await preloadedBuilder(engine, settings);
  for (const candidate of chosen === null ? builderImages(settings.image) : []) {
    const image = await engineRequest(engine, "GET", `/images/${encodeURIComponent(candidate)}/json`);
    if (image.status === 200) {
      chosen = candidate;
      break;
    }
    if (image.status !== 404) throw failed("the engine did not answer", image);
    const pulled = await engineRequest(engine, "POST", `/images/create?fromImage=${encodeURIComponent(candidate)}`);
    const error = pulled.status === 200 ? streamError(pulled.body) : engineMessage(pulled);
    if (error === null) {
      chosen = candidate;
      break;
    }
    errors.push(`${candidate}: ${error}`);
  }
  if (chosen === null) {
    const detail = errors.length === 1 ? errors[0]!.slice(settings.image.length + 2) : errors.join("; ");
    throw new Refusal(502, `sand: the BuildKit builder of the sandbox needs the image ${settings.image}, and the engine cannot pull it: ${detail}`);
  }
  if (chosen !== settings.image) {
    if (errors.length > 0) console.error(`sand-docker-broker: the BuildKit image ${settings.image} cannot be pulled; the builder uses ${chosen} (${errors.join("; ")})`);
    body.Image = chosen;
  }

  const volume = await engineRequest(engine, "POST", "/volumes/create", { Name: name, Labels: { [LABEL_BUILDER]: scope.sandbox } });
  if (volume.status >= 300) throw failed("the volume cannot be made", volume);
  const made = await engineRequest(engine, "POST", `/containers/create?name=${encodeURIComponent(name)}`, body);
  if (made.status >= 300) throw failed("the container cannot be made", made);
  if (settings.ca) {
    const target = `/containers/${encodeURIComponent(name)}/archive?path=${encodeURIComponent(BUILDER_CA_DIR)}`;
    const copied = await engineRequest(engine, "PUT", target, certificateArchive(settings.ca));
    if (copied.status >= 300) throw failed("the certificate authority of the sandbox cannot be put in it", copied);
  }
  if (settings.registry) {
    // buildkitd.toml: the local registry of the sandbox as the first mirror (registry.ts).
    const target = `/containers/${encodeURIComponent(name)}/archive?path=${encodeURIComponent(BUILDER_CONFIG_DIR)}`;
    const copied = await engineRequest(engine, "PUT", target, fileArchive(BUILDER_CONFIG_FILE, builderConfig(settings.registry)));
    if (copied.status >= 300) throw failed("the configuration of buildkitd cannot be put in it", copied);
  }
  const started = await engineRequest(engine, "POST", `/containers/${encodeURIComponent(name)}/start`);
  if (started.status >= 300 && started.status !== 304) {
    if (apparmor === BUILDER_APPARMOR_PROFILE && !settings.apparmor) {
      throw new Refusal(502, `sand: the BuildKit builder of the sandbox cannot start: the host restricts the user namespaces (kernel.apparmor_restrict_unprivileged_userns=1), and rootless BuildKit needs the AppArmor profile ${BUILDER_APPARMOR_PROFILE} of Sand; the host administrator loads it (sudo apparmor_parser -r infra/apparmor/${BUILDER_APPARMOR_PROFILE}, docs/docker-design.md, "BuildKit in a sandbox"): ${engineMessage(started)}`);
    }
    throw failed("the start failed", started);
  }
}

/**
 * The preloaded builder image (docs/docker-design.md, "The preloaded builder image"): for the pinned content, with an
 * archive, BUILDKIT_LOCAL_IMAGE of the engine, loaded from the archive when the engine does not have it. No registry.
 * null: no archive, another image, or the load failed (then the broker pulls, and logs why).
 */
async function preloadedBuilder(engine: EngineAddress, settings: BuilderSettings): Promise<string | null> {
  if (!settings.archive || imageDigest(settings.image) !== BUILDKIT_DIGEST) return null;
  const local = `/images/${encodeURIComponent(BUILDKIT_LOCAL_IMAGE)}/json`;
  if ((await engineRequest(engine, "GET", local)).status === 200) return BUILDKIT_LOCAL_IMAGE;
  if (!existsSync(settings.archive)) {
    console.error(`sand-docker-broker: the archive of the BuildKit image ${settings.archive} is missing; the engine pulls the image`);
    return null;
  }
  const loaded = await engineRequest(engine, "POST", "/images/load?quiet=1", readFileSync(settings.archive));
  const error = loaded.status === 200 ? streamError(loaded.body) : engineMessage(loaded);
  if (error === null && (await engineRequest(engine, "GET", local)).status === 200) return BUILDKIT_LOCAL_IMAGE;
  console.error(`sand-docker-broker: the archive of the BuildKit image ${settings.archive} cannot be loaded (${error ?? `no ${BUILDKIT_LOCAL_IMAGE} after the load`}); the engine pulls the image`);
  return null;
}

/** The switch of Ubuntu 23.10 and later: AppArmor refuses a user namespace to the unconfined programs. */
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/**
 * True if the engine is on this host (a Unix socket) and the host restricts the user namespaces of unconfined
 * programs. The sysctl is of the kernel, not of a namespace: a broker in a container reads the value of the host.
 */
function usernsRestricted(engine: EngineAddress): boolean {
  if (!engine.path) return false;
  try {
    return readFileSync(USERNS_RESTRICTION, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

/** The inspect answer of the builder: the name that the agent gave. */
function builderAnswer(answer: Json): Json {
  return { ...answer, Name: `/${BUILDER_NAME}` };
}

function notFound(kind: string, ref: string, scope: BrokerScope): Refusal {
  if (kind === "image") {
    return new Refusal(403, `the image ${ref} is not of this sandbox: the engine is shared, and a sandbox removes only the images that it built`);
  }
  const name = sandboxName(scope, ref);
  return new Refusal(404, kind === "exec" ? `No such exec instance: ${name}` : `No such ${kind}: ${name}`);
}

/**
 * An existing volume must be a plain local volume: a volume with driver options (a bind of a host path, an NFS or a
 * CIFS share) can have been made by an older broker that let them in. A mount of it is refused (docs/upgrades).
 */
export function checkExistingVolume(scope: BrokerScope, volume: string, found: Json): void {
  if (!isLocalDriver(found.Driver) || hasEntries(found.Options)) {
    throw new Refusal(403, `the volume ${sandboxName(scope, volume)} has the driver "${String(found.Driver)}" or driver options: a sandbox mounts only plain local volumes; remove it (docker volume rm) and make it again`);
  }
}

/** The checks of a new container: its volumes exist and are of the sandbox (else the broker makes them). */
async function prepareContainer(options: BrokerOptions, plan: ContainerPlan): Promise<void> {
  const { engine, scope } = options;
  for (const volume of new Set(plan.volumes)) {
    const found = await engineRequest(engine, "GET", `/volumes/${encodeURIComponent(volume)}`);
    if (found.status === 404) {
      const made = await engineRequest(engine, "POST", "/volumes/create", { Name: volume, Labels: ownLabels(scope, {}) });
      if (made.status >= 300) throw new Refusal(made.status, `the volume ${sandboxName(scope, volume)} cannot be made`);
    } else {
      if (!(await isOwned(options, "volume", volume))) throw new Refusal(409, `the volume ${sandboxName(scope, volume)} is not of this sandbox`);
      checkExistingVolume(scope, volume, JSON.parse(found.body.toString()) as Json);
    }
  }
  for (const network of new Set(plan.networks)) {
    if (!(await isOwned(options, "network", network))) throw notFound("network", network, scope);
  }
  for (const container of new Set(plan.containers)) {
    if (!(await isOwned(options, "container", container))) throw notFound("container", container, scope);
  }
}

// == Ports: the route of the forwarder

/**
 * One published port of a running container (`GET /sand/ports`). The forwarder in the sandbox listens on
 * 127.0.0.1:<hostPort> and connects to <address>:<containerPort> on the sandbox network. `service` and `project`: the
 * Compose labels, for a later router by name.
 */
export interface PortEntry {
  /** The name of the container that the sandbox sees. */
  container: string;
  id: string;
  /** The address of the container on the sandbox network ("" if it has none). */
  address: string;
  containerPort: number;
  hostPort: number;
  protocol: string;
  service?: string;
  project?: string;
}

/** The published ports of the running containers in a list answer of the engine (`GET /containers/json`). */
export function portEntries(scope: BrokerScope, containers: Json[]): PortEntry[] {
  const entries: PortEntry[] = [];
  for (const container of containers) {
    if (container.State !== undefined && container.State !== "running") continue;
    const labels = (container.Labels as Record<string, string> | null) ?? {};
    if (labels[LABEL_BROKER] !== scope.sandbox) continue;
    const networks = ((container.NetworkSettings as Json | undefined)?.Networks as Record<string, { IPAddress?: string }> | undefined) ?? {};
    const name = sandboxName(scope, ((container.Names as string[] | undefined) ?? [])[0] ?? "").replace(/^\//, "");
    for (const port of publishedPorts(labels)) {
      if (!/^\d+$/.test(port.host)) continue;
      const [containerPort, protocol] = port.container.split("/");
      entries.push({
        container: name,
        id: String(container.Id ?? ""),
        address: networks[scope.network]?.IPAddress ?? "",
        containerPort: Number(containerPort),
        hostPort: Number(port.host),
        protocol: protocol ?? "tcp",
        ...(labels["com.docker.compose.service"] ? { service: labels["com.docker.compose.service"] } : {}),
        ...(labels["com.docker.compose.project"] ? { project: labels["com.docker.compose.project"] } : {}),
      });
    }
  }
  return entries.sort((a, b) => a.hostPort - b.hostPort || a.protocol.localeCompare(b.protocol));
}

/**
 * The names of one running container (`GET /sand/ports`, names.ts): the router of the forwarder sends
 * http(s)://<name> to <address>:<port>.
 */
export interface NameEntry {
  /** The name of the container that the sandbox sees. */
  container: string;
  id: string;
  address: string;
  names: string[];
  port: number;
  service?: string;
  project?: string;
}

/** The names of the running containers in a list answer of the engine. Sorted by container: the first has a name. */
export function nameEntries(scope: BrokerScope, containers: Json[]): NameEntry[] {
  const entries: NameEntry[] = [];
  for (const container of containers) {
    if (container.State !== undefined && container.State !== "running") continue;
    const labels = (container.Labels as Record<string, string> | null) ?? {};
    if (labels[LABEL_BROKER] !== scope.sandbox) continue;
    const networks = ((container.NetworkSettings as Json | undefined)?.Networks as Record<string, { IPAddress?: string }> | undefined) ?? {};
    const name = sandboxName(scope, ((container.Names as string[] | undefined) ?? [])[0] ?? "").replace(/^\//, "");
    // The TCP ports of the container: the exposed ones (the engine lists them) and the published ones.
    const ports = [
      ...((container.Ports as Json[] | undefined) ?? []).filter((port) => (port.Type ?? "tcp") === "tcp").map((port) => Number(port.PrivatePort)),
      ...publishedPorts(labels).filter((port) => port.container.endsWith("/tcp")).map((port) => Number(port.container.split("/")[0])),
    ].filter((port) => port > 0);
    const names = hostNames(name, labels);
    if (names.length === 0) continue;
    entries.push({
      container: name,
      id: String(container.Id ?? ""),
      address: networks[scope.network]?.IPAddress ?? "",
      names,
      port: httpPort(labels, ports),
      ...(labels["com.docker.compose.service"] ? { service: labels["com.docker.compose.service"] } : {}),
      ...(labels["com.docker.compose.project"] ? { project: labels["com.docker.compose.project"] } : {}),
    });
  }
  return entries.sort((a, b) => a.container.localeCompare(b.container));
}

/**
 * The state of the ports in one broker. `version` grows at each start, stop or remove through the broker. The
 * forwarder asks with `applied=<epoch>:<version>` (the list it applied); the answer of a start waits (up to 3
 * seconds) until the forwarder applied the new list, so a client can connect at once after `docker start`.
 */
interface PortsState {
  epoch: string;
  version: number;
  applied: number;
  lastPoll: number;
  listeners: Set<() => void>;
  /** The creates go one at a time: two random ports must not be the same. */
  queue: Promise<unknown>;
  /** The check or start of the builder that runs now (one at a time; a request joins it): builderStart. */
  builderStart: BuilderStart | null;
  /** The message of the last start of the builder that failed (the inspect while a new start runs shows it). */
  builderError: string;
  /**
   * The execs of the broker for a builder that cannot run: the ID, the `sand:` message, and whether the exec reads stdin
   * (buildx; else only the message) (builderFailure).
   */
  failedExecs: Map<string, { message: string; stdin: boolean }>;
  /** The execs of the broker for a builder that starts (startingExec): the held dials. */
  startingExecs: Map<string, StartingExec>;
}

function newPortsState(): PortsState {
  return { epoch: Math.random().toString(36).slice(2, 10), version: 0, applied: 0, lastPoll: 0, listeners: new Set(), queue: Promise.resolve(), builderStart: null, builderError: "", failedExecs: new Map(), startingExecs: new Map() };
}

function notifyPorts(state: PortsState): void {
  for (const listener of [...state.listeners]) listener();
}

/** Wait until `done()` is true or the time is over. */
function waitPorts(state: PortsState, done: () => boolean, ms: number): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      state.listeners.delete(check);
      resolve();
    };
    const check = () => {
      if (done()) finish();
    };
    const timer = setTimeout(finish, ms);
    state.listeners.add(check);
  });
}

function serially<T>(state: PortsState, work: () => Promise<T>): Promise<T> {
  const result = state.queue.then(work, work);
  state.queue = result.catch(() => {});
  return result;
}

/** The containers of the sandbox, from the engine. */
async function sandboxContainers(options: BrokerOptions, runningOnly: boolean): Promise<Json[]> {
  const filters: Record<string, string[]> = { label: [`${LABEL_BROKER}=${options.scope.sandbox}`] };
  if (runningOnly) filters.status = ["running"];
  const answer = await engineRequest(options.engine, "GET", `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify(filters))}`);
  if (answer.status !== 200) throw new Refusal(502, `the engine did not list the containers (status ${answer.status})`);
  return JSON.parse(answer.body.toString()) as Json[];
}

/** `GET /sand/ports?applied=<epoch>:<version>&wait=<ms>`: the published ports and the names of the running containers. */
async function portsRoute(options: BrokerOptions, state: PortsState, client: Duplex, url: URL): Promise<void> {
  const [epoch, version] = (url.searchParams.get("applied") ?? "").split(":");
  const applied = epoch === state.epoch ? Number(version) || 0 : -1;
  state.lastPoll = Date.now();
  if (applied > state.applied) {
    state.applied = applied;
    notifyPorts(state);
  }
  // A long poll: the answer comes at a change, or after the wait (a container can also stop by itself).
  const wait = Math.min(Number(url.searchParams.get("wait")) || 0, 5000);
  if (wait > 0 && applied >= state.version) await waitPorts(state, () => state.version > applied, wait);
  state.lastPoll = Date.now();
  const current = state.version;
  const containers = await sandboxContainers(options, true);
  const ports = portEntries(options.scope, containers);
  const names = nameEntries(options.scope, containers);
  send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify({ epoch: state.epoch, version: current, ports, names })));
}

/** A start must not take a host port of another running container of the sandbox (as the engine refuses it). */
async function checkPortsFree(options: BrokerOptions, ref: string): Promise<void> {
  const found = await engineRequest(options.engine, "GET", `/containers/${encodeURIComponent(ref)}/json`);
  if (found.status !== 200) return;
  const container = JSON.parse(found.body.toString()) as Json;
  const mine = new Set(hostPortKeys(publishedPorts((container.Config as Json | undefined)?.Labels as Record<string, string> | undefined)));
  if (mine.size === 0) return;
  for (const other of await sandboxContainers(options, true)) {
    if (other.Id === container.Id) continue;
    for (const key of hostPortKeys(publishedPorts(other.Labels as Record<string, string> | undefined))) {
      if (mine.has(key)) throw new Refusal(500, `Bind for ${PUBLISHED_HOST_IP}:${key.split("/")[0]} failed: port is already allocated`);
    }
  }
}

/** The exposed ports of an image (for `-P`). */
async function imageExposedPorts(engine: EngineAddress, image: unknown): Promise<string[]> {
  if (typeof image !== "string" || image === "") return [];
  const found = await engineRequest(engine, "GET", `/images/${encodeURIComponent(image)}/json`);
  if (found.status !== 200) return [];
  return Object.keys((((JSON.parse(found.body.toString()) as Json).Config as Json | undefined)?.ExposedPorts as Json | null) ?? {});
}

/** The labels of an image in the engine, or null: no such image. */
async function imageLabels(engine: EngineAddress, name: string): Promise<Record<string, string> | null> {
  const found = await engineRequest(engine, "GET", `/images/${encodeURIComponent(name)}/json`);
  if (found.status !== 200) return null;
  return ((((JSON.parse(found.body.toString()) as Json).Config as Json | undefined)?.Labels ?? {}) as Record<string, string> | null) ?? {};
}

/** The engine names of the image names that the sandbox reads: the name of its namespace if the engine has it. */
export async function resolveImages(options: BrokerOptions, reads: ImageReads): Promise<void> {
  const { engine, scope } = options;
  const engineNames: string[] = [];
  for (const name of reads.names) {
    const parsed = parseImageName(name);
    const own = parsed && parsed.digest === undefined ? sandboxImage(scope.sandbox, parsed) : null;
    if (own && (await imageLabels(engine, own)) !== null) {
      if (reads.use === "push") {
        throw new Refusal(403, `the image ${name} was built in this sandbox: the engine is shared, and a sandbox pushes only the images that it pulled`);
      }
      engineNames.push(own);
      continue;
    }
    if (reads.use === "run") {
      // A shared name with the label of another sandbox: written by an older broker. The sandbox does not run it.
      const labels = await imageLabels(engine, name);
      const builder = labels?.[LABEL_BROKER];
      if (builder !== undefined && builder !== scope.sandbox) {
        throw new Refusal(403, `the image ${name} was built by another sandbox: pull it again (docker pull ${name}) or build it here`);
      }
    }
    engineNames.push(name);
  }
  reads.apply(engineNames);
}

/** False for an attach or an exec start with no stdin. */
async function readsStdin(options: BrokerOptions, url: URL): Promise<boolean> {
  const path = url.pathname.replace(/^\/v[\d.]+\//, "/");
  if (/^\/containers\/[^/]+\/attach$/.test(path)) return /^(1|true)$/i.test(url.searchParams.get("stdin") ?? "");
  const exec = /^\/exec\/([^/]+)\/start$/.exec(path);
  if (!exec) return true;
  const found = await engineRequest(options.engine, "GET", `/exec/${exec[1]}/json`);
  if (found.status !== 200) return true;
  return (JSON.parse(found.body.toString()) as Json).OpenStdin !== false;
}

/**
 * `docker load`: the archive goes to the engine through LoadRewriter (the names of the sandbox), with chunked transfer
 * encoding (its size changes). A refused archive ends the stream before its end: the engine loads nothing, and the
 * client gets the refusal (or, after the engine answered, a closed connection).
 */
function loadRoute(options: BrokerOptions, plan: RequestPlan, incoming: IncomingHead, client: HalfOpenSocket): void {
  const { scope, engine } = options;
  const headers = incoming.headers.filter((header) => !/^(content-length|transfer-encoding|connection|expect):/i.test(header));
  headers.push("Transfer-Encoding: chunked", "Connection: close");
  const body = incoming.chunked ? new ChunkedBody() : new LengthBody(incoming.length);
  const rewriter = new LoadRewriter(scope.sandbox);
  const encoder = new ChunkEncoder();
  const upstream = openEngineStream(engine);
  const names = new NamespaceStream(scope.sandbox);
  let answered = false;
  let failed = false;
  upstream.write(`${plan.method} ${plan.target} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
  // No half-close of the engine connection at the end of the body: the HTTP server of dockerd (Go) reads EOF as a
  // client that went away and cancels the load ("context canceled" in buildx; found by the CI job buildkit). The
  // engine closes the connection after its answer (Connection: close).
  body.pipe(rewriter).pipe(encoder).pipe(upstream, { end: false });
  upstream.pipe(names).pipe(client);
  names.once("data", () => (answered = true));
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  const refuse = (error: Error) => {
    if (failed) return;
    failed = true;
    encoder.unpipe(upstream);
    upstream.unpipe(names);
    upstream.destroy();
    if (answered || client.destroyed) return client.destroy();
    if (error instanceof LoadRefusal) sendError(client, 403, `sand: docker load: ${error.message}`);
    else sendError(client, 500, `sand broker: ${error.message}`);
  };
  body.on("error", refuse);
  rewriter.on("error", refuse);
  upstream.on("error", close);
  names.on("error", close);
  client.on("error", close);
  client.on("close", () => upstream.destroy());
  if (incoming.rest.length > 0) body.write(incoming.rest);
  client.pipe(body);
  client.resume();
}

/** The prefix of the IDs of the execs of the broker for a builder that cannot run (not hex: not an engine exec). */
const FAILED_EXEC = "sand-builder-failed-";
/** The most execs of a failed builder that the broker keeps (the oldest goes). */
const MAX_FAILED_EXECS = 64;
/** The longest message in a gRPC answer (one HTTP/2 frame). */
const MAX_DIAL_MESSAGE = 4000;

/**
 * The builder cannot run (ensureBuilder failed): `docker exec -i sand-builder buildctl dial-stdio` (buildx) must still
 * get its exec, so that the `sand:` message reaches buildx as a gRPC error (dial-error.ts). The inspect answers 200
 * with the message in `State.Error`; the exec create answers an exec of the broker (failedExecRoute).
 */
function builderFailure(state: PortsState, client: HalfOpenSocket, kind: "inspect" | "exec", error: unknown, stdin: boolean): void {
  const message = dialMessage(error);
  console.error(`sand-docker-broker: ${message}`);
  if (kind === "inspect") {
    const container = { Id: "", Name: `/${BUILDER_NAME}`, State: { Status: "exited", Running: false, ExitCode: 1, Error: message }, Config: { Labels: {} } };
    return send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify(container)));
  }
  const id = `${FAILED_EXEC}${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  state.failedExecs.set(id, { message, stdin });
  if (state.failedExecs.size > MAX_FAILED_EXECS) state.failedExecs.delete(state.failedExecs.keys().next().value!);
  send(client, 201, ["Content-Type: application/json"], Buffer.from(JSON.stringify({ Id: id })));
}

/**
 * An exec of the broker for a builder that cannot run. `start`: the stream of the exec (no TTY): the message on stderr,
 * and, for an exec with stdin (buildx), on stdout an HTTP/2 server that answers each gRPC request with the message (dial-error.ts), until the client
 * closes. `json`: the exec ended with the code 1. `resize`: nothing to do.
 */
function failedExecRoute(state: PortsState, client: HalfOpenSocket, incoming: IncomingHead, id: string, action: string): void {
  const { message, stdin } = state.failedExecs.get(id)!;
  if (action === "json") {
    state.failedExecs.delete(id);
    const exec = { ID: id, Running: false, ExitCode: 1, ContainerID: "", OpenStdin: true, ProcessConfig: { entrypoint: "buildctl", arguments: ["dial-stdio"], tty: false } };
    return send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify(exec)));
  }
  if (action === "resize" || incoming.method !== "POST") return send(client, 200, [], Buffer.alloc(0));
  const upgrade = incoming.headers.some((header) => /^upgrade:/i.test(header));
  client.write(
    upgrade
      ? "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"
      : "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: close\r\n\r\n",
  );
  client.write(stdFrame(2, Buffer.from(`${message}\n`)));
  // No stdin (a person ran the exec, not buildx): the message only.
  if (!stdin) return void client.end();
  const server = new GrpcRefusal(message, (bytes) => {
    if (!client.destroyed) client.write(stdFrame(1, bytes));
  });
  server.start();
  const feed = (chunk: Buffer) => {
    if (!server.push(chunk)) client.end();
  };
  const rest = incoming.rest.subarray(incoming.length);
  if (rest.length > 0) feed(rest);
  client.on("data", feed);
  client.on("end", () => client.end());
  client.on("error", () => client.destroy());
  client.resume();
}

/**
 * The check or start of the builder (ensureBuilder) that runs now, else a new one. `ready`: the builder runs. `slow`:
 * the builder must be made (the image, the volume, the container), which can take longer than buildx waits (below).
 */
interface BuilderStart {
  ready: Promise<void>;
  slow: Promise<void>;
}

function builderStart(options: BrokerOptions, state: PortsState): BuilderStart {
  if (state.builderStart) return state.builderStart;
  let signal: () => void = () => {};
  const slow = new Promise<void>((resolve) => (signal = resolve));
  const start: BuilderStart = { ready: ensureBuilder(options.engine, options.scope, signal), slow };
  state.builderStart = start;
  start.ready.then(
    () => {
      state.builderError = "";
      if (state.builderStart === start) state.builderStart = null;
    },
    (error: unknown) => {
      state.builderError = dialMessage(error);
      if (state.builderStart === start) state.builderStart = null;
    },
  );
  return start;
}

/** The `sand:` message of a builder that cannot run, for buildx (one HTTP/2 frame). */
function dialMessage(error: unknown): string {
  const text = (error as Error).message ?? String(error);
  return (text.startsWith("sand:") ? text : `sand: the BuildKit builder of the sandbox: ${text}`).slice(0, MAX_DIAL_MESSAGE);
}

/** The prefix of the IDs of the execs of the broker for a builder that starts (not hex: not an engine exec). */
const STARTING_EXEC = "sand-builder-starting-";
/** The most held dials that the broker keeps (the oldest goes). */
const MAX_STARTING_EXECS = 64;

/**
 * A held dial (docs/docker-design.md, "A slow start of the builder"): the exec of `buildctl dial-stdio` while the
 * builder starts. `body`: the checked exec (builderExec). `exec`: the exec of the engine, once the builder runs.
 * `failed`: the builder could not start.
 */
interface StartingExec {
  ready: Promise<void>;
  body: Record<string, unknown>;
  stdin: boolean;
  exec?: string;
  failed?: boolean;
}

/**
 * The builder starts: the exec create answers an exec of the broker at once. The docker CLI (buildx runs
 * `docker exec -i sand-builder buildctl dial-stdio`) inspects the builder, makes the exec and starts it before the
 * gRPC client of buildx gets a byte, and that client gives up after 20 s with no HTTP/2 handshake (then buildx waits 20
 * s more): a new builder on a new Azure Docker host takes longer.
 */
function startingExec(state: PortsState, client: HalfOpenSocket, ready: Promise<void>, body: Record<string, unknown>, stdin: boolean): void {
  const id = `${STARTING_EXEC}${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  state.startingExecs.set(id, { ready, body, stdin });
  if (state.startingExecs.size > MAX_STARTING_EXECS) state.startingExecs.delete(state.startingExecs.keys().next().value!);
  send(client, 201, ["Content-Type: application/json"], Buffer.from(JSON.stringify({ Id: id })));
}

/** The answer of an inspect of the builder while it starts: it is there, not running yet (and the last error). */
function startingBuilderAnswer(state: PortsState): Json {
  return { Id: "", Name: `/${BUILDER_NAME}`, State: { Status: "created", Running: false, ExitCode: 0, Error: state.builderError }, Config: { Labels: {} } };
}

/**
 * An exec of the broker for a builder that starts. `start`: the stream (no TTY). With stdin (buildx), the broker sends
 * the SETTINGS of an HTTP/2 server at once and keeps the bytes of the client. When the builder runs, it makes the exec
 * of the engine (the checked command), starts it, gives it the kept bytes (with no ACK of those SETTINGS:
 * SettingsAckFilter), and pipes the stream both ways: buildkitd answers the held requests. When the builder cannot
 * start: the `sand:` message on stderr and, with stdin, the gRPC error of dial-error.ts for each request. `json`: the
 * exec of the engine, else ended with the code 1 (failed or not started). `resize`: nothing to do.
 */
async function startingExecRoute(options: BrokerOptions, state: PortsState, client: HalfOpenSocket, incoming: IncomingHead, id: string, action: string): Promise<void> {
  const held = state.startingExecs.get(id)!;
  if (action === "json") {
    if (held.exec) {
      const answer = await engineRequest(options.engine, "GET", `/exec/${encodeURIComponent(held.exec)}/json`);
      if (answer.status !== 200) return send(client, answer.status, answer.headers, answer.body);
      return send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify({ ...(JSON.parse(answer.body.toString()) as Json), ID: id })));
    }
    // A failed dial ended: the broker forgets it after this answer.
    if (held.failed) state.startingExecs.delete(id);
    const exec = { ID: id, Running: !held.failed, ExitCode: held.failed ? 1 : 0, ContainerID: "", OpenStdin: held.stdin, ProcessConfig: { entrypoint: "buildctl", arguments: ["dial-stdio"], tty: false } };
    return send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify(exec)));
  }
  if (action === "resize" || incoming.method !== "POST") return send(client, 200, [], Buffer.alloc(0));
  const upgrade = incoming.headers.some((header) => /^upgrade:/i.test(header));
  client.write(
    upgrade
      ? "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"
      : "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: close\r\n\r\n",
  );
  if (held.stdin) client.write(stdFrame(1, h2Settings()));
  // The bytes of the client: all (for the gRPC error), and those for buildkitd.
  const filter = new SettingsAckFilter();
  const raw: Buffer[] = [];
  const kept: Buffer[] = [];
  let ended = false;
  let gone = false;
  const keep = (chunk: Buffer) => {
    raw.push(chunk);
    kept.push(filter.push(chunk));
  };
  const onEnd = () => (ended = true);
  const onGone = () => (gone = true);
  const rest = incoming.rest.subarray(incoming.length);
  if (rest.length > 0) keep(rest);
  client.on("data", keep);
  client.on("end", onEnd);
  client.on("close", onGone);
  client.on("error", () => client.destroy());
  client.resume();

  const fail = (message: string) => {
    held.failed = true;
    console.error(`sand-docker-broker: ${message}`);
    if (gone) return;
    client.off("data", keep);
    client.write(stdFrame(2, Buffer.from(`${message}\n`)));
    if (!held.stdin || ended) return void client.end();
    // The SETTINGS of the broker went out: the server answers the rest (and the requests that it kept).
    const server = new GrpcRefusal(message, (bytes) => {
      if (!client.destroyed) client.write(stdFrame(1, bytes));
    });
    const feed = (chunk: Buffer) => {
      if (!server.push(chunk)) client.end();
    };
    feed(Buffer.concat(raw));
    client.on("data", feed);
    client.on("end", () => client.end());
  };

  try {
    await held.ready;
  } catch (error) {
    return fail(dialMessage(error));
  }
  if (gone) return;
  const made = await engineRequest(options.engine, "POST", `/containers/${encodeURIComponent(builderName(options.scope.sandbox))}/exec`, held.body);
  if (made.status !== 201) return fail(`sand: the BuildKit builder of the sandbox: the exec of buildctl dial-stdio failed: ${engineMessage(made)}`);
  const exec = String((JSON.parse(made.body.toString()) as Json).Id ?? "");
  held.exec = exec;

  // The start of the exec of the engine: the request of the client, with the ID of the engine.
  const target = incoming.target.replace(`/exec/${id}/`, `/exec/${encodeURIComponent(exec)}/`);
  const startBody = incoming.rest.subarray(0, incoming.length);
  const upstream = openEngineStream(options.engine);
  upstream.write(`POST ${target} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${startBody.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
  upstream.write(startBody);
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.on("error", close);
  client.on("close", close);
  if (gone) return close();
  let head: Buffer | null = Buffer.alloc(0);
  upstream.on("data", (chunk: Buffer) => {
    if (head === null) {
      if (!client.write(chunk)) upstream.pause();
      return;
    }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    const status = Number(head.subarray(0, end).toString().split(" ")[1]);
    const after = head.subarray(end + 4);
    head = null;
    if (status !== 101 && status !== 200) {
      upstream.destroy();
      held.exec = undefined;
      return fail(`sand: the BuildKit builder of the sandbox: the start of buildctl dial-stdio failed: status ${status} ${after.toString().trim()}`);
    }
    if (after.length > 0) client.write(after);
    // The kept bytes, then the stream.
    client.off("data", keep);
    const first = Buffer.concat(kept);
    if (first.length > 0) upstream.write(first);
    if (ended) return void upstream.end();
    client.on("data", (data: Buffer) => {
      const bytes = filter.push(data);
      if (bytes.length > 0 && !upstream.write(bytes)) client.pause();
    });
    upstream.on("drain", () => client.resume());
    client.on("end", () => upstream.end());
  });
  client.on("drain", () => upstream.resume());
  upstream.on("end", () => client.end());
}

async function handle(options: BrokerOptions, state: PortsState, client: HalfOpenSocket, scoped = false): Promise<void> {
  const { scope, engine } = options;
  const incoming = await readHead(client);
  const url = new URL(incoming.target, "http://docker");
  const failed = /^(?:\/v[\d.]+)?\/exec\/([^/]+)\/(start|json|resize)$/.exec(url.pathname);
  if (failed && state.failedExecs.has(failed[1]!)) return failedExecRoute(state, client, incoming, failed[1]!, failed[2]!);
  if (failed && state.startingExecs.has(failed[1]!)) return startingExecRoute(options, state, client, incoming, failed[1]!, failed[2]!);
  if (url.pathname === "/sand/ports" && incoming.method === "GET") {
    // The route of the forwarder in the sandbox, not of a container with the scoped socket.
    if (scoped) throw new Refusal(404, "page not found");
    return portsRoute(options, state, client, url);
  }
  let body: Record<string, unknown> | undefined;
  const whole = !incoming.chunked && isJson(incoming.headers) && incoming.length > 0;
  if (whole) body = JSON.parse(incoming.rest.subarray(0, incoming.length).toString() || "{}") as Record<string, unknown>;

  const plan = planRequest(scope, incoming.method, incoming.target, body);
  // The engine also reads a JSON body with no Content-Type: the policy must read the same body.
  if (plan.json && body === undefined && (incoming.chunked || incoming.length > 0)) {
    throw new Refusal(415, "the body of this request must be JSON (Content-Type: application/json)");
  }
  if (plan.images) await resolveImages(options, plan.images);
  for (const { kind, ref } of plan.owned) {
    if (!(await isOwned(options, kind, ref))) throw notFound(kind, ref, scope);
  }
  if (plan.builder === "inspect" || plan.builder === "exec") {
    // A running builder: the answer of the engine. A builder that must be made: an answer at once (the held dial).
    const start = builderStart(options, state);
    let first: "ready" | "slow";
    try {
      first = await Promise.race([start.ready.then(() => "ready" as const), start.slow.then(() => "slow" as const)]);
    } catch (error) {
      return builderFailure(state, client, plan.builder, error, body?.AttachStdin === true);
    }
    if (first === "slow") {
      if (plan.builder === "inspect") return send(client, 200, ["Content-Type: application/json"], Buffer.from(JSON.stringify(startingBuilderAnswer(state))));
      return startingExec(state, client, start.ready, plan.body!, body?.AttachStdin === true);
    }
    const answer = await engineRequest(engine, plan.method, plan.target, plan.body, incoming.headers);
    if (plan.builder === "inspect" && answer.status === 200) {
      return send(client, answer.status, answer.headers, Buffer.from(JSON.stringify(builderAnswer(JSON.parse(answer.body.toString()) as Json))));
    }
    return send(client, answer.status, answer.headers, answer.body);
  }
  if (plan.load) return loadRoute(options, plan, incoming, client);
  if (plan.container) {
    const container = plan.container;
    await prepareContainer(options, container);
    // The host ports: free ports of the sandbox, one create at a time.
    const answer = await serially(state, async () => {
      const used = (await sandboxContainers(options, false)).flatMap((other) => hostPortKeys(publishedPorts(other.Labels as Record<string, string> | undefined)));
      assignPorts(scope, container, used, container.publishAll ? await imageExposedPorts(engine, container.body.Image) : []);
      return engineRequest(engine, plan.method, plan.target, container.body, incoming.headers);
    });
    return send(client, answer.status, answer.headers, answer.body);
  }
  if (plan.lifecycle) {
    if (plan.lifecycle === "start") await checkPortsFree(options, plan.owned[0]!.ref);
    const answer = await engineRequest(engine, plan.method, plan.target, undefined, incoming.headers);
    if (answer.status >= 200 && answer.status < 300) {
      const target = ++state.version;
      notifyPorts(state);
      // A forwarder that asked in the last 10 seconds: wait until it listens on the new ports.
      if (plan.lifecycle === "start" && Date.now() - state.lastPoll < 10_000) await waitPorts(state, () => state.applied >= target, 3000);
    }
    return send(client, answer.status, answer.headers, answer.body);
  }

  // A JSON answer with names: one whole request, then the changed answer.
  if (plan.answer) {
    const answer = await engineRequest(engine, plan.method, plan.target, plan.body ?? body, incoming.headers);
    if (answer.status >= 200 && answer.status < 300 && answer.body.length > 0) {
      const changed = rewriteAnswer(scope, plan.answer, JSON.parse(answer.body.toString()));
      return send(client, answer.status, answer.headers, Buffer.from(JSON.stringify(changed)));
    }
    return send(client, answer.status, answer.headers, answer.body);
  }

  // Else: the request goes on, and the bytes are piped in both directions (attach, exec, logs -f, build, events).
  const newBody = plan.body ? Buffer.from(JSON.stringify(plan.body)) : whole ? incoming.rest.subarray(0, incoming.length) : incoming.rest;
  const upgrade = incoming.headers.some((header) => /^upgrade:/i.test(header));
  const headers = incoming.headers.filter((header) => !/^(content-length|connection):/i.test(header) && !(plan.body && /^transfer-encoding:/i.test(header)));
  if (!incoming.chunked || plan.body) headers.push(`Content-Length: ${plan.body || whole ? newBody.length : incoming.length}`);
  headers.push(upgrade ? "Connection: Upgrade" : "Connection: close");
  // A Unix socket listener of Bun closes at the half-close of the client (half-open.ts): a stream with no stdin does
  // not read the client after the request, so the output still comes. (A stream with stdin on the scoped socket can
  // still lose the output that comes after the end of stdin.)
  const hold = client.unixListener && upgrade && !(await readsStdin(options, url));
  if (hold) client.holdReads();
  // Both ends keep a half-close: the Docker CLI ends its data after the upgrade of an attach, and the output comes after.
  const upstream = openEngineStream(engine);
  upstream.write(`${plan.method} ${plan.target} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
  upstream.write(newBody);
  if (hold) {
    // The end of the output ends the connection (the end of the data of the client is not read).
    client.on("finish", () => client.destroy());
  } else {
    client.pipe(upstream);
    client.resume();
  }
  // The JSON messages of a build, a pull, a push, the events: the names of the namespace go (images.ts).
  const names = !upgrade && streamsImageNames(url.pathname.replace(/^\/v[\d.]+(?=\/)/, "")) ? new NamespaceStream(scope.sandbox, /^(\/v[\d.]+)?\/events$/.test(url.pathname) ? ownEvent(scope.sandbox, LABEL_BROKER) : undefined) : null;
  (names ? upstream.pipe(names) : upstream).pipe(client);
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.on("error", close);
  names?.on("error", close);
  client.on("error", close);
  // The client is gone: nothing more to give it. (The engine ending its data ends the client through the pipe.)
  client.on("close", close);
}

/**
 * True if the address may use the broker. An entry of `allowFrom` is an address, or a name that the broker resolves
 * at each connection (the network alias of the sandbox container: its address can change at a restart).
 */
export async function isAllowed(allowFrom: string[] | undefined, address: string): Promise<boolean> {
  if (!allowFrom || allowFrom.length === 0) return true;
  const from = address.replace(/^::ffff:/, "");
  for (const entry of allowFrom) {
    if (isIP(entry)) {
      if (entry === from) return true;
      continue;
    }
    try {
      const found = await lookup(entry, { all: true });
      if (found.some((item) => item.address.replace(/^::ffff:/, "") === from)) return true;
    } catch {
      // A name that does not resolve allows no address.
    }
  }
  return false;
}

/**
 * Start the broker. `listen`: the address of the sandbox ("<port>", "<host>:<port>" or a Unix socket path), with
 * `allowFrom`. `socket`: optional, the path of the scoped socket for the containers of the agent (no `allowFrom`: the
 * file is only in the socket volume). Both use one state of the ports.
 */
export function startBroker(
  options: BrokerOptions,
  listen: string,
  socket?: string,
): { close: () => void; ready: Promise<{ port?: number }>; builderIdle: () => Promise<void> } {
  const state = newPortsState();
  // Bun.listen, not node:net: a socket of node:net in Bun 1.3 cannot write after the half-close of its peer (half-open.ts).
  const connection = (scoped: boolean) => (client: HalfOpenSocket) => {
    (async () => {
      // Also for GET /sand/ports: only the sandbox may use the broker.
      if (!scoped && !(await isAllowed(options.allowFrom, client.remoteAddress ?? ""))) {
        throw new Refusal(403, "this address may not use the Docker broker of the sandbox");
      }
      await handle(options, state, client, scoped);
    })().catch((error: unknown) => {
      if (client.destroyed) return;
      // Close the connection (also the half-open socket of Bun).
      if (error instanceof ClientGone) return void client.destroy();
      if (error instanceof Refusal) sendError(client, error.status, error.message);
      else sendError(client, 500, `sand broker: ${(error as Error).message}`);
    });
  };
  const onPath = (path: string, scoped: boolean) => {
    rmSync(path, { force: true });
    const listener = listenHalfOpen({ unix: path }, connection(scoped));
    chmodSync(path, 0o666);
    return listener;
  };
  let server: Bun.SocketListener<HalfOpenSocket>;
  if (/^\d+$/.test(listen)) server = listenHalfOpen({ hostname: "0.0.0.0", port: Number(listen) }, connection(false));
  else if (/^[^/]+:\d+$/.test(listen)) {
    const [host, port] = listen.split(":");
    server = listenHalfOpen({ hostname: host!, port: Number(port) }, connection(false));
  } else server = onPath(listen, false);
  const scopedServer = socket ? onPath(socket, true) : undefined;
  const port = (server as { port?: number }).port;
  return {
    close: () => {
      server.stop(true);
      scopedServer?.stop(true);
    },
    ready: Promise.resolve(port ? { port } : {}),
    // The start of the builder that runs now has ended (the inspect and the exec do not wait for it: the tests do).
    builderIdle: () => state.builderStart?.ready.then(() => {}, () => {}) ?? Promise.resolve(),
  };
}

export function scopeFromEnvironment(env: Record<string, string | undefined>): BrokerScope {
  const sandbox = env.SAND_BROKER_SANDBOX;
  const network = env.SAND_BROKER_NETWORK;
  if (!sandbox || !network) throw new Error("SAND_BROKER_SANDBOX and SAND_BROKER_NETWORK are required");
  return {
    sandbox,
    network,
    nanoCpus: Math.round(Number(env.SAND_BROKER_CPUS ?? 2) * 1e9),
    memoryBytes: Number(env.SAND_BROKER_MEMORY_MB ?? 2048) * 1024 * 1024,
    pidsLimit: Number(env.SAND_BROKER_PIDS ?? 2048),
    env: env.SAND_BROKER_ENV ? (JSON.parse(env.SAND_BROKER_ENV) as Record<string, string>) : {},
    ...(env.SAND_BROKER_WORKSPACE_VOLUME
      ? { workspace: { volume: env.SAND_BROKER_WORKSPACE_VOLUME, dir: env.SAND_BROKER_WORKSPACE_DIR || "/workspace" } }
      : {}),
    ...(env.SAND_BROKER_EGRESS === "closed" ? { closed: true } : {}),
    ...(env.SAND_BROKER_PORT_RANGE ? { portRange: portRange(env.SAND_BROKER_PORT_RANGE) } : {}),
    ...(env.SAND_BROKER_BIND_REFUSAL ? { bindRefusal: env.SAND_BROKER_BIND_REFUSAL } : {}),
    builder: {
      image: env.SAND_BROKER_BUILDKIT_IMAGE || DEFAULT_BUILDER.image,
      keepMb: env.SAND_BROKER_BUILDKIT_KEEP_MB ? Number(env.SAND_BROKER_BUILDKIT_KEEP_MB) : DEFAULT_BUILDER.keepMb,
      ...(env.SAND_BROKER_BUILDKIT_APPARMOR ? { apparmor: env.SAND_BROKER_BUILDKIT_APPARMOR } : {}),
      ...(env.SAND_BROKER_BUILDKIT_ARCHIVE ? { archive: env.SAND_BROKER_BUILDKIT_ARCHIVE } : {}),
      ...(env.SAND_BROKER_BUILDKIT_CA && isCertificate(env.SAND_BROKER_BUILDKIT_CA) ? { ca: env.SAND_BROKER_BUILDKIT_CA } : {}),
    },
    ...(env.SAND_BROKER_SOCKET_VOLUME
      ? {
          socket: {
            volume: env.SAND_BROKER_SOCKET_VOLUME,
            file: env.SAND_BROKER_SOCKET_FILE || "docker.sock",
            paths: (env.SAND_BROKER_SOCKET_PATHS ?? "").split(",").map((path) => path.trim()).filter((path) => path.startsWith("/")),
          },
        }
      : {}),
  };
}

function portRange(value: string): [number, number] {
  const match = /^(\d+)-(\d+)$/.exec(value.trim());
  const [first, last] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (!match || first < 1 || last > 65535 || first > last) throw new Error(`SAND_BROKER_PORT_RANGE must be "<first>-<last>" (1 to 65535): "${value}"`);
  return [first, last];
}

if (import.meta.main) {
  const scope = scopeFromEnvironment(process.env);
  const engine = engineAddress(process.env.SAND_BROKER_ENGINE);
  // No engine: stop with a clear message (sand shows it), not a broker that answers each request with an error.
  const ping = await engineRequest(engine, "GET", "/_ping").catch((error: unknown) => error as Error);
  if (ping instanceof Error || ping.status !== 200) {
    console.error(`sand-docker-broker: the engine at ${process.env.SAND_BROKER_ENGINE ?? "/var/run/docker.sock"} does not answer: ${ping instanceof Error ? ping.message : `status ${ping.status}`}`);
    process.exit(1);
  }
  if (process.env.SAND_BROKER_CREATE_NETWORK === "1") {
    const found = await engineRequest(engine, "GET", `/networks/${encodeURIComponent(scope.network)}`);
    if (found.status === 404) await engineRequest(engine, "POST", "/networks/create", { Name: scope.network, Driver: "bridge", Labels: { [LABEL_SANDBOX]: scope.sandbox } });
  }
  let registryLine = "";
  if (process.env.SAND_BROKER_REGISTRY_LISTEN) {
    // The local registry of the sandbox. With no registry the builds work as before (FROM reads the registries only).
    try {
      const registry = await startRegistry(
        {
          engine,
          sandbox: scope.sandbox,
          network: scope.network,
          cacheDir: process.env.SAND_BROKER_REGISTRY_CACHE || join(tmpdir(), `sand-registry-${scope.sandbox}`),
          cacheBytes: Number(process.env.SAND_BROKER_REGISTRY_CACHE_MB || REGISTRY_CACHE_MB) * 1024 * 1024,
        },
        process.env.SAND_BROKER_REGISTRY_LISTEN,
        process.env.SAND_BROKER_REGISTRY_ADDRESS || undefined,
      );
      scope.builder = { ...(scope.builder ?? DEFAULT_BUILDER), registry: registry.address };
      registryLine = `; local registry ${registry.address}`;
    } catch (failure) {
      console.error(`sand-docker-broker: no local registry (FROM <an image of the sandbox> does not resolve in the builder): ${(failure as Error).message}`);
    }
  }
  const listen = process.env.SAND_BROKER_LISTEN ?? "2375";
  const allowFrom = process.env.SAND_BROKER_ALLOW_FROM?.split(",").map((value) => value.trim()).filter(Boolean);
  const { port } = await startBroker({ scope, engine, allowFrom }, listen, process.env.SAND_BROKER_SOCKET_LISTEN || undefined).ready;
  // A stop of the container (SIGTERM) ends the broker at once: it keeps no state.
  process.on("SIGTERM", () => process.exit(0));
  // The port that it got (a listen on port 0 gets a free one).
  console.log(`sand-docker-broker: sandbox ${scope.sandbox} on ${listen}${port !== undefined ? ` (port ${port})` : ""}${registryLine}`);
}
