import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, type FSWatcher, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHostSettings, GRANT_ID, RELAY_ALLOW_SET, RELAY_DIAL_PORT as CONTROL_RELAY_DIAL_PORT, RELAY_LISTEN_START, type DockerHostSettings } from "../src/control/docker-host.ts";
import { AzureApiError } from "../src/backends/azure-api.ts";
import { toAzureRule } from "../src/backends/azure.ts";
import { EGRESS_TICKET_REPLACED } from "../src/contract/types.ts";
import { EGRESS_GRACE_MS } from "../src/control/egress-ticket.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { listen } from "../src/control/listen.ts";
import { checkRelayToken, relayGrantToken } from "../src/control/relay-token.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import type { RelayGroup, RelayGroupState } from "../src/control/relay-life.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { firstFrame, frame, parseServeArgs, RELAY_DIAL_PORT, serveDial, serveStart, settingsFrom } from "../src/docker-host/dial.ts";
import { EXEC_AGAIN_MS, parseConnectAnswer, postJson, relayConnection, RelayTunnel, TargetError } from "../src/docker-host/relay.ts";
import type { TunnelConnection } from "../src/docker-host/tunnel.ts";
import { DockerCloud, echoServer, fakeExecStream, type FakeExecServer } from "./fake-docker-hosts.ts";

/**
 * The relay mode of the Docker tunnel, slice 1 (docs/docker-design.md, "The tunnel through a relay in the VNet
 * (design)"): the settings, the routes `POST /docker/v1/connect` and `/docker/v1/use`, the server behind the relay
 * (`sand-docker-dial serve`), the client (relay.ts), and the real path through a local iroh-relay and sand-iroh.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ID_A = "ab".repeat(32);
/** The relay settings of the tests (the token is a test value). */
const RELAY_ENV = {
  SAND_DOCKER_TUNNEL: "relay",
  SAND_DOCKER_RELAY_URL: "http://10.40.0.4",
  SAND_DOCKER_RELAY_ADDRESSES: "10.40.0.4,10.40.0.5,10.40.0.6",
  SAND_DOCKER_RELAY_TOKEN: "relay-token-for-tests",
};

/** Write all the text on a tunnel connection, end it, and read the whole answer. */
function exchange(connection: TunnelConnection, text: string): Promise<{ data: string; error?: string }> {
  let data = "";
  return new Promise((resolve) => {
    connection.ondata = (chunk) => void (data += decoder.decode(chunk));
    connection.onend = () => undefined;
    connection.onclose = (error) => resolve({ data, error });
    connection.write(encoder.encode(text));
    connection.end();
  });
}

/** Send bytes on a TCP connection, end it (a half-close), and read all the answer. */
async function roundTrip(port: number, text: string, timeoutMs = 20_000): Promise<string> {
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
  const timer = setTimeout(() => socket.end(), timeoutMs);
  await closed;
  clearTimeout(timer);
  return answer;
}

describe("the settings and the protocol of the relay mode", () => {
  test("SAND_DOCKER_TUNNEL chooses the mode; relay needs the URL, the addresses and the token of the relay", () => {
    expect(dockerHostSettings({}).tunnel).toBe("exec");
    expect(dockerHostSettings(RELAY_ENV)).toMatchObject({
      tunnel: "relay",
      relayUrl: "http://10.40.0.4",
      relayAddresses: ["10.40.0.4", "10.40.0.5", "10.40.0.6"],
      relayToken: "relay-token-for-tests",
    });
    // The URL alone does not choose the relay: the default stays exec (the rollback of the design).
    expect(dockerHostSettings({ SAND_DOCKER_RELAY_URL: "http://10.40.0.4" }).tunnel).toBe("exec");
    expect(() => dockerHostSettings({ SAND_DOCKER_TUNNEL: "relay" })).toThrow("SAND_DOCKER_RELAY_URL");
    expect(() => dockerHostSettings({ SAND_DOCKER_TUNNEL: "iroh" })).toThrow("SAND_DOCKER_TUNNEL");
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_URL: "ftp://x" })).toThrow("SAND_DOCKER_RELAY_URL");
    // The rules are for plain HTTP on port 80, for each address of the relay.
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_URL: "https://10.40.0.4" })).toThrow("http URL");
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_ADDRESSES: "" })).toThrow("SAND_DOCKER_RELAY_ADDRESSES");
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_ADDRESSES: "10.40.0.5" })).toThrow("must be one of");
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_ADDRESSES: "10.40.0.4,a/b" })).toThrow("SAND_DOCKER_RELAY_ADDRESSES");
    expect(() => dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_TOKEN: "" })).toThrow("SAND_DOCKER_RELAY_TOKEN");
    // The error of a bad token never shows its value.
    let message = "";
    try {
      dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_RELAY_TOKEN: "short secret" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("SAND_DOCKER_RELAY_TOKEN");
    expect(message).not.toContain("short secret");
    // In the exec mode the relay settings are not needed.
    expect(dockerHostSettings({ SAND_DOCKER_RELAY_ADDRESSES: "10.40.0.4" }).tunnel).toBe("exec");
  });

  test("the answer of connect is checked; anything else is exec", () => {
    expect(parseConnectAnswer({ mode: "exec" })).toEqual({ mode: "exec" });
    // The reason of an exec answer is kept for the log of the client: one line, at most 300 characters.
    expect(parseConnectAnswer({ mode: "exec", reason: "the relay did not start:\n  no relay" })).toEqual({ mode: "exec", reason: "the relay did not start: no relay" });
    expect(parseConnectAnswer({ mode: "exec", reason: "x".repeat(400) })).toEqual({ mode: "exec", reason: "x".repeat(300) });
    expect(parseConnectAnswer({ mode: "exec", reason: 7 })).toEqual({ mode: "exec" });
    expect(parseConnectAnswer({ mode: "relay", url: "http://10.40.0.4", endpoint: ID_A, grant: "docker:s" })).toEqual({ mode: "relay", url: "http://10.40.0.4", endpoint: ID_A, grant: "docker:s" });
    expect(parseConnectAnswer({ mode: "relay", url: "http://10.40.0.4", endpoint: "nope", grant: "g" })).toEqual({ mode: "exec" });
    expect(parseConnectAnswer({ mode: "relay", url: "file:///x", endpoint: ID_A, grant: "g" })).toEqual({ mode: "exec" });
    expect(parseConnectAnswer({ mode: "relay", url: "http://r", endpoint: ID_A })).toEqual({ mode: "exec" });
    expect(parseConnectAnswer(null)).toEqual({ mode: "exec" });
  });

  test("the server behind the relay takes its sandbox from its own arguments, not from the stream", () => {
    const serve = parseServeArgs(["--sandbox", "sbx_1", "--egress", "deny"]);
    expect(serve).toMatchObject({ host: "127.0.0.1", port: RELAY_DIAL_PORT, sandbox: "sbx_1", egress: "deny" });
    expect(CONTROL_RELAY_DIAL_PORT).toBe(RELAY_DIAL_PORT);
    expect(parseServeArgs(["--sandbox", "s", "--egress", "open", "--listen", "127.0.0.1:0"]).port).toBe(0);
    expect(() => parseServeArgs(["--sandbox", "s", "--egress", "open", "--listen", "0.0.0.0:2390"])).toThrow("127.0.0.1");
    expect(() => parseServeArgs(["--sandbox", "s", "--egress", "maybe"])).toThrow();
    expect(() => parseServeArgs(["--sandbox", "s", "--egress", "open", "--root", "1"])).toThrow("--root");
    // A stream cannot name another sandbox or egress.
    const start = serveStart(encoder.encode(JSON.stringify({ port: 6379, sandbox: "other", egress: "open", container: "abcdef012345" })), serve);
    expect(start).toMatchObject({ port: 6379, sandbox: "sbx_1", egress: "deny", container: "abcdef012345", passive: false });
    expect(serveStart(encoder.encode(JSON.stringify({ port: 2375, passive: true })), serve).passive).toBe(true);
    // The mirror of the BuildKit image comes from the arguments too (a stream cannot name another image).
    const mirror = "sandreg.azurecr.io/moby/buildkit@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585";
    const mirrored = parseServeArgs(["--sandbox", "sbx_1", "--egress", "deny", "--buildkit-image", mirror]);
    expect(mirrored.buildkitImage).toBe(mirror);
    expect(serveStart(encoder.encode(JSON.stringify({ port: 2375, buildkitImage: "evil/image@sha256:" + "0".repeat(64) })), mirrored).buildkitImage).toBe(mirror);
    expect(serveStart(encoder.encode(JSON.stringify({ port: 2375 })), serve).buildkitImage).toBeUndefined();
    expect(() => parseServeArgs(["--sandbox", "s", "--egress", "open", "--buildkit-image", "moby/buildkit:latest"])).toThrow("BuildKit image");
    // The relay start gives the image to the server as one more option, only when it is set.
    const argsLine = RELAY_LISTEN_START.split("\n").find((line) => line.startsWith("args="))!;
    const expand = (image: string) =>
      Bun.spawnSync(["bash", "-c", `sandbox=sbx_1; egress=deny; buildkit="$1"; ${argsLine}; printf '%s' "$args"`, "x", image]).stdout.toString();
    expect(expand("")).toBe(`--sandbox sbx_1 --egress deny --listen 127.0.0.1:${RELAY_DIAL_PORT}`);
    expect(expand(mirror)).toBe(`--sandbox sbx_1 --egress deny --listen 127.0.0.1:${RELAY_DIAL_PORT} --buildkit-image ${mirror}`);
    expect(() => serveStart(encoder.encode(JSON.stringify({ port: 70000 })), serve)).toThrow();
  });

  test("the first frame is split from the bytes after it", () => {
    const bytes = new Uint8Array([...frame("s", encoder.encode("{}")), 1, 2, 3]);
    expect(firstFrame(bytes.subarray(0, 4))).toBeNull();
    expect(firstFrame(bytes.subarray(0, 6))).toBeNull();
    const first = firstFrame(bytes)!;
    expect(first.kind).toBe("s");
    expect(decoder.decode(first.data)).toBe("{}");
    expect([...first.rest]).toEqual([1, 2, 3]);
  });

  test("the start script of the listener", () => {
    expect(RELAY_LISTEN_START).toContain("echo no-relay");
    expect(RELAY_LISTEN_START).toContain(`--to 127.0.0.1:${RELAY_DIAL_PORT}`);
    expect(RELAY_LISTEN_START).toContain('--allow-file "$d/allow"');
    expect(RELAY_LISTEN_START).toContain('echo "endpoint $("$i" id --key "$d/key")"');
    expect(RELAY_LISTEN_START).toContain('sleep "${SAND_DOCKER_RELAY_PING_POLL_SECONDS:-0.5}"');
    // Never the key or the relay token on a command line or in the output.
    expect(RELAY_LISTEN_START).not.toContain("cat \"$d/key\"");
    expect(RELAY_LISTEN_START).not.toContain("Authorization");
  });
});

test.skipIf(process.platform !== "linux" || !Bun.which("pgrep"))("the start script of the listener waits for the relay, starts the server and the listener once, and again for a new relay URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-relay-start-"));
  const id = "ef".repeat(32);
  const iroh = join(dir, "sand-iroh");
  const dial = join(dir, "sand-docker-dial");
  // Each fake program first takes the command line that the script looks for with pgrep (exec -a), and only then writes
  // its marker: a marker means that a second run of the script finds the program. The listener writes "ready" last.
  writeFileSync(
    iroh,
    `#!/bin/bash
case "$1" in
  id) echo ${id} ;;
  listen) exec -a "$0 listen" bash -c 'echo "$1" >>${dir}/listen-runs; echo $$ >>${dir}/pids; echo "ready ${id}"; exec -a "$0" sleep 30' "$0 listen" "$*" ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(dial, `#!/bin/bash
exec -a "$0 serve" bash -c 'echo "$1" >>${dir}/dial-runs; echo $$ >>${dir}/pids; exec -a "$0" sleep 30' "$0 serve" "$*"
`, { mode: 0o755 });
  // The probe of the relay: curl (first in PATH) answers the codes of the file "codes" in order, then 200, and writes
  // each request in "order", where the listener writes its start: the listener starts only after a 200.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
code=$(head -n 1 ${dir}/codes 2>/dev/null); sed -i 1d ${dir}/codes 2>/dev/null
echo "ping \${@: -1} \${code:-200}" >>${dir}/order
printf '%s' "\${code:-200}"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "codes"), "000\n403\n");
  // The script writes a line for each program that it starts, before it returns: what a run started is known when the
  // run ends, with no wait.
  const script = RELAY_LISTEN_START.replace("/usr/local/bin/bun /usr/local/lib/sand/docker-dial.ts serve", `${dial} serve`)
    .replaceAll("/usr/local/bin/sand-docker-dial", dial)
    .replace("i=/usr/local/bin/sand-iroh", `i=${iroh}`)
    .replace('  setsid nohup "$i" listen', `  echo listen >>"${dir}/order"\n  setsid nohup "$i" listen`)
    .replaceAll("  setsid nohup ", `  echo start >>"${dir}/starts"; setsid nohup `);
  const run = async (url: string) => {
    const child = Bun.spawn(["bash", "-c", script, "sand-relay-listen", url, "sbx_1", "deny"], {
      env: {
        ...process.env,
        HOME: dir,
        SAND_RELAY_ALLOW: ID_A,
        SAND_DOCKER_RELAY_PING_POLL_SECONDS: "0",
        PATH: `${bin}:${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    return stdout.trim();
  };
  const lines = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split(/\n/).filter(Boolean) : []);
  const watchers = new Set<FSWatcher>();
  /** Wait for a file-backed process marker without polling. */
  const until = async (condition: () => boolean) => {
    if (condition()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const watcher = watch(dir, () => {
      if (!condition()) return;
      watcher.close();
      watchers.delete(watcher);
      resolve();
    });
    watchers.add(watcher);
    if (condition()) {
      watcher.close();
      watchers.delete(watcher);
      resolve();
    }
    await promise;
  };
  try {
    expect(await run("http://10.40.0.4")).toBe(`endpoint ${id}`);
    expect(lines("starts").length).toBe(2);
    expect(lines("listen-runs")).toEqual([`listen --relay http://10.40.0.4 --allow-file ${dir}/.sand/iroh/allow --to 127.0.0.1:${RELAY_DIAL_PORT} --key ${dir}/.sand/iroh/key`]);
    // The path to the relay hung (000), then the rules were not there yet (403): the listener waits for a 200.
    expect(lines("order")).toEqual(["ping http://10.40.0.4/ping 000", "ping http://10.40.0.4/ping 403", "ping http://10.40.0.4/ping 200", "listen"]);
    await until(() => lines("dial-runs").length > 0);
    expect(lines("dial-runs")).toEqual([`serve --sandbox sbx_1 --egress deny --listen 127.0.0.1:${RELAY_DIAL_PORT}`]);
    expect(readFileSync(join(dir, ".sand/iroh/allow"), "utf8")).toBe(`${ID_A}
`);
    // A second run finds both and starts nothing.
    expect(await run("http://10.40.0.4")).toBe(`endpoint ${id}`);
    expect(lines("starts").length).toBe(2);
    expect(lines("order").length).toBe(4);
    // A new relay URL starts the listener again, and not the dial server.
    expect(await run("http://10.40.0.5/")).toBe(`endpoint ${id}`);
    await until(() => lines("listen-runs").length >= 2);
    expect(lines("starts").length).toBe(3);
    expect(lines("order").slice(4)).toEqual(["ping http://10.40.0.5/ping 200", "listen"]);
    expect(lines("listen-runs").length).toBe(2);
    expect(lines("listen-runs")[1]).toContain("--relay http://10.40.0.5");
    expect(lines("dial-runs").length).toBe(1);
  } finally {
    for (const pid of lines("pids")) {
      try {
        process.kill(Number(pid));
      } catch {}
    }
    for (const watcher of watchers) watcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("the revoke script writes the allow file (empty: nobody) and forgets the listener", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-relay-allow-"));
  const run = (allow: string) =>
    Bun.spawnSync(["bash", "-c", RELAY_ALLOW_SET, "sand-relay-allow", "revoke"], { env: { ...process.env, HOME: dir, SAND_RELAY_ALLOW: allow }, stdout: "pipe", stderr: "pipe" });
  try {
    // No folder: no listener ever ran there.
    expect(run("").stdout.toString().trim()).toBe("none");
    mkdirSync(join(dir, ".sand/iroh"), { recursive: true });
    writeFileSync(join(dir, ".sand/iroh/allow"), `${ID_A}\n`);
    writeFileSync(join(dir, ".sand/iroh/listen.url"), "http://10.40.0.4");
    expect(run(`${ID_A}\n${"be".repeat(32)}`).exitCode).toBe(0);
    expect(readFileSync(join(dir, ".sand/iroh/allow"), "utf8")).toBe(`${ID_A}\n${"be".repeat(32)}\n`);
    expect(existsSync(join(dir, ".sand/iroh/listen.url"))).toBe(false);
    expect(run("").exitCode).toBe(0);
    expect(readFileSync(join(dir, ".sand/iroh/allow"), "utf8")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sand-docker-dial serve (the server behind the relay)", () => {
  let echo: Awaited<ReturnType<typeof echoServer>>;
  let server: ReturnType<typeof serveDial>;
  beforeAll(async () => {
    echo = await echoServer();
    const settings = settingsFrom({ SAND_DIAL_BROKER_PORT: String(echo.port), SAND_DIAL_ENGINE: join(tmpdir(), "sand-no-engine.sock") });
    server = serveDial(settings, parseServeArgs(["--sandbox", "sbx_1", "--egress", "open", "--listen", "127.0.0.1:0"]));
  });
  afterAll(() => {
    server.stop(true);
    echo.server.close();
  });

  test("a connection to the broker carries bytes both ways, with a half-close", async () => {
    const connection = await relayConnection(server.port, { port: 2375 });
    const answer = await exchange(connection, "GET /_ping HTTP/1.1\r\n\r\n");
    expect(answer.data).toBe("GET /_ping HTTP/1.1\r\n\r\n");
  });

  test("the poll of the ports (passive) reaches a broker that runs", async () => {
    const connection = await relayConnection(server.port, { port: 2375, passive: true });
    expect((await exchange(connection, "ports")).data).toBe("ports");
  });

  test("a port that is not published is an answer of the target, not a failure of the relay", async () => {
    const error = await relayConnection(server.port, { port: 6379 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TargetError);
    expect(String((error as Error).message)).toMatch(/engine|publishes/);
  });

  test("a stream that does not start with the start frame is refused", async () => {
    const answer = await roundTrip(server.port, "GET / HTTP/1.1\r\n\r\n");
    const first = firstFrame(encoder.encode(answer));
    expect(first?.kind).toBe("e");
  });
});

describe("the client of the relay mode (relay.ts)", () => {
  test("with no sand-iroh (an image before recipe 19) every connection uses the exec tunnel, with no question", async () => {
    const calls: number[] = [];
    let asked = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      asked += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      const fake = { write() {}, end() {}, close() {}, ondata() {}, onend() {}, onclose() {}, buffered: 0 } as TunnelConnection;
      const relay = new RelayTunnel({
        address: () => ({ base: "http://127.0.0.1:1", token: "t" }),
        execDial: async (port) => {
          calls.push(port);
          return fake;
        },
        iroh: join(tmpdir(), "no-such-sand-iroh"),
        log: () => undefined,
      });
      await relay.dial(2375);
      await relay.dial(5432, { container: "abcdef012345" });
      await relay.dial(2375, { passive: true });
      expect(calls).toEqual([2375, 5432, 2375]);
      expect(asked).toBe(0);
      expect(relay.mode).toBe("exec");
      relay.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("an answer exec is logged with its reason, and the next question waits 5 minutes", async () => {
    const asked: RequestInit[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      asked.push(init);
      return Response.json({ mode: "exec", reason: "the relay did not start: no connection to the relay in 15 s" });
    }) as unknown as typeof fetch;
    let now = 1_000;
    const lines: string[] = [];
    try {
      const fake = { write() {}, end() {}, close() {}, ondata() {}, onend() {}, onclose() {}, buffered: 0 } as TunnelConnection;
      const relay = new RelayTunnel({
        address: () => ({ base: "http://127.0.0.1:1", token: "t" }),
        execDial: async () => fake,
        log: (line) => lines.push(line),
        now: () => now,
      });
      // The endpoint ID of this sandbox, as `sand-iroh id` gives it (no sand-iroh program in this test).
      (relay as unknown as { ownId: string }).ownId = ID_A;
      await relay.dial(2375);
      expect(asked.length).toBe(1);
      expect(lines).toEqual(["the control plane answers exec (the relay did not start: no connection to the relay in 15 s); the exec tunnel is used, the next question in 5 min"]);
      // Each question is on a new connection (see the next test).
      expect(asked[0]!.keepalive).toBe(false);
      now += EXEC_AGAIN_MS - 1;
      await relay.dial(2375);
      expect(asked.length).toBe(1);
      now += 1;
      await relay.dial(2375);
      expect(asked.length).toBe(2);
      relay.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a request to the control plane never reuses a kept connection (one that a stop and start of the sandbox broke)", async () => {
    // An HTTP server that answers the first request of each connection and keeps the connection open, as the path to
    // the control plane does; a second request on the same connection gets a close with no answer, as a connection
    // from before a stop and start of the sandbox does. A client that reuses connections fails the second request.
    let connections = 0;
    const server = Bun.listen<{ requests: number }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          connections += 1;
          socket.data = { requests: 0 };
        },
        data(socket, chunk) {
          const text = Buffer.from(chunk).toString("latin1");
          if (!text.startsWith("POST ")) return;
          socket.data.requests += 1;
          if (socket.data.requests > 1) return void socket.end();
          socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: keep-alive\r\n\r\n{"mode":"exec"}');
        },
      },
    });
    try {
      const address = { base: `http://127.0.0.1:${server.port}`, token: "t" };
      expect(await postJson(address, "/docker/v1/connect", { endpoint: ID_A })).toEqual({ mode: "exec" });
      expect(await postJson(address, "/docker/v1/use", { grant: "g" })).toEqual({ mode: "exec" });
      expect(connections).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

// == The control plane: the routes

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

/** A control plane with the fake cloud of the Docker hosts, listening on 127.0.0.1. */
async function controlPlane(settings: DockerHostSettings, extra: Partial<ConstructorParameters<typeof ControlPlane>[0]> = {}) {
  const echo = await echoServer();
  const exec: FakeExecServer = fakeExecStream({ SAND_DIAL_BROKER_PORT: String(echo.port), SAND_DIAL_ENGINE: join(tmpdir(), "sand-no-engine.sock") });
  const cloud = new DockerCloud(() => exec, { requestRules: true });
  const store = new SqliteStore();
  const service = new ControlPlane({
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
    dockerHosts: settings,
    ...extra,
  } as ConstructorParameters<typeof ControlPlane>[0]);
  const server = listen(service, undefined, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${server.port}`;
  const api = async (token: string, method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
  };
  /** A cloud sandbox and the token that the egress proxy adds on /docker/*. */
  const make = async (name: string, egress?: { mode: string; allowHosts: string[] }) => {
    const made = await api("alice", "POST", "/v1/sandboxes", { name, harness: "omp", prepare: true, ...(egress ? { spec: { egress } } : {}) });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
    return { id, token: await tokenOf(id) };
  };
  /** The sandbox token in the rules now (a change of the relay rules gives a new one). */
  const tokenOf = async (id: string) => {
    const ref = (await store.getSandbox("id-alice", id))!.cloud!.ref;
    const rule = (cloud.rules.get(ref) ?? []).find((item) => item.path === "/docker/*");
    return rule!.headers.authorization!.replace(/^Bearer /, "");
  };
  const close = () => {
    void server.stop(true);
    service.dockerHosts?.close();
    exec.stop();
    echo.server.close();
  };
  return { cloud, store, service, base, api, make, tokenOf, close };
}

describe("POST /docker/v1/connect and /docker/v1/use, exec mode (the default)", () => {
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  beforeAll(async () => {
    plane = await controlPlane(dockerHostSettings({}));
  });
  afterAll(() => plane.close());

  test("the answer is exec, and no Docker host starts", async () => {
    const { token } = await plane.make("rl-exec");
    const answer = await plane.api(token, "POST", "/docker/v1/connect", { endpoint: ID_A });
    expect(answer).toEqual({ status: 200, body: { mode: "exec", reason: "the relay mode is off (SAND_DOCKER_TUNNEL is not relay)" } });
    expect(plane.cloud.created.length).toBe(0);
    expect(plane.cloud.relayStarts.length).toBe(0);
  });

  test("only a sandbox token; a valid endpoint ID; POST only", async () => {
    const { token } = await plane.make("rl-auth");
    expect((await plane.api("alice", "POST", "/docker/v1/connect", { endpoint: ID_A })).status).toBe(403);
    expect((await plane.api(token, "POST", "/docker/v1/connect", { endpoint: "x" })).status).toBe(400);
    expect((await plane.api(token, "POST", "/docker/v1/connect", {})).status).toBe(400);
    expect((await plane.api(token, "GET", "/docker/v1/connect")).status).toBe(405);
    // The other paths under /docker/ stay the WebSocket tunnel.
    expect((await plane.api(token, "GET", "/docker/v1/2375")).status).toBe(426);
    const unauthenticated = await fetch(`${plane.base}/docker/v1/connect`, { method: "POST", body: JSON.stringify({ endpoint: ID_A }) });
    expect(unauthenticated.status).toBe(401);
  });
});

describe("POST /docker/v1/connect and /docker/v1/use, relay mode", () => {
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  beforeAll(async () => {
    plane = await controlPlane(dockerHostSettings(RELAY_ENV));
  });
  afterAll(() => plane.close());

  test("connect makes the Docker host, starts its listener for the endpoint of the caller, and answers relay", async () => {
    const { id, token } = await plane.make("rl-relay");
    const answer = await plane.api(token, "POST", "/docker/v1/connect", { endpoint: ID_A.toUpperCase() });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ mode: "relay", url: "http://10.40.0.4", endpoint: "cd".repeat(32) });
    expect(answer.body.grant).toMatch(GRANT_ID);
    expect(plane.cloud.created.map((request) => request.sandboxId)).toContain(id);
    const start = plane.cloud.relayStarts.at(-1)!;
    expect(start).toMatchObject({ url: "http://10.40.0.4", sandbox: id, egress: "open", allow: ID_A });
    expect(start.ref).toBe((await plane.store.getSandbox("id-alice", id))!.cloud!.dockerHost!.ref);
  });

  test("the egress of the sandbox goes to the server behind the relay", async () => {
    const { token } = await plane.make("rl-deny", { mode: "deny", allowHosts: [] });
    expect((await plane.api(token, "POST", "/docker/v1/connect", { endpoint: ID_A })).body.mode).toBe("relay");
    expect(plane.cloud.relayStarts.at(-1)!.egress).toBe("deny");
  });

  test("an image with no sand-iroh, or a listener that fails, gives exec", async () => {
    const { id } = await plane.make("rl-old");
    plane.cloud.relayAnswer = null;
    expect((await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint: ID_A })).body).toEqual({ mode: "exec", reason: "the image of the Docker host has no sand-iroh (before image recipe 19)" });
    plane.cloud.relayAnswer = () => ({ exitCode: 1, stdout: new Uint8Array(), stderr: encoder.encode("sand-iroh listen: the relay does not answer") });
    expect((await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint: ID_A })).body).toEqual({
      mode: "exec",
      reason: "the relay did not start: the relay listener of the Docker host did not start: sand-iroh listen: the relay does not answer",
    });
    plane.cloud.relayAnswer = () => ({ exitCode: 0, stdout: encoder.encode("something else\n"), stderr: new Uint8Array() });
    expect((await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint: ID_A })).body).toEqual({ mode: "exec", reason: "the relay did not start: the relay listener of the Docker host gave no endpoint ID" });
    // Each failure ended its grant: no grant holds, and no relay rule stays.
    expect(await plane.store.openConnectionGrants("id-alice", id)).toEqual([]);
    const ref = (await plane.store.getSandbox("id-alice", id))!.cloud!.ref;
    expect(plane.cloud.rules.get(ref)!.some((rule) => rule.path === "/relay*")).toBe(false);
    plane.cloud.relayAnswer = () => ({ exitCode: 0, stdout: encoder.encode(`endpoint ${"cd".repeat(32)}\n`), stderr: new Uint8Array() });
  });

  test("use keeps the Docker host in use; a stopped Docker host answers running false; the grant must match", async () => {
    const { id, token: first } = await plane.make("rl-use");
    const grant = (await plane.api(first, "POST", "/docker/v1/connect", { endpoint: ID_A })).body.grant;
    expect(grant).toMatch(GRANT_ID);
    // The first grant changed the rules (the relay rules): the egress proxy now adds a new ticket. The policy can still
    // send the ticket before for the grace of the change (src/control/egress-ticket.ts, "The swap"): it is the same caller.
    const token = await plane.tokenOf(id);
    expect(token).not.toBe(first);
    expect(await plane.api(first, "POST", "/docker/v1/use", { grant })).toEqual({ status: 200, body: { running: true } });
    expect(await plane.api(token, "POST", "/docker/v1/use", { grant })).toEqual({ status: 200, body: { running: true } });
    expect((await plane.api(token, "POST", "/docker/v1/use", { grant: "docker:other" })).status).toBe(404);
    expect((await plane.api(token, "POST", "/docker/v1/use", { grant: `docker:${id}` })).status).toBe(404);
    expect((await plane.api(token, "POST", "/docker/v1/use", {})).status).toBe(404);
    // Another sandbox cannot use this grant.
    const other = await plane.make("rl-use-2");
    expect((await plane.api(other.token, "POST", "/docker/v1/use", { grant })).status).toBe(404);
    const ref = (await plane.store.getSandbox("id-alice", id))!.cloud!.dockerHost!.ref;
    plane.cloud.hosts.get(ref)!.state = "stopped";
    expect((await plane.api(token, "POST", "/docker/v1/use", { grant })).body).toEqual({ running: false });
    plane.cloud.hosts.get(ref)!.state = "running";
  });

  test("a sandbox with no Docker host yet: use answers running false", async () => {
    const { token } = await plane.make("rl-none");
    expect((await plane.api(token, "POST", "/docker/v1/use", { grant: "grt_000000000000000000000000" })).status).toBe(404);
  });
});

// == Slice 2: the grant record, the allow file, the relay rules and the end of a grant

const ID_B = "be".repeat(32);
/** A relay rule holds a grant token (src/control/relay-token.ts), never the master secret SAND_DOCKER_RELAY_TOKEN. */
const RELAY_GRANT_BEARER = /^Bearer sr1\.grt_[0-9a-f]{24}\.[0-9]+\.[A-Za-z0-9_-]+$/;

describe("the relay grants (slice 2)", () => {
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  beforeAll(async () => {
    plane = await controlPlane(dockerHostSettings(RELAY_ENV));
  });
  afterAll(() => plane.close());

  const entryOf = async (id: string) => (await plane.store.getSandbox("id-alice", id))!;
  const rulesOf = (ref: string) => plane.cloud.rules.get(ref) ?? [];
  const relayRulesIn = (ref: string) => rulesOf(ref).filter((rule) => RELAY_GRANT_BEARER.test(rule.headers.authorization ?? ""));
  /** The grant rows of the audit, the oldest first. */
  const grantAudit = async (grant: string) =>
    (await plane.store.listAudit(500)).reverse().filter((row) => row.action.startsWith("grant.") && row.detail.grant === grant).map((row) => ({ action: row.action, actor: row.actor, reason: row.detail.reason }));
  const connect = async (id: string, endpoint = ID_A) => plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint });

  test("connect makes a grant record with both endpoint IDs and an audit row; a second connect keeps it", async () => {
    const { id } = await plane.make("gr-make");
    const answer = await connect(id);
    expect(answer.body.mode).toBe("relay");
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const grant = (await plane.store.getConnectionGrant(answer.body.grant))!;
    expect(grant).toMatchObject({
      userId: "id-alice",
      kind: "docker",
      source: { sandboxId: id, dockerHost: host },
      audience: { kind: "sandbox", id },
      sourceEndpoint: "cd".repeat(32),
      audienceEndpoint: ID_A,
      expiresAt: null,
      revokedAt: null,
      endReason: null,
    });
    expect(await grantAudit(grant.id)).toEqual([{ action: "grant.create", actor: `sandbox:${id}`, reason: undefined }]);
    // The same endpoint and the same Docker host: the same grant, no new audit row, no new token.
    const token = await plane.tokenOf(id);
    expect((await connect(id)).body.grant).toBe(grant.id);
    expect(await plane.tokenOf(id)).toBe(token);
    expect((await plane.store.openConnectionGrants("id-alice", id)).map((item) => item.id)).toEqual([grant.id]);
    expect((await grantAudit(grant.id)).length).toBe(1);
  });

  test("the allow file of the listener has the endpoint of each live grant of the Docker host", async () => {
    const { id } = await plane.make("gr-allow");
    await connect(id);
    expect(plane.cloud.relayStarts.at(-1)!.allow).toBe(ID_A);
  });

  test("the relay rules: 2 for each address on both sides, with the relay token; the agent keeps its token rules", async () => {
    const { id } = await plane.make("gr-rules");
    const agent = (await entryOf(id)).cloud!.ref;
    expect(relayRulesIn(agent)).toEqual([]);
    await connect(id);
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const grant = (await plane.store.openConnectionGrants("id-alice", id))[0]!.id;
    const expected = ["10.40.0.4", "10.40.0.5", "10.40.0.6"].flatMap((address) => [
      { host: address, scheme: "http" as const, path: "/relay*", headers: { authorization: expect.stringMatching(RELAY_GRANT_BEARER) } },
      { host: address, scheme: "http" as const, path: "/ping*", headers: { authorization: expect.stringMatching(RELAY_GRANT_BEARER) } },
    ]);
    expect(relayRulesIn(agent)).toEqual(expected);
    expect(rulesOf(agent).some((rule) => rule.path === "/docker/*")).toBe(true);
    // The Docker host gets its first rules: the relay rules only (it has no sandbox token).
    expect(rulesOf(host)).toEqual(expected);
    // Each rule holds a grant token of this grant that the relay admits, and no rule holds the master secret.
    const master = RELAY_ENV.SAND_DOCKER_RELAY_TOKEN;
    for (const rule of [...relayRulesIn(agent), ...relayRulesIn(host)]) {
      const token = rule.headers.authorization!.replace(/^Bearer /, "");
      expect(token.split(".")[1]).toBe(grant);
      expect(await checkRelayToken(master, token, Date.now(), false)).toBe("grant");
    }
    expect(JSON.stringify([...rulesOf(agent), ...rulesOf(host)])).not.toContain(master);
  });

  for (const mode of ["open", "deny", "allow-list"] as const) {
    test(`the egress mode ${mode}: the rules come with the grant and go with it`, async () => {
      const made = await plane.api("alice", "POST", "/v1/sandboxes", { name: `gr-${mode}`, harness: "omp", prepare: true, spec: { egress: { mode, allowHosts: mode === "allow-list" ? ["example.com"] : [] } } });
      expect(made.status).toBe(201);
      const id = made.body.sandbox.sandboxId as string;
      expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
      const agent = (await entryOf(id)).cloud!.ref;
      expect(relayRulesIn(agent)).toEqual([]);
      expect((await connect(id)).body.mode).toBe("relay");
      const host = (await entryOf(id)).cloud!.dockerHost!.ref;
      expect(relayRulesIn(agent).length).toBe(6);
      expect(relayRulesIn(host).length).toBe(6);
      expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
      expect(relayRulesIn(agent)).toEqual([]);
      expect(rulesOf(host)).toEqual([]);
    });
  }

  test("a stop of the agent sandbox ends the grant: the allow file is emptied, the rules go, use is refused", async () => {
    const { id } = await plane.make("gr-stop");
    const grant = (await connect(id)).body.grant as string;
    const token = await plane.tokenOf(id);
    const agent = (await entryOf(id)).cloud!.ref;
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const writes = plane.cloud.allowWrites.length;
    expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
    expect(plane.cloud.hosts.get(host)!.state).toBe("stopped");
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "sandbox stopped" });
    expect((await plane.store.getConnectionGrant(grant))!.revokedAt).not.toBeNull();
    expect(plane.cloud.allowWrites.slice(writes)).toEqual([{ ref: host, allow: "" }]);
    expect(relayRulesIn(agent)).toEqual([]);
    expect(rulesOf(host)).toEqual([]);
    // The rules changed again: a new token; the old one is revoked.
    expect(await plane.tokenOf(id)).not.toBe(token);
    expect(await grantAudit(grant)).toEqual([
      { action: "grant.create", actor: `sandbox:${id}`, reason: undefined },
      { action: "grant.end", actor: "user:id-alice", reason: "sandbox stopped" },
    ]);
    // The sandbox starts again: the old grant is not usable, a new connect makes a new grant.
    expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/start`)).status).toBe(200);
    expect((await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/use", { grant })).status).toBe(404);
    const next = (await connect(id)).body.grant as string;
    expect(next).not.toBe(grant);
    expect(relayRulesIn(agent).length).toBe(6);
  });

  test("a stopped side (409 SandboxNotRunning) makes the removal of its rules pending, not an error; the next connect sets them", async () => {
    const { id } = await plane.make("gr-not-running");
    const grant = (await connect(id)).body.grant as string;
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const rules = plane.cloud.requestRules!;
    const setRules = rules.setRules;
    const refused: string[] = [];
    rules.setRules = async (placement, next) => {
      refused.push(placement.ref);
      throw new AzureApiError(409, "set egress policy", "SandboxNotRunning: the sandbox is not running");
    };
    const errors: string[] = [];
    const logs: string[] = [];
    const error = console.error;
    const log = console.log;
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
    } finally {
      console.error = error;
      console.log = log;
      rules.setRules = setRules;
    }
    expect(refused).toContain(host);
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "sandbox stopped" });
    expect(errors.filter((line) => line.includes("were not removed"))).toEqual([]);
    expect(logs.some((line) => line.includes(`Docker host ${host} does not run`) && line.includes("pending"))).toBe(true);
    // The next connect sets the rules of the Docker host again (its entry went), and of the agent.
    expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/start`)).status).toBe(200);
    expect((await connect(id)).body.mode).toBe("relay");
    expect(relayRulesIn(host).length).toBe(6);
    expect(relayRulesIn((await entryOf(id)).cloud!.ref).length).toBe(6);
  });

  test("a delete of the agent sandbox ends the grant; the gone sides get no rule change", async () => {
    const { id } = await plane.make("gr-delete");
    const grant = (await connect(id)).body.grant as string;
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const writes = plane.cloud.allowWrites.length;
    expect((await plane.api("alice", "DELETE", `/v1/sandboxes/${id}`)).status).toBe(200);
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "sandbox removed" });
    expect(plane.cloud.hosts.has(host)).toBe(false);
    expect(plane.cloud.allowWrites.length).toBe(writes);
    expect((await grantAudit(grant)).map((row) => row.action)).toEqual(["grant.create", "grant.end"]);
  });

  test("the sweep: a Docker host that Azure stopped ends its grant and loses its rules", async () => {
    const { id } = await plane.make("gr-azure-stop");
    const grant = (await connect(id)).body.grant as string;
    const agent = (await entryOf(id)).cloud!.ref;
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    plane.cloud.hosts.get(host)!.state = "stopped";
    await plane.service.sweepDockerHosts();
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "docker host stopped" });
    expect(await grantAudit(grant)).toContainEqual({ action: "grant.end", actor: "control", reason: "docker host stopped" });
    expect(rulesOf(host)).toEqual([]);
    expect(relayRulesIn(agent)).toEqual([]);
    // A second sweep finds nothing more to end.
    await plane.service.sweepDockerHosts();
    expect((await grantAudit(grant)).length).toBe(2);
  });

  test("the sweep: the Docker host of a sandbox that does not run stops, and its allow file is emptied first", async () => {
    const { id } = await plane.make("gr-sweep");
    const grant = (await connect(id)).body.grant as string;
    const entry = await entryOf(id);
    const host = entry.cloud!.dockerHost!.ref;
    await plane.cloud.stop({ backend: "azure", ref: entry.cloud!.ref, generation: entry.cloud!.generation });
    const writes = plane.cloud.allowWrites.length;
    await plane.service.sweepDockerHosts();
    expect(plane.cloud.hosts.get(host)!.state).toBe("stopped");
    expect(plane.cloud.allowWrites.slice(writes)).toEqual([{ ref: host, allow: "" }]);
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "docker host stopped" });
    expect(rulesOf(host)).toEqual([]);
  });

  test("a new endpoint of the sandbox replaces its grant: the old endpoint leaves the allow file", async () => {
    const { id } = await plane.make("gr-replace");
    const first = (await connect(id, ID_A)).body.grant as string;
    const host = (await entryOf(id)).cloud!.dockerHost!.ref;
    const writes = plane.cloud.allowWrites.length;
    const second = (await connect(id, ID_B)).body.grant as string;
    expect(second).not.toBe(first);
    expect(await plane.store.getConnectionGrant(first)).toMatchObject({ endReason: "replaced" });
    // The revocation: the allow file without the old endpoint, and the listener stops; then the start with the new one.
    expect(plane.cloud.allowWrites.slice(writes)).toEqual([{ ref: host, allow: "" }]);
    expect(plane.cloud.relayStarts.at(-1)!.allow).toBe(ID_B);
    expect((await plane.store.openConnectionGrants("id-alice", id)).map((grant) => grant.id)).toEqual([second]);
    // The rules stay (a live grant), on both sides.
    expect(relayRulesIn(host).length).toBe(6);
    expect(relayRulesIn((await entryOf(id)).cloud!.ref).length).toBe(6);
  });

  test("a grant past its expiry is not usable, and the sweep ends it", async () => {
    const { id } = await plane.make("gr-expiry");
    const grant = (await connect(id)).body.grant as string;
    const stored = (await plane.store.getConnectionGrant(grant))!;
    await plane.store.putConnectionGrant({ ...stored, expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/use", { grant })).status).toBe(404);
    await plane.service.sweepDockerHosts();
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "expired" });
    expect(relayRulesIn((await entryOf(id)).cloud!.ref)).toEqual([]);
  });

  test("the relay token is in no answer and in no audit row", async () => {
    const { id } = await plane.make("gr-secret");
    const answer = await connect(id);
    expect(JSON.stringify(answer.body)).not.toContain(RELAY_ENV.SAND_DOCKER_RELAY_TOKEN);
    expect(JSON.stringify(await plane.store.listAudit(1000))).not.toContain(RELAY_ENV.SAND_DOCKER_RELAY_TOKEN);
    const listed = await plane.api("alice", "GET", `/v1/sandboxes/${id}`);
    expect(JSON.stringify(listed.body)).not.toContain(RELAY_ENV.SAND_DOCKER_RELAY_TOKEN);
  });
});

// == Slice 3: the relay life cycle in the control plane, and the VNet connection of new compute

/** A container group of the relay: stopped; a start gives Running at the next address of the /29 after one read. */
class FakeRelayGroup implements RelayGroup {
  state: RelayGroupState["state"] = "stopped";
  ip: string | undefined;
  starts = 0;
  stops = 0;
  /** False: a start never reaches Running (the start time limit). */
  reaches = true;
  private reads = 0;
  async read(): Promise<RelayGroupState> {
    if (this.state === "starting" && this.reaches && ++this.reads > 1) {
      this.state = "running";
      this.ip = ["10.40.0.5", "10.40.0.6", "10.40.0.4"][(this.starts - 1) % 3];
    }
    return { state: this.state, ...(this.state === "running" ? { ip: this.ip } : {}), detail: this.state };
  }
  async start(): Promise<void> {
    this.starts += 1;
    this.reads = 0;
    if (this.state === "stopped") this.state = "starting";
  }
  async stop(): Promise<void> {
    this.stops += 1;
    this.state = "stopped";
  }
}

const VNET = "sand-relay-vnet";

describe("the relay life cycle and the VNet connection (slice 3)", () => {
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  let relayTime = 0;
  const group = new FakeRelayGroup();
  beforeAll(async () => {
    plane = await controlPlane(dockerHostSettings(RELAY_ENV), {
      relayGroup: group,
      vnetConnection: VNET,
      relayLife: {
        pollMs: 1,
        startTimeoutMs: 200,
        now: () => relayTime,
        sleep: async (ms) => {
          relayTime += ms;
        },
        log: () => undefined,
      },
    });
    plane.cloud.network = VNET;
  });
  afterAll(() => plane.close());

  // The stop of the relay runs in the background after the end of the last grant: wait for that work, not for a time.
  const settle = () => plane.service.relayLife!.settled();
  const connect = async (id: string, endpoint = ID_A) => plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint });
  const stop = async (id: string) => expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);

  test("a new sandbox and its Docker host get the VNet connection", async () => {
    const { id } = await plane.make("s3-vnet");
    expect((await plane.store.getSandbox("id-alice", id))!.cloud!.network).toBe(VNET);
    expect((await connect(id)).body.mode).toBe("relay");
    expect((await plane.store.getSandbox("id-alice", id))!.cloud!.dockerHost!.network).toBe(VNET);
    await stop(id);
    await settle();
  });

  test("the first connect starts the relay, waits for its address, and the listener gets the URL of this run", async () => {
    const starts = group.starts;
    const { id } = await plane.make("s3-start");
    expect(group.state).toBe("stopped");
    const answer = await connect(id);
    expect(group.starts).toBe(starts + 1);
    expect(answer.body).toMatchObject({ mode: "relay", url: `http://${group.ip}` });
    // The listener started after the relay ran, with its address of this run.
    expect(plane.cloud.relayStarts.at(-1)).toMatchObject({ url: `http://${group.ip}`, sandbox: id });
    // A second connect while it runs: no new start.
    expect((await connect(id)).body.mode).toBe("relay");
    expect(group.starts).toBe(starts + 1);
    // The last grant ends (the sandbox stops): the relay stops.
    const stops = group.stops;
    await stop(id);
    await settle();
    expect(group.stops).toBe(stops + 1);
    expect(plane.service.relayLife!.phase).toBe("stopped");
  });

  test("the relay stays while another grant holds", async () => {
    const one = await plane.make("s3-one");
    const two = await plane.make("s3-two");
    expect((await connect(one.id)).body.mode).toBe("relay");
    expect((await connect(two.id)).body.mode).toBe("relay");
    const stops = group.stops;
    await stop(one.id);
    await settle();
    expect(group.stops).toBe(stops);
    await stop(two.id);
    await settle();
    expect(group.stops).toBe(stops + 1);
  });

  test("concurrent connects of many sandboxes make one start", async () => {
    expect(group.state).toBe("stopped");
    const starts = group.starts;
    const made = await Promise.all(["s3-c1", "s3-c2", "s3-c3"].map((name) => plane.make(name)));
    const answers = await Promise.all(made.map((item) => connect(item.id)));
    expect(answers.map((answer) => answer.body.mode)).toEqual(["relay", "relay", "relay"]);
    expect(group.starts).toBe(starts + 1);
    for (const item of made) await stop(item.id);
    await settle();
    expect(group.state).toBe("stopped");
  });

  test("a relay that does not start in time: the connect answers exec, with no grant and no stop", async () => {
    group.reaches = false;
    const stops = group.stops;
    const { id } = await plane.make("s3-slow");
    expect((await connect(id)).body).toMatchObject({ mode: "exec", reason: expect.stringMatching(/^the relay did not start: /) });
    expect(await plane.store.openConnectionGrants("id-alice", id)).toEqual([]);
    expect(group.stops).toBe(stops);
    // The sweep leaves the starting group alone.
    await plane.service.sweepDockerHosts();
    expect(group.stops).toBe(stops);
    group.reaches = true;
    group.state = "stopped";
  });

  test("a sandbox made before the VNet connection uses exec; so does a Docker host made before it", async () => {
    plane.cloud.network = undefined;
    const old = await plane.make("s3-old");
    plane.cloud.network = VNET;
    expect((await plane.store.getSandbox("id-alice", old.id))!.cloud!.network).toBeUndefined();
    expect((await connect(old.id)).body).toEqual({ mode: "exec", reason: "the sandbox or its Docker host is not in the VNet of the relay (made before it)" });
    // An agent in the VNet with a Docker host from before.
    const { id } = await plane.make("s3-old-host");
    const entry = (await plane.store.getSandbox("id-alice", id))!;
    await plane.store.putSandbox({ ...entry, cloud: { ...entry.cloud!, dockerHost: { ref: "dh-old", createdAt: new Date().toISOString() } } });
    expect((await connect(id)).body).toEqual({ mode: "exec", reason: "the sandbox or its Docker host is not in the VNet of the relay (made before it)" });
    expect(await plane.store.openConnectionGrants("id-alice", id)).toEqual([]);
  });
});

describe("the relay grant tokens end with the egress tickets and are renewed with them", () => {
  const START = Date.parse("2026-12-11T08:00:00.000Z");
  const HOUR = 3_600_000;
  let clock = START;
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  beforeAll(async () => {
    plane = await controlPlane(dockerHostSettings(RELAY_ENV), { now: () => new Date(clock) });
  });
  afterAll(() => plane.close());

  const master = RELAY_ENV.SAND_DOCKER_RELAY_TOKEN;
  const relayTokensIn = (ref: string) =>
    (plane.cloud.rules.get(ref) ?? []).filter((rule) => rule.path === "/relay*" || rule.path === "/ping*").map((rule) => rule.headers.authorization!.replace(/^Bearer /, ""));

  test("the agent sandbox and its Docker host get grant tokens of 8 hours; the sweep renews both at 6 hours", async () => {
    clock = START;
    const { id } = await plane.make("gr-renew");
    const grant = (await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint: ID_A })).body.grant as string;
    const entry = (await plane.store.getSandbox("id-alice", id))!;
    const agent = entry.cloud!.ref;
    const host = entry.cloud!.dockerHost!.ref;
    const endOf = (token: string) => Number(token.split(".")[2]) * 1000;
    for (const ref of [agent, host]) {
      const tokens = relayTokensIn(ref);
      expect(tokens.length).toBe(6);
      for (const token of tokens) {
        expect(token.split(".")[1]).toBe(grant);
        expect(endOf(token)).toBe(START + 8 * HOUR);
        expect(await checkRelayToken(master, token, clock, false)).toBe("grant");
      }
    }
    // The policy JSON of Azure of both sides (the test address has a port, which Azure cannot match: left out): no
    // relay master secret, no sandbox token.
    const policy = JSON.stringify([agent, host].flatMap((ref) => (plane.cloud.rules.get(ref) ?? []).map((rule, index) => toAzureRule({ ...rule, port: undefined }, index))));
    expect(policy).toContain("sr1.");
    expect(policy).not.toContain(master);
    expect(policy).not.toContain("sbt_");

    // 5 hours: nothing is due.
    clock = START + 5 * HOUR;
    expect(await plane.service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
    // 6 hours: the rules of both sides change, with tokens of the same grant that end 8 hours later.
    clock = START + 6 * HOUR;
    const old = relayTokensIn(agent)[0]!;
    expect(await plane.service.renewEgressTickets()).toEqual({ renewed: [id], hosts: [host] });
    for (const ref of [agent, host]) {
      for (const token of relayTokensIn(ref)) {
        expect(token.split(".")[1]).toBe(grant);
        expect(endOf(token)).toBe(clock + 8 * HOUR);
      }
    }
    // The relay keeps no state: the old token holds until its own end, and not after it.
    expect(await checkRelayToken(master, old, START + 8 * HOUR - 1, false)).toBe("grant");
    expect(await checkRelayToken(master, old, START + 8 * HOUR, false)).toBeNull();
    expect(await checkRelayToken(master, relayTokensIn(agent)[0]!, START + 8 * HOUR, false)).toBe("grant");
    expect(await plane.service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
  });

  test("the trigger at 30 minutes: an idle Docker host stops, its grant ends, the agent rules change; the ticket before holds for the grace", async () => {
    clock = START;
    const { id } = await plane.make("gr-idle");
    const grant = (await plane.api(await plane.tokenOf(id), "POST", "/docker/v1/connect", { endpoint: ID_A })).body.grant as string;
    const during = await plane.tokenOf(id);
    // An authenticated caller gets 400 for this body; a refused credential gets 401.
    const status = async (ticket: string) => {
      const answer = await plane.api(ticket, "POST", "/docker/v1/connect", { endpoint: "x" });
      return answer.status === 401 ? `401 ${answer.body.error.code}` : answer.status;
    };
    // No Docker use for SAND_DOCKER_HOST_IDLE_MINUTES (30): the sweep stops the Docker host and ends its grant.
    clock = START + 30 * 60_000;
    await plane.service.sweepDockerHosts();
    expect(await plane.store.getConnectionGrant(grant)).toMatchObject({ endReason: "docker host stopped" });
    const after = await plane.tokenOf(id);
    expect(after).not.toBe(during);
    // Azure has not applied the new policy yet: its egress still sends the ticket with the relay rules.
    expect(await status(during)).toBe(400);
    expect(await status(after)).toBe(400);
    // After the grace the old ticket gets the retry code, not `unauthenticated`.
    clock += EGRESS_GRACE_MS;
    expect(await status(during)).toBe(`401 ${EGRESS_TICKET_REPLACED}`);
    expect(await status(after)).toBe(400);
    // A revoke of the sandbox stops both at once, with `unauthenticated`.
    clock = START + 30 * 60_000;
    await plane.store.revokeSandbox("id-alice", id, new Date(clock).toISOString());
    expect(await status(during)).toBe("401 unauthenticated");
    expect(await status(after)).toBe("401 unauthenticated");
  });
});

describe("the exec mode makes no grant and no relay rule", () => {
  let plane: Awaited<ReturnType<typeof controlPlane>>;
  beforeAll(async () => {
    // The relay settings are there, but the tunnel stays exec.
    plane = await controlPlane(dockerHostSettings({ ...RELAY_ENV, SAND_DOCKER_TUNNEL: "exec" }));
  });
  afterAll(() => plane.close());

  test("connect answers exec; no grant record, no rule with the relay token, no allow file", async () => {
    const { id, token } = await plane.make("gr-exec");
    expect((await plane.api(token, "POST", "/docker/v1/connect", { endpoint: ID_A })).body).toEqual({ mode: "exec", reason: "the relay mode is off (SAND_DOCKER_TUNNEL is not relay)" });
    expect(await plane.store.openConnectionGrants()).toEqual([]);
    expect(plane.service.relayGrants).toBeUndefined();
    const ref = (await plane.store.getSandbox("id-alice", id))!.cloud!.ref;
    expect(JSON.stringify(plane.cloud.rules.get(ref))).not.toContain(RELAY_ENV.SAND_DOCKER_RELAY_TOKEN);
    expect(await plane.tokenOf(id)).toBe(token);
    expect((await plane.api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
    expect(plane.cloud.allowWrites).toEqual([]);
  });
});

// == The real path: a local sand-relay (the relay of the image: iroh-relay 1.6.0 with the grant token check), sand-iroh,
// and the header of the egress proxy

const root = join(import.meta.dir, "..");
const exe = process.platform === "win32" ? ".exe" : "";
const irohBin = [process.env.SAND_IROH_BIN, join(root, `tools/sand-iroh/target/release/sand-iroh${exe}`), join(root, `tools/sand-iroh/target/debug/sand-iroh${exe}`)].find(
  (path): path is string => !!path && existsSync(path),
);
const relayBin = [process.env.SAND_RELAY_BIN, join(root, `tools/sand-relay/target/release/sand-relay${exe}`), join(root, `tools/sand-relay/target/debug/sand-relay${exe}`)].find(
  (path): path is string => !!path && existsSync(path),
);
const missing = [
  irohBin ? null : "sand-iroh (cargo build --release in tools/sand-iroh, or SAND_IROH_BIN)",
  relayBin ? null : "sand-relay (cargo build --release in tools/sand-relay, or SAND_RELAY_BIN)",
].filter(Boolean);
// With SAND_RELAY_TESTS=required the binaries must be there: CI sets it when the relay code changes and on main, and
// then builds sand-iroh and sand-relay (.github/workflows/ci.yml). A missing binary fails there, so a broken
// sand-iroh cannot merge on a skip. Otherwise (locally, or CI with no relay change) the tests skip with a warning.
if (missing.length > 0 && process.env.SAND_RELAY_TESTS === "required") {
  test("the tests with a local relay have their binaries (SAND_RELAY_TESTS=required)", () => {
    throw new Error(`docker-relay.test.ts: SAND_RELAY_TESTS=required, but no ${missing.join(", no ")}`);
  });
} else if (missing.length > 0) console.warn(`docker-relay.test.ts: the tests with a local relay are skipped: no ${missing.join(", no ")}`);

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const up = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } })
      .then((socket) => (socket.end(), true))
      .catch(() => false);
    if (up) return;
    if (Date.now() > end) throw new Error(`nothing listens on ${port}`);
    await Bun.sleep(100);
  }
}

/** Read the stdout (or the stderr) of a process until a line matches. */
async function lineOf(child: Bun.Subprocess<"ignore", "pipe", "pipe">, match: RegExp, timeoutMs = 30_000, from: "stdout" | "stderr" = "stdout"): Promise<RegExpExecArray> {
  const reader = child[from].getReader();
  let text = "";
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`the process ended before ${match}: ${from === "stdout" ? await new Response(child.stderr).text() : text}`);
      text += decoder.decode(value, { stream: true });
      for (const line of text.split("\n")) {
        const found = match.exec(line.trim());
        if (found) return found;
      }
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/**
 * The egress proxy in a test: a TCP proxy to the relay that adds `Authorization: Bearer <token>` to the first request
 * of each connection (the relay WebSocket and the ping), as the Transform rule of the egress proxy does. sand-iroh
 * never holds the token. `hold(line)`: true holds the connection of that first request line (no answer, never closed),
 * as the path to the relay of a new sandbox on Azure did for a few seconds. `answerMs`: each answer of the relay (and
 * its end) reaches the client this late, as on a slow path.
 */
function headerProxy(relayPort: number, token: string, hold: (line: string) => boolean = () => false, answerMs = 0) {
  const later = (send: () => void) => (answerMs > 0 ? void setTimeout(send, answerMs) : send());
  type State = { upstream: Bun.Socket<undefined> | null; pending: Uint8Array[]; head: string | null; ended: boolean; held: boolean };
  return Bun.listen<State>({
    hostname: "127.0.0.1",
    port: 0,
    allowHalfOpen: true,
    socket: {
      open(socket) {
        socket.data = { upstream: null, pending: [], head: "", ended: false, held: false };
        void Bun.connect({
          hostname: "127.0.0.1",
          port: relayPort,
          allowHalfOpen: true,
          socket: {
            data: (_up, chunk) => {
              const bytes = new Uint8Array(chunk);
              later(() => void socket.write(bytes));
            },
            end: () => later(() => void socket.shutdown()),
            close: () => later(() => void socket.end()),
            error: () => void socket.end(),
          },
        } as Bun.TCPSocketConnectOptions<undefined>).then(
          (upstream) => {
            if (socket.data.held) return void upstream.end();
            socket.data.upstream = upstream;
            for (const chunk of socket.data.pending.splice(0)) upstream.write(chunk);
            if (socket.data.ended) upstream.shutdown();
          },
          () => socket.end(),
        );
      },
      data(socket, chunk) {
        const state = socket.data;
        if (state.held) return;
        let bytes = new Uint8Array(chunk);
        if (state.head !== null) {
          state.head += Buffer.from(bytes).toString("latin1");
          const at = state.head.indexOf("\r\n");
          if (at < 0) return;
          if (hold(state.head.slice(0, at))) {
            state.held = true;
            state.upstream?.end();
            return;
          }
          bytes = new Uint8Array(Buffer.from(`${state.head.slice(0, at + 2)}Authorization: Bearer ${token}\r\n${state.head.slice(at + 2)}`, "latin1"));
          state.head = null;
        }
        if (state.upstream) state.upstream.write(bytes);
        else state.pending.push(bytes);
      },
      end(socket) {
        if (socket.data.held) return;
        if (socket.data.upstream) socket.data.upstream.shutdown();
        else socket.data.ended = true;
      },
      close(socket) {
        socket.data.upstream?.end();
      },
    },
  } as Bun.TCPSocketListenOptions<State>);
}

describe.skipIf(missing.length > 0)("the relay path with a local sand-relay and sand-iroh", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-relay-"));
  const children: Bun.Subprocess[] = [];
  const stops: (() => unknown)[] = [];
  let relayUrl = "";
  /** The relay with no proxy: no token. */
  let directUrl = "";
  let echo: Awaited<ReturnType<typeof echoServer>>;
  /** The master secret of the relay (SAND_DOCKER_RELAY_TOKEN). The egress proxy adds a grant token made with it. */
  const token = crypto.randomUUID();
  const GRANT = `grt_${"ab".repeat(12)}`;
  let grantToken = "";
  let relayPort = 0;

  const spawn = (argv: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    children.push(child);
    return child;
  };
  /** A sand-relay on a free port of 127.0.0.1 with the master secret `token`. */
  const startRelay = async (env: Record<string, string> = {}) => {
    const port = await freePort();
    // RUST_LOG=warn: nobody reads its output, and a log line for each connection could fill the pipe and stop the relay.
    spawn([relayBin!], { IROH_RELAY_ACCESS_TOKEN: token, SAND_RELAY_BIND: `127.0.0.1:${port}`, SAND_RELAY_METRICS: "", RUST_LOG: "warn", ...env });
    await waitForPort(port, 15_000);
    return port;
  };
  /** A listener through a relay address with a wait of 2 s that the relay refuses: exit 1, and the reason on stderr. */
  const refusedThrough = async (relay: string, key: string) => {
    const child = spawn([irohBin!, "listen", "--relay", relay, "--allow", idOf("agent.key"), "--to", `127.0.0.1:${echo.port}`, "--key", join(dir, key), "--online-timeout", "2"]);
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("the relay denied the authentication (");
  };
  /** A proxy to a relay port that adds `token` (the egress rule); its address. */
  const through = (port: number, value: string) => {
    const proxy = headerProxy(port, value);
    stops.push(() => proxy.stop(true));
    return `http://127.0.0.1:${proxy.port}`;
  };
  const listenOn = async (key: string, allow: string[], to: number, relay = relayUrl) => {
    const child = spawn([irohBin!, "listen", "--relay", relay, ...allow.flatMap((id) => ["--allow", id]), "--to", `127.0.0.1:${to}`, "--key", join(dir, key)]);
    const id = (await lineOf(child, /^ready ([0-9a-f]{64})$/))[1]!;
    return { child, id };
  };
  const connectTo = async (key: string, endpoint: string) => {
    const child = spawn([irohBin!, "connect", "--relay", relayUrl, "--endpoint", endpoint, "--listen", "127.0.0.1:0", "--key", join(dir, key)]);
    const port = Number((await lineOf(child, /^listening 127\.0\.0\.1:(\d+)$/))[1]);
    return { child, port };
  };
  const idOf = (key: string) => Bun.spawnSync([irohBin!, "id", "--key", join(dir, key)]).stdout.toString().trim();

  beforeAll(async () => {
    echo = await echoServer();
    relayPort = await startRelay();
    grantToken = await relayGrantToken(token, GRANT, Date.now() + 3_600_000);
    const proxy = headerProxy(relayPort, grantToken);
    stops.push(() => proxy.stop(true));
    relayUrl = `http://127.0.0.1:${proxy.port}`;
    directUrl = `http://127.0.0.1:${relayPort}`;
  });
  afterAll(async () => {
    // Each stop runs, also after one that throws: a timer or a control plane left running slows or stops the files after this one.
    const errors: unknown[] = [];
    for (const stop of stops.reverse()) {
      try {
        await stop();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
    echo?.server.close();
    rmSync(dir, { recursive: true, force: true });
    if (errors.length > 0) throw errors[0];
  });

  test("the key is made once, kept, and only its endpoint ID is printed", () => {
    const first = idOf("same.key");
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(idOf("same.key")).toBe(first);
    expect(idOf("other.key")).not.toBe(first);
  });

  test("a TCP connection crosses the relay (one QUIC stream), both ways, with a half-close; many at once", async () => {
    const agent = idOf("agent.key");
    const host = await listenOn("host.key", [agent], echo.port);
    const client = await connectTo("agent.key", host.id);
    expect(await roundTrip(client.port, "hello through the relay")).toBe("hello through the relay");
    const big = "x".repeat(2 * 1024 * 1024);
    expect((await roundTrip(client.port, big)).length).toBe(big.length);
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => roundTrip(client.port, `stream ${index}`)));
    expect(answers).toEqual(Array.from({ length: 8 }, (_, index) => `stream ${index}`));
  }, 120_000);

  test("an endpoint that is not allowed gets nothing", async () => {
    const host = await listenOn("host2.key", [idOf("agent.key")], echo.port);
    const stranger = await connectTo("stranger.key", host.id);
    const before = echo.connections;
    expect(await roundTrip(stranger.port, "let me in", 20_000)).toBe("");
    expect(echo.connections).toBe(before);
  }, 60_000);

  test("the first probes of the relay get no answer (a new Docker host on Azure): the listener probes again and goes online", async () => {
    // iroh takes its home relay from a net report; the probes of its first report (three GET /ping) hang. Its next
    // report would come from a timer of 20 to 26 s, after the 15 s of `listen`: the listener asks for a new report.
    const pings: string[] = [];
    const proxy = headerProxy(relayPort, grantToken, (line) => {
      if (!line.startsWith("GET /ping")) return false;
      pings.push(line);
      return pings.length <= 3;
    });
    stops.push(() => proxy.stop(true));
    const host = await listenOn("held.key", [idOf("agent.key")], echo.port, `http://127.0.0.1:${proxy.port}`);
    expect(host.id).toMatch(/^[0-9a-f]{64}$/);
    expect(pings.length).toBeGreaterThan(3);
  }, 60_000);

  test.skipIf(process.platform === "win32")("a listener stopped with SIGTERM closes its connections at once (not at the idle timeout of 30 s)", async () => {
    // A server that answers each chunk at once (the echo server of the other tests answers at the end).
    const live = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket, chunk) => void socket.write(chunk) } });
    stops.push(() => live.stop(true));
    const agent = idOf("agent.key");
    const host = await listenOn("term.key", [agent], live.port);
    const client = await connectTo("agent.key", host.id);
    // One TCP connection through the relay, open and idle.
    let data = "";
    let closed!: () => void;
    const gone = new Promise<void>((resolve) => (closed = resolve));
    let echoed!: () => void;
    const answered = new Promise<void>((resolve) => (echoed = resolve));
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: client.port,
      socket: {
        data: (_socket, chunk) => {
          data += Buffer.from(chunk).toString();
          if (data === "open") echoed();
        },
        close: () => closed(),
        error: () => closed(),
      },
    });
    socket.write("open");
    await answered;
    host.child.kill("SIGTERM");
    // The listener sends a QUIC close: the stream ends and the TCP connection closes at once. Before, it closed at the
    // idle timeout of QUIC (about 30 s): the time limit of this test is below it.
    const started = performance.now();
    await gone;
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(await host.child.exited).toBe(0);
    socket.end();
    // The next TCP connection fails at once, with the reason: a new QUIC connection would wait 20 s for an endpoint that
    // said it left, while the client of the relay asks the control plane, which starts the listener again. (The
    // connection that closed above had bytes: that is the end of a connection that worked, not this report.)
    expect(await roundTrip(client.port, "after the stop")).toBe("");
    const failed = await lineOf(client.child, /^sand-iroh: a connection failed: the listener closed the connection \((.+)\)$/, 10_000, "stderr");
    expect(failed[1]).toBe("it stopped");
    // The listener starts again (the same key): the next TCP connection makes a new QUIC connection.
    const again = await listenOn("term.key", [agent], live.port);
    expect(again.id).toBe(host.id);
    expect(await roundTrip(client.port, "back")).toBe("back");
  }, 25_000);

  test("with no token (no header of the egress proxy) the relay refuses the endpoint, and the listener says so", async () => {
    // The relay denies the token at once, but the listener waits out --online-timeout (15 s by default) all the same:
    // on Azure the rule of the egress proxy that adds the token can arrive 1 to 3 s after the listener starts, and
    // iroh tries again with a backoff. Here the wait is 2 s; the denial of a local relay comes in milliseconds.
    const child = spawn([
      irohBin!,
      "listen",
      "--relay",
      directUrl,
      "--allow",
      idOf("agent.key"),
      "--to",
      `127.0.0.1:${echo.port}`,
      "--key",
      join(dir, "nobody.key"),
      "--online-timeout",
      "2",
    ]);
    expect(await child.exited).toBe(1);
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toContain(`no connection to the relay ${directUrl}/ in 2 s: the relay denied the authentication (`);
  }, 30_000);

  test("the relay refuses a grant token that ended, that names another grant or end, or that another master made", async () => {
    const ended = await relayGrantToken(token, GRANT, Date.now() - 1_000);
    await refusedThrough(through(relayPort, ended), "ended.key");
    const [, , end, mac] = grantToken.split(".");
    await refusedThrough(through(relayPort, `sr1.grt_${"cd".repeat(12)}.${end}.${mac}`), "other-grant.key");
    await refusedThrough(through(relayPort, `sr1.${GRANT}.${Number(end) + 60}.${mac}`), "other-end.key");
    await refusedThrough(through(relayPort, await relayGrantToken(crypto.randomUUID(), GRANT, Date.now() + 3_600_000)), "other-master.key");
  }, 60_000);

  test("a refusal on a slow path to the relay is a refusal, also when the wait ends in the middle of an attempt", async () => {
    // iroh tries again after a denial (a backoff from 10 ms), and each attempt sets the relay status to "connecting":
    // with each answer 150 ms late, an attempt is in progress at the end of the 2 s. The listener keeps the last
    // failure it saw; before, it gave the status at the end ("the relay connection did not complete"). The delay is
    // real time on purpose: sand-iroh and sand-relay are other processes, with their own clocks.
    const slow = headerProxy(relayPort, await relayGrantToken(token, GRANT, Date.now() - 1_000), undefined, 150);
    stops.push(() => slow.stop(true));
    await refusedThrough(`http://127.0.0.1:${slow.port}`, "slow.key");
  }, 30_000);

  test("the master secret itself (the egress rules of 0.31) is admitted until SAND_RELAY_LEGACY_TOKEN=0", async () => {
    const legacy = await listenOn("legacy.key", [idOf("agent.key")], echo.port, through(relayPort, token));
    expect(legacy.id).toMatch(/^[0-9a-f]{64}$/);
    legacy.child.kill();
    const strictPort = await startRelay({ SAND_RELAY_LEGACY_TOKEN: "0" });
    await refusedThrough(through(strictPort, token), "strict-master.key");
    const granted = await listenOn("strict-grant.key", [idOf("agent.key")], echo.port, through(strictPort, grantToken));
    expect(granted.id).toMatch(/^[0-9a-f]{64}$/);
    granted.child.kill();
  }, 60_000);

  test("end to end: the control plane answers relay, the client connects through sand-iroh to sand-docker-dial serve", async () => {
    // The Docker host side: the server behind the relay (its broker is the echo server) and the listener in front.
    const dial = serveDial(
      settingsFrom({ SAND_DIAL_BROKER_PORT: String(echo.port), SAND_DIAL_ENGINE: join(tmpdir(), "sand-no-engine.sock") }),
      parseServeArgs(["--sandbox", "sbx_e2e", "--egress", "open", "--listen", "127.0.0.1:0"]),
    );
    stops.push(() => dial.stop(true));
    const agentKey = join(dir, "e2e-agent.key");
    const agentId = idOf("e2e-agent.key");
    const host = await listenOn("e2e-host.key", [agentId], dial.port);
    const plane = await controlPlane(
      dockerHostSettings({ SAND_DOCKER_TUNNEL: "relay", SAND_DOCKER_RELAY_URL: relayUrl, SAND_DOCKER_RELAY_ADDRESSES: "127.0.0.1", SAND_DOCKER_RELAY_TOKEN: token }),
    );
    stops.push(plane.close);
    plane.cloud.relayAnswer = ({ allow }) => ({
      exitCode: allow === agentId ? 0 : 1,
      stdout: encoder.encode(`endpoint ${host.id}\n`),
      stderr: encoder.encode(allow === agentId ? "" : "not the agent"),
    });
    const { id: e2eId, token: firstToken } = await plane.make("rl-e2e");
    // The egress proxy adds the token of the rules at each request; a new grant changes the rules (and the token).
    let sandboxToken = firstToken;
    const follow = setInterval(() => void plane.tokenOf(e2eId).then((current) => (sandboxToken = current)), 20);
    stops.push(() => clearInterval(follow));
    const execCalls: number[] = [];
    const logs: string[] = [];
    const relay = new RelayTunnel({
      address: () => ({ base: plane.base, token: sandboxToken }),
      execDial: async (port) => {
        execCalls.push(port);
        throw new Error("the exec tunnel is not used in this test");
      },
      iroh: irohBin!,
      key: agentKey,
      log: (line) => void logs.push(line),
      useEveryMs: 60_000,
    });
    stops.push(() => relay.close());
    // Before the first connection the poll of the ports does not ask the control plane.
    await expect(relay.dial(2375, { passive: true })).rejects.toThrow("exec tunnel is not used");
    const connection = await relay.dial(2375);
    expect(relay.mode).toBe("relay");
    expect((await exchange(connection, "GET /_ping HTTP/1.1\r\n\r\n")).data).toBe("GET /_ping HTTP/1.1\r\n\r\n");
    // A port with no container: the answer of the Docker host, not a fallback.
    await expect(relay.dial(6379)).rejects.toBeInstanceOf(TargetError);
    // Now the poll of the ports uses the relay too.
    expect((await exchange(await relay.dial(2375, { passive: true }), "ports")).data).toBe("ports");
    expect(execCalls).toEqual([2375]);
    expect(plane.cloud.relayStarts.length).toBe(1);
    // The use report reaches the control plane.
    await relay.report();
    const ref = plane.cloud.relayStarts[0]!.ref;
    expect(plane.cloud.hosts.get(ref)!.state).toBe("running");
    // With no SIGTERM (Windows) the listener sends no QUIC close: its peers know at the idle timeout of QUIC (30 s).
    if (process.platform === "win32") return;
    // The listener of the Docker host stops (SIGTERM: a revocation), and the control plane starts it again at the next
    // connect (here: a new listener with the same key). The first connection fails at once, the client asks connect
    // again, and the next connection goes through the new listener.
    host.child.kill("SIGTERM");
    expect(await host.child.exited).toBe(0);
    const again = await listenOn("e2e-host.key", [agentId], dial.port);
    expect(again.id).toBe(host.id);
    expect((await exchange(await relay.dial(2375), "again")).data).toBe("again");
    expect(relay.mode).toBe("relay");
    expect(plane.cloud.relayStarts.length).toBe(2);
    expect(execCalls).toEqual([2375]);
    expect(logs.filter((line) => line.includes("asking the control plane again")).length).toBe(1);
    // The listener stops and does not start again: the control plane answers exec, and the client uses the exec tunnel.
    plane.cloud.relayAnswer = () => ({ exitCode: 1, stdout: new Uint8Array(), stderr: encoder.encode("sand-iroh listen: no connection to the relay") });
    again.child.kill("SIGTERM");
    expect(await again.child.exited).toBe(0);
    await expect(relay.dial(2375)).rejects.toThrow("exec tunnel is not used");
    expect(plane.cloud.relayStarts.length).toBe(3);
    expect(execCalls).toEqual([2375, 2375]);
    expect(relay.mode).toBe("exec");
    expect(logs.at(-1)).toContain("the control plane answers exec");
  }, 60_000);
});
