/**
 * sand-docker-dial: the byte bridge of a Docker host sandbox (docs/docker-design.md, section 4, "Slice 4: decisions").
 *
 * The control plane runs this program in the Docker host through the exec stream of the Docker host, one time for
 * each connection of the tunnel. The program:
 *
 * 1. reads the start frame from stdin: the port, the agent sandbox and its egress mode;
 * 2. starts dockerd and the Docker broker if they do not run (it runs as root; the broker listens on 127.0.0.1 only,
 *    and on the scoped socket in the engine volume `sand-socket-<sandbox>`: a bind of the engine socket gets it);
 * 3. connects to the target: the broker port, or the container of the sandbox that the broker recorded for the port
 *    (the label `sand.publish`). Each other port is refused;
 * 4. pipes the bytes in both directions, with a half-close in each direction.
 *
 * The frames on stdin and stdout have the format of sand-link (src/link/frames.ts): one byte for the kind, four bytes
 * for the length (big-endian), then the data.
 * - To this program: "s" start (JSON, the first frame), "d" data, "c" the end of the data (half-close).
 * Before the frames, the program writes DIAL_MAGIC on stdout.
 * - From this program: "r" connected, "d" data, "c" the end of the data, "e" an error (text), "x" closed.
 *
 * The file uses only Bun and the built-in modules, thus it runs with no other file of sand (as src/proxy/proxy.ts).
 * The base image has it at /usr/local/lib/sand/docker-dial.ts; /usr/local/bin/sand-docker-dial runs it.
 *
 * Settings (environment, for tests; the defaults are for the base image):
 * - SAND_DIAL_ENGINE: the engine socket (default /var/run/docker.sock).
 * - SAND_DIAL_BROKER_PORT: the port of the broker on 127.0.0.1 (default 2375).
 * - SAND_DIAL_DOCKERD: the dockerd command (default "dockerd").
 * - SAND_DIAL_BROKER: the broker command (default "/usr/local/bin/sand-docker-broker"). Words split at spaces.
 * - SAND_DIAL_STATE: the folder for the start lock and the logs (default /run/sand-docker).
 * - SAND_DIAL_BUILDKIT_ARCHIVE: the archive of the preloaded BuildKit image for the broker (default BUILDKIT_ARCHIVE;
 *   "" for none).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";

/** The port of the local registry of the sandbox (REGISTRY_PORT of src/docker-broker/registry.ts; a test checks it). */
export const REGISTRY_PORT = 5000;

export const BROKER_PORT = 2375;
/**
 * The first bytes on stdout: the caller skips each byte before them (an echo of a terminal, a message of the shell),
 * and it sends the start frame only after them.
 */
export const DIAL_MAGIC = "SAND-DOCKER-DIAL/1\n";
export const LABEL_BROKER = "sand.broker";
export const LABEL_PORTS = "sand.publish";
/** The label of the engine volume with the scoped socket (slice 3c), as in the Docker backend. */
export const LABEL_SOCKET_SANDBOX = "sand.socket.sandbox";
/** The name of the scoped socket in its volume. */
export const SOCKET_FILE = "docker.sock";

/** The engine volume with the scoped socket. Not in the names of the agent (`sand-<sandbox>-`). */
export function socketVolumeName(sandbox: string): string {
  return `sand-socket-${sandbox}`;
}
/** The message of a bind of a workspace path: the Docker host has no copy of the workspace (open item 2). */
export const BIND_REFUSAL =
  "bind mounts of paths are not available in a cloud sandbox: the containers run on a separate Docker host, which has no copy of /workspace. Use a named volume, or copy the files into the image (docker build) or into the container (docker cp)";

// == Frames

export function frame(kind: string, data: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + data.length);
  out[0] = kind.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, data.length);
  out.set(data, 5);
  return out;
}

export class FrameReader {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): { kind: string; data: Uint8Array }[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    const frames: { kind: string; data: Uint8Array }[] = [];
    while (this.buffer.length >= 5) {
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(1);
      if (this.buffer.length < 5 + length) break;
      frames.push({ kind: String.fromCharCode(this.buffer[0]!), data: this.buffer.slice(5, 5 + length) });
      this.buffer = this.buffer.slice(5 + length);
    }
    return frames;
  }
}

// == The start

export interface DialStart {
  /** The broker port, or a host port that the broker recorded. With `container`: a container port of that container. */
  port: number;
  /** The ID of a container of the sandbox (a route of the port forwarder). */
  container?: string;
  /** The agent sandbox. */
  sandbox: string;
  egress: "open" | "deny";
  /** The limits of one container (the broker settings). */
  cpus?: number;
  memoryMb?: number;
  /** The image of the BuildKit builder, by digest (the mirror of the deployment, SAND_DOCKER_BUILDKIT_IMAGE). */
  buildkitImage?: string;
}

/**
 * An image by digest (the same check as isPinnedImage of src/docker-broker/builder.ts; this file imports only the
 * built-in modules).
 */
const PINNED_IMAGE = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?\/)?[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*@sha256:[0-9a-f]{64}$/;

/** Read and check the start frame. A value that is not valid is an error: the program must not guess. */
export function parseStart(data: Uint8Array): DialStart {
  const value = JSON.parse(new TextDecoder().decode(data)) as Partial<DialStart>;
  if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
    throw new Error("the start frame has no valid port");
  }
  if (typeof value.sandbox !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(value.sandbox)) throw new Error("the start frame has no valid sandbox");
  if (value.egress !== "open" && value.egress !== "deny") throw new Error("the start frame has no valid egress mode");
  if (value.container !== undefined && (typeof value.container !== "string" || !/^[0-9a-f]{12,64}$/.test(value.container))) {
    throw new Error("the start frame has no valid container ID");
  }
  if (value.buildkitImage !== undefined && (typeof value.buildkitImage !== "string" || value.buildkitImage.length > 512 || !PINNED_IMAGE.test(value.buildkitImage))) {
    throw new Error("the start frame has no valid BuildKit image (an image by digest)");
  }
  const positive = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
  return {
    port: value.port,
    sandbox: value.sandbox,
    egress: value.egress,
    cpus: positive(value.cpus),
    memoryMb: positive(value.memoryMb),
    ...(value.container ? { container: value.container } : {}),
    ...(value.buildkitImage ? { buildkitImage: value.buildkitImage } : {}),
  };
}

/** The sandbox network of the broker in the Docker host. */
export const networkName = (sandbox: string) => `sand-${sandbox}`;

interface EngineContainer {
  Id?: string;
  State?: string;
  Labels?: Record<string, string> | null;
  /** The ports of the container (exposed or published): PrivatePort and Type. */
  Ports?: { PrivatePort?: number; Type?: string }[] | null;
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> | null } | null;
}

/**
 * The address of a published port: the running container of the sandbox that the broker recorded for the host port,
 * on the sandbox network. With `id`: the container port `port` that the broker recorded for that container (a route of
 * the port forwarder). Null: no container of the sandbox has the port.
 */
export function publishedTarget(containers: EngineContainer[], sandbox: string, port: number, id?: string): { host: string; port: number } | null {
  for (const container of containers) {
    const labels = container.Labels ?? {};
    if (labels[LABEL_BROKER] !== sandbox || container.State !== "running") continue;
    if (id !== undefined && !(container.Id ?? "").startsWith(id)) continue;
    let ports: { container?: string; host?: string }[];
    try {
      ports = JSON.parse(labels[LABEL_PORTS] ?? "[]") as { container?: string; host?: string }[];
    } catch {
      continue;
    }
    for (const entry of ports) {
      const [number, protocol = "tcp"] = String(entry.container ?? "").split("/");
      if (protocol !== "tcp" || !/^\d+$/.test(String(entry.host ?? ""))) continue;
      if (id !== undefined ? number !== String(port) : entry.host !== String(port)) continue;
      const address = container.NetworkSettings?.Networks?.[networkName(sandbox)]?.IPAddress;
      if (address) return { host: address, port: Number(number) };
    }
  }
  return null;
}

/** The label of the HTTP port of a container for its names (src/docker-broker/names.ts). */
export const LABEL_HTTP_PORT = "sand.http.port";

/**
 * The address of a route of the forwarder or of the router of the names (slice 3b): the container port `port` of the
 * running container `id` of the sandbox. The port must be one that the broker recorded (`sand.publish`), or one that
 * the router of the names can choose: the label `sand.http.port`, a TCP port of the container, or 80. All are ports of
 * a container of the agent. Null: no such container or port.
 */
export function containerTarget(containers: EngineContainer[], sandbox: string, port: number, id: string): { host: string; port: number } | null {
  const published = publishedTarget(containers, sandbox, port, id);
  if (published) return published;
  for (const container of containers) {
    const labels = container.Labels ?? {};
    if (labels[LABEL_BROKER] !== sandbox || container.State !== "running" || !(container.Id ?? "").startsWith(id)) continue;
    const ports = new Set((container.Ports ?? []).filter((item) => (item.Type ?? "tcp") === "tcp").map((item) => item.PrivatePort));
    if (port !== 80 && labels[LABEL_HTTP_PORT] !== String(port) && !ports.has(port)) continue;
    const address = container.NetworkSettings?.Networks?.[networkName(sandbox)]?.IPAddress;
    if (address) return { host: address, port };
  }
  return null;
}

// == The engine and the broker

export interface DialSettings {
  engine: string;
  brokerPort: number;
  dockerd: string[];
  broker: string[];
  state: string;
  /** Prepare the cgroups before dockerd starts (prepareCgroups). SAND_DIAL_CGROUPS=0: no. */
  cgroups: boolean;
  /** The archive of the preloaded BuildKit image (the broker loads it; no pull of the builder image). */
  buildkitArchive: string;
}

/**
 * The archive of the preloaded BuildKit image in the base image (BUILDKIT_ARCHIVE of src/docker-broker/builder.ts; this
 * file imports only the built-in modules, and a test checks that both are the same).
 */
export const BUILDKIT_ARCHIVE = "/usr/local/lib/sand/buildkit-image.tar.gz";

export function settingsFrom(env: Record<string, string | undefined>): DialSettings {
  return {
    engine: env.SAND_DIAL_ENGINE || "/var/run/docker.sock",
    brokerPort: Number(env.SAND_DIAL_BROKER_PORT || BROKER_PORT),
    dockerd: (env.SAND_DIAL_DOCKERD || "dockerd").split(" ").filter(Boolean),
    broker: (env.SAND_DIAL_BROKER || "/usr/local/bin/sand-docker-broker").split(" ").filter(Boolean),
    state: env.SAND_DIAL_STATE || "/run/sand-docker",
    cgroups: env.SAND_DIAL_CGROUPS !== "0",
    buildkitArchive: env.SAND_DIAL_BUILDKIT_ARCHIVE ?? BUILDKIT_ARCHIVE,
  };
}

/** True if something accepts a TCP connection on the address. */
export function canConnect(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function engineGet(settings: DialSettings, path: string): Promise<Response | null> {
  try {
    return await fetch(`http://docker${path}`, { unix: settings.engine, signal: AbortSignal.timeout(5000) } as RequestInit);
  } catch {
    return null;
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what} did not start in ${Math.round(timeoutMs / 1000)} s`);
    await Bun.sleep(250);
  }
}

function startDetached(command: string[], log: string, env: Record<string, string | undefined>): void {
  const out = openSync(log, "a");
  // detached: a new session, thus the program stays when the exec stream ends.
  spawn(command[0]!, command.slice(1), { detached: true, stdio: ["ignore", out, out], env }).unref();
}

/**
 * cgroup v2 with the processes in the root cgroup and no controller on for the children (a container, and maybe a
 * micro-VM): runc cannot put a container in a child cgroup. As the docker:dind image does, move each process to the
 * child cgroup "init" and turn on the controllers for the children. Nothing to do on a system with a cgroup manager
 * (the controllers are already on). Best effort: on an error, dockerd gives the reason.
 */
export function prepareCgroups(root = "/sys/fs/cgroup"): void {
  try {
    if (!existsSync(`${root}/cgroup.controllers`)) return;
    if (readFileSync(`${root}/cgroup.subtree_control`, "utf8").trim() !== "") return;
    mkdirSync(`${root}/init`, { recursive: true });
    for (const pid of readFileSync(`${root}/cgroup.procs`, "utf8").split("\n").filter(Boolean)) {
      try {
        writeFileSync(`${root}/init/cgroup.procs`, pid);
      } catch {
        // A kernel thread, or a process that ended.
      }
    }
    const controllers = readFileSync(`${root}/cgroup.controllers`, "utf8").trim().split(/\s+/).filter(Boolean);
    writeFileSync(`${root}/cgroup.subtree_control`, controllers.map((name) => `+${name}`).join(" "));
  } catch {
    // Not root, or a read-only cgroup file system.
  }
}

/**
 * Make the engine volume of the scoped socket (an engine gives the volume again if it is there) and give its folder
 * on the Docker host. Null on an error: then the broker refuses a bind of the engine socket, as before slice 3c.
 */
async function socketFolder(settings: DialSettings, sandbox: string): Promise<string | null> {
  try {
    const response = await fetch("http://docker/volumes/create", {
      unix: settings.engine,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Name: socketVolumeName(sandbox), Labels: { [LABEL_SOCKET_SANDBOX]: sandbox } }),
      signal: AbortSignal.timeout(10_000),
    } as RequestInit);
    if (!response.ok) return null;
    const volume = (await response.json()) as { Mountpoint?: string; Labels?: Record<string, string> | null };
    if (volume.Labels?.[LABEL_SOCKET_SANDBOX] !== sandbox || !volume.Mountpoint) return null;
    return volume.Mountpoint;
  } catch {
    return null;
  }
}

/**
 * The settings of the broker in the Docker host. `socketDir`: the folder of the volume of the scoped socket on the
 * Docker host (the broker runs on the Docker host, not in a container).
 */
export function brokerEnvironment(settings: DialSettings, start: DialStart, socketDir?: string, ca?: string): Record<string, string> {
  return {
    SAND_BROKER_SANDBOX: start.sandbox,
    SAND_BROKER_NETWORK: networkName(start.sandbox),
    SAND_BROKER_CREATE_NETWORK: "1",
    // Only this program reaches the broker: the containers cannot reach 127.0.0.1 of the Docker host.
    SAND_BROKER_LISTEN: `127.0.0.1:${settings.brokerPort}`,
    SAND_BROKER_ENGINE: settings.engine,
    SAND_BROKER_EGRESS: start.egress === "deny" ? "closed" : "open",
    SAND_BROKER_BIND_REFUSAL: BIND_REFUSAL,
    ...(start.cpus ? { SAND_BROKER_CPUS: String(start.cpus) } : {}),
    ...(start.memoryMb ? { SAND_BROKER_MEMORY_MB: String(start.memoryMb) } : {}),
    // The BuildKit builder trusts the egress proxy of the platform (its pulls go through it).
    ...(ca ? { SAND_BROKER_BUILDKIT_CA: ca } : {}),
    // The mirror of the builder image (the broker falls back to Docker Hub when the engine cannot pull it).
    ...(start.buildkitImage ? { SAND_BROKER_BUILDKIT_IMAGE: start.buildkitImage } : {}),
    // The local registry of the sandbox (src/docker-broker/registry.ts) on the gateway of the sandbox network: the
    // builder reaches the Docker host there. Its cache is in the state folder.
    SAND_BROKER_REGISTRY_LISTEN: `gateway:${REGISTRY_PORT}`,
    SAND_BROKER_REGISTRY_CACHE: `${settings.state}/registry`,
    // The preloaded builder image (the base image has it): the builder needs no pull, also with the egress deny.
    ...(settings.buildkitArchive ? { SAND_BROKER_BUILDKIT_ARCHIVE: settings.buildkitArchive } : {}),
    ...(socketDir
      ? {
          SAND_BROKER_SOCKET_LISTEN: `${socketDir}/${SOCKET_FILE}`,
          SAND_BROKER_SOCKET_VOLUME: socketVolumeName(start.sandbox),
          SAND_BROKER_SOCKET_FILE: SOCKET_FILE,
          SAND_BROKER_SOCKET_PATHS: settings.engine,
        }
      : {}),
  };
}

/** The certificate of the egress proxy of the platform, which the platform adds to the system list of the Docker host. */
export const PLATFORM_CA = "/etc/ssl/certs/adc-egress-proxy-ca.crt";

/** The certificate authority of the egress proxy of the platform (PEM), if the Docker host has it. */
function platformAuthority(): string | undefined {
  try {
    return readFileSync(PLATFORM_CA, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Start dockerd and the broker if the broker does not answer. More connections can come at the same time (Compose):
 * one directory is the lock; the others wait for the broker.
 */
export async function ensureEngine(settings: DialSettings, start: DialStart): Promise<void> {
  const brokerUp = () => canConnect("127.0.0.1", settings.brokerPort);
  if (await brokerUp()) return;
  mkdirSync(settings.state, { recursive: true, mode: 0o700 });
  const lock = `${settings.state}/start.lock`;
  const end = Date.now() + 120_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      // Another connection starts the engine. A lock older than 2 minutes is from a program that stopped.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 120_000) rmdirSync(lock);
      } catch {
        // The lock went away: try again.
      }
      if (await brokerUp()) return;
      if (Date.now() > end) throw new Error("the Docker engine of the Docker host did not start in 120 s");
      await Bun.sleep(250);
    }
  }
  try {
    if (await brokerUp()) return;
    const ping = async () => (await engineGet(settings, "/_ping"))?.ok === true;
    if (!(await ping())) {
      if (settings.cgroups) prepareCgroups();
      startDetached(settings.dockerd, `${settings.state}/dockerd.log`, process.env);
      await waitFor(ping, 90_000, "dockerd");
    }
    const socketDir = (await socketFolder(settings, start.sandbox)) ?? undefined;
    startDetached(settings.broker, `${settings.state}/broker.log`, { PATH: process.env.PATH, ...brokerEnvironment(settings, start, socketDir, platformAuthority()) });
    await waitFor(brokerUp, 30_000, "the Docker broker");
  } finally {
    rmdirSync(lock);
  }
}

/** The address for the port: the broker, or a published port of a container of the sandbox. Each other port: an error. */
export async function resolveTarget(settings: DialSettings, start: DialStart): Promise<{ host: string; port: number }> {
  // The port 2375 of the protocol is the broker, also when a test moves the broker to a different port.
  if (!start.container && (start.port === BROKER_PORT || start.port === settings.brokerPort)) return { host: "127.0.0.1", port: settings.brokerPort };
  const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL_BROKER}=${start.sandbox}`] }));
  const answer = await engineGet(settings, `/containers/json?filters=${filters}`);
  if (!answer?.ok) throw new Error("the Docker engine of the Docker host does not answer");
  const containers = (await answer.json()) as EngineContainer[];
  const target = start.container
    ? containerTarget(containers, start.sandbox, start.port, start.container)
    : publishedTarget(containers, start.sandbox, start.port);
  if (!target) {
    throw new Error(start.container
      ? `the container ${start.container.slice(0, 12)} of this sandbox does not run or does not have the port ${start.port}`
      : `no running container of this sandbox publishes the port ${start.port}`);
  }
  return target;
}

// == The program

/**
 * A TCP connection with a half-close in each direction. The sockets of Bun (Bun.connect) keep a half-closed
 * connection open; `node:net` in Bun 1.3 closes the whole connection at `end()`.
 */
export interface Pipe {
  write(data: Uint8Array): void;
  /** The end of the data to the target. */
  end(): void;
  close(): void;
}

export interface PipeHandlers {
  data(chunk: Uint8Array): void;
  /** The target ended its data, or closed. Once. */
  end(): void;
  close(error?: string): void;
}

/** Open a TCP connection with Bun.connect, with a write queue (a write of Bun can take only a part of the data). */
export async function openPipe(host: string, port: number, handlers: PipeHandlers): Promise<Pipe> {
  const queue: Uint8Array[] = [];
  let ending = false;
  let ended = false;
  let closed = false;
  const remoteEnd = () => {
    if (ended) return;
    ended = true;
    handlers.end();
  };
  const flush = (socket: Bun.Socket<unknown>) => {
    while (queue.length > 0) {
      const next = queue[0]!;
      const written = socket.write(next);
      if (written < 0) {
        queue.length = 0;
        break;
      }
      if (written < next.length) {
        queue[0] = next.subarray(written);
        return;
      }
      queue.shift();
    }
    if (ending) socket.shutdown();
  };
  const socket = await Bun.connect({
    hostname: host,
    port,
    allowHalfOpen: true,
    socket: {
      data: (_socket, chunk) => handlers.data(new Uint8Array(chunk)),
      drain: (socket) => flush(socket),
      end: () => remoteEnd(),
      close: (_socket, error) => {
        if (closed) return;
        closed = true;
        remoteEnd();
        handlers.close(error ? error.message : undefined);
      },
      error: (_socket, error) => {
        if (closed) return;
        closed = true;
        handlers.close(error.message);
      },
    },
  } as Bun.TCPSocketConnectOptions<unknown>);
  return {
    write: (data) => {
      if (closed || ending) return;
      queue.push(data);
      if (queue.length === 1) flush(socket);
    },
    end: () => {
      if (closed || ending) return;
      ending = true;
      if (queue.length === 0) socket.shutdown();
    },
    close: () => socket.end(),
  };
}

// == The program

/** The ends of the exec stream: the program's stdin and stdout, or a fake of the exec stream in a test (no process). */
export interface DialIO {
  input: { on(event: "data", listener: (chunk: Uint8Array) => void): unknown; on(event: "end", listener: () => void): unknown };
  write(data: Uint8Array | string, written?: () => void): void;
}

function processIO(): DialIO {
  // A terminal would change the bytes: raw mode passes them as they are.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  return { input: process.stdin, write: (data, written) => void process.stdout.write(data, written) };
}

/** Run the bridge on stdin and stdout. Return when the stream is closed. */
export async function main(settings: DialSettings = settingsFrom(process.env), io: DialIO = processIO()): Promise<number> {
  const reader = new FrameReader();
  const input = io.input;
  io.write(DIAL_MAGIC);
  let pipe: Pipe | null = null;
  /** Frames for the target before the connection. */
  const early: { kind: string; data: Uint8Array }[] = [];
  let started = false;
  let finished = false;

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => (resolveDone = resolve));
  const send = (kind: string, data?: Uint8Array) => {
    io.write(frame(kind, data));
  };
  const finish = (code: number, error?: string) => {
    if (finished) return;
    finished = true;
    if (error) send("e", new TextEncoder().encode(error));
    io.write(frame("x"), () => resolveDone(code));
    pipe?.close();
  };
  const apply = (kind: string, data: Uint8Array) => {
    if (!pipe) {
      early.push({ kind, data });
      return;
    }
    if (kind === "d") pipe.write(data);
    else if (kind === "c") pipe.end();
  };

  input.on("data", (chunk: Uint8Array) => {
    for (const { kind, data } of reader.push(new Uint8Array(chunk))) {
      if (!started) {
        if (kind !== "s") return finish(1, "the first frame is not the start frame");
        started = true;
        void open(data);
      } else apply(kind, data);
    }
  });
  // The exec stream is gone: nothing more can pass.
  input.on("end", () => finish(0));

  const open = async (data: Uint8Array) => {
    let port = 0;
    try {
      const start = parseStart(data);
      port = start.port;
      await ensureEngine(settings, start);
      const target = await resolveTarget(settings, start);
      pipe = await openPipe(target.host, target.port, {
        data: (chunk) => send("d", chunk),
        end: () => send("c"),
        close: (error) => finish(error ? 1 : 0, error ? `the connection to the port ${port} failed: ${error}` : undefined),
      });
      send("r");
      for (const frame of early.splice(0)) apply(frame.kind, frame.data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finish(1, message);
    }
  };
  return done;
}

// == The server behind the relay (docs/docker-design.md, "The tunnel through a relay in the VNet (design)", slice 1)

/**
 * The port of `sand-docker-dial serve` on 127.0.0.1 of the Docker host: `sand-iroh listen` sends each allowed stream to
 * it. Only processes of the Docker host reach it (the containers cannot reach 127.0.0.1 of the Docker host).
 */
export const RELAY_DIAL_PORT = 2390;

/** The fixed part of each start of the server: the agent sandbox of this Docker host, its egress, the limits. */
export interface ServeSettings {
  host: string;
  port: number;
  sandbox: string;
  egress: "open" | "deny";
  cpus?: number;
  memoryMb?: number;
  buildkitImage?: string;
}

/** `serve --sandbox <id> --egress open|deny [--listen 127.0.0.1:<port>] [--cpus N] [--memory-mb N] [--buildkit-image <image@digest>]`. */
export function parseServeArgs(argv: string[]): ServeSettings {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]!;
    const value = argv[i + 1];
    if (!name.startsWith("--") || value === undefined) throw new Error(`sand-docker-dial serve: unexpected argument ${name}`);
    values.set(name.slice(2), value);
  }
  for (const name of values.keys()) {
    if (!["sandbox", "egress", "listen", "cpus", "memory-mb", "buildkit-image"].includes(name)) throw new Error(`sand-docker-dial serve: unknown option --${name}`);
  }
  const [host = "127.0.0.1", port = String(RELAY_DIAL_PORT)] = (values.get("listen") ?? "").split(":").filter(Boolean);
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("sand-docker-dial serve listens only on 127.0.0.1");
  // The same checks as the start frame of the exec stream.
  const start = parseStart(new TextEncoder().encode(JSON.stringify({
    port: BROKER_PORT,
    sandbox: values.get("sandbox"),
    egress: values.get("egress"),
    cpus: values.has("cpus") ? Number(values.get("cpus")) : undefined,
    memoryMb: values.has("memory-mb") ? Number(values.get("memory-mb")) : undefined,
    buildkitImage: values.get("buildkit-image") || undefined,
  })));
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65535) throw new Error("sand-docker-dial serve: the port is not valid");
  return {
    host,
    port: portNumber,
    sandbox: start.sandbox,
    egress: start.egress,
    cpus: start.cpus,
    memoryMb: start.memoryMb,
    ...(start.buildkitImage ? { buildkitImage: start.buildkitImage } : {}),
  };
}

/**
 * The start of one connection to the server: the first frame "s" with `{ port, container?, passive? }`. The sandbox and
 * the egress come from the server, not from the stream: the endpoint that connects cannot choose another sandbox.
 * `passive`: the poll of the ports; it does not start dockerd or the broker.
 */
export function serveStart(data: Uint8Array, serve: ServeSettings): DialStart & { passive: boolean } {
  const value = JSON.parse(new TextDecoder().decode(data)) as { port?: unknown; container?: unknown; passive?: unknown };
  const start = parseStart(new TextEncoder().encode(JSON.stringify({
    port: value.port,
    container: value.container,
    sandbox: serve.sandbox,
    egress: serve.egress,
    cpus: serve.cpus,
    memoryMb: serve.memoryMb,
    buildkitImage: serve.buildkitImage,
  })));
  return { ...start, passive: value.passive === true };
}

/** The first frame of a buffer and the bytes after it (which are not frames). Null: the frame is not complete. */
export function firstFrame(buffer: Uint8Array): { kind: string; data: Uint8Array; rest: Uint8Array } | null {
  if (buffer.length < 5) return null;
  const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(1);
  if (buffer.length < 5 + length) return null;
  return { kind: String.fromCharCode(buffer[0]!), data: buffer.slice(5, 5 + length), rest: buffer.slice(5 + length) };
}

interface ServeClient {
  /** The bytes of the start frame so far. */
  head: Uint8Array;
  started: boolean;
  pipe: Pipe | null;
  /** Data from the client before the connection to the target. */
  early: Uint8Array[];
  earlyEnd: boolean;
  /** Data to the client that its socket did not take yet. */
  queue: Uint8Array[];
  ending: boolean;
  closed: boolean;
}

/**
 * The bridge as a TCP server: each connection starts with one frame "s" (see `serveStart`); the server answers the frame
 * "r" (connected) or "e" (an error, text; then it closes), and then the bytes pass as they are, with a half-close in
 * each direction.
 */
export function serveDial(settings: DialSettings, serve: ServeSettings, log: (line: string) => void = () => undefined): Bun.TCPSocketListener<ServeClient> {
  const flush = (socket: Bun.Socket<ServeClient>) => {
    const state = socket.data;
    while (state.queue.length > 0) {
      const next = state.queue[0]!;
      const written = socket.write(next);
      if (written < 0) {
        state.queue.length = 0;
        break;
      }
      if (written < next.length) {
        state.queue[0] = next.subarray(written);
        return;
      }
      state.queue.shift();
    }
    if (state.ending) socket.shutdown();
  };
  const send = (socket: Bun.Socket<ServeClient>, data: Uint8Array) => {
    if (socket.data.closed) return;
    socket.data.queue.push(data);
    if (socket.data.queue.length === 1) flush(socket);
  };
  const endClient = (socket: Bun.Socket<ServeClient>) => {
    if (socket.data.ending) return;
    socket.data.ending = true;
    if (socket.data.queue.length === 0) socket.shutdown();
  };
  const refuse = (socket: Bun.Socket<ServeClient>, message: string) => {
    send(socket, frame("e", new TextEncoder().encode(message)));
    endClient(socket);
    setTimeout(() => socket.end(), 1000);
  };
  const open = async (socket: Bun.Socket<ServeClient>, data: Uint8Array) => {
    let start: DialStart & { passive: boolean };
    try {
      start = serveStart(data, serve);
      if (start.passive) {
        // The poll of the ports: only a broker that runs.
        if (!(await canConnect("127.0.0.1", settings.brokerPort))) throw new Error("the Docker engine of the Docker host does not run");
      } else await ensureEngine(settings, start);
      const target = await resolveTarget(settings, start);
      const state = socket.data;
      if (state.closed) return;
      state.pipe = await openPipe(target.host, target.port, {
        data: (chunk) => send(socket, chunk),
        end: () => endClient(socket),
        close: (error) => {
          if (error) log(`the connection to the port ${start.port} failed: ${error}`);
          endClient(socket);
        },
      });
      send(socket, frame("r"));
      for (const chunk of state.early.splice(0)) state.pipe.write(chunk);
      if (state.earlyEnd) state.pipe.end();
      if (state.closed) state.pipe.close();
    } catch (error) {
      refuse(socket, error instanceof Error ? error.message : String(error));
    }
  };
  return Bun.listen<ServeClient>({
    hostname: serve.host,
    port: serve.port,
    allowHalfOpen: true,
    socket: {
      open(socket) {
        socket.data = { head: new Uint8Array(0), started: false, pipe: null, early: [], earlyEnd: false, queue: [], ending: false, closed: false };
      },
      data(socket, chunk) {
        const state = socket.data;
        const bytes = new Uint8Array(chunk);
        if (state.started) {
          if (state.pipe) state.pipe.write(bytes);
          else state.early.push(bytes);
          return;
        }
        // The start frame; the bytes after it are data, not frames.
        const joined = new Uint8Array(state.head.length + bytes.length);
        joined.set(state.head);
        joined.set(bytes, state.head.length);
        const tooLong = joined.length >= 5 && new DataView(joined.buffer, joined.byteOffset).getUint32(1) > 64 * 1024;
        if (joined[0] !== "s".charCodeAt(0) || tooLong) {
          state.started = true;
          return refuse(socket, "the stream does not start with the start frame");
        }
        const first = firstFrame(joined);
        if (!first) {
          state.head = joined;
          return;
        }
        state.started = true;
        state.head = new Uint8Array(0);
        if (first.kind !== "s") return refuse(socket, "the first frame is not the start frame");
        if (first.rest.length > 0) state.early.push(first.rest);
        void open(socket, first.data);
      },
      drain(socket) {
        flush(socket);
      },
      end(socket) {
        if (socket.data.pipe) socket.data.pipe.end();
        else socket.data.earlyEnd = true;
      },
      close(socket) {
        socket.data.closed = true;
        socket.data.pipe?.close();
      },
      error(socket) {
        socket.data.closed = true;
        socket.data.pipe?.close();
      },
    },
  } as Bun.TCPSocketListenOptions<ServeClient>);
}

if (import.meta.main) {
  if (process.argv[2] === "serve") {
    const serve = parseServeArgs(process.argv.slice(3));
    const listener = serveDial(settingsFrom(process.env), serve, (line) => console.error(`sand-docker-dial: ${line}`));
    console.log(`sand-docker-dial: serving ${serve.host}:${listener.port} for the sandbox ${serve.sandbox}`);
  } else {
    const code = await main();
    process.exit(code);
  }
}
