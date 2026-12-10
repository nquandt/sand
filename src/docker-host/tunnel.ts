/**
 * sand-docker-tunnel: the Docker tunnel client in a cloud sandbox (docs/docker-design.md, section 4, "Slice 4:
 * decisions").
 *
 * It listens on 127.0.0.1:2375 (DOCKER_HOST=tcp://127.0.0.1:2375). Each TCP connection opens one WebSocket to the
 * control plane, `GET <control>/docker/v1/2375`, and the control plane connects it to the broker in the Docker host of
 * the sandbox. The sandbox holds no credential for the tunnel: with the credentials outside, the egress proxy adds the
 * sandbox token (the token file has "outside"). With the token in the sandbox, the client sends it.
 *
 * The messages on the WebSocket (src/control/docker-tunnel.ts): binary is data; the text "eof" is a half-close; the
 * text "ready" tells that the port is connected; the text "error <message>" tells why it is not.
 *
 * `dial(port)` opens one such connection to any port. The program is also the port forwarder of slice 3
 * (src/docker-broker/forwarder.ts) in a cloud sandbox: `tunnelDial` is its `Dial`. A route goes through the tunnel to
 * the container port of its container (`/docker/v1/<container port>?container=<id>`), and `PortsPoller` asks the
 * broker for the published ports through the tunnel (`GET /sand/ports` on the port 2375). The poll is passive
 * (`?passive=1`): it does not make or start the Docker host, and it is not a use of it (the idle stop stays). It
 * starts at the start of the program and after each Docker connection that gets an answer; it stops when the Docker
 * host does not answer (it is stopped or gone). The routes stay until the next answer.
 *
 * The file uses only Bun, the built-in modules, forwarder.ts, names.ts, relay.ts and dial.ts. The base image has it as
 * a compiled program, /usr/local/bin/sand-docker-tunnel. The control plane starts it (DOCKER_TUNNEL_START in
 * src/control/docker-host.ts).
 *
 * The relay mode (relay.ts, docs/docker-design.md, "The tunnel through a relay in the VNet (design)", slice 1): when the
 * control plane answers "relay" to `POST /docker/v1/connect`, each connection goes through `sand-iroh connect` and the
 * relay instead of a WebSocket to the control plane. The exec tunnel stays the default and the fallback.
 *
 * Settings (environment):
 * - SAND_DOCKER_TUNNEL_LISTEN: "<host>:<port>" (default 127.0.0.1:2375). Only a loopback address is allowed.
 * - SAND_DOCKER_TUNNEL_PORT: the port in the Docker host (default 2375, the broker).
 * - SAND_PORTS_LISTEN: the addresses of the published ports (commas; default "127.0.0.1,::1"). "off": no forwarder.
 * - SAND_NAMES: "0" turns off the router of the names (slice 3b): https://<name>.sand.localhost on ports 80 and 443,
 *   through the tunnel as the routes of the ports. SAND_NAMES_CA_DIR: its authority (default /state/sand/names-ca).
 * - SAND_TOKEN_FILE: the token file (default $HOME/.sand/token).
 * - SAND_IROH: the relay tool (default /usr/local/bin/sand-iroh; not there: exec only). SAND_IROH_KEY: its key file.
 * - SAND_DOCKER_RELAY: "0" never asks for the relay mode.
 */

import { mkdirSync, readFileSync, watch } from "node:fs";
import { dirname } from "node:path";
import { Duplex } from "node:stream";
import { applyNames, Forwarder, Router, routesOf, type Dial, type PortsAnswer } from "../docker-broker/forwarder.ts";
import { AUTHORITY_DIR } from "../docker-broker/names.ts";
import { RelayTunnel } from "./relay.ts";

export const BROKER_PORT = 2375;
const READY = "ready";
const EOF = "eof";
const ERROR = "error ";
/** Stop the reads of a TCP connection while the WebSocket has this much data to send. */
const HIGH_WATER = 4 * 1024 * 1024;

export interface TunnelAddress {
  /** The address of the control plane (line 1 of the token file). */
  base: string;
  /** The sandbox token. Null: the egress proxy adds it ("outside"). */
  token: string | null;
}

/** The token file of the sandbox (SAND_TOKEN_FILE, else $HOME/.sand/token). */
export function tokenFilePath(): string {
  return process.env.SAND_TOKEN_FILE || `${process.env.HOME || "/state/home"}/.sand/token`;
}

/** Read the token file: line 1 is the address of the control plane, line 2 the token or "outside". */
export function readTokenFile(path = tokenFilePath()): TunnelAddress {
  const [base = "", token = ""] = readFileSync(path, "utf8").split("\n").map((line) => line.trim());
  if (!/^https?:\/\//.test(base)) throw new Error(`the token file ${path} has no control plane address`);
  return { base: base.replace(/\/+$/, ""), token: token && token !== "outside" ? token : null };
}

/** The options of one connection: see src/control/docker-tunnel.ts. */
export interface DialOptions {
  /** Only a Docker host that runs now; not a use of it (the poll of the ports). */
  passive?: boolean;
  /** The ID of a container: the port is a container port of it (a route of the forwarder). */
  container?: string;
}

export function tunnelUrl(base: string, port: number, options: DialOptions = {}): string {
  const query = new URLSearchParams();
  if (options.passive) query.set("passive", "1");
  if (options.container) query.set("container", options.container);
  const text = query.toString();
  return `${base.replace(/^http/, "ws")}/docker/v1/${port}${text ? `?${text}` : ""}`;
}

/** Open a connection to a port of the Docker host (the exec tunnel, or the relay). */
export type Dialer = (port: number, options?: DialOptions) => Promise<TunnelConnection>;

/** The exec tunnel as a Dialer. */
export function execDialer(address: () => TunnelAddress = () => readTokenFile()): Dialer {
  return (port, options = {}) => dial(port, address(), options);
}

/** One connection through the tunnel. */
export interface TunnelConnection {
  write(data: Uint8Array): void;
  /** The end of the data to the port (a half-close). */
  end(): void;
  close(): void;
  /** Data from the port. */
  ondata: (data: Uint8Array) => void;
  /** The port ended its data. */
  onend: () => void;
  /**
   * The connection is closed. `error`: the reason, if it failed. Set it after `ondata` and `onend`: the events of the
   * connection wait until it is set (they can come before the caller has the connection).
   */
  onclose: (error?: string) => void;
  /** Bytes that wait for the WebSocket. */
  readonly buffered: number;
}

/**
 * Open a connection to a port in the Docker host of this sandbox. The promise resolves when the WebSocket is open; the
 * control plane can still refuse the port: then `onclose` gets the reason.
 */
export function dial(port: number, address: TunnelAddress = readTokenFile(), options: DialOptions = {}): Promise<TunnelConnection> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = address.token ? { authorization: `Bearer ${address.token}` } : {};
    // Bun accepts headers in the second argument. The browser type does not know this.
    const socket = new WebSocket(tunnelUrl(address.base, port, options), { headers } as never);
    socket.binaryType = "arraybuffer";
    let open = false;
    let closed = false;
    let failure: string | undefined;
    let closeHandler: (error?: string) => void = () => undefined;
    let attached = false;
    const pending: (() => void)[] = [];
    const deliver = (event: () => void) => (attached ? event() : void pending.push(event));
    const connection: TunnelConnection = {
      write: (data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data);
      },
      end: () => {
        if (socket.readyState === WebSocket.OPEN) socket.send(EOF);
      },
      close: () => {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
      },
      ondata: () => undefined,
      onend: () => undefined,
      get onclose() {
        return closeHandler;
      },
      set onclose(handler) {
        closeHandler = handler;
        attached = true;
        for (const event of pending.splice(0)) event();
      },
      get buffered() {
        return socket.bufferedAmount;
      },
    };
    socket.onopen = () => {
      open = true;
      resolve(connection);
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") {
        const data = new Uint8Array(event.data as ArrayBuffer);
        return deliver(() => connection.ondata(data));
      }
      if (event.data === EOF) deliver(() => connection.onend());
      else if (event.data.startsWith(ERROR)) failure = event.data.slice(ERROR.length);
      // READY: nothing to do; the data can pass before it.
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (closed) return;
      closed = true;
      if (!open) {
        reject(new Error(`the Docker tunnel to ${address.base} failed (${event.reason || event.code}); is the sandbox token valid?`));
        return;
      }
      const reason = failure ?? (event.code === 1000 ? undefined : event.reason || `code ${event.code}`);
      deliver(() => closeHandler(reason));
    };
  });
}

/** A tunnel connection as a stream of Node (the `Dial` of the forwarder). */
export function duplexOf(connection: TunnelConnection): Duplex {
  let ended = false;
  const stream = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      connection.write(new Uint8Array(chunk));
      // Wait while the WebSocket has much data to send.
      const wait = () => (connection.buffered < HIGH_WATER || stream.destroyed ? callback() : setTimeout(wait, 5));
      wait();
    },
    final(callback) {
      connection.end();
      callback();
    },
    destroy(error, callback) {
      connection.close();
      callback(error);
    },
  });
  const end = () => {
    if (ended) return;
    ended = true;
    stream.push(null);
  };
  connection.ondata = (data) => void stream.push(Buffer.from(data));
  connection.onend = end;
  connection.onclose = (error) => {
    if (error) return void stream.destroy(new Error(error));
    end();
    if (!stream.writableEnded) stream.end();
  };
  return stream;
}

/** The `Dial` of the forwarder in a cloud sandbox: the container port of the container, through the tunnel. */
export function tunnelDial(address: () => TunnelAddress = () => readTokenFile(), dialer: Dialer = execDialer(address)): Dial {
  return async (target) => duplexOf(await dialer(target.port, { container: target.id }));
}

/**
 * One long poll of the broker through the tunnel, `GET /sand/ports` on a passive connection (see the top of the file).
 * The answer of the broker has a Content-Length.
 */
export async function fetchPortsThrough(address: TunnelAddress, applied: string, waitMs: number, dialer?: Dialer): Promise<PortsAnswer> {
  const connection = dialer ? await dialer(BROKER_PORT, { passive: true }) : await dial(BROKER_PORT, address, { passive: true });
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    let done = false;
    const finish = (error: Error | null, answer?: PortsAnswer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.close();
      if (error) reject(error);
      else resolve(answer!);
    };
    const timer = setTimeout(() => finish(new Error("no answer")), waitMs + 15_000);
    const parse = (complete: boolean) => {
      const head = received.indexOf("\r\n\r\n");
      if (head < 0) return complete ? finish(new Error("the answer has no HTTP head")) : undefined;
      const lines = received.subarray(0, head).toString().split("\r\n");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")?.[1]);
      const length = Number(lines.find((line) => /^content-length:/i.test(line))?.split(":")[1]?.trim() ?? Number.NaN);
      const body = received.subarray(head + 4);
      if (Number.isFinite(length) ? body.length < length : !complete) return complete ? finish(new Error("the answer is not complete")) : undefined;
      const text = (Number.isFinite(length) ? body.subarray(0, length) : body).toString();
      if (status !== 200) return finish(new Error(`status ${status || "?"}: ${text.slice(0, 200)}`));
      try {
        finish(null, JSON.parse(text) as PortsAnswer);
      } catch (error) {
        finish(error as Error);
      }
    };
    connection.ondata = (data) => {
      received = Buffer.concat([received, data]);
      parse(false);
    };
    connection.onend = () => parse(true);
    connection.onclose = (error) => (error ? finish(new Error(error)) : parse(true));
    const path = `/sand/ports?applied=${encodeURIComponent(applied)}&wait=${waitMs}`;
    connection.write(new TextEncoder().encode(`GET ${path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n`));
  });
}

/**
 * Wait until the token file can be read (or the signal aborts). The control plane starts the tunnel client at the
 * create of a cloud sandbox, before `sand` writes the token: the client waits for the file (a watch of its folder, no
 * timer) instead of a poll that fails with ENOENT. A file that is still being written (no address yet) is waited for too.
 */
export async function waitForTokenFile(path = tokenFilePath(), signal?: AbortSignal): Promise<void> {
  const ready = () => {
    try {
      readTokenFile(path);
      return true;
    } catch {
      return false;
    }
  };
  if (ready() || signal?.aborted) return;
  mkdirSync(dirname(path), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      watcher.close();
      signal?.removeEventListener("abort", stop);
      if (error) reject(error);
      else resolve();
    };
    const stop = () => finish();
    const watcher = watch(dirname(path), () => {
      if (ready()) finish();
    });
    watcher.on("error", (error) => finish(error));
    signal?.addEventListener("abort", stop, { once: true });
    // Written between the first look and the watch.
    if (ready()) finish();
  });
}

/**
 * The poll of the published ports in a cloud sandbox (see the top of the file). `poke()`: a Docker connection got an
 * answer, thus the Docker host runs: poll (again).
 */
export class PortsPoller {
  private active = true;
  private wake: (() => void) | null = null;
  /** The number of pokes: a poke during a poll that fails is not lost (the poll does not stop after it). */
  private pokes = 0;
  private applied = "";

  constructor(
    private readonly options: {
      forwarder: Forwarder;
      /** The router of the names (slice 3b), and the folder of its authority. */
      router?: Router;
      authorityDir?: string;
      address: () => TunnelAddress;
      /** The connections (default: the exec tunnel). */
      dialer?: Dialer;
      /** Each answer of the broker (the relay mode counts the containers in it). */
      onAnswer?: (answer: PortsAnswer) => void;
      hosts?: string[];
      /** The wait of the long poll (at most 5 seconds in the broker). */
      waitMs?: number;
      retryMs?: number;
      /** The failures in sequence before the poll stops. */
      failures?: number;
      log?: (line: string) => void;
      /** Resolves when `address` can answer (the token file is there): the first poll waits for it. */
      ready?: (signal?: AbortSignal) => Promise<void>;
    },
  ) {}

  poke(): void {
    this.pokes += 1;
    this.active = true;
    this.wake?.();
  }

  async run(signal?: AbortSignal): Promise<void> {
    const log = this.options.log ?? ((line: string) => console.error(line));
    let failures = 0;
    let lastError = "";
    const authority = { error: "" };
    await this.options.ready?.(signal);
    while (!signal?.aborted) {
      if (!this.active) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        this.wake = null;
        continue;
      }
      const pokes = this.pokes;
      try {
        const answer = await fetchPortsThrough(this.options.address(), this.applied, this.options.waitMs ?? 5000, this.options.dialer);
        this.options.onAnswer?.(answer);
        await this.options.forwarder.apply(routesOf(answer.ports, this.options.hosts));
        if (this.options.router) await applyNames(this.options.router, answer, this.options.authorityDir, log, authority);
        this.applied = `${answer.epoch}:${answer.version}`;
        failures = 0;
        lastError = "";
      } catch (error) {
        const message = (error as Error).message;
        if (message !== lastError) log(`sand-docker-ports: the broker does not answer: ${message}`);
        lastError = message;
        failures += 1;
        // The Docker host does not run: wait for the next Docker connection. The routes stay. A poke during this poll
        // (a Docker connection got an answer) means that it may run now: poll again, not wait for the next one.
        if (failures >= (this.options.failures ?? 3)) {
          failures = 0;
          if (this.pokes === pokes) this.active = false;
        } else await Bun.sleep(this.options.retryMs ?? 1000);
      }
    }
  }
}

/** An answer of the Docker API with the error, for a connection to the broker that cannot open. */
export function errorResponse(message: string): string {
  const body = JSON.stringify({ message: `sand: ${message}` });
  return `HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
}

/** The state of one TCP connection of the tunnel. */
interface Client {
  port: number;
  connection: TunnelConnection | null;
  /** Data from the client before the WebSocket is open. */
  early: Uint8Array[];
  /** The client ended its data before the WebSocket is open. */
  earlyEnd: boolean;
  /** Data to the client that its socket did not take yet. */
  queue: Uint8Array[];
  ending: boolean;
  received: boolean;
  closed: boolean;
}

type ClientSocket = Bun.Socket<Client>;

/** Write to the client with a queue: a write of Bun can take only a part of the data. */
function flush(socket: ClientSocket): void {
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
}

function send(socket: ClientSocket, data: Uint8Array): void {
  socket.data.queue.push(data);
  if (socket.data.queue.length === 1) flush(socket);
}

function endClient(socket: ClientSocket): void {
  if (socket.data.ending) return;
  socket.data.ending = true;
  if (socket.data.queue.length === 0) socket.shutdown();
}

/** The connection cannot open, or it failed. */
function fail(socket: ClientSocket, message: string, log: (line: string) => void): void {
  log(`port ${socket.data.port}: ${message}`);
  // The Docker CLI shows the message of an API error. A different port has no protocol for it.
  if (!socket.data.received && socket.data.port === BROKER_PORT && !socket.data.closed) {
    send(socket, new TextEncoder().encode(errorResponse(message)));
    endClient(socket);
    socket.data.closed = true;
    setTimeout(() => socket.end(), 1000);
  } else socket.terminate();
}

/** Open the WebSocket of one TCP connection, and connect the two. */
function open(socket: ClientSocket, dialer: Dialer, log: (line: string) => void, onUse?: () => void): void {
  let opening: Promise<TunnelConnection>;
  try {
    opening = dialer(socket.data.port);
  } catch (error) {
    return fail(socket, error instanceof Error ? error.message : String(error), log);
  }
  opening.then(
    (connection) => {
      const state = socket.data;
      if (state.closed) return connection.close();
      state.connection = connection;
      connection.ondata = (data) => {
        if (!state.received) onUse?.();
        state.received = true;
        send(socket, data);
      };
      connection.onend = () => endClient(socket);
      connection.onclose = (error) => {
        if (error) return fail(socket, error, log);
        endClient(socket);
      };
      for (const data of state.early.splice(0)) connection.write(data);
      if (state.earlyEnd) connection.end();
      socket.resume();
    },
    (error: unknown) => fail(socket, error instanceof Error ? error.message : String(error), log),
  );
}

/** Wait until the WebSocket has sent most of its data, then read from the client again. */
function waitForRoom(socket: ClientSocket): void {
  const connection = socket.data.connection;
  if (!connection || socket.data.closed) return;
  if (connection.buffered < HIGH_WATER) socket.resume();
  else setTimeout(() => waitForRoom(socket), 5);
}

/** Listen on a loopback address and pipe each connection to the port in the Docker host. */
export function serveTunnel(options: {
  host?: string;
  port?: number;
  target?: number;
  address?: () => TunnelAddress;
  /** The connections (default: the exec tunnel to `address`). */
  dialer?: Dialer;
  log?: (line: string) => void;
  /** A connection to the broker got an answer (the Docker host runs). */
  onUse?: () => void;
}): Bun.TCPSocketListener<Client> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error(`the Docker tunnel listens only on a loopback address (given: ${host})`);
  }
  const address = options.address ?? (() => readTokenFile());
  const dialer = options.dialer ?? execDialer(address);
  const log = options.log ?? (() => undefined);
  return Bun.listen<Client>({
    hostname: host,
    port: options.port ?? BROKER_PORT,
    // A half-close of the client (the Docker CLI after an attach) must not close the connection.
    allowHalfOpen: true,
    socket: {
      open(socket) {
        socket.data = { port: options.target ?? BROKER_PORT, connection: null, early: [], earlyEnd: false, queue: [], ending: false, received: false, closed: false };
        open(socket, dialer, log, options.onUse);
      },
      data(socket, chunk) {
        const state = socket.data;
        const data = new Uint8Array(chunk);
        if (!state.connection) {
          state.early.push(data);
          // Read no more until the WebSocket is open.
          socket.pause();
          return;
        }
        state.connection.write(data);
        if (state.connection.buffered >= HIGH_WATER) {
          socket.pause();
          setTimeout(() => waitForRoom(socket), 5);
        }
      },
      drain(socket) {
        flush(socket);
      },
      end(socket) {
        if (socket.data.connection) socket.data.connection.end();
        else socket.data.earlyEnd = true;
      },
      close(socket) {
        socket.data.closed = true;
        socket.data.connection?.close();
      },
      error(socket) {
        socket.data.closed = true;
        socket.data.connection?.close();
      },
    },
  } as Bun.TCPSocketListenOptions<Client>);
}

if (import.meta.main) {
  const [host = "127.0.0.1", port = String(BROKER_PORT)] = (process.env.SAND_DOCKER_TUNNEL_LISTEN ?? "").split(":").filter(Boolean);
  const target = Number(process.env.SAND_DOCKER_TUNNEL_PORT || BROKER_PORT);
  const listen = (process.env.SAND_PORTS_LISTEN || "127.0.0.1,::1").split(",").map((item) => item.trim()).filter(Boolean);
  const address = () => readTokenFile();
  const log = (line: string) => console.error(`sand-docker-tunnel: ${line}`);
  // The relay mode, if the control plane answers "relay" (relay.ts); else the exec tunnel.
  const relay = process.env.SAND_DOCKER_RELAY === "0" ? null : new RelayTunnel({ address, execDial: dial, key: process.env.SAND_IROH_KEY || undefined, log });
  const dialer: Dialer = relay ? (port, options) => relay.dial(port, options) : execDialer(address);
  const forwarder = listen.includes("off") ? null : new Forwarder({ dial: tunnelDial(address, dialer) });
  // The router of the names: the same dial (the container port of the container, through the tunnel).
  const router = forwarder && process.env.SAND_NAMES !== "0" ? new Router({ hosts: listen, dial: tunnelDial(address, dialer) }) : undefined;
  const authorityDir = process.env.SAND_NAMES_CA_DIR || AUTHORITY_DIR;
  const onAnswer = (answer: PortsAnswer) => relay?.noteContainers(answer.ports.length + (answer.names?.length ?? 0));
  const poller = forwarder ? new PortsPoller({ forwarder, router, authorityDir, address, dialer, onAnswer, hosts: listen, ready: (signal) => waitForTokenFile(tokenFilePath(), signal) }) : null;
  serveTunnel({ host, port: Number(port), target, dialer, onUse: () => poller?.poke(), log });
  console.log(`sand-docker-tunnel: ${host}:${port} goes to the port ${target} of the Docker host`);
  process.on("SIGTERM", () => {
    forwarder?.close();
    router?.close();
    relay?.close();
    process.exit(0);
  });
  if (poller) await poller.run();
}
