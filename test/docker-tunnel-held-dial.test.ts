import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { h2Frame, SettingsAckFilter, stdFrame } from "../src/docker-broker/dial-error.ts";
import { FALLBACK_API_VERSION, HeldDials, HELD_EXEC, parseRequest } from "../src/docker-host/held-dial.ts";
import { type Dialer, serveTunnel } from "../src/docker-host/tunnel.ts";
import { fakeDialer, gate } from "./fake-tunnel.ts";

// The held dial in the sandbox (src/docker-host/held-dial.ts; docs/docker-design.md, "A slow start of the builder"):
// the tunnel client answers the dial of buildx while the Docker host starts. The Docker host is a gate that the test
// opens (no time in the test logic); the broker is a fake that records what it gets.

const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
const CLIENT_SETTINGS = h2Frame(0x4, 0, 0, Buffer.from([0, 4, 0, 0x10, 0, 0]));
const ACK = h2Frame(0x4, 0x1, 0);
const REQUEST = h2Frame(0x1, 0x4, 1, Buffer.from([0x83, 0x86]));
const DIAL = JSON.stringify({ User: "", Privileged: false, Tty: false, AttachStdin: true, AttachStderr: true, AttachStdout: true, Detach: false, DetachKeys: "", Env: null, WorkingDir: "", Cmd: ["buildctl", "dial-stdio"] });
const START = JSON.stringify({ Detach: false, Tty: false });

interface Seen {
  line: string;
  headers: string[];
  body: string;
}

/**
 * A fake broker: a ping (API 1.49), the exec create of the builder (x1), its start (101, then each byte back in
 * stdout frames), the exec inspect. `old`: a broker of recipe 31, which sends its own SETTINGS and takes out the first
 * ACK whatever the header says.
 */
function fakeBroker(old = false) {
  const seen: Seen[] = [];
  const echoed: Buffer[] = [];
  const server: Server = createServer((socket: Socket) => {
    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [line = "", ...headers] = head.subarray(0, end).toString().split("\r\n");
      const length = Number(/content-length: (\d+)/i.exec(headers.join("\n"))?.[1] ?? 0);
      if (head.length < end + 4 + length) return;
      socket.off("data", onHead);
      const body = head.subarray(end + 4, end + 4 + length).toString();
      const rest = head.subarray(end + 4 + length);
      seen.push({ line, headers, body });
      const reply = (status: number, text: string, extra: string[] = []) =>
        socket.end(`HTTP/1.1 ${status} OK\r\n${[...extra, `Content-Length: ${Buffer.byteLength(text)}`, "Connection: close"].join("\r\n")}\r\n\r\n${text}`);
      if (/^(HEAD|GET) \/_ping /.test(line)) return reply(200, "OK", ["Api-Version: 1.49"]);
      if (/^POST \/v[\d.]+\/containers\/sand-builder\/exec /.test(line)) return reply(201, JSON.stringify({ Id: "x1" }), ["Content-Type: application/json"]);
      if (/^GET \/v[\d.]+\/exec\/x1\/json /.test(line)) return reply(200, JSON.stringify({ ID: "x1", Running: false, ExitCode: 0 }), ["Content-Type: application/json"]);
      if (/^POST \/v[\d.]+\/exec\/x1\/start /.test(line)) {
        socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
        const filter = old ? new SettingsAckFilter() : null;
        if (old) socket.write(stdFrame(1, h2Frame(0x4, 0, 0)));
        const echo = (data: Buffer) => {
          const bytes = filter ? filter.push(data) : data;
          if (bytes.length === 0) return;
          echoed.push(bytes);
          socket.write(stdFrame(1, bytes));
        };
        echo(rest);
        socket.on("data", (data: Buffer) => echo(Buffer.from(data)));
        return;
      }
      reply(200, JSON.stringify({ from: "broker" }), ["Content-Type: application/json"]);
    };
    socket.on("data", onHead);
    socket.on("error", () => socket.destroy());
  });
  return { server, seen, echoed };
}

/** One request and its whole answer. */
function roundTrip(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.write(request));
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("end", () => {
      resolve(Buffer.concat(chunks).toString());
      socket.end();
    });
    socket.on("error", reject);
  });
}

const request = (method: string, path: string, body = "") =>
  `${method} ${path} HTTP/1.1\r\nHost: docker\r\n${body ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` : ""}\r\n${body}`;

/** The stream of an exec start: the answer head, stdout, stderr, as they come. */
function hijack(port: number, path: string) {
  const socket = connect({ host: "127.0.0.1", port }, () =>
    socket.write(`POST ${path} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${START.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${START}`),
  );
  let all = Buffer.alloc(0);
  let ended = false;
  const waiters: { done: () => boolean; resolve: () => void }[] = [];
  const wake = () => {
    for (const waiter of waiters.splice(0)) if (waiter.done()) waiter.resolve();
    else waiters.push(waiter);
  };
  socket.on("data", (chunk) => {
    all = Buffer.concat([all, Buffer.from(chunk)]);
    wake();
  });
  socket.on("end", () => {
    ended = true;
    wake();
  });
  socket.on("error", () => undefined);
  const frames = (kind: number) => {
    const end = all.indexOf("\r\n\r\n");
    const out: Buffer[] = [];
    for (let rest = end < 0 ? Buffer.alloc(0) : all.subarray(end + 4); rest.length >= 8 && rest.length >= 8 + rest.readUInt32BE(4); rest = rest.subarray(8 + rest.readUInt32BE(4))) {
      if (rest[0] === kind) out.push(rest.subarray(8, 8 + rest.readUInt32BE(4)));
    }
    return Buffer.concat(out);
  };
  return {
    socket,
    head: () => all.subarray(0, Math.max(0, all.indexOf("\r\n\r\n"))).toString(),
    stdout: () => frames(1),
    stderr: () => frames(2).toString(),
    ended: () => ended,
    until: (done: () => boolean) => new Promise<void>((resolve) => (done() ? resolve() : waiters.push({ done, resolve }))),
  };
}

function h2Frames(bytes: Buffer): { type: number; flags: number; stream: number; payload: Buffer }[] {
  const frames: { type: number; flags: number; stream: number; payload: Buffer }[] = [];
  for (let rest = bytes; rest.length >= 9; ) {
    const length = rest.readUIntBE(0, 3);
    frames.push({ type: rest[3]!, flags: rest[4]!, stream: rest.readUInt32BE(5), payload: rest.subarray(9, 9 + length) });
    rest = rest.subarray(9 + length);
  }
  return frames;
}

describe("the held dial in the sandbox: the parts", () => {
  test("the request head: the path with no API version, the body length; not HTTP or too long: other", () => {
    const head = parseRequest(Buffer.from(request("POST", "/v1.52/containers/sand-builder/exec", DIAL)));
    expect(head).toMatchObject({ method: "POST", path: "/containers/sand-builder/exec", bodyLength: DIAL.length, chunked: false });
    expect(parseRequest(Buffer.from("GET /_ping HTTP/1.1\r\nHost: d"))).toBeNull();
    expect(parseRequest(Buffer.from("\x16\x03\x01 not http\r\n\r\n"))).toBe("other");
    expect(parseRequest(Buffer.alloc(70 * 1024, 0x41))).toBe("other");
  });

  test("what is answered here: the ping, the inspect and the dial of buildx (stdin); not a person's exec, not other requests", () => {
    const held = new HeldDials({ dialer: (() => Promise.reject(new Error("no"))) as Dialer });
    const kind = (raw: string) => {
      const head = parseRequest(Buffer.from(raw));
      if (!head || head === "other") throw new Error("no head");
      return held.kind(head, Buffer.from(raw).subarray(head.headLength));
    };
    expect(kind(request("HEAD", "/_ping"))).toBe("ping");
    expect(kind(request("GET", "/v1.52/containers/sand-builder/json"))).toBe("inspect");
    expect(kind(request("POST", "/v1.52/containers/sand-builder/exec", DIAL))).toBe("create");
    expect(kind(request("POST", "/v1.52/containers/sand-builder/exec", JSON.stringify({ ...JSON.parse(DIAL), AttachStdin: false })))).toBeNull();
    expect(kind(request("POST", "/v1.52/containers/sand-builder/exec", JSON.stringify({ ...JSON.parse(DIAL), Cmd: ["sh"] })))).toBeNull();
    expect(kind(request("POST", "/v1.52/containers/sand-builder/exec", JSON.stringify({ ...JSON.parse(DIAL), Privileged: true })))).toBeNull();
    expect(kind(request("GET", "/v1.52/containers/json"))).toBeNull();
    expect(kind(request("POST", "/v1.52/exec/x1/start", START))).toBeNull();
  });

  test("the API version of a ping answer here: the last one of the broker, else the fallback", () => {
    const held = new HeldDials({ dialer: (() => Promise.reject(new Error("no"))) as Dialer });
    expect(held.apiVersion).toBe(FALLBACK_API_VERSION);
    held.learn(new TextEncoder().encode("HTTP/1.1 200 OK\r\nApi-Version: 1.53\r\nContent-Length: 2\r\n\r\nOK"));
    expect(held.apiVersion).toBe("1.53");
    held.learn(new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK"));
    expect(held.apiVersion).toBe("1.53");
  });

  test("the fallback API version is one that the engine of the base image serves (Docker 29.x: 1.44 to 1.52 and more)", () => {
    const dockerfile = readFileSync(join(import.meta.dir, "..", "images/base/Dockerfile"), "utf8");
    const version = /^ARG DOCKER_CLI_VERSION=(\d+)\./m.exec(dockerfile)?.[1];
    // A new major version of Docker: check the API range of its engine, then change FALLBACK_API_VERSION.
    expect(version).toBe("29");
    expect(FALLBACK_API_VERSION).toBe("1.52");
  });
});

describe("the held dial in the sandbox: the tunnel with a fake broker", () => {
  const broker = fakeBroker();
  const old = fakeBroker(true);
  let brokerPort = 0;
  let oldPort = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => broker.server.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => old.server.listen(0, "127.0.0.1", resolve));
    brokerPort = (broker.server.address() as { port: number }).port;
    oldPort = (old.server.address() as { port: number }).port;
  });
  afterAll(() => {
    broker.server.close();
    old.server.close();
  });

  /** A tunnel whose Docker host starts until the test opens `host`. */
  function coldTunnel(exec: boolean, options: { graceMs?: number; holdMs?: number; port?: () => number } = {}) {
    const host = gate();
    const dialer = fakeDialer(options.port ?? (() => brokerPort), () => host.promise, exec);
    const logs: string[] = [];
    const listener = serveTunnel({ host: "127.0.0.1", port: 0, dialer, log: (line) => logs.push(line), heldDial: { graceMs: options.graceMs ?? 0, holdMs: options.holdMs } });
    return { port: listener.port, host, dialer, logs, close: () => listener.stop(true) };
  }

  for (const exec of [true, false]) {
    test(`a cold Docker host (${exec ? "the exec tunnel" : "the relay"}): the dial gets its answers and the HTTP/2 handshake at once; buildkitd gets the kept bytes with no ACK when it runs`, async () => {
      broker.seen.length = 0;
      broker.echoed.length = 0;
      const tunnel = coldTunnel(exec);
      try {
        // `docker exec -i sand-builder buildctl dial-stdio`: the ping, the inspect, the exec create, answered here.
        const ping = await roundTrip(tunnel.port, request("HEAD", "/_ping"));
        expect(ping).toStartWith("HTTP/1.1 200 OK");
        expect(ping).toContain(`Api-Version: ${FALLBACK_API_VERSION}`);
        const inspected = await roundTrip(tunnel.port, request("GET", "/v1.52/containers/sand-builder/json"));
        expect(JSON.parse(inspected.slice(inspected.indexOf("\r\n\r\n") + 4))).toMatchObject({ Name: "/sand-builder", State: { Status: "created", Running: false } });
        const made = await roundTrip(tunnel.port, request("POST", "/v1.52/containers/sand-builder/exec", DIAL));
        expect(made).toStartWith("HTTP/1.1 201");
        const id = JSON.parse(made.slice(made.indexOf("\r\n\r\n") + 4)).Id as string;
        expect(id).toMatch(new RegExp(`^${HELD_EXEC}[0-9a-f]{12}$`));
        const running = await roundTrip(tunnel.port, request("GET", `/v1.52/exec/${id}/json`));
        expect(JSON.parse(running.slice(running.indexOf("\r\n\r\n") + 4))).toMatchObject({ ID: id, Running: true });

        // The start: 101 and the SETTINGS of a server at once; the client's preface, SETTINGS, ACK and a request wait.
        const stream = hijack(tunnel.port, `/v1.52/exec/${id}/start`);
        await stream.until(() => stream.stdout().length >= 9);
        expect(stream.head()).toStartWith("HTTP/1.1 101 UPGRADED");
        expect(stream.stdout().equals(h2Frame(0x4, 0, 0))).toBe(true);
        stream.socket.write(Buffer.concat([PREFACE, CLIENT_SETTINGS, ACK, REQUEST]));
        // Nothing reached the broker: the Docker host is not there.
        expect(broker.seen).toEqual([]);

        // The Docker host runs: the exec create of the client, the start of its exec with X-Sand-Dial: answered, and
        // buildkitd gets the bytes with no ACK of the SETTINGS of the tunnel.
        tunnel.host.open();
        const expected = Buffer.concat([PREFACE, CLIENT_SETTINGS, REQUEST]);
        await stream.until(() => stream.stdout().length >= 9 + expected.length);
        expect(Buffer.concat(broker.echoed).equals(expected)).toBe(true);
        expect(stream.stdout().subarray(9).equals(expected)).toBe(true);
        expect(broker.seen.map((item) => item.line)).toEqual(["POST /v1.52/containers/sand-builder/exec HTTP/1.1", "POST /v1.52/exec/x1/start HTTP/1.1"]);
        expect(broker.seen[0]!.body).toBe(DIAL);
        expect(broker.seen[1]!.body).toBe(START);
        expect(broker.seen[1]!.headers).toContain("X-Sand-Dial: answered");
        expect(broker.seen[1]!.headers).toContain("Upgrade: tcp");
        // Later bytes go on as they are (the ACK of the SETTINGS of buildkitd too).
        const later = Buffer.concat([ACK, h2Frame(0x0, 0x1, 1, Buffer.from("data"))]);
        stream.socket.write(later);
        await stream.until(() => stream.stdout().length >= 9 + expected.length + later.length);
        expect(Buffer.concat(broker.echoed).equals(Buffer.concat([expected, later]))).toBe(true);
        // The exec inspect goes to the broker, with the exec of the broker.
        const inspectedExec = await roundTrip(tunnel.port, request("GET", `/v1.52/exec/${id}/json`));
        expect(JSON.parse(inspectedExec.slice(inspectedExec.indexOf("\r\n\r\n") + 4))).toMatchObject({ ID: "x1", ExitCode: 0 });
        expect(broker.seen.at(-1)!.line).toBe("GET /v1.52/exec/x1/json HTTP/1.1");
        stream.socket.destroy();
      } finally {
        tunnel.close();
      }
    });
  }

  test("a running Docker host: each request goes to the broker (the ping too), nothing is answered here", async () => {
    broker.seen.length = 0;
    const host = gate();
    host.open();
    const dialer = fakeDialer(() => brokerPort, () => host.promise, false);
    // A wait that the test never reaches: the connection is ready first.
    const listener = serveTunnel({ host: "127.0.0.1", port: 0, dialer, heldDial: { graceMs: 600_000 } });
    try {
      const ping = await roundTrip(listener.port, request("GET", "/_ping"));
      expect(ping).toContain("Api-Version: 1.49");
      const made = await roundTrip(listener.port, request("POST", "/v1.52/containers/sand-builder/exec", DIAL));
      expect(JSON.parse(made.slice(made.indexOf("\r\n\r\n") + 4))).toEqual({ Id: "x1" });
      expect(broker.seen.map((item) => item.line)).toEqual(["GET /_ping HTTP/1.1", "POST /v1.52/containers/sand-builder/exec HTTP/1.1"]);
    } finally {
      listener.stop(true);
    }
  });

  test("a cold Docker host: a person's exec and the other requests wait for the Docker host, as before", async () => {
    broker.seen.length = 0;
    const tunnel = coldTunnel(true);
    try {
      const person = roundTrip(tunnel.port, request("POST", "/v1.52/containers/sand-builder/exec", JSON.stringify({ ...JSON.parse(DIAL), AttachStdin: false })));
      const list = roundTrip(tunnel.port, request("GET", "/v1.52/containers/json"));
      tunnel.host.open();
      // The answers of the broker (an answer of the tunnel would have an exec ID of the tunnel).
      expect(await person).toContain('{"Id":"x1"}');
      expect(await list).toContain('{"from":"broker"}');
      expect(broker.seen.map((item) => item.line).sort()).toEqual(["GET /v1.52/containers/json HTTP/1.1", "POST /v1.52/containers/sand-builder/exec HTTP/1.1"]);
    } finally {
      tunnel.close();
    }
  });

  test("the Docker host cannot start: the sand: message on stderr and FAILED_PRECONDITION for the gRPC request", async () => {
    const tunnel = coldTunnel(true);
    try {
      const made = await roundTrip(tunnel.port, request("POST", "/v1.52/containers/sand-builder/exec", DIAL));
      const id = JSON.parse(made.slice(made.indexOf("\r\n\r\n") + 4)).Id as string;
      const stream = hijack(tunnel.port, `/v1.52/exec/${id}/start`);
      await stream.until(() => stream.stdout().length >= 9);
      stream.socket.write(Buffer.concat([PREFACE, CLIENT_SETTINGS, ACK, REQUEST]));
      tunnel.host.fail(new Error("the Docker host could not start: no capacity in the region"));
      await stream.until(() => stream.stderr().length > 0 && h2Frames(stream.stdout()).some((frame) => frame.type === 0x1));
      expect(stream.stderr()).toContain("sand: the Docker host of the sandbox cannot start");
      expect(stream.stderr()).toContain("no capacity in the region");
      const frames = h2Frames(stream.stdout());
      // One SETTINGS of the tunnel (no second preface), the ACK of the client's SETTINGS, the answer of stream 1.
      expect(frames.filter((frame) => frame.type === 0x4 && frame.flags === 0)).toHaveLength(1);
      expect(frames.some((frame) => frame.type === 0x4 && frame.flags === 0x1)).toBe(true);
      const answer = frames.find((frame) => frame.type === 0x1)!;
      expect(answer.stream).toBe(1);
      expect(answer.payload.toString("latin1")).toContain("grpc-status");
      expect(answer.payload.toString("latin1")).toContain("9");
      expect(answer.payload.toString("latin1")).toContain("sand:");
      stream.socket.destroy();
      const inspected = await roundTrip(tunnel.port, request("GET", `/v1.52/exec/${id}/json`));
      expect(JSON.parse(inspected.slice(inspected.indexOf("\r\n\r\n") + 4))).toMatchObject({ Running: false, ExitCode: 1 });
    } finally {
      tunnel.close();
    }
  });

  test("the hold has a limit: a Docker host that never answers ends in the sand: message", async () => {
    const tunnel = coldTunnel(false, { holdMs: 20 });
    try {
      const made = await roundTrip(tunnel.port, request("POST", "/v1.52/containers/sand-builder/exec", DIAL));
      const id = JSON.parse(made.slice(made.indexOf("\r\n\r\n") + 4)).Id as string;
      const stream = hijack(tunnel.port, `/v1.52/exec/${id}/start`);
      await stream.until(() => stream.stdout().length >= 9);
      stream.socket.write(Buffer.concat([PREFACE, CLIENT_SETTINGS, ACK, REQUEST]));
      await stream.until(() => h2Frames(stream.stdout()).some((frame) => frame.type === 0x1));
      expect(stream.stderr()).toContain("sand: the Docker host of the sandbox did not answer in");
      expect(h2Frames(stream.stdout()).find((frame) => frame.type === 0x1)!.payload.toString("latin1")).toContain("did not answer in");
      stream.socket.destroy();
    } finally {
      tunnel.close();
    }
  });

  test("a wait for a running Docker host that ends with no answer: the next requests of the dial are answered at once", async () => {
    // A short wait of the tunnel (not of the test): the first ping waits for it, the next one does not.
    const tunnel = coldTunnel(true, { graceMs: 5 });
    try {
      expect(await roundTrip(tunnel.port, request("GET", "/_ping"))).toContain(`Api-Version: ${FALLBACK_API_VERSION}`);
      expect(await roundTrip(tunnel.port, request("GET", "/v1.52/containers/sand-builder/json"))).toContain('"Status":"created"');
    } finally {
      tunnel.close();
    }
  });

  test("a broker of recipe 31 (no X-Sand-Dial): its own SETTINGS and ACK filter too; buildkitd still gets no ACK of either", async () => {
    old.seen.length = 0;
    old.echoed.length = 0;
    const tunnel = coldTunnel(true, { port: () => oldPort });
    try {
      const made = await roundTrip(tunnel.port, request("POST", "/v1.52/containers/sand-builder/exec", DIAL));
      const id = JSON.parse(made.slice(made.indexOf("\r\n\r\n") + 4)).Id as string;
      const stream = hijack(tunnel.port, `/v1.52/exec/${id}/start`);
      await stream.until(() => stream.stdout().length >= 9);
      // The client acknowledges the SETTINGS of the tunnel.
      stream.socket.write(Buffer.concat([PREFACE, CLIENT_SETTINGS, ACK, REQUEST]));
      tunnel.host.open();
      // The SETTINGS of the old broker: the client acknowledges it too, then sends more.
      await stream.until(() => stream.stdout().length >= 18);
      expect(stream.stdout().subarray(9, 18).equals(h2Frame(0x4, 0, 0))).toBe(true);
      const data = h2Frame(0x0, 0x1, 1, Buffer.from("data"));
      stream.socket.write(Buffer.concat([ACK, data]));
      const expected = Buffer.concat([PREFACE, CLIENT_SETTINGS, REQUEST, data]);
      await stream.until(() => Buffer.concat(old.echoed).length >= expected.length);
      expect(Buffer.concat(old.echoed).equals(expected)).toBe(true);
      stream.socket.destroy();
    } finally {
      tunnel.close();
    }
  });
});
