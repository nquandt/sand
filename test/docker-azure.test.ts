import { listenPort } from "./forwarder-port.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dialExec } from "../src/backends/azure-stream.ts";
import type { ByteStream } from "../src/contract/backend.ts";
import { brokerEnvironment, BIND_REFUSAL, BUILDKIT_ARCHIVE as BUILDKIT_ARCHIVE_DIAL, DIAL_MAGIC, frame, FrameReader, parseStart, prepareCgroups, publishedTarget, containerTarget, settingsFrom } from "../src/docker-host/dial.ts";
import { BROKER_PORT, type Dialer, errorResponse, PortsPoller, readTokenFile, serveTunnel, tunnelDial, tunnelUrl, waitForTokenFile } from "../src/docker-host/tunnel.ts";
import { Forwarder } from "../src/docker-broker/forwarder.ts";
import { planContainer, scopeFromEnvironment } from "../src/docker-broker/broker.ts";
import { BUILDKIT_ARCHIVE, BUILDKIT_DIGEST, BUILDKIT_IMAGE } from "../src/docker-broker/builder.ts";
import { dockerHostImage, dockerHostSettings, DOCKER_CONTEXT_SCRIPT, DOCKER_TUNNEL_START } from "../src/control/docker-host.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { DockerCloud, echoServer, fakeExecStream, type FakeExecServer } from "./fake-docker-hosts.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The Azure backend of Docker (docs/docker-design.md, section 4): the Docker host, the tunnel, and the bridge. */

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Collect the data of a byte stream until it ends or closes. */
function collect(stream: ByteStream): Promise<{ data: string; ended: boolean; error?: string }> {
  let data = "";
  let ended = false;
  return new Promise((resolve) => {
    stream.attach({
      data: (chunk) => (data += decoder.decode(chunk)),
      end: () => (ended = true),
      close: (error) => resolve({ data, ended, error }),
    });
  });
}

/** Send bytes on a TCP connection, end it (a half-close), and read all the answer. */
async function roundTrip(port: number, text: string): Promise<string> {
  let answer = "";
  let done!: () => void;
  const closed = new Promise<void>((resolve) => (done = resolve));
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    allowHalfOpen: true,
    socket: {
      data: (_socket, chunk) => void (answer += Buffer.from(chunk).toString()),
      close: () => done(),
      error: () => done(),
    },
  } as Bun.TCPSocketConnectOptions<undefined>);
  socket.write(text);
  socket.shutdown();
  await closed;
  return answer;
}

/** Send a request on a TCP connection, wait for the first answer, and close (no half-close). */
async function ask(port: number, text: string): Promise<string> {
  let answer = "";
  let done!: () => void;
  const answered = new Promise<void>((resolve) => (done = resolve));
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data: (_socket, chunk) => {
        answer += Buffer.from(chunk).toString();
        done();
      },
      close: () => done(),
      error: () => done(),
    },
  });
  socket.write(text);
  await Promise.race([answered, Bun.sleep(10_000)]);
  socket.end();
  return answer;
}

describe("the bridge program (dial.ts)", () => {
  test("the start frame is checked", () => {
    expect(parseStart(encoder.encode(JSON.stringify({ port: 2375, sandbox: "sbx_1", egress: "open" })))).toEqual({ port: 2375, sandbox: "sbx_1", egress: "open", cpus: undefined, memoryMb: undefined });
    expect(() => parseStart(encoder.encode(JSON.stringify({ port: 0, sandbox: "sbx_1", egress: "open" })))).toThrow("port");
    expect(() => parseStart(encoder.encode(JSON.stringify({ port: 80, sandbox: "../x", egress: "open" })))).toThrow("sandbox");
    expect(() => parseStart(encoder.encode(JSON.stringify({ port: 80, sandbox: "s", egress: "sometimes" })))).toThrow("egress");
    // A route of the port forwarder: a container ID (hex), nothing else.
    expect(parseStart(encoder.encode(JSON.stringify({ port: 6379, sandbox: "s", egress: "open", container: "abcdef012345" }))).container).toBe("abcdef012345");
    expect(() => parseStart(encoder.encode(JSON.stringify({ port: 6379, sandbox: "s", egress: "open", container: "../x" })))).toThrow("container");
    // The mirror of the BuildKit image: an image by digest only.
    const mirror = `sandreg.azurecr.io/moby/buildkit@${BUILDKIT_DIGEST}`;
    expect(parseStart(encoder.encode(JSON.stringify({ port: 2375, sandbox: "s", egress: "open", buildkitImage: mirror }))).buildkitImage).toBe(mirror);
    for (const bad of ["sandreg.azurecr.io/moby/buildkit:v0.35.2-rootless", `${mirror} --privileged`, 7]) {
      expect(() => parseStart(encoder.encode(JSON.stringify({ port: 2375, sandbox: "s", egress: "open", buildkitImage: bad })))).toThrow("BuildKit image");
    }
  });

  test("a published port goes only to a running container of the sandbox, on the sandbox network", () => {
    const container = (broker: string, state: string, ports: string, ip = "172.20.0.5") => ({
      State: state,
      Labels: { "sand.broker": broker, "sand.publish": ports },
      NetworkSettings: { Networks: { [`sand-${broker}`]: { IPAddress: ip }, bridge: { IPAddress: "172.17.0.9" } } },
    });
    const pg = container("sbx_1", "running", JSON.stringify([{ container: "5432/tcp", host: "15432" }]));
    expect(publishedTarget([pg], "sbx_1", 15432)).toEqual({ host: "172.20.0.5", port: 5432 });
    // Not the container port, not another sandbox, not a stopped container, not UDP.
    expect(publishedTarget([pg], "sbx_1", 5432)).toBeNull();
    expect(publishedTarget([pg], "sbx_2", 15432)).toBeNull();
    expect(publishedTarget([container("sbx_1", "exited", JSON.stringify([{ container: "5432/tcp", host: "15432" }]))], "sbx_1", 15432)).toBeNull();
    expect(publishedTarget([container("sbx_1", "running", JSON.stringify([{ container: "53/udp", host: "53" }]))], "sbx_1", 53)).toBeNull();
    expect(publishedTarget([container("sbx_1", "running", "not json")], "sbx_1", 15432)).toBeNull();
    // By container (a route of the forwarder): the container port of that container, also with a port that the broker
    // picked; not a port that the broker did not record, not another container.
    const id = "abcdef0123456789";
    const picked = { ...container("sbx_1", "running", JSON.stringify([{ container: "6379/tcp", host: "30001" }])), Id: id };
    expect(publishedTarget([pg, picked], "sbx_1", 6379, id)).toEqual({ host: "172.20.0.5", port: 6379 });
    expect(publishedTarget([pg, picked], "sbx_1", 30001, id)).toBeNull();
    expect(publishedTarget([pg, picked], "sbx_1", 6379, "0123456789ab")).toBeNull();
    expect(publishedTarget([pg, picked], "sbx_2", 6379, id)).toBeNull();
    // A route of the router of the names (slice 3b): also the label sand.http.port, a TCP port of the container, or 80;
    // still only a running container of the sandbox.
    const web = { ...container("sbx_1", "running", "[]"), Id: id, Ports: [{ PrivatePort: 3000, Type: "tcp" }, { PrivatePort: 53, Type: "udp" }] };
    expect(containerTarget([web], "sbx_1", 3000, id)).toEqual({ host: "172.20.0.5", port: 3000 });
    expect(containerTarget([web], "sbx_1", 80, id)).toEqual({ host: "172.20.0.5", port: 80 });
    expect(containerTarget([web], "sbx_1", 53, id)).toBeNull();
    expect(containerTarget([web], "sbx_1", 22, id)).toBeNull();
    expect(containerTarget([{ ...web, Labels: { ...web.Labels, "sand.http.port": "8081" } }], "sbx_1", 8081, id)).toEqual({ host: "172.20.0.5", port: 8081 });
    expect(containerTarget([web], "sbx_2", 3000, id)).toBeNull();
    expect(containerTarget([{ ...web, State: "exited" }], "sbx_1", 80, id)).toBeNull();
    expect(containerTarget([pg, picked], "sbx_1", 6379, id)).toEqual({ host: "172.20.0.5", port: 6379 });
  });

  test("the broker of the Docker host listens on 127.0.0.1, follows the egress, and refuses a bind with a clear message", () => {
    const env = brokerEnvironment(settingsFrom({}), { port: 2375, sandbox: "sbx_1", egress: "deny", memoryMb: 1024 });
    expect(env).toMatchObject({
      SAND_BROKER_SANDBOX: "sbx_1",
      SAND_BROKER_NETWORK: "sand-sbx_1",
      SAND_BROKER_CREATE_NETWORK: "1",
      SAND_BROKER_LISTEN: "127.0.0.1:2375",
      SAND_BROKER_EGRESS: "closed",
      SAND_BROKER_MEMORY_MB: "1024",
    });
    expect(env.SAND_BROKER_WORKSPACE_VOLUME).toBeUndefined();
    // The authority of the egress proxy of the platform, if the Docker host has it: the BuildKit builder trusts it.
    expect(env.SAND_BROKER_BUILDKIT_CA).toBeUndefined();
    const ca = "-----BEGIN CERTIFICATE-----\nMIIBsand\n-----END CERTIFICATE-----\n";
    const withCa = brokerEnvironment(settingsFrom({}), { port: 2375, sandbox: "sbx_1", egress: "deny" }, undefined, ca);
    expect(withCa.SAND_BROKER_BUILDKIT_CA).toBe(ca);
    expect(scopeFromEnvironment(withCa).builder?.ca).toBe(ca);
    // The mirror of the builder image goes to the broker; none: the pinned Docker Hub image.
    const mirror = `sandreg.azurecr.io/moby/buildkit@${BUILDKIT_DIGEST}`;
    expect(env.SAND_BROKER_BUILDKIT_IMAGE).toBeUndefined();
    expect(scopeFromEnvironment(env).builder?.image).toBe(BUILDKIT_IMAGE);
    const withMirror = brokerEnvironment(settingsFrom({}), { port: 2375, sandbox: "sbx_1", egress: "deny", buildkitImage: mirror });
    expect(scopeFromEnvironment(withMirror).builder?.image).toBe(mirror);
    // The preloaded builder image of the base image: the broker loads it, with no pull ("" for none).
    expect(BUILDKIT_ARCHIVE_DIAL).toBe(BUILDKIT_ARCHIVE);
    expect(env.SAND_BROKER_BUILDKIT_ARCHIVE).toBe(BUILDKIT_ARCHIVE);
    expect(scopeFromEnvironment(env).builder?.archive).toBe(BUILDKIT_ARCHIVE);
    expect(brokerEnvironment(settingsFrom({ SAND_DIAL_BUILDKIT_ARCHIVE: "" }), { port: 2375, sandbox: "sbx_1", egress: "deny" }).SAND_BROKER_BUILDKIT_ARCHIVE).toBeUndefined();
    const scope = scopeFromEnvironment(env);
    expect(() => planContainer(scope, { Image: "x", HostConfig: { Binds: ["/workspace/app:/app"] } })).toThrow(BIND_REFUSAL);
    expect(() => planContainer(scope, { Image: "x", HostConfig: { Mounts: [{ Type: "bind", Source: "/workspace", Target: "/w" }] } })).toThrow(BIND_REFUSAL);
    expect(() => planContainer(scope, { Image: "x", HostConfig: { Binds: ["./src:/src"] } })).toThrow(BIND_REFUSAL);
    // A named volume stays allowed.
    expect(planContainer(scope, { Image: "x", HostConfig: { Binds: ["data:/data"] } }).volumes).toEqual(["sand-sbx_1-data"]);
    // With no volume of the scoped socket, a bind of the engine socket is refused.
    expect(env.SAND_BROKER_SOCKET_LISTEN).toBeUndefined();
    expect(() => planContainer(scope, { Image: "x", HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } })).toThrow("engine socket");
  });

  test("the broker of the Docker host serves the scoped socket in its engine volume (slice 3c)", () => {
    const dir = "/var/lib/docker/volumes/sand-socket-sbx_1/_data";
    const env = brokerEnvironment(settingsFrom({}), { port: 2375, sandbox: "sbx_1", egress: "open" }, dir);
    expect(env).toMatchObject({
      SAND_BROKER_SOCKET_LISTEN: `${dir}/docker.sock`,
      SAND_BROKER_SOCKET_VOLUME: "sand-socket-sbx_1",
      SAND_BROKER_SOCKET_FILE: "docker.sock",
      SAND_BROKER_SOCKET_PATHS: "/var/run/docker.sock",
    });
    const plan = planContainer(scopeFromEnvironment(env), { Image: "testcontainers/ryuk", HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:rw"] } });
    expect((plan.body.HostConfig as { Mounts: unknown[] }).Mounts).toContainEqual({
      Type: "volume",
      Source: "sand-socket-sbx_1",
      Target: "/var/run/docker.sock",
      ReadOnly: true,
      VolumeOptions: { Subpath: "docker.sock" },
    });
    // Another path stays a bind of a path: refused with the message of the Docker host.
    expect(() => planContainer(scopeFromEnvironment(env), { Image: "x", HostConfig: { Binds: ["/var/run/docker.sock.real:/s"] } })).toThrow(BIND_REFUSAL);
  });

  test("the frames survive a split in any place", () => {
    const reader = new FrameReader();
    const bytes = new Uint8Array([...frame("d", encoder.encode("hello")), ...frame("c")]);
    const got = [...reader.push(bytes.subarray(0, 3)), ...reader.push(bytes.subarray(3, 9)), ...reader.push(bytes.subarray(9))];
    expect(got.map((f) => [f.kind, decoder.decode(f.data)])).toEqual([["d", "hello"], ["c", ""]]);
    expect(DIAL_MAGIC.endsWith("\n")).toBe(true);
  });
});

describe("the cgroups before dockerd (prepareCgroups)", () => {
  test("a root cgroup with no controller for the children: the processes go to init, the controllers turn on", () => {
    const root = mkdtempSync(join(tmpdir(), "sand-cgroup-"));
    writeFileSync(join(root, "cgroup.controllers"), "cpuset cpu memory pids\n");
    writeFileSync(join(root, "cgroup.subtree_control"), "\n");
    writeFileSync(join(root, "cgroup.procs"), "1\n42\n");
    prepareCgroups(root);
    // A real cgroup.procs takes one PID for each write; a file keeps the last one.
    expect(readFileSync(join(root, "init", "cgroup.procs"), "utf8")).toBe("42");
    expect(readFileSync(join(root, "cgroup.subtree_control"), "utf8")).toBe("+cpuset +cpu +memory +pids");
  });

  test("controllers already on, or no cgroup v2: no change", () => {
    const root = mkdtempSync(join(tmpdir(), "sand-cgroup-"));
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory\n");
    writeFileSync(join(root, "cgroup.subtree_control"), "cpu memory\n");
    prepareCgroups(root);
    expect(readFileSync(join(root, "cgroup.subtree_control"), "utf8")).toBe("cpu memory\n");
    expect(() => prepareCgroups(join(root, "none"))).not.toThrow();
  });
});

describe("the exec stream bridge (azure-stream.ts, dial.ts as a process)", () => {
  let echo: Awaited<ReturnType<typeof echoServer>>;
  let exec: FakeExecServer;
  let noisy: FakeExecServer;
  const start = (port: number) => ({ port, sandbox: "sbx_1", egress: "open" });

  beforeAll(async () => {
    echo = await echoServer();
    // The broker "runs" (the echo server): dial.ts does not start an engine. There is no engine socket.
    const env = { SAND_DIAL_BROKER_PORT: String(echo.port), SAND_DIAL_ENGINE: join(tmpdir(), "sand-no-engine.sock") };
    // dial.ts as a process, as the base image runs it.
    exec = fakeExecStream(env, { process: true });
    noisy = fakeExecStream(env, { echoPreamble: true, process: true });
  });
  afterAll(() => {
    exec.stop();
    noisy.stop();
    echo.server.close();
  });

  test("bytes pass in both directions, with a half-close", async () => {
    const stream = await dialExec({ url: exec.url, token: "exec-token", command: "/usr/local/bin/sand-docker-dial", start: start(echo.port), timeoutMs: 20_000 });
    const result = collect(stream);
    stream.write(encoder.encode("GET /_ping HTTP/1.1\r\n\r\n"));
    // A large write goes in more than one exec frame.
    stream.write(encoder.encode("x".repeat(200_000)));
    stream.end();
    const { data, ended, error } = await result;
    expect(error).toBeUndefined();
    expect(ended).toBe(true);
    expect(data).toBe(`GET /_ping HTTP/1.1\r\n\r\n${"x".repeat(200_000)}`);
  });

  test("bytes before the magic line are skipped", async () => {
    const stream = await dialExec({ url: noisy.url, token: "exec-token", command: "/usr/local/bin/sand-docker-dial", start: start(echo.port), timeoutMs: 20_000 });
    const result = collect(stream);
    stream.write(encoder.encode("ping"));
    stream.end();
    expect((await result).data).toBe("ping");
  });

  test("a port that the broker did not record is refused with the reason", async () => {
    const failed = await dialExec({ url: exec.url, token: "exec-token", command: "/usr/local/bin/sand-docker-dial", start: start(5432), timeoutMs: 20_000 }).catch((error: Error) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain("the Docker engine of the Docker host does not answer");
  });

  test("a start frame that is not valid is refused", async () => {
    const failed = await dialExec({ url: exec.url, token: "exec-token", command: "/usr/local/bin/sand-docker-dial", start: { port: 2375, sandbox: "a b", egress: "open" }, timeoutMs: 20_000 }).catch((error: Error) => error);
    expect((failed as Error).message).toContain("no valid sandbox");
  });

  test("the exec stream refuses a wrong token", async () => {
    const failed = await dialExec({ url: exec.url, token: "wrong", command: "/usr/local/bin/sand-docker-dial", start: start(echo.port), timeoutMs: 20_000 }).catch((error: Error) => error);
    expect((failed as Error).message).toContain("the Docker host connection failed");
  });
});

describe("the tunnel client (tunnel.ts)", () => {
  test("a poke during the last poll that fails is not lost: the poll of the ports goes on", async () => {
    // The poll stops after its failures in sequence and waits for a poke (a Docker connection got an answer). A poke
    // that comes while the last of them fails must not be lost: else the published ports wait for the next Docker
    // connection.
    const controller = new AbortController();
    const third = Promise.withResolvers<void>();
    let calls = 0;
    let poller!: PortsPoller;
    const dialer: Dialer = async () => {
      calls += 1;
      if (calls === 2) poller.poke();
      if (calls === 3) {
        controller.abort();
        third.resolve();
      }
      throw new Error("the sandbox has no Docker host");
    };
    poller = new PortsPoller({ forwarder: new Forwarder({ log: () => {} }), address: () => ({ base: "http://127.0.0.1:9", token: null }), dialer, retryMs: 0, failures: 2, log: () => {} });
    const running = poller.run(controller.signal);
    await third.promise;
    await running;
    expect(calls).toBe(3);
  });

  test("the ports poll waits for the token file: no poll, thus no ENOENT in the log, before it is there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sand-tunnel-token-"));
    const path = join(dir, ".sand", "token");
    const controller = new AbortController();
    const lines: string[] = [];
    let calls = 0;
    const dialer: Dialer = async () => {
      calls += 1;
      controller.abort();
      throw new Error("the sandbox has no Docker host");
    };
    const poller = new PortsPoller({
      forwarder: new Forwarder({ log: () => {} }),
      address: () => readTokenFile(path),
      dialer,
      retryMs: 0,
      log: (line) => lines.push(line),
      ready: (signal) => waitForTokenFile(path, signal),
    });
    let done = false;
    const running = poller.run(controller.signal).then(() => (done = true));
    // The folder is watched (it is made if it is not there). A file with no address yet: still no poll.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    writeFileSync(path, "");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(calls).toBe(0);
    expect(done).toBe(false);
    writeFileSync(path, "https://control.test\noutside\n");
    await running;
    expect(calls).toBe(1);
    expect(lines).toEqual(["sand-docker-ports: the broker does not answer: the sandbox has no Docker host"]);
  });

  test("the wait for the token file: at once when it is there, and it ends with the signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sand-tunnel-token-"));
    const path = join(dir, "token");
    writeFileSync(path, "https://control.test\nsbt_abc\n");
    await waitForTokenFile(path);
    const controller = new AbortController();
    const waiting = waitForTokenFile(join(dir, "none", "token"), controller.signal);
    controller.abort();
    await waiting;
    expect(existsSync(join(dir, "none", "token"))).toBe(false);
  });

  test("the token file gives the address; 'outside' sends no token", () => {
    const dir = mkdtempSync(join(tmpdir(), "sand-tunnel-"));
    writeFileSync(join(dir, "token"), "https://control.test/\noutside\n");
    expect(readTokenFile(join(dir, "token"))).toEqual({ base: "https://control.test", token: null });
    writeFileSync(join(dir, "token"), "http://control.test\nsbt_abc\n");
    expect(readTokenFile(join(dir, "token"))).toEqual({ base: "http://control.test", token: "sbt_abc" });
    expect(tunnelUrl("https://control.test", 2375)).toBe("wss://control.test/docker/v1/2375");
    expect(tunnelUrl("https://control.test", 2375, { passive: true })).toBe("wss://control.test/docker/v1/2375?passive=1");
    expect(tunnelUrl("http://control.test", 6379, { container: "abcdef012345" })).toBe("ws://control.test/docker/v1/6379?container=abcdef012345");
  });

  test("the start script gives the environment of the Docker backend (Testcontainers) and starts the compiled client", () => {
    expect(DOCKER_TUNNEL_START).toContain("export DOCKER_HOST=tcp://127.0.0.1:2375");
    expect(DOCKER_TUNNEL_START).toContain("export TESTCONTAINERS_HOST_OVERRIDE=localhost");
    // Ryuk stays on (slice 3c): it gets the scoped socket. The broker refuses a privileged container.
    expect(DOCKER_TUNNEL_START).not.toContain("TESTCONTAINERS_RYUK_DISABLED");
    expect(DOCKER_TUNNEL_START).toContain("export TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED=false");
    expect(DOCKER_TUNNEL_START).toContain("net.ipv4.ip_unprivileged_port_start=0");
    expect(DOCKER_TUNNEL_START).toContain("f=/usr/local/bin/sand-docker-tunnel");
    // The names (slice 3b): no proxy for .localhost, and the authority in the system list.
    expect(DOCKER_TUNNEL_START).toContain('export NO_PROXY="${NO_PROXY:+$NO_PROXY,}.localhost"');
    expect(DOCKER_TUNNEL_START).toContain("sand-docker-ports ca");
    expect(DOCKER_TUNNEL_START).toContain("printf '%s\\n' \"$c\" | sudo -n tee \"$n\"");
  });

  test.skipIf(process.platform !== "linux" || !Bun.which("pgrep"))("the start script starts the client when it runs with bash -c, and starts only one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sand-tunnel-start-"));
    const fake = join(dir, "sand-docker-tunnel");
    // The fake client writes "run" only when its command line is the one that pgrep of the script looks for (exec -a):
    // thus once "run" is there, a second run of the script sees the client.
    writeFileSync(fake, `#!/bin/bash\necho $$ >>${dir}/pids\nexec -a "$0" bash -c 'echo run >>"$1"; exec -a "$0" sleep 30' "$0" "${dir}/runs"\n`, { mode: 0o755 });
    // "spawned": the script decided to start a client (its output says it, no wait for a process that may not come).
    const script = DOCKER_TUNNEL_START.replace("f=/usr/local/bin/sand-docker-tunnel", `f=${fake}`).replace("  setsid nohup", "  echo spawned\n  setsid nohup");
    // A docker and a sudo of the test, first in PATH: the docker CLI of the runner runs each of its plugins at each
    // command (about 1 s, and more on a busy runner: the test then did not end in time), and the sudo of the runner
    // would change a sysctl of the runner. The context step has its own test below.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "sudo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const run = () => Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    try {
      expect(run().stdout.toString().trim()).toBe("spawned\nstarted");
      // The client starts in the background: wait for its mark (a condition with a deadline, not a fixed delay).
      for (let i = 0; i < 500 && !existsSync(join(dir, "runs")); i++) await Bun.sleep(10);
      expect(readFileSync(join(dir, "runs"), "utf8")).toBe("run\n");
      expect(readFileSync(join(dir, ".sand", "docker.env"), "utf8")).toContain("DOCKER_HOST=tcp://127.0.0.1:2375");
      // A second run (a start after a suspend) finds the client and starts no second one.
      expect(run().stdout.toString().trim()).toBe("started");
      expect(readFileSync(join(dir, "runs"), "utf8")).toBe("run\n");
    } finally {
      // No pkill: the CI runner does not have it. The fake client writes its PID.
      const pidFile = join(dir, "pids");
      const pids = existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean) : [];
      for (const pid of pids) {
        try {
          process.kill(Number(pid));
        } catch {}
      }
    }
  });

  test("the start script makes the docker CLI context of the tunnel, so docker needs no shell", () => {
    expect(DOCKER_TUNNEL_START).toContain(DOCKER_CONTEXT_SCRIPT);
    expect(DOCKER_CONTEXT_SCRIPT).toContain("docker context create sand --docker host=tcp://127.0.0.1:2375");
  });

  // A docker CLI with a context store in files: what the script asks of it, and with which DOCKER_HOST.
  const FAKE_DOCKER = `#!/bin/bash
s="$FAKE_DOCKER_STATE"
echo "$* [DOCKER_HOST=\${DOCKER_HOST:-}]" >>"$s/calls"
case "$1 $2" in
  "context update") [ -f "$s/ctx-$3" ] || { echo "context \\"$3\\" does not exist" >&2; exit 1; }; echo "$5" >"$s/ctx-$3" ;;
  "context create") [ ! -f "$s/ctx-$3" ] || exit 1; echo "$5" >"$s/ctx-$3" ;;
  "context show") cat "$s/current" 2>/dev/null || echo default ;;
  "context use") echo "$3" >"$s/current" ;;
  *) exit 1 ;;
esac
`;

  test.skipIf(process.platform !== "linux")("the docker CLI context: made and current once, updated at each start, a context of the user stays", () => {
    const dir = mkdtempSync(join(tmpdir(), "sand-docker-context-"));
    writeFileSync(join(dir, "docker"), FAKE_DOCKER, { mode: 0o755 });
    const run = () => Bun.spawnSync(["bash", "-c", DOCKER_CONTEXT_SCRIPT], {
      // DOCKER_HOST from docker.env (BASH_ENV) must not reach the docker CLI: it would make "context show" lie.
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DOCKER_STATE: dir, DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_CONTEXT: "x" },
    });
    expect(run().exitCode).toBe(0);
    expect(readFileSync(join(dir, "ctx-sand"), "utf8").trim()).toBe("host=tcp://127.0.0.1:2375");
    expect(readFileSync(join(dir, "current"), "utf8").trim()).toBe("sand");
    // A second start (after a suspend): the context is updated, not made again.
    expect(run().exitCode).toBe(0);
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    expect(calls.filter((call) => call.startsWith("context create"))).toHaveLength(1);
    expect(calls.every((call) => call.endsWith("[DOCKER_HOST=]"))).toBe(true);
    // The user chose another context: it stays current.
    writeFileSync(join(dir, "current"), "mine\n");
    expect(run().exitCode).toBe(0);
    expect(readFileSync(join(dir, "current"), "utf8").trim()).toBe("mine");
  });

  test.skipIf(process.platform !== "linux")("the docker CLI context: no docker CLI, no error", () => {
    const result = Bun.spawnSync(["/bin/bash", "-c", `${DOCKER_CONTEXT_SCRIPT}\necho done`], { env: { ...process.env, PATH: "/nonexistent" } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("done");
  });

  test("an error on the broker port is an answer of the Docker API", () => {
    const answer = errorResponse("the sandbox has no cloud compute");
    expect(answer.startsWith("HTTP/1.1 502 Bad Gateway\r\n")).toBe(true);
    expect(JSON.parse(answer.slice(answer.indexOf("\r\n\r\n") + 4))).toEqual({ message: "sand: the sandbox has no cloud compute" });
  });

  test("the tunnel listens only on a loopback address", () => {
    expect(() => serveTunnel({ host: "0.0.0.0", port: 0 })).toThrow("loopback");
  });
});

describe("the Docker host of a cloud sandbox, end to end with fakes", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
      return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
    },
  };
  let echo: Awaited<ReturnType<typeof echoServer>>;
  let exec: FakeExecServer;
  let cloud: DockerCloud;
  let store: SqliteStore;
  let service: ControlPlane;
  let server: ReturnType<typeof listen>;
  let base: string;
  let now = Date.parse("2026-12-07T10:00:00Z");
  const openTunnels = new Map<string, number>();
  const closeWaits = new Map<string, Array<() => void>>();
  /** The control plane has released every tunnel of the sandbox (the event, not a delay). */
  const tunnelsClosed = (id: string) =>
    (openTunnels.get(id) ?? 0) === 0 ? Promise.resolve() : new Promise<void>((resolve) => closeWaits.set(id, [...(closeWaits.get(id) ?? []), resolve]));

  beforeAll(async () => {
    echo = await echoServer();
    exec = fakeExecStream({ SAND_DIAL_BROKER_PORT: String(echo.port), SAND_DIAL_ENGINE: join(tmpdir(), "sand-no-engine.sock") });
    cloud = new DockerCloud(() => exec, { requestRules: true });
    store = new SqliteStore();
    service = new ControlPlane({
      store,
      sessions: await sqliteSessionStore(),
      verifier,
      allowedUsers: new Set(["id-alice", "id-bob"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      cloud,
      cloudImage: "sand-base",
      cloudLocation: "testregion",
      plainRules: true,
      dockerHosts: { ...dockerHostSettings({}), idleMs: 30 * 60_000 },
      now: () => new Date(now),
    } as ConstructorParameters<typeof ControlPlane>[0]);
    server = listen(service, undefined, 0, "127.0.0.1");
    base = `http://127.0.0.1:${server.port}`;
    // The tunnels that the control plane counts as a use of the Docker host (DockerHostManager.track). A tunnel is
    // released when its stream in the control plane closes, which comes after the client sees its answer: a test
    // that needs "no tunnel open" (the sweep) waits for that event.
    const hosts = service.dockerHosts!;
    const track = hosts.track.bind(hosts);
    hosts.track = (entry) => {
      const release = track(entry);
      const id = entry.sandboxId;
      openTunnels.set(id, (openTunnels.get(id) ?? 0) + 1);
      let released = false;
      return () => {
        release();
        if (released) return;
        released = true;
        const left = openTunnels.get(id)! - 1;
        openTunnels.set(id, left);
        if (left > 0) return;
        for (const resolve of closeWaits.get(id) ?? []) resolve();
        closeWaits.delete(id);
      };
    };
  });
  afterAll(() => {
    void server.stop(true);
    service.dockerHosts?.close();
    exec.stop();
    echo.server.close();
  });

  const api = async (token: string, method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
  };
  const make = async (name: string, egress?: { mode: string; allowHosts: string[] }, image?: string) => {
    const made = await api("alice", "POST", "/v1/sandboxes", { name, harness: "omp", prepare: true, ...(egress ? { spec: { egress } } : {}), ...(image ? { image } : {}) });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    // The sandbox gets the placeholder; the egress proxy adds the real token with the rule on /docker/*.
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
    const ref = (await store.getSandbox("id-alice", id))!.cloud!.ref;
    const rule = (cloud.rules.get(ref) ?? []).find((item) => item.path === "/docker/*");
    expect(rule).toBeDefined();
    const token = rule!.headers.authorization!.replace(/^Bearer /, "");
    return { id, token };
  };
  const tunnel = async (token: string | null) => {
    const listener = serveTunnel({ host: "127.0.0.1", port: 0, address: () => ({ base, token }) });
    return { port: listener.port, close: () => listener.stop(true) };
  };
  const record = async (id: string) => (await store.getSandbox("id-alice", id))!;

  test("the preparation starts the tunnel client; the egress rules add the token on /docker/*", async () => {
    const before = cloud.tunnelStarts;
    const { id } = await make("dk-rules");
    expect(cloud.tunnelStarts).toBe(before + 1);
    const ref = (await record(id)).cloud!.ref;
    const rule = (cloud.rules.get(ref) ?? []).find((item) => item.path === "/docker/*");
    expect(rule!.headers.authorization).toStartWith("Bearer sbe_");
    // No Docker host before the first Docker request.
    expect((await record(id)).cloud!.dockerHost).toBeUndefined();
    expect(DOCKER_TUNNEL_START).toContain("DOCKER_HOST=tcp://127.0.0.1:2375");
  });

  test("a create and a start with no preparation (the CLI) also start the tunnel client", async () => {
    const before = cloud.tunnelStarts;
    const made = await api("alice", "POST", "/v1/sandboxes", { name: "dk-cli", harness: "omp" });
    expect(made.status).toBe(201);
    expect(cloud.tunnelStarts).toBe(before + 1);
    const id = made.body.sandbox.sandboxId as string;
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/stop`, {})).status).toBe(200);
    expect(cloud.tunnelStarts).toBe(before + 1);
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/start`, {})).status).toBe(200);
    expect(cloud.tunnelStarts).toBe(before + 2);
  });

  test("the first Docker request makes the Docker host; the bytes go to the broker and back", async () => {
    const { id, token } = await make("dk-first", { mode: "deny", allowHosts: [] });
    const client = await tunnel(token);
    const answer = await roundTrip(client.port, "GET /_ping HTTP/1.1\r\nHost: docker\r\n\r\n");
    expect(answer).toBe("GET /_ping HTTP/1.1\r\nHost: docker\r\n\r\n");
    const host = (await record(id)).cloud!.dockerHost!;
    expect(host.ref).toStartWith("dh-");
    const made = cloud.created.find((request) => request.sandboxId === id)!;
    expect(made).toMatchObject({ userId: "id-alice", image: "sand-base", limits: { cpus: 2, memoryMb: 4096, diskGb: 40 }, egress: { mode: "deny" } });
    // A second connection uses the same Docker host.
    expect(await roundTrip(client.port, "again")).toBe("again");
    expect(cloud.created.filter((request) => request.sandboxId === id).length).toBe(1);
    expect((await record(id)).cloud!.dockerHost!.ref).toBe(host.ref);
    client.close();
  });

  test("a sandbox made with an image of its own gets a Docker host on that image, also when it is made again", async () => {
    const { id, token } = await make("dk-own-image", undefined, "sand-base-next");
    expect((await record(id)).cloud!.image).toBe("sand-base-next");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "one")).toBe("one");
    const first = (await record(id)).cloud!.dockerHost!;
    expect(first.image).toBe("sand-base-next");
    expect(cloud.created.filter((request) => request.sandboxId === id).map((request) => request.image)).toEqual(["sand-base-next"]);
    // Gone: the new Docker host gets the image of the sandbox again, not the default.
    cloud.hosts.delete(first.ref);
    expect(await roundTrip(client.port, "two")).toBe("two");
    const second = (await record(id)).cloud!.dockerHost!;
    expect(second.ref).not.toBe(first.ref);
    expect(second.image).toBe("sand-base-next");
    expect(cloud.created.filter((request) => request.sandboxId === id).map((request) => request.image)).toEqual(["sand-base-next", "sand-base-next"]);
    client.close();
  });

  test("a sandbox on the default image records the default image of its Docker host", async () => {
    const { id, token } = await make("dk-default-image");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "x")).toBe("x");
    expect((await record(id)).cloud!.dockerHost!.image).toBe("sand-base");
    client.close();
  });

  test("parallel connections (Compose) make one Docker host", async () => {
    const { id, token } = await make("dk-parallel");
    const client = await tunnel(token);
    const answers = await Promise.all([1, 2, 3, 4].map((n) => roundTrip(client.port, `request ${n}`)));
    expect(answers).toEqual(["request 1", "request 2", "request 3", "request 4"]);
    expect(cloud.created.filter((request) => request.sandboxId === id).length).toBe(1);
    client.close();
  });

  test("a port that the broker did not record gets the reason; the broker port gets a Docker API error", async () => {
    const { token } = await make("dk-port");
    const raw = new WebSocket(`${base.replace("http", "ws")}/docker/v1/5432`, { headers: { authorization: `Bearer ${token}` } } as never);
    const messages: string[] = [];
    await new Promise<void>((resolve) => {
      raw.onmessage = (event) => messages.push(String(event.data));
      raw.onclose = () => resolve();
    });
    expect(messages.at(-1)).toContain("error ");
    expect(messages.at(-1)).toContain("does not answer");
  });

  test("the tunnel needs the token of a cloud sandbox", async () => {
    // No token: the WebSocket upgrade fails; the Docker CLI gets an API error.
    const client = await tunnel(null);
    const answer = await roundTrip(client.port, "GET /_ping HTTP/1.1\r\n\r\n");
    expect(answer).toStartWith("HTTP/1.1 502 Bad Gateway");
    expect(answer).toContain("the Docker tunnel to");
    client.close();
    // A person cannot open it; a bad port is refused.
    expect((await fetch(`${base}/docker/v1/2375`, { headers: { authorization: "Bearer alice", upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } })).status).toBe(403);
    const { token } = await make("dk-auth");
    expect((await fetch(`${base}/docker/v1/99999`, { headers: { authorization: `Bearer ${token}`, upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } })).status).toBe(400);
    // A plain request is not the tunnel.
    expect((await fetch(`${base}/docker/v1/2375`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(426);
  });

  test("a stop of the sandbox stops the Docker host; the next request starts it again", async () => {
    const { id, token } = await make("dk-stop");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "one")).toBe("one");
    const ref = (await record(id)).cloud!.dockerHost!.ref;
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
    expect(cloud.hosts.get(ref)!.state).toBe("stopped");
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/start`, { prepare: true })).status).toBe(200);
    expect(cloud.hosts.get(ref)!.state).toBe("stopped");
    expect(await roundTrip(client.port, "two")).toBe("two");
    expect(cloud.hosts.get(ref)!.state).toBe("running");
    expect((await record(id)).cloud!.dockerHost!.ref).toBe(ref);
    client.close();
  });

  test("a Docker host that is gone is made again", async () => {
    const { id, token } = await make("dk-gone");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "one")).toBe("one");
    const ref = (await record(id)).cloud!.dockerHost!.ref;
    cloud.hosts.delete(ref);
    // The ready cache holds for some seconds: the first dial fails, and the second try makes a new Docker host.
    expect(await roundTrip(client.port, "two")).toBe("two");
    expect((await record(id)).cloud!.dockerHost!.ref).not.toBe(ref);
    client.close();
  });

  test("a delete and the removal of the placement remove the Docker host", async () => {
    const first = await make("dk-delete");
    const client = await tunnel(first.token);
    expect(await roundTrip(client.port, "x")).toBe("x");
    const ref = (await record(first.id)).cloud!.dockerHost!.ref;
    expect((await api("alice", "DELETE", `/v1/sandboxes/${first.id}`)).status).toBe(200);
    expect(cloud.hosts.has(ref)).toBe(false);
    client.close();

    const second = await make("dk-placement");
    const other = await tunnel(second.token);
    expect(await roundTrip(other.port, "y")).toBe("y");
    const ref2 = (await record(second.id)).cloud!.dockerHost!.ref;
    expect((await api("alice", "DELETE", `/v1/sandboxes/${second.id}/placement`)).status).toBe(200);
    expect(cloud.hosts.has(ref2)).toBe(false);
    other.close();
  });

  test("the sweep stops an idle Docker host, keeps one with containers, and removes one that no record knows", async () => {
    const { id, token } = await make("dk-idle");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "x")).toBe("x");
    client.close();
    // The answer reaches the client before the control plane closes its side of the tunnel: an open tunnel keeps the
    // Docker host (the sweep skips it), thus wait for the release.
    await tunnelsClosed(id);
    const ref = (await record(id)).cloud!.dockerHost!.ref;
    // Not idle yet.
    await service.sweepDockerHosts();
    expect(cloud.hosts.get(ref)!.state).toBe("running");
    // Idle, but a container runs: it stays.
    now += 31 * 60_000;
    try {
      cloud.containers = 1;
      await service.sweepDockerHosts();
      expect(cloud.hosts.get(ref)!.state).toBe("running");
    } finally {
      cloud.containers = 0;
    }
    // Idle and no container: it stops.
    await service.sweepDockerHosts();
    expect(cloud.hosts.get(ref)!.state).toBe("stopped");

    // A Docker host with no record (a removal that failed).
    const orphan = await cloud.dockerHosts.create({ sandboxId: "sbx_none", userId: "id-alice", name: "x", image: "sand-base", limits: { cpus: 2, memoryMb: 4096, diskGb: 40 }, egress: { mode: "open", allowHosts: [] } });
    await service.sweepDockerHosts();
    expect(cloud.hosts.has(orphan.ref)).toBe(false);
  });

  test("the sweep stops the Docker host of a sandbox that Azure stopped", async () => {
    const { id, token } = await make("dk-agent-stopped");
    const client = await tunnel(token);
    expect(await roundTrip(client.port, "x")).toBe("x");
    client.close();
    await tunnelsClosed(id);
    const entry = await record(id);
    try {
      cloud.containers = 1;
      await cloud.stop({ backend: "azure", ref: entry.cloud!.ref, generation: entry.cloud!.generation });
      await service.sweepDockerHosts();
      expect(cloud.hosts.get(entry.cloud!.dockerHost!.ref)!.state).toBe("stopped");
    } finally {
      cloud.containers = 0;
    }
  });

  test("a published port works through the forwarder and the tunnel; the poll of the ports does not make a Docker host", async () => {
    // The Docker host: a fake broker (GET /sand/ports, /_ping) and a fake engine (the container list for dial.ts).
    const id = "c0ffee0123456789abcdef";
    // The container: a server that answers each request at once (as Redis).
    const redis = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket, chunk) => void socket.write(`+${Buffer.from(chunk).toString()}`) } });
    let version = 1;
    let ports: unknown[] = [];
    // The long poll of the fake broker holds an unchanged answer until the next change (`publish`), as the broker does
    // until a change or the end of its wait: each answer comes from an event, not from a timer.
    let changed = Promise.withResolvers<void>();
    const publish = (next: unknown[]) => {
      version += 1;
      ports = next;
      changed.resolve();
      changed = Promise.withResolvers<void>();
    };
    let polls = 0;
    const fakeBroker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/_ping") return new Response("OK");
        if (url.pathname !== "/sand/ports") return new Response("{}", { status: 404 });
        polls += 1;
        if (url.searchParams.get("applied") === `e1:${version}`) await changed.promise;
        return Response.json({ epoch: "e1", version, ports });
      },
    });
    // A new folder for each run: a socket file that an earlier process left (a PID can come again) is not in it.
    const engineSocket = join(mkdtempSync(join(tmpdir(), "sand-fake-engine-")), "engine.sock");
    const fakeEngine = Bun.serve({
      unix: engineSocket,
      fetch(request) {
        const filters = JSON.parse(new URL(request.url).searchParams.get("filters") ?? "{}") as { label?: string[] };
        const sandbox = (filters.label?.[0] ?? "").replace("sand.broker=", "");
        return Response.json([
          {
            Id: id,
            State: "running",
            Labels: { "sand.broker": sandbox, "sand.publish": JSON.stringify([{ container: `${redis.port}/tcp`, host: "0" }]) },
            NetworkSettings: { Networks: { [`sand-${sandbox}`]: { IPAddress: "127.0.0.1" } } },
          },
        ]);
      },
    });
    const portsExec = fakeExecStream({ SAND_DIAL_BROKER_PORT: String(fakeBroker.port), SAND_DIAL_ENGINE: engineSocket });
    const previous = exec;
    exec = portsExec;
    const controller = new AbortController();
    // The waits are on events: a log line of the poll, an apply of the forwarder.
    const logs: string[] = [];
    const failed = Promise.withResolvers<void>();
    const log = (line: string) => {
      logs.push(line);
      if (line.includes("does not answer")) failed.resolve();
    };
    const applied: Array<() => void> = [];
    class WatchedForwarder extends Forwarder {
      override async apply(routes: Parameters<Forwarder["apply"]>[0]): Promise<void> {
        await super.apply(routes);
        for (const wake of applied.splice(0)) wake();
      }
    }
    const routesAre = async (done: () => boolean) => {
      while (!done()) await new Promise<void>((resolve) => applied.push(resolve));
    };
    let address = { base, token: null as string | null };
    const forwarder = new WatchedForwarder({ dial: tunnelDial(() => address), log });
    let client: Awaited<ReturnType<typeof tunnel>> | null = null;
    let running: Promise<void> | null = null;
    try {
      const { id: sandboxId, token } = await make("dk-forward");
      address = { base, token };
      const poller = new PortsPoller({ forwarder, address: () => address, hosts: ["127.0.0.1"], waitMs: 200, retryMs: 10, failures: 2, log });
      running = poller.run(controller.signal);
      // No Docker host yet: the passive poll fails, makes no Docker host, and stops.
      await failed.promise;
      expect((await record(sandboxId)).cloud!.dockerHost).toBeUndefined();
      expect(polls).toBe(0);
      expect(forwarder.routes()).toEqual([]);

      // The container publishes a port. The host port 0: the forwarder listens on a port that the system gives (no
      // pick of a free port that another process can take before the listen); the route is by container ID.
      publish([{ container: "redis", id, address: "10.9.0.2", containerPort: redis.port, hostPort: 0, protocol: "tcp", service: "redis" }]);

      // A Docker request makes the Docker host; its answer wakes the poll.
      const listener = serveTunnel({ host: "127.0.0.1", port: 0, address: () => address, onUse: () => poller.poke() });
      client = { port: listener.port, close: () => listener.stop(true) };
      const ping = await roundTrip(client.port, "GET /_ping HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n");
      expect(ping).toContain("OK");
      expect((await record(sandboxId)).cloud!.dockerHost!.ref).toStartWith("dh-");
      await routesAre(() => forwarder.routes().length > 0);
      expect(forwarder.routes()).toMatchObject([{ listen: { host: "127.0.0.1", port: 0 }, target: { id, port: redis.port }, names: { service: "redis" } }]);
      const hostPort = listenPort(forwarder, forwarder.routes()[0]!)!;
      expect(hostPort).toBeGreaterThan(0);

      // localhost:<host port> goes through the tunnel to the container port of the container.
      const dials = cloud.dials.length;
      // A client of a database speaks first and waits for the answer (no half-close).
      expect(await ask(hostPort, "PING redis")).toBe("+PING redis");
      expect(await ask(hostPort, "PING again")).toBe("+PING again");
      // The poll of the ports dials the broker port at its own times; the two connections dial the container port.
      expect(cloud.dials.slice(dials).filter((port) => port !== BROKER_PORT)).toEqual([redis.port, redis.port]);

      // The container goes away: the next answer closes its port.
      publish([]);
      await routesAre(() => forwarder.routes().length === 0);
      expect(forwarder.routes()).toEqual([]);
    } finally {
      // The poll that the fake broker holds gets its answer; the poll sees the abort and ends. Only then the exec
      // stream goes back: a poll that starts before the abort must still reach this fake broker.
      controller.abort();
      changed.resolve();
      await running;
      exec = previous;
      forwarder.close();
      client?.close();
      portsExec.stop();
      fakeBroker.stop(true);
      fakeEngine.stop(true);
      redis.stop(true);
    }
  });

  test("the tunnel refuses a container ID that is not valid; a passive connection does not make a Docker host", async () => {
    const { id, token } = await make("dk-passive");
    const upgrade = { upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" };
    expect((await fetch(`${base}/docker/v1/6379?container=../x`, { headers: { authorization: `Bearer ${token}`, ...upgrade } })).status).toBe(400);
    const raw = new WebSocket(`${base.replace("http", "ws")}/docker/v1/2375?passive=1`, { headers: { authorization: `Bearer ${token}` } } as never);
    const messages: string[] = [];
    await new Promise<void>((resolve) => {
      raw.onmessage = (event) => messages.push(String(event.data));
      raw.onclose = () => resolve();
    });
    expect(messages.at(-1)).toContain("no Docker host");
    expect((await record(id)).cloud!.dockerHost).toBeUndefined();
  });

  test("the settings have the defaults of the design", () => {
    expect(dockerHostSettings({})).toEqual({ enabled: true, cpus: 2, memoryMb: 4096, diskGb: 40, idleMs: 30 * 60_000, tunnel: "exec" });
    const mirror = `sandreg.azurecr.io/moby/buildkit@${BUILDKIT_DIGEST}`;
    expect(dockerHostSettings({ SAND_DOCKER_BUILDKIT_IMAGE: mirror }).buildkitImage).toBe(mirror);
    expect(() => dockerHostSettings({ SAND_DOCKER_BUILDKIT_IMAGE: "sandreg.azurecr.io/moby/buildkit:v0.35.2-rootless" })).toThrow("SAND_DOCKER_BUILDKIT_IMAGE");
    expect(dockerHostSettings({ SAND_DOCKER_HOSTS: "0", SAND_DOCKER_HOST_IMAGE: "sand-docker" })).toMatchObject({ enabled: false, image: "sand-docker" });
    expect(() => dockerHostSettings({ SAND_DOCKER_HOST_CPUS: "x" })).toThrow("SAND_DOCKER_HOST_CPUS");
  });

  test("the image of a Docker host: the image of the sandbox, else SAND_DOCKER_HOST_IMAGE, else the default", () => {
    const own = { cloud: { ref: "r", generation: 0, image: "sand-base-next", harness: null, spec: { image: "sand-base-next" } } };
    const plain = { cloud: { ref: "r", generation: 0, image: "sand-base", harness: null, spec: {} } };
    const old = { cloud: { ref: "r", generation: 0, image: "sand-base", harness: null } };
    expect(dockerHostImage(own, {}, "sand-base")).toBe("sand-base-next");
    expect(dockerHostImage(own, { image: "sand-docker" }, "sand-base")).toBe("sand-base-next");
    expect(dockerHostImage(plain, { image: "sand-docker" }, "sand-base")).toBe("sand-docker");
    expect(dockerHostImage(plain, {}, "sand-base")).toBe("sand-base");
    // A record from before 0.9.14 has no spec: the defaults. The image of the compute alone is not a choice of the person.
    expect(dockerHostImage(old, {}, "sand-base")).toBe("sand-base");
    expect(dockerHostImage({ cloud: null }, {}, "sand-base")).toBe("sand-base");
  });
});
