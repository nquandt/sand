import type {
  Backend,
  BackendCapabilities,
  CreateRequest,
  InteractiveRequest,
  LocalCommand,
  PlacementInfo,
  PlacementState,
  RequestRule,
  RequestRules,
} from "../contract/backend.ts";
import { LOCAL_FORWARD_HEADERS } from "../contract/backend.ts";
import { builderName, LABEL_BUILDER } from "../docker-broker/builder.ts";
import { REGISTRY_PORT } from "../docker-broker/registry.ts";
import {
  SandError,
  STATE_DIR,
  WORKSPACE_DIR,
  type EgressPolicy,
  type ExecRequest,
  type ExecResult,
  type Placement,
} from "../contract/types.ts";

const OPEN: EgressPolicy = { mode: "open", allowHosts: [] };


const LABEL_SANDBOX = "sand.sandbox";
const LABEL_NAME = "sand.name";
const LABEL_GENERATION = "sand.generation";
/** On a sandbox container: the name of its proxy container. */
const LABEL_PROXY = "sand.proxy";
/** On a proxy container and its network. Not "sand.sandbox": `list` must not show them. */
const LABEL_PROXY_SANDBOX = "sand.proxy.sandbox";
const LABEL_PROXY_GENERATION = "sand.proxy.generation";
/** On a sandbox container with a proxy: the egress policy (JSON). A repair of the proxy uses it again. */
const LABEL_EGRESS = "sand.egress";
/** On a sandbox container with a Docker broker: the settings of the broker (BrokerSettings, JSON). A repair uses them. */
const LABEL_DOCKER = "sand.docker";
/**
 * On each container, volume and network that the Docker broker of a sandbox made (src/docker-broker/broker.ts). They
 * also have "sand.sandbox"; `list` does not show them, and the delete of the sandbox removes them.
 */
export const LABEL_BROKER = "sand.broker";
/** The image label with the recipe number (images/base/Dockerfile). */
const LABEL_IMAGE_VERSION = "sand.image.version";

/** The address of the Docker broker in the network of the sandbox (DOCKER_HOST in the sandbox). */
export const BROKER_HOST = "tcp://sand-docker:2375";
/** The network alias of the sandbox container. Only this name may use the broker (SAND_BROKER_ALLOW_FROM). */
export const SANDBOX_ALIAS = "sand-sandbox";
/** The first base image recipe with the Docker broker, the Docker CLI and Compose. */
export const DOCKER_RECIPE = 17;
const BROKER_PROGRAM = "/usr/local/bin/sand-docker-broker";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
/**
 * The variables of a sandbox with the broker, next to DOCKER_HOST. Testcontainers connects to the published ports on
 * localhost (the forwarder), not on the host of DOCKER_HOST. Ryuk (the cleanup container of Testcontainers) binds the
 * engine socket: it gets the scoped socket of the broker (slice 3c), thus Ryuk stays on. Testcontainers for .NET makes
 * Ryuk privileged by default, and the broker refuses a privileged container: TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED.
 * The certificate variables: the system list has the authority of the names (https://<name>.sand.localhost) and the
 * authority of the proxy, if there is one. NODE_EXTRA_CA_CERTS takes one file: the system list.
 */
export const BROKER_SANDBOX_ENV: Record<string, string> = {
  DOCKER_HOST: BROKER_HOST,
  TESTCONTAINERS_HOST_OVERRIDE: "localhost",
  TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED: "false",
  SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  GIT_SSL_CAINFO: SYSTEM_CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: SYSTEM_CA_BUNDLE,
};
/** The certificate of the authority of the names in the sandbox (slice 3b). update-ca-certificates adds it. */
export const NAMES_CA_PATH = "/usr/local/share/ca-certificates/sand-names.crt";
/**
 * The command of a sandbox container with the broker: the port forwarder (src/docker-broker/forwarder.ts) runs in the
 * background, and starts again if it stops. Then the usual `tail -f /dev/null`.
 */
export const BROKER_SANDBOX_COMMAND = [
  "sh",
  "-c",
  "command -v sand-docker-ports >/dev/null && (while :; do sand-docker-ports; sleep 2; done) >>/tmp/sand-docker-ports.log 2>&1 & exec tail -f /dev/null",
];
/** In the state volume: the agent containers that ran when the sandbox stopped. The start starts them again. */
const DOCKER_RUNNING_FILE = `${STATE_DIR}/sand/docker-running`;
/** The limits of one container of the agent when the sandbox has no limits. */
const BROKER_DEFAULT_CPUS = 2;
const BROKER_DEFAULT_MEMORY_MB = 2048;

/** The address of the proxy in the network of the sandbox. */
export const PROXY_ADDRESS = "http://sand-proxy:3128";
/** The certificate of the proxy authority in the sandbox. update-ca-certificates adds it to the system list. */
export const PROXY_CA_PATH = "/usr/local/share/ca-certificates/sand-proxy.crt";
const PROXY_SCRIPT = "/usr/local/lib/sand/proxy.ts";

/**
 * Write `proxies.default` (the JSON on stdin; null: remove it) in the Docker config of the user of the sandbox, keeping
 * the other keys. Runs as the user of the sandbox (the file is in its home folder).
 */
/** The jq program of BUILD_PROXY_SCRIPT: `$p` is the proxies object, or null to remove it. */
export const BUILD_PROXY_FILTER = "if $p == null then (del(.proxies.default) | if .proxies == {} then del(.proxies) else . end) else .proxies.default = $p end";
export const BUILD_PROXY_SCRIPT =
  'command -v jq >/dev/null || exit 0; d="${DOCKER_CONFIG:-$HOME/.docker}"; f="$d/config.json"; p=$(cat); ' +
  'mkdir -p "$d" && { [ -s "$f" ] && cat "$f" || echo "{}"; } | ' +
  `jq --argjson p "$p" '${BUILD_PROXY_FILTER}' > "$f.sand" ` +
  '&& mv "$f.sand" "$f" || rm -f "$f.sand"';

/**
 * The proxies of the builds (`proxies.default` of ~/.docker/config.json), from the proxy variables of the sandbox. The
 * address of the proxy is its IP on the sandbox network when it is known: a step of BuildKit does not have the DNS of
 * the engine (BuildKit drops a loopback name server, 127.0.0.11 of a Docker network, from the resolv.conf of a step
 * and puts public ones, which an internal network does not reach), so `sand-proxy` does not resolve in a step. Found by
 * the CI job `buildkit` (docs/docker-design.md, "BuildKit in a sandbox").
 */
export function buildProxies(env: Record<string, string>, proxyIp: string | null): { httpProxy: string; httpsProxy: string; noProxy: string } | null {
  if (!env.HTTP_PROXY) return null;
  const host = proxyIp === null ? null : proxyIp.includes(":") ? `[${proxyIp}]` : proxyIp;
  const address = (value: string) => (host === null ? value : value.replace(/^(https?:\/\/)sand-proxy(?=[:/]|$)/, `$1${host}`));
  return { httpProxy: address(env.HTTP_PROXY), httpsProxy: address(env.HTTPS_PROXY ?? env.HTTP_PROXY), noProxy: env.NO_PROXY ?? "" };
}

/** The variables of a sandbox with a proxy. The values are not secrets. */
export const PROXY_ENV: Record<string, string> = {
  HTTP_PROXY: PROXY_ADDRESS,
  HTTPS_PROXY: PROXY_ADDRESS,
  http_proxy: PROXY_ADDRESS,
  https_proxy: PROXY_ADDRESS,
  // The sandbox sends the requests for the control plane to the proxy itself (see LocalProxy.url).
  // The Docker CLI sends its requests to the broker directly. The names <name>.sand.localhost (the router in the
  // sandbox) go direct too: ".localhost" is each name below localhost.
  NO_PROXY: "localhost,.localhost,127.0.0.1,::1,sand-proxy,sand-docker",
  no_proxy: "localhost,.localhost,127.0.0.1,::1,sand-proxy,sand-docker",
  SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  GIT_SSL_CAINFO: SYSTEM_CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: PROXY_CA_PATH,
};

/**
 * The volume with the scoped socket of the broker of a placement (slice 3c). Its name does not start with the prefix
 * of the sandbox (`sand-<sandbox ID>-`): the agent cannot name it through the broker.
 */
export function socketVolumeName(sandboxId: string, generation: number): string {
  return `sand-socket-${sandboxId}-g${generation}`;
}
/** The label of a socket volume: the sandbox ID. Not the proxy labels: a repair of the proxy must not remove it. */
const LABEL_SOCKET_SANDBOX = "sand.socket.sandbox";
/** The folder of the socket volume in the broker container, and the socket in it. */
const BROKER_SOCKET_DIR = "/sand-socket";
const BROKER_SOCKET_FILE = "docker.sock";

/** The names of the proxy container and of the network of one placement. */
/** The name of the proxy volume of a sandbox and a generation. */
export function proxyVolumeName(sandboxId: string, generation: number): string {
  return `sand-${sandboxId}-g${generation}-proxy`;
}

export function proxyNames(name: string, generation: number): { container: string; network: string } {
  return { container: `sand-${name}-g${generation}-proxy`, network: `sand-${name}-g${generation}` };
}

/** The name of the Docker broker container of a placement. */
export function brokerName(name: string, generation: number): string {
  return `sand-${name}-g${generation}-docker`;
}

/** The variables of the proxy that the containers of the agent get (no certificate paths: they are not in those images). */
const BROKER_PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"];

/** The settings of the Docker broker of a placement (the label "sand.docker" of the sandbox container). */
export interface BrokerSettings {
  container: string;
  network: string;
  /** The egress of the sandbox is not open. */
  closed: boolean;
  cpus: number;
  memoryMb: number;
  /** The variables of each container of the agent: the proxy variables of the sandbox. */
  env: Record<string, string>;
}

export function brokerSettings(
  sandboxName: string,
  generation: number,
  spec: { limits?: { cpus?: number; memoryMb?: number } },
  egress: EgressPolicy,
  proxy: boolean,
): BrokerSettings {
  return {
    container: brokerName(sandboxName, generation),
    network: proxyNames(sandboxName, generation).network,
    closed: egress.mode !== "open",
    cpus: spec.limits?.cpus || BROKER_DEFAULT_CPUS,
    memoryMb: spec.limits?.memoryMb || BROKER_DEFAULT_MEMORY_MB,
    env: proxy ? Object.fromEntries(BROKER_PROXY_VARIABLES.map((key) => [key, PROXY_ENV[key]!])) : {},
  };
}

/**
 * The `docker run` arguments of a broker container (no "docker" and no "run"). `ca`: the certificate authority of the
 * proxy of the sandbox, which the BuildKit builder trusts (SAND_BROKER_BUILDKIT_CA).
 */
export function brokerRunArgs(sandboxId: string, generation: number, settings: BrokerSettings, image: string, socket: string, ca?: string): string[] {
  const socketVolume = socketVolumeName(sandboxId, generation);
  return [
    "--detach",
    "--name",
    settings.container,
    // The labels of the proxy: removeProxies removes the broker with the proxy and the network.
    "--label",
    `${LABEL_PROXY_SANDBOX}=${sandboxId}`,
    "--label",
    `${LABEL_PROXY_GENERATION}=${generation}`,
    "--network",
    settings.network,
    "--network-alias",
    "sand-docker",
    // After a restart of Docker, the broker runs again.
    "--restart",
    "unless-stopped",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "256m",
    "--pids-limit",
    "256",
    "--user",
    "0",
    // The only container of the placement with the engine socket.
    "--volume",
    `${socket}:/var/run/docker.sock`,
    // The scoped socket (slice 3c): the broker serves it in this volume. A container of the agent that binds the engine
    // socket gets this file (read-only), not the engine socket.
    "--volume",
    `${socketVolume}:${BROKER_SOCKET_DIR}`,
    "--env",
    `SAND_BROKER_SOCKET_LISTEN=${BROKER_SOCKET_DIR}/${BROKER_SOCKET_FILE}`,
    "--env",
    `SAND_BROKER_SOCKET_VOLUME=${socketVolume}`,
    "--env",
    `SAND_BROKER_SOCKET_FILE=${BROKER_SOCKET_FILE}`,
    // The path of the engine socket on the engine host: a bind of it also gets the scoped socket.
    ...(socket.startsWith("/") ? ["--env", `SAND_BROKER_SOCKET_PATHS=${socket}`] : []),
    "--env",
    `SAND_BROKER_SANDBOX=${sandboxId}`,
    "--env",
    `SAND_BROKER_NETWORK=${settings.network}`,
    "--env",
    `SAND_BROKER_ALLOW_FROM=${SANDBOX_ALIAS}`,
    "--env",
    `SAND_BROKER_CPUS=${settings.cpus}`,
    "--env",
    `SAND_BROKER_MEMORY_MB=${settings.memoryMb}`,
    "--env",
    `SAND_BROKER_ENV=${JSON.stringify(settings.env)}`,
    "--env",
    `SAND_BROKER_WORKSPACE_VOLUME=${volumeNames(sandboxId).workspace}`,
    "--env",
    `SAND_BROKER_WORKSPACE_DIR=${WORKSPACE_DIR}`,
    "--env",
    `SAND_BROKER_EGRESS=${settings.closed ? "closed" : "open"}`,
    ...(ca ? ["--env", `SAND_BROKER_BUILDKIT_CA=${ca}`] : []),
    // The local registry of the sandbox (src/docker-broker/registry.ts): the builder reaches it at sand-docker on the
    // sandbox network (the only network of this container); its cache is in the socket volume (the root is read-only).
    "--env",
    `SAND_BROKER_REGISTRY_LISTEN=${REGISTRY_PORT}`,
    "--env",
    `SAND_BROKER_REGISTRY_ADDRESS=sand-docker:${REGISTRY_PORT}`,
    "--env",
    `SAND_BROKER_REGISTRY_CACHE=${BROKER_SOCKET_DIR}/registry`,
    // The broker resolves the alias of the sandbox at each connection: no old address from a cache.
    "--env",
    "BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=0",
    "--env",
    "HOME=/tmp",
    "--env",
    "TMPDIR=/tmp",
    "--workdir",
    "/tmp",
    "--entrypoint",
    BROKER_PROGRAM,
    image,
  ];
}

/**
 * The part of the Docker names of a sandbox (container, proxy, network) after "sand-": the name and the first
 * characters of the ID. A name is not unique (0.20.0), thus two sandboxes with one name need different Docker names.
 * A container from before 0.20.0 has only the name: a repair takes the part from its proxy label (`dockerKeyOf`).
 */
export function dockerKey(name: string, sandboxId: string): string {
  return `${name}-${sandboxId.replace(/^sbx_/, "").slice(0, 8)}`;
}

/** The Docker key of a proxy container name (`sand-<key>-g<generation>-proxy`). Null: not such a name. */
function dockerKeyOf(proxy: string | undefined): string | null {
  const match = proxy ? /^sand-(.+)-g\d+-proxy$/.exec(proxy) : null;
  return match ? match[1]! : null;
}

/**
 * The time limit of a Docker command that has no limit of its own. A Docker engine that does not
 * answer must give an error, not a wait with no end.
 */
export const DOCKER_COMMAND_TIMEOUT_MS = 2 * 60_000;
/** The time limit of `docker run`: it can pull the image first. */
export const DOCKER_CREATE_TIMEOUT_MS = 15 * 60_000;

export interface DockerBackendOptions {
  /** The Docker client program. Default: SAND_DOCKER or "docker". */
  docker?: string;
  /**
   * Give each sandbox of an image with the broker (recipe 17 or later) the Docker commands (docs/docker-design.md).
   * Default: true, unless SAND_DOCKER_BROKER is "0".
   */
  broker?: boolean;
  /** The engine socket on the engine host, for the broker container. Default: SAND_DOCKER_SOCKET or /var/run/docker.sock. */
  engineSocket?: string;
  /** The time limit of a Docker command that has no limit of its own. Default: DOCKER_COMMAND_TIMEOUT_MS. */
  commandTimeoutMs?: number;
  /**
   * `--pids-limit` of each sandbox container that this backend makes. The local agent sets it (docs/host-agent.md,
   * section 3.3); not in the spec, thus the base image recipe does not change. Default: no limit.
   */
  pidsLimit?: number;
}

interface ProcessResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

interface ContainerInspect {
  Id: string;
  Name?: string;
  State: { Running: boolean; Paused: boolean; Restarting?: boolean; Dead?: boolean; Status?: string };
  Config: { Labels: Record<string, string> | null; Image?: string };
}

const decoder = new TextDecoder();

/**
 * Local sandboxes as plain Docker containers.
 *
 * The backend uses only the `docker` client, thus it operates with Docker
 * Desktop, Docker Engine and Docker in WSL. It does not use Docker Desktop
 * features. Two named volumes hold /workspace and /state.
 *
 * A sandbox with `credentials: "outside"` gets a proxy container (src/proxy/proxy.ts)
 * in a private network of the placement. The sandbox sends its HTTP and HTTPS requests
 * to the proxy. The proxy keeps the sandbox token in its rules, in an anonymous volume,
 * and adds it to the requests to the control plane. The sandbox holds no token
 * (see docs/agent-identity.md).
 */
export class DockerBackend implements Backend {
  readonly kind = "docker" as const;
  readonly capabilities: BackendCapabilities = { suspend: true, interactive: true };

  private readonly docker: string;
  private readonly commandTimeoutMs: number;
  private readonly broker: boolean;
  private readonly engineSocket: string;
  private readonly pidsLimit: number | undefined;

  /** Only for a placement with a proxy container. */
  readonly requestRules: RequestRules = {
    forwardHeaders: LOCAL_FORWARD_HEADERS,
    setRules: (placement, rules, allowHosts) => this.setLocalRules(placement, rules, null, allowHosts),
    held: (placement) => this.held(placement),
  };

  constructor(options: DockerBackendOptions = {}) {
    this.docker = options.docker ?? process.env.SAND_DOCKER ?? "docker";
    this.commandTimeoutMs = options.commandTimeoutMs ?? DOCKER_COMMAND_TIMEOUT_MS;
    this.broker = options.broker ?? process.env.SAND_DOCKER_BROKER !== "0";
    this.engineSocket = options.engineSocket ?? process.env.SAND_DOCKER_SOCKET ?? "/var/run/docker.sock";
    this.pidsLimit = options.pidsLimit;
  }

  async create(request: CreateRequest): Promise<Placement> {
    const { spec, sandboxId, generation } = request;
    const egress: EgressPolicy = spec.egress ?? OPEN;
    // Only the proxy applies a mode other than "open". Never ignore a mode.
    if (egress.mode !== "open" && spec.credentials !== "outside") {
      throw new SandError(
        "unsupported",
        `the docker backend applies the egress mode "${egress.mode}" only with the credentials outside (the egress proxy)`,
      );
    }
    const volumes = volumeNames(sandboxId);
    const labels = [
      `${LABEL_SANDBOX}=${sandboxId}`,
      `${LABEL_NAME}=${spec.name}`,
      `${LABEL_GENERATION}=${generation}`,
      ...Object.entries(spec.labels ?? {}).map(([key, value]) => `${key}=${value}`),
    ];
    const labelArgs = labels.flatMap((label) => ["--label", label]);

    // Remove the volumes after a failure only if this call made them.
    const hadVolumes = (await this.run(["volume", "inspect", volumes.workspace, volumes.state])).exitCode === 0;
    for (const volume of [volumes.workspace, volumes.state]) {
      await this.must(["volume", "create", ...labelArgs, volume]);
    }

    // The Docker names of the placement: the name and the start of the ID (0.20.0: a name is not unique).
    const key = dockerKey(spec.name, sandboxId);
    let proxy: { container: string; network: string } | null = null;
    let broker: BrokerSettings | null = null;
    try {
      if (spec.credentials === "outside") {
        proxy = await this.createProxy(sandboxId, key, generation, spec.image, egress);
      }
      if (this.broker && (await this.imageRecipe(spec.image)) >= DOCKER_RECIPE) {
        broker = brokerSettings(key, generation, spec, egress, proxy !== null);
        if (!proxy) await this.ensureNetwork(sandboxId, key, generation, false);
        await this.createBroker(sandboxId, generation, broker, spec.image, proxy ? await this.proxyAuthority(proxy.container) : undefined);
      }
    } catch (error) {
      await this.removeProxies(sandboxId, generation);
      if (!hadVolumes) await this.run(["volume", "rm", "--force", volumes.workspace, volumes.state]);
      throw error;
    }
    const network = proxy?.network ?? broker?.network;

    const args = [
      "run",
      "--detach",
      "--init",
      "--name",
      `sand-${key}-g${generation}`,
      "--hostname",
      spec.name,
      ...labelArgs,
      "--volume",
      `${volumes.workspace}:${WORKSPACE_DIR}`,
      "--volume",
      `${volumes.state}:${STATE_DIR}`,
      "--workdir",
      WORKSPACE_DIR,
      ...Object.entries(spec.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      ...(network ? ["--network", network] : []),
      ...(broker
        ? [
            "--network-alias",
            SANDBOX_ALIAS,
            "--label",
            `${LABEL_DOCKER}=${JSON.stringify(broker)}`,
            ...Object.entries(BROKER_SANDBOX_ENV).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
            // The forwarder listens on the published ports, also below 1024, as the user of the sandbox. Only in the
            // network namespace of the sandbox.
            "--sysctl",
            "net.ipv4.ip_unprivileged_port_start=0",
          ]
        : []),
      ...(proxy
        ? [
            "--label",
            `${LABEL_PROXY}=${proxy.container}`,
            "--label",
            `${LABEL_EGRESS}=${JSON.stringify(egress)}`,
            // No raw packets: a program in the sandbox cannot make packets of its own on the network of the proxy.
            "--cap-drop",
            "NET_RAW",
            // With the broker, BROKER_SANDBOX_ENV has the certificate variables.
            ...Object.entries(PROXY_ENV)
              .filter(([key]) => !(broker && key in BROKER_SANDBOX_ENV))
              .flatMap(([key, value]) => ["--env", `${key}=${value}`]),
          ]
        : []),
      ...(spec.limits?.cpus ? ["--cpus", String(spec.limits.cpus)] : []),
      ...(spec.limits?.memoryMb ? ["--memory", `${spec.limits.memoryMb}m`] : []),
      ...(this.pidsLimit ? ["--pids-limit", String(this.pidsLimit)] : []),
      spec.image,
      ...(broker ? BROKER_SANDBOX_COMMAND : ["tail", "-f", "/dev/null"]),
    ];
    const result = await this.run(args, { timeoutMs: DOCKER_CREATE_TIMEOUT_MS });
    const ref = decoder.decode(result.stdout).trim();
    try {
      if (result.exitCode !== 0) throw dockerError("docker run", result);
      if (proxy) await this.installAuthority(ref, await this.proxyAuthority(proxy.container));
      if (broker) await this.installNames(ref);
      if (broker) await this.installBuildProxy(ref, broker, proxy?.container ?? null);
    } catch (error) {
      if (ref) await this.run(["rm", "--force", "--volumes", ref]);
      if (proxy) await this.removeProxies(sandboxId, generation);
      if (!hadVolumes) {
        await this.run(["volume", "rm", "--force", volumes.workspace, volumes.state]);
      }
      throw error;
    }
    return { backend: "docker", ref, generation };
  }

  async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    await this.mustBeRunning(placement);
    const args = [
      "exec",
      ...(request.stdin ? ["--interactive"] : []),
      "--workdir",
      request.cwd ?? WORKSPACE_DIR,
      ...Object.entries(request.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      placement.ref,
      ...request.argv,
    ];
    return this.run(args, { stdin: request.stdin, timeoutMs: request.timeoutMs ?? null });
  }

  async putFile(placement: Placement, path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const script = 'mkdir -p "$(dirname "$1")" && cat > "$1" && chmod "$2" "$1"';
    const result = await this.exec(placement, {
      argv: ["sh", "-c", script, "sh", path, mode.toString(8)],
      stdin: data,
    });
    if (result.exitCode !== 0) throw dockerError(`write of "${path}"`, result);
  }

  async getFile(placement: Placement, path: string): Promise<Uint8Array> {
    const result = await this.exec(placement, { argv: ["cat", path] });
    if (result.exitCode !== 0) {
      throw new SandError("not_found", `cannot read "${path}": ${decoder.decode(result.stderr).trim()}`);
    }
    return result.stdout;
  }

  /**
   * Stop the sandbox, its proxy and its broker. The containers of the agent stop first; the sandbox keeps their IDs
   * in DOCKER_RUNNING_FILE, and the start starts them again (as a computer that starts again).
   */
  async stop(placement: Placement): Promise<void> {
    const container = await this.inspectContainer(placement.ref);
    const labels = container?.Config.Labels ?? {};
    if (container?.State.Paused) await this.must(["unpause", placement.ref]);
    const broker = brokerOf(labels);
    const sandboxId = labels[LABEL_SANDBOX];
    if (broker && sandboxId) {
      const paused = await this.agentContainers(sandboxId, ["--filter", "status=paused"]);
      if (paused.length > 0) await this.run(["unpause", ...paused]);
      const running = await this.agentContainers(sandboxId, ["--filter", "status=running"]);
      if (running.length > 0) {
        if (container?.State.Running) {
          const script = 'mkdir -p "$(dirname "$1")" && cat > "$1"';
          await this.run(["exec", "--interactive", placement.ref, "sh", "-c", script, "sh", DOCKER_RUNNING_FILE], {
            stdin: new TextEncoder().encode(running.map((id) => `${id}\n`).join("")),
            timeoutMs: 30_000,
          });
        }
        await this.must(["stop", "--time", "10", ...running]);
      }
    }
    await this.must(["stop", "--time", "10", placement.ref]);
    // The BuildKit builder of the sandbox (the broker makes it at the first build, and starts it again).
    if (broker && sandboxId) await this.run(["stop", "--time", "5", builderName(sandboxId)]);
    const proxy = labels[LABEL_PROXY];
    if (proxy) await this.run(["stop", "--time", "5", proxy]);
    if (broker) await this.run(["stop", "--time", "5", broker.container]);
  }

  async start(placement: Placement): Promise<void> {
    const container = await this.inspectContainer(placement.ref);
    const proxy = container?.Config.Labels?.[LABEL_PROXY];
    const broker = brokerOf(container?.Config.Labels ?? {});
    let authority: string | null = null;
    if (container && proxy) {
      // A repair: make the proxy container again if it is gone (see repairProxy).
      if (!(await this.inspectContainer(proxy))) await this.repairProxy(container, placement.generation);
      else await this.must(["start", proxy]);
      authority = await this.proxyAuthority(proxy);
    }
    if (container && broker) {
      // A repair: make the broker container again if it is gone.
      const sandboxId = container.Config.Labels?.[LABEL_SANDBOX] ?? "";
      if (!(await this.inspectContainer(broker.container))) {
        await this.createBroker(sandboxId, placement.generation, broker, container.Config.Image ?? "", authority ?? undefined);
      } else await this.must(["start", broker.container]);
    }
    await this.must(["start", placement.ref]);
    if (authority !== null) await this.installAuthority(placement.ref, authority);
    if (container && broker) await this.installNames(placement.ref);
    if (container && broker) await this.installBuildProxy(placement.ref, broker, proxy ?? null);
    if (container && broker) await this.restartAgentContainers(placement.ref, container.Config.Labels?.[LABEL_SANDBOX] ?? "");
  }

  async suspend(placement: Placement): Promise<void> {
    await this.must(["pause", placement.ref]);
    // The containers of the agent pause with the sandbox.
    const sandboxId = await this.brokerSandbox(placement);
    const running = sandboxId ? await this.agentContainers(sandboxId, ["--filter", "status=running"]) : [];
    if (running.length > 0) await this.run(["pause", ...running]);
    // The builder pauses too (a build stops with the sandbox). It may not be there, or not run: no error.
    if (sandboxId) await this.run(["pause", builderName(sandboxId)]);
  }

  async resume(placement: Placement): Promise<void> {
    const sandboxId = await this.brokerSandbox(placement);
    const paused = sandboxId ? await this.agentContainers(sandboxId, ["--filter", "status=paused"]) : [];
    if (paused.length > 0) await this.run(["unpause", ...paused]);
    if (sandboxId) await this.run(["unpause", builderName(sandboxId)]);
    await this.must(["unpause", placement.ref]);
  }

  async remove(
    placement: Placement,
    options: { keepState: boolean; sandboxId?: string },
  ): Promise<void> {
    const info = await this.inspect(placement);
    if (info) await this.must(["rm", "--force", "--volumes", placement.ref]);
    // If the container is gone, the caller must give the ID to find the volumes.
    const sandboxId = info?.sandboxId || options.sandboxId;
    if (sandboxId) {
      // The containers of the agent on the network of the placement; with the state also all its objects.
      await this.removeAgentObjects(sandboxId, options.keepState ? placement.generation : undefined);
      // The BuildKit builder is on the network of the placement: it goes with the placement (before the network). Its
      // cache volume stays with the state.
      await this.removeBuilder(sandboxId, !options.keepState);
      // The proxy, its rules (with the sandbox token), the broker and the network go with the placement.
      await this.removeProxies(sandboxId, options.keepState ? placement.generation : undefined);
    }
    if (!options.keepState && sandboxId) {
      const volumes = volumeNames(sandboxId);
      await this.must(["volume", "rm", "--force", volumes.workspace, volumes.state]);
    }
  }

  async inspect(placement: Placement): Promise<PlacementInfo | null> {
    const result = await this.run([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{json .}}",
      placement.ref,
    ]);
    if (result.exitCode !== 0) {
      if (/no such/i.test(decoder.decode(result.stderr))) return null;
      throw dockerError("docker inspect", result);
    }
    return toInfo(JSON.parse(decoder.decode(result.stdout)) as ContainerInspect);
  }

  async list(): Promise<PlacementInfo[]> {
    const ids = decoder
      .decode(await this.must(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${LABEL_SANDBOX}`]))
      .split(/\s+/)
      .filter(Boolean);
    if (ids.length === 0) return [];
    const output = decoder.decode(await this.must(["inspect", "--format", "{{json .}}", ...ids]));
    return output
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as ContainerInspect)
      // A container of the agent (made by the broker) is not a sandbox.
      .filter((container) => !container.Config.Labels?.[LABEL_BROKER])
      .map(toInfo);
  }

  async interactive(placement: Placement, request: InteractiveRequest): Promise<LocalCommand> {
    await this.mustBeRunning(placement);
    const shell = ["sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash -l; exec sh -l"];
    // Give only the names to the client. The values come from its environment,
    // thus they are not in the argument list of the local process.
    const env = request.env ?? {};
    return {
      env,
      argv: [
        this.docker,
        "exec",
        "--interactive",
        "--tty",
        // The default detach keys (Ctrl-P, Ctrl-Q) delay Ctrl-P in terminal programs.
        "--detach-keys",
        "ctrl-_,ctrl-_",
        "--workdir",
        request.cwd ?? WORKSPACE_DIR,
        ...Object.keys(env).flatMap((key) => ["--env", key]),
        placement.ref,
        ...(request.argv?.length ? request.argv : shell),
      ],
    };
  }

  /**
   * Remove the rules of a stopped placement, for example the source of a move. Its token then
   * is in no file. No proxy: do nothing.
   */
  async dropRules(placement: Placement): Promise<void> {
    const proxy = await this.proxyOf(placement);
    if (!proxy) return;
    const running = (await this.inspectContainer(proxy))?.State.Running === true;
    if (!running) await this.must(["start", proxy]);
    try {
      await this.must(["exec", proxy, "rm", "-f", "/proxy/rules.json", "/proxy/rules.json.new"]);
    } finally {
      if (!running) await this.run(["stop", "--time", "5", proxy]);
    }
  }

  /** The name of the proxy container of a placement, or null if it has none. */
  async proxyOf(placement: Placement): Promise<string | null> {
    const container = await this.inspectContainer(placement.ref);
    return container?.Config.Labels?.[LABEL_PROXY] ?? null;
  }

  /**
   * Write the rules into the proxy. `control`: the address of the control plane for the requests
   * to the proxy itself (the control path of src/proxy/proxy.ts). Null: the proxy has no control path.
   * `allowHosts`: more hosts that the proxy lets out in the modes "deny" and "allow-list" (the feeds of the sandbox).
   */
  async setLocalRules(placement: Placement, rules: RequestRule[], control: string | null, allowHosts: readonly string[] = []): Promise<void> {
    const proxy = await this.runningProxy(placement);
    const file = { forwardHeaders: LOCAL_FORWARD_HEADERS, rules, ...(control ? { control } : {}), ...(allowHosts.length ? { allowHosts: [...allowHosts] } : {}) };
    const data = new TextEncoder().encode(JSON.stringify(file));
    // The token goes through the standard input, not the argument list.
    const script = "umask 077 && cat > /proxy/rules.json.new && mv /proxy/rules.json.new /proxy/rules.json";
    const result = await this.run(["exec", "--interactive", proxy, "sh", "-c", script], { stdin: data, timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw dockerError("write of the proxy rules", result);
  }

  private async held(placement: Placement): Promise<string | null> {
    const proxy = await this.runningProxy(placement);
    const result = await this.run(["exec", proxy, "cat", "/proxy/rules.json"], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) return null;
    try {
      const file = JSON.parse(decoder.decode(result.stdout)) as { rules?: RequestRule[]; control?: string };
      // Rules with no control path: the CLI must write them again.
      if (!file.control) return null;
      const value = file.rules?.find((rule) => rule.headers?.authorization?.startsWith("Bearer "))?.headers.authorization ?? "";
      return value.startsWith("Bearer ") ? value.slice("Bearer ".length) : null;
    } catch {
      return null;
    }
  }

  private async runningProxy(placement: Placement): Promise<string> {
    const container = await this.inspectContainer(placement.ref);
    const proxy = container?.Config.Labels?.[LABEL_PROXY];
    if (!container || !proxy) {
      throw new SandError("unsupported", "the sandbox has no egress proxy: it holds its sandbox token (credentials inside)");
    }
    const info = await this.inspectContainer(proxy);
    if (!info) {
      // A repair ("sand send", "sand agent"): a new proxy with a new certificate authority and no rules.
      // The CLI then gets a new token from the control plane and writes the rules.
      await this.repairProxy(container, placement.generation);
      const authority = await this.proxyAuthority(proxy);
      if (container.State.Running) await this.installAuthority(placement.ref, authority);
      return proxy;
    }
    if (!info.State.Running) await this.must(["start", proxy]);
    return proxy;
  }

  /**
   * Make the proxy container of a sandbox again, after it is gone (for example after "docker rm -f").
   * The new proxy has no rules: the old token does not come back.
   */
  private async repairProxy(container: ContainerInspect, generation: number): Promise<void> {
    const labels = container.Config.Labels ?? {};
    const sandboxId = labels[LABEL_SANDBOX];
    const name = labels[LABEL_NAME];
    if (!sandboxId || !name) {
      throw new SandError("bad_state", `the proxy of "${container.Name}" is gone, and the sandbox has no sand labels; delete the sandbox`);
    }
    // A sandbox from before the egress label had the mode "open".
    const egress = labels[LABEL_EGRESS] ? (JSON.parse(labels[LABEL_EGRESS]) as EgressPolicy) : OPEN;
    // The Docker names of the old proxy: a container from before 0.20.0 has names with no part of the ID.
    const key = dockerKeyOf(labels[LABEL_PROXY]) ?? name;
    await this.createProxy(sandboxId, key, Number(labels[LABEL_GENERATION] ?? generation), container.Config.Image ?? "", egress);
  }

  /**
   * Make the network and the proxy container of a placement. With an egress mode other than "open",
   * the network is internal: the sandbox can get out only through the proxy. The proxy also
   * connects to the default network of Docker, for its own requests.
   */
  private async createProxy(
    sandboxId: string,
    /** The Docker key of the sandbox (`dockerKey`). */
    name: string,
    generation: number,
    image: string,
    egress: EgressPolicy,
  ): Promise<{ container: string; network: string }> {
    const names = proxyNames(name, generation);
    const closed = egress.mode !== "open";
    const labels = ["--label", `${LABEL_PROXY_SANDBOX}=${sandboxId}`, "--label", `${LABEL_PROXY_GENERATION}=${generation}`];
    await this.ensureNetwork(sandboxId, name, generation, closed);
    // A named volume with the labels of the sandbox: the delete finds it by its labels, also after
    // the proxy container is gone. A volume of an old proxy of this generation goes first.
    await this.removeProxyVolumes(sandboxId, generation);
    const volume = proxyVolumeName(sandboxId, generation);
    await this.must(["volume", "create", ...labels, volume]);
    await this.must([
      "run",
      "--detach",
      "--name",
      names.container,
      ...labels,
      "--network",
      names.network,
      "--network-alias",
      "sand-proxy",
      // After a restart of Docker, the proxy runs again with its rules.
      "--restart",
      "unless-stopped",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "256m",
      "--user",
      "0",
      // The rules (with the sandbox token) and the authority key. removeProxies removes it.
      "--volume",
      `${volume}:/proxy`,
      "--env",
      "SAND_PROXY_DIR=/proxy",
      "--env",
      "HOME=/tmp",
      "--env",
      "TMPDIR=/tmp",
      "--env",
      `SAND_PROXY_EGRESS=${JSON.stringify(egress)}`,
      "--workdir",
      "/tmp",
      "--entrypoint",
      "bun",
      image,
      PROXY_SCRIPT,
    ], DOCKER_CREATE_TIMEOUT_MS);
    if (closed) {
      // The internal network has no way out: the proxy gets out on the default network.
      await this.must(["network", "connect", "bridge", names.container]);
      await this.proxyAuthority(names.container);
      await this.mustApplyEgress(names.container, egress);
    }
    return names;
  }

  /**
   * Make the private network of a placement, or check that the network with its name is of this sandbox. `closed`:
   * the network is internal (the egress proxy is the only way out).
   */
  private async ensureNetwork(sandboxId: string, name: string, generation: number, closed: boolean): Promise<string> {
    const { network: networkName } = proxyNames(name, generation);
    const labels = ["--label", `${LABEL_PROXY_SANDBOX}=${sandboxId}`, "--label", `${LABEL_PROXY_GENERATION}=${generation}`];
    const network = await this.run(["network", "inspect", "--format", "{{json .Labels}}", networkName]);
    if (network.exitCode !== 0) {
      await this.must(["network", "create", ...(closed ? ["--internal"] : []), ...labels, networkName]);
    } else {
      // A network with this name that is not of this sandbox: a different program could be on it.
      const owner = (JSON.parse(decoder.decode(network.stdout) || "null") as Record<string, string> | null)?.[LABEL_PROXY_SANDBOX];
      if (owner !== sandboxId) {
        throw new SandError(
          "conflict",
          `the Docker network "${networkName}" exists and is not of this sandbox; remove it ("docker network rm ${networkName}") and try again`,
        );
      }
    }
    return networkName;
  }

  /**
   * The recipe of an image (its label "sand.image.version"), or 0 for an image that is not a sand image. The image is
   * pulled first if the engine does not have it.
   */
  private async imageRecipe(image: string): Promise<number> {
    const args = ["image", "inspect", "--format", `{{index .Config.Labels "${LABEL_IMAGE_VERSION}"}}`, image];
    let result = await this.run(args);
    if (result.exitCode !== 0) {
      await this.must(["pull", image], DOCKER_CREATE_TIMEOUT_MS);
      result = await this.run(args);
    }
    if (result.exitCode !== 0) throw dockerError("docker image inspect", result);
    return Number(decoder.decode(result.stdout).trim()) || 0;
  }

  /**
   * Make the Docker broker container of a placement (src/docker-broker/broker.ts), on the network of the placement,
   * and wait until it answers. Only this container has the engine socket.
   */
  private async createBroker(sandboxId: string, generation: number, settings: BrokerSettings, image: string, ca?: string): Promise<void> {
    await this.run(["rm", "--force", settings.container]);
    await this.ensureSocketVolume(sandboxId, generation);
    await this.must(["run", ...brokerRunArgs(sandboxId, generation, settings, image, this.engineSocket, ca)], DOCKER_CREATE_TIMEOUT_MS);
    for (let attempt = 0; attempt < 40; attempt++) {
      const logs = await this.run(["logs", settings.container]);
      const text = `${decoder.decode(logs.stdout)}${decoder.decode(logs.stderr)}`;
      if (text.includes("sand-docker-broker: sandbox")) return;
      const info = await this.inspectContainer(settings.container);
      if (info && !info.State.Running && attempt > 2) {
        throw new SandError(
          "backend",
          `the Docker broker container "${settings.container}" stopped: ${text.trim().split("\n").slice(-3).join(" ") || "no output"}. ` +
            `It needs the engine socket ${this.engineSocket} (SAND_DOCKER_SOCKET); SAND_DOCKER_BROKER=0 makes sandboxes with no Docker commands`,
        );
      }
      await Bun.sleep(250);
    }
    throw new SandError("backend", `the Docker broker container "${settings.container}" did not start in 10 seconds`);
  }

  /**
   * Make the socket volume of a placement, or keep it if it is of this sandbox (containers of the agent can use it). A
   * volume with this name of something else is an error.
   */
  private async ensureSocketVolume(sandboxId: string, generation: number): Promise<void> {
    const volume = socketVolumeName(sandboxId, generation);
    const found = await this.run(["volume", "inspect", "--format", "{{json .Labels}}", volume]);
    if (found.exitCode === 0) {
      const owner = (JSON.parse(decoder.decode(found.stdout) || "null") as Record<string, string> | null)?.[LABEL_SOCKET_SANDBOX];
      if (owner === sandboxId) return;
      throw new SandError("conflict", `the Docker volume "${volume}" exists and is not of this sandbox; remove it ("docker volume rm ${volume}") and try again`);
    }
    await this.must(["volume", "create", "--label", `${LABEL_SOCKET_SANDBOX}=${sandboxId}`, "--label", `${LABEL_PROXY_GENERATION}=${generation}`, volume]);
  }

  /** The IDs of the containers of the agent of a sandbox (made by its broker). `filters`: more filters of `docker ps`. */
  /**
   * The Docker objects of a sandbox ID, with their labels: its two volumes and the containers with its label. The
   * local agent refuses a create for an ID whose objects it did not make (docs/host-agent.md, section 3.3): `create`
   * uses volumes that exist, thus a new sandbox would get the workspace of a different sandbox.
   */
  async objectsOf(sandboxId: string): Promise<Array<{ name: string; labels: Record<string, string> }>> {
    const found: Array<{ name: string; labels: Record<string, string> }> = [];
    const labelsOf = (text: string): Record<string, string> => {
      try {
        return (JSON.parse(text) as Record<string, string> | null) ?? {};
      } catch {
        return {};
      }
    };
    const volumes = volumeNames(sandboxId);
    for (const volume of [volumes.workspace, volumes.state]) {
      const result = await this.run(["volume", "inspect", "--format", "{{json .Labels}}", volume]);
      if (result.exitCode === 0) found.push({ name: volume, labels: labelsOf(decoder.decode(result.stdout).trim()) });
    }
    const ids = decoder.decode(await this.must(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${LABEL_SANDBOX}=${sandboxId}`])).split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const container = await this.inspectContainer(id);
      if (container) found.push({ name: (container.Name ?? id).replace(/^\//, ""), labels: container.Config.Labels ?? {} });
    }
    return found;
  }

  private async agentContainers(sandboxId: string, filters: string[] = []): Promise<string[]> {
    const output = await this.must(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${LABEL_BROKER}=${sandboxId}`, ...filters]);
    return decoder.decode(output).split(/\s+/).filter(Boolean);
  }

  /** The sandbox ID of a placement with a broker, else null. */
  private async brokerSandbox(placement: Placement): Promise<string | null> {
    const labels = (await this.inspectContainer(placement.ref))?.Config.Labels ?? {};
    return brokerOf(labels) ? (labels[LABEL_SANDBOX] ?? null) : null;
  }

  /** Start the containers of the agent that ran when the sandbox stopped (DOCKER_RUNNING_FILE). An error stops nothing. */
  private async restartAgentContainers(ref: string, sandboxId: string): Promise<void> {
    if (!sandboxId) return;
    const result = await this.run(["exec", ref, "sh", "-c", 'cat "$1" 2>/dev/null; rm -f "$1"', "sh", DOCKER_RUNNING_FILE], { timeoutMs: 30_000 });
    const wanted = new Set(decoder.decode(result.stdout).split(/\s+/).filter(Boolean));
    if (wanted.size === 0) return;
    // Only containers of this sandbox: the agent can write the file.
    const ids = (await this.agentContainers(sandboxId)).filter((id) => wanted.has(id));
    if (ids.length > 0) await this.run(["start", ...ids], { timeoutMs: DOCKER_CREATE_TIMEOUT_MS });
  }

  /**
   * Remove the objects that the broker of a sandbox made. `generation`: only the containers on the network of that
   * placement (the volumes and the networks stay with the state). Else all its containers, networks and volumes.
   */
  private async removeAgentObjects(sandboxId: string, generation?: number): Promise<void> {
    const label = `label=${LABEL_BROKER}=${sandboxId}`;
    let filters: string[] = [];
    if (generation !== undefined) {
      const networks = decoder
        .decode(await this.must(["network", "ls", "--quiet", "--filter", `label=${LABEL_PROXY_SANDBOX}=${sandboxId}`, "--filter", `label=${LABEL_PROXY_GENERATION}=${generation}`]))
        .split(/\s+/)
        .filter(Boolean);
      if (networks.length === 0) return;
      filters = networks.flatMap((network) => ["--filter", `network=${network}`]);
    }
    const containers = await this.agentContainers(sandboxId, filters);
    if (containers.length > 0) await this.must(["rm", "--force", "--volumes", ...containers]);
    if (generation !== undefined) return;
    const networks = decoder.decode(await this.must(["network", "ls", "--quiet", "--filter", label])).split(/\s+/).filter(Boolean);
    if (networks.length > 0) await this.must(["network", "rm", ...networks]);
    const volumes = decoder.decode(await this.must(["volume", "ls", "--quiet", "--filter", label])).split(/\s+/).filter(Boolean);
    if (volumes.length > 0) await this.must(["volume", "rm", "--force", ...volumes]);
  }

  /**
   * Check that the proxy applies the egress mode. A proxy of an image from before the egress
   * modes ignores SAND_PROXY_EGRESS and writes no file: then the sandbox must not start.
   */
  private async mustApplyEgress(proxy: string, egress: EgressPolicy): Promise<void> {
    const result = await this.run(["exec", proxy, "cat", "/proxy/egress"], { timeoutMs: 30_000 });
    let applied: EgressPolicy | null = null;
    try {
      applied = result.exitCode === 0 ? (JSON.parse(decoder.decode(result.stdout)) as EgressPolicy) : null;
    } catch {
      applied = null;
    }
    if (applied?.mode !== egress.mode) {
      throw new SandError(
        "unsupported",
        `the proxy of the image does not apply the egress mode "${egress.mode}"; use an image of a newer recipe (sand image build)`,
      );
    }
  }

  /** Wait until the proxy made its certificate authority, and give the certificate. */
  private async proxyAuthority(proxy: string): Promise<string> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const result = await this.run(["exec", proxy, "cat", "/proxy/ca.crt"]);
      const text = decoder.decode(result.stdout);
      if (result.exitCode === 0 && text.includes("BEGIN CERTIFICATE")) return text;
      const info = await this.inspectContainer(proxy);
      if (info && !info.State.Running && attempt > 2) {
        const logs = await this.run(["logs", "--tail", "5", proxy]);
        const detail = decoder.decode(logs.stderr).trim() || decoder.decode(logs.stdout).trim();
        throw new SandError(
          "backend",
          `the proxy container "${proxy}" stopped: ${detail || "no output"}. The image must have Bun and ${PROXY_SCRIPT} (recipe 4 or later)`,
        );
      }
      await Bun.sleep(500);
    }
    throw new SandError("backend", `the proxy container "${proxy}" made no certificate authority in 30 seconds`);
  }

  /**
   * The authority of the names (slice 3b): `sand-docker-ports ca` makes it in /state if it is not there (as the user of
   * the sandbox: the key is not for root), and gives its certificate. Then it goes in the system list. An image with
   * no program sand-docker-ports has no names.
   */
  private async installNames(ref: string): Promise<void> {
    const result = await this.run(["exec", ref, "sh", "-c", "exec sand-docker-ports ca"], { timeoutMs: 60_000 });
    const text = decoder.decode(result.stdout);
    if (result.exitCode === 126 || result.exitCode === 127) return;
    if (result.exitCode !== 0 || !text.includes("BEGIN CERTIFICATE")) throw dockerError("the authority of the names", result);
    await this.installAuthority(ref, text, NAMES_CA_PATH);
  }

  /**
   * The BuildKit builder of a sandbox (the broker makes it, src/docker-broker/builder.ts): its container, and with
   * `volume` its cache volume (the label sand.builder). Neither has the label sand.broker: the agent cannot name them.
   */
  private async removeBuilder(sandboxId: string, volume: boolean): Promise<void> {
    const containers = decoder
      .decode(await this.must(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${LABEL_BUILDER}=${sandboxId}`]))
      .split(/\s+/)
      .filter(Boolean);
    if (containers.length > 0) await this.must(["rm", "--force", "--volumes", ...containers]);
    if (!volume) return;
    const volumes = decoder
      .decode(await this.must(["volume", "ls", "--quiet", "--filter", `label=${LABEL_BUILDER}=${sandboxId}`]))
      .split(/\s+/)
      .filter(Boolean);
    if (volumes.length > 0) await this.must(["volume", "rm", "--force", ...volumes]);
  }

  /**
   * The proxy of the builds (docs/docker-design.md, "BuildKit in a sandbox"): buildx gives `proxies.default` of
   * ~/.docker/config.json to each build as the build arguments HTTP_PROXY and others, thus the steps of a build use the
   * proxy of the sandbox (by its IP: buildProxies). Without a proxy (no variables), the key goes. An image with no jq,
   * or a config.json that is not JSON: nothing changes (a build then has no proxy arguments, as with no config). It runs
   * at each create and start, after the start of the proxy, so the IP is the current one.
   */
  private async installBuildProxy(ref: string, broker: BrokerSettings, proxy: string | null): Promise<void> {
    const proxies = buildProxies(broker.env, proxy ? await this.networkAddress(proxy, broker.network) : null);
    await this.run(["exec", "--interactive", ref, "sh", "-c", BUILD_PROXY_SCRIPT], {
      stdin: new TextEncoder().encode(JSON.stringify(proxies)),
      timeoutMs: 30_000,
    });
  }

  /** The IPv4 address (else IPv6) of a container on a network, or null. */
  private async networkAddress(container: string, network: string): Promise<string | null> {
    const result = await this.run(["inspect", "--type", "container", "--format", "{{json .NetworkSettings.Networks}}", container]);
    if (result.exitCode !== 0) return null;
    try {
      const networks = JSON.parse(decoder.decode(result.stdout)) as Record<string, { IPAddress?: string; GlobalIPv6Address?: string }> | null;
      const entry = networks?.[network];
      return entry?.IPAddress || entry?.GlobalIPv6Address || null;
    } catch {
      return null;
    }
  }

  /** Put the certificate of an authority (default: the proxy authority) in the system list of the sandbox. */
  private async installAuthority(ref: string, certificate: string, path: string = PROXY_CA_PATH): Promise<void> {
    const script =
      `f=${path}; new=$(cat); [ -f "$f" ] && [ "$(cat "$f")" = "$new" ] && exit 0; ` +
      'mkdir -p "$(dirname "$f")" && printf "%s\n" "$new" > "$f" && chmod 0644 "$f" && update-ca-certificates >/dev/null';
    const result = await this.run(["exec", "--interactive", "--user", "0", ref, "sh", "-c", script], {
      stdin: new TextEncoder().encode(certificate),
      timeoutMs: 60_000,
    });
    if (result.exitCode !== 0) throw dockerError(`install of the certificate ${path}`, result);
  }

  /** Remove the proxy containers (with their volumes) and the networks of a sandbox: of one generation, or all. */
  private async removeProxies(sandboxId: string, generation?: number): Promise<void> {
    const filters = ["--filter", `label=${LABEL_PROXY_SANDBOX}=${sandboxId}`];
    if (generation !== undefined) filters.push("--filter", `label=${LABEL_PROXY_GENERATION}=${generation}`);
    const ids = decoder.decode(await this.must(["ps", "--all", "--quiet", "--no-trunc", ...filters])).split(/\s+/).filter(Boolean);
    if (ids.length > 0) await this.must(["rm", "--force", "--volumes", ...ids]);
    const networks = decoder.decode(await this.must(["network", "ls", "--quiet", ...filters])).split(/\s+/).filter(Boolean);
    if (networks.length > 0) await this.must(["network", "rm", ...networks]);
    await this.removeProxyVolumes(sandboxId, generation);
    // The socket volumes of the broker (after the broker and the containers of the agent).
    const sockets = ["--filter", `label=${LABEL_SOCKET_SANDBOX}=${sandboxId}`];
    if (generation !== undefined) sockets.push("--filter", `label=${LABEL_PROXY_GENERATION}=${generation}`);
    const volumes = decoder.decode(await this.must(["volume", "ls", "--quiet", ...sockets])).split(/\s+/).filter(Boolean);
    if (volumes.length > 0) await this.must(["volume", "rm", "--force", ...volumes]);
  }

  /** Remove the proxy volumes (the rules with the sandbox token) of a sandbox: of one generation, or all. */
  private async removeProxyVolumes(sandboxId: string, generation?: number): Promise<void> {
    const filters = ["--filter", `label=${LABEL_PROXY_SANDBOX}=${sandboxId}`];
    if (generation !== undefined) filters.push("--filter", `label=${LABEL_PROXY_GENERATION}=${generation}`);
    const volumes = decoder.decode(await this.must(["volume", "ls", "--quiet", ...filters])).split(/\s+/).filter(Boolean);
    if (volumes.length > 0) await this.must(["volume", "rm", "--force", ...volumes]);
  }

  private async inspectContainer(ref: string): Promise<ContainerInspect | null> {
    const result = await this.run(["inspect", "--type", "container", "--format", "{{json .}}", ref]);
    if (result.exitCode !== 0) {
      if (/no such/i.test(decoder.decode(result.stderr))) return null;
      throw dockerError("docker inspect", result);
    }
    return JSON.parse(decoder.decode(result.stdout)) as ContainerInspect;
  }

  private async mustBeRunning(placement: Placement): Promise<void> {
    const info = await this.inspect(placement);
    if (!info) throw new SandError("not_found", `no container "${placement.ref}"`);
    if (info.state !== "running") {
      throw new SandError("bad_state", `the container "${placement.ref}" is ${info.state}`);
    }
  }

  private async must(args: string[], timeoutMs?: number | null): Promise<Uint8Array> {
    const result = await this.run(args, { timeoutMs });
    if (result.exitCode !== 0) throw dockerError(`docker ${args[0]}`, result);
    return result.stdout;
  }

  /**
   * Runs the Docker client. `timeoutMs` undefined: the default limit of the backend. Null: no limit
   * (only for a command that the caller wants with no limit, such as an exec with no timeout).
   */
  private async run(
    args: string[],
    options: { stdin?: Uint8Array; timeoutMs?: number | null } = {},
  ): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs === undefined ? this.commandTimeoutMs : options.timeoutMs;
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    let child;
    try {
      child = Bun.spawn([this.docker, ...args], {
        stdin: options.stdin ?? "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
    } catch (error) {
      throw new SandError("backend", `cannot start "${this.docker}": is Docker installed?`, {
        cause: error,
      });
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
      child.exited,
    ]);
    if (signal?.aborted) {
      throw new SandError(
        "backend",
        `${dockerCommandLabel(args)} did not complete in ${timeoutMs} ms; check that the Docker engine runs and answers ("docker info")`,
      );
    }
    return { exitCode, stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr) };
  }
}

function volumeNames(sandboxId: string): { workspace: string; state: string } {
  return { workspace: `sand-${sandboxId}-workspace`, state: `sand-${sandboxId}-state` };
}

function toInfo(container: ContainerInspect): PlacementInfo {
  const labels = container.Config.Labels ?? {};
  const status = container.State.Status;
  const state: PlacementState = container.State.Paused
    ? "suspended"
    : container.State.Restarting
      ? "starting"
      : container.State.Running
        ? "running"
        : status === "removing"
          ? "stopping"
          : container.State.Dead || status === "dead"
            ? "failed"
            : "stopped";
  return {
    placement: {
      backend: "docker",
      ref: container.Id,
      generation: Number(labels[LABEL_GENERATION] ?? 0),
    },
    sandboxId: labels[LABEL_SANDBOX] ?? "",
    name: labels[LABEL_NAME] ?? "",
    state,
    ...(status ? { detail: status } : {}),
  };
}

function dockerError(action: string, result: ProcessResult): SandError {
  const detail = decoder.decode(result.stderr).trim() || `exit code ${result.exitCode}`;
  return new SandError("backend", `${action} failed: ${detail}`);
}

/** The settings of the Docker broker of a sandbox container (its label "sand.docker"), or null if it has none. */
export function brokerOf(labels: Record<string, string>): BrokerSettings | null {
  const value = labels[LABEL_DOCKER];
  if (!value) return null;
  try {
    return JSON.parse(value) as BrokerSettings;
  } catch {
    return null;
  }
}

/**
 * The name of a Docker command in an error: the subcommand, and for an exec also its container and the program that
 * it runs (no further arguments, and never the standard input, which can hold a token).
 */
export function dockerCommandLabel(args: readonly string[]): string {
  if (args[0] !== "exec") return `docker ${args[0] ?? ""}`.trimEnd();
  const rest = args.slice(1);
  let index = 0;
  while (index < rest.length && rest[index]!.startsWith("-")) {
    // The exec options that take a value (docker exec --help): skip the value too.
    if (/^(--env|-e|--user|-u|--workdir|-w|--env-file|--detach-keys)$/.test(rest[index]!)) index += 1;
    index += 1;
  }
  const container = rest[index];
  const program = rest[index + 1];
  return ["docker exec", container, program].filter(Boolean).join(" ");
}
