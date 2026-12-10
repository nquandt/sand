/**
 * sand-docker-ports: the port forwarder in a sandbox (docs/docker-design.md, section 3). The agent publishes a port
 * (`docker run -p 5432:5432`, Compose `ports:`, Testcontainers); the broker records it and does not open it on the
 * engine host. This program asks the broker for the published ports of the running containers (`GET /sand/ports`, a
 * long poll), listens on 127.0.0.1:<host port> (and [::1]) for each, and pipes each connection to the container.
 * When a container stops or goes away, it stops listening on its ports.
 *
 * The connection to the container is a function (`Dial`). On the Docker backend it connects to the address of the
 * container on the sandbox network. Another backend can connect through a tunnel instead.
 *
 * The route table is generic: a route has the address to listen on, the target, and the names of the target (the
 * container, and the Compose service and project).
 *
 * The router (slice 3b, names.ts): the forwarder also listens on 127.0.0.1:80 and :443 (and [::1]). It sends
 * http://<name>.sand.localhost (by the Host header) and https://<name>.sand.localhost (by the server name of TLS)
 * to the port of the container for its names. TLS ends at the router: the container gets plain HTTP. The
 * certificates come from the certificate authority of the names, which only permits `sand.localhost`. A container
 * that publishes host port 80 or 443 has that port: the router does not listen on it then.
 *
 * The file uses only Bun, the built-in modules and names.ts, thus it compiles alone (as broker.ts).
 *
 * `sand-docker-ports ca` makes the certificate authority of the names if it is not there, and writes its certificate
 * (Sand runs it at each start of the sandbox, then adds the certificate to the system list).
 *
 * Settings (environment):
 * - SAND_PORTS_BROKER: the broker, "tcp://<host>:<port>". Default: DOCKER_HOST.
 * - SAND_PORTS_LISTEN: the addresses to listen on (commas). Default "127.0.0.1,::1".
 * - SAND_NAMES: "0" turns the router off.
 * - SAND_NAMES_CA_DIR: the folder of the certificate authority of the names. Default /state/sand/names-ca.
 */
import { connect, createServer, type Server, type Socket } from "node:net";
import { request } from "node:http";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import type { NameEntry, PortEntry } from "./broker.ts";
import { AUTHORITY_DIR, Certificates, isSandName, makeAuthority, NAME_SUFFIX, serverName } from "./names.ts";

/** One route: listen on `listen`, and pipe each connection to `target`. */
export interface Route {
  listen: { host: string; port: number };
  target: { container: string; id: string; address: string; port: number; protocol: string };
  names: { container: string; service?: string; project?: string };
}

/** The connection to the target of a route: a socket, or another stream (for example a tunnel). */
export type Dial = (target: Route["target"]) => Duplex | Promise<Duplex>;

/** The Docker backend: the container on the sandbox network, by its address (else by its name). */
export const dialNetwork: Dial = (target) => connect({ host: target.address || target.container, port: target.port, allowHalfOpen: true });

/** The routes of the published ports. Only TCP: the forwarder does not forward UDP. */
export function routesOf(entries: PortEntry[], hosts: string[] = ["127.0.0.1"]): Route[] {
  return entries
    .filter((entry) => entry.protocol === "tcp")
    .flatMap((entry) =>
      hosts.map((host) => ({
        listen: { host, port: entry.hostPort },
        target: { container: entry.container, id: entry.id, address: entry.address, port: entry.containerPort, protocol: entry.protocol },
        names: { container: entry.container, ...(entry.service ? { service: entry.service } : {}), ...(entry.project ? { project: entry.project } : {}) },
      })),
    );
}

function routeKey(route: Route): string {
  return `${route.listen.host}|${route.listen.port}`;
}

interface Listener {
  route: Route;
  server: Server | null;
  sockets: Set<Duplex>;
  /** The error of the last listen, logged one time. */
  failed?: string;
}

export interface ForwarderOptions {
  dial?: Dial;
  log?: (line: string) => void;
}

/** The listeners of a route table. `apply` makes the listeners match a new table. */
export class Forwarder {
  private readonly listeners = new Map<string, Listener>();
  private readonly dial: Dial;
  private readonly log: (line: string) => void;

  constructor(options: ForwarderOptions = {}) {
    this.dial = options.dial ?? dialNetwork;
    this.log = options.log ?? ((line) => console.error(line));
  }

  /** The routes that listen now. */
  routes(): Route[] {
    return [...this.listeners.values()].filter((listener) => listener.server).map((listener) => listener.route);
  }

  async apply(routes: Route[]): Promise<void> {
    const wanted = new Map(routes.map((route) => [routeKey(route), route]));
    for (const [key, listener] of this.listeners) {
      const route = wanted.get(key);
      if (!route) this.stop(key, listener);
      else if (route.target.id !== listener.route.target.id) {
        // Another container on the same port: the connections to the old one end.
        this.dropConnections(listener);
        listener.route = route;
      } else listener.route = route;
    }
    for (const [key, route] of wanted) {
      const listener = this.listeners.get(key) ?? { route, server: null, sockets: new Set<Duplex>() };
      this.listeners.set(key, listener);
      if (!listener.server) await this.listen(listener);
    }
  }

  close(): void {
    for (const [key, listener] of this.listeners) this.stop(key, listener);
  }

  private listen(listener: Listener): Promise<void> {
    const { host, port } = listener.route.listen;
    return new Promise((resolve) => {
      const server = createServer({ allowHalfOpen: true }, (client) => this.connection(listener, client));
      server.once("error", (error: NodeJS.ErrnoException) => {
        // [::1] with no IPv6 is not an error to log.
        if (error.code !== "EADDRNOTAVAIL" && error.code !== "EAFNOSUPPORT" && listener.failed !== error.code) {
          this.log(`sand-docker-ports: cannot listen on ${host}:${port}: ${error.message}`);
        }
        listener.failed = error.code;
        resolve();
      });
      server.listen(port, host, () => {
        listener.server = server;
        listener.failed = undefined;
        this.log(`sand-docker-ports: ${host}:${port} -> ${listener.route.names.container}:${listener.route.target.port}`);
        resolve();
      });
    });
  }

  private connection(listener: Listener, client: Socket): void {
    listener.sockets.add(client);
    const route = listener.route;
    let upstream: Duplex | null = null;
    const close = () => {
      client.destroy();
      upstream?.destroy();
      listener.sockets.delete(client);
      if (upstream) listener.sockets.delete(upstream);
    };
    client.on("error", close);
    client.on("close", close);
    // The data before the connection to the target: Bun loses the data of a socket that has no reader (also when it is
    // paused), and a dial through a tunnel takes some time. A client of a database speaks first.
    const early: Buffer[] = [];
    let earlyEnd = false;
    const keep = (chunk: Buffer) => void early.push(chunk);
    const ended = () => void (earlyEnd = true);
    client.on("data", keep);
    client.once("end", ended);
    Promise.resolve()
      .then(() => this.dial(route.target))
      .then((stream) => {
        upstream = stream;
        if (client.destroyed) return close();
        listener.sockets.add(stream);
        stream.on("error", close);
        stream.on("close", close);
        client.off("data", keep);
        client.off("end", ended);
        for (const chunk of early.splice(0)) stream.write(chunk);
        if (earlyEnd) stream.end();
        else client.pipe(stream);
        stream.pipe(client);
      })
      .catch((error: unknown) => {
        this.log(`sand-docker-ports: cannot connect to ${route.names.container}:${route.target.port}: ${(error as Error).message}`);
        close();
      });
  }

  private dropConnections(listener: Listener): void {
    for (const socket of listener.sockets) socket.destroy();
    listener.sockets.clear();
  }

  private stop(key: string, listener: Listener): void {
    listener.server?.close();
    if (listener.server) this.log(`sand-docker-ports: stop ${listener.route.listen.host}:${listener.route.listen.port}`);
    this.dropConnections(listener);
    this.listeners.delete(key);
  }
}

/** One name of the router: http(s)://<host> goes to `target`. */
export interface WebRoute {
  host: string;
  target: Route["target"];
  names: Route["names"];
}

/** The routes of the names. Two containers with one name: the first one (the broker sorts them) has it. */
export function webRoutesOf(entries: NameEntry[]): WebRoute[] {
  const seen = new Set<string>();
  const routes: WebRoute[] = [];
  for (const entry of entries) {
    for (const host of entry.names) {
      if (seen.has(host) || !isSandName(host)) continue;
      seen.add(host);
      routes.push({
        host,
        target: { container: entry.container, id: entry.id, address: entry.address, port: entry.port, protocol: "tcp" },
        names: { container: entry.container, ...(entry.service ? { service: entry.service } : {}), ...(entry.project ? { project: entry.project } : {}) },
      });
    }
  }
  return routes;
}

/** The end of an HTTP request head (LF or CRLF lines). */
function hasHead(data: Buffer): boolean {
  return /\r?\n\r?\n/.test(data.toString("latin1"));
}

/** The host of the Host header, with no port, in lower case ("" if there is none). */
export function hostHeader(head: Buffer): string {
  const value = /^host:[ \t]*([^\r\n]*)/im.exec(head.toString("latin1"))?.[1]?.trim().toLowerCase() ?? "";
  const host = value.startsWith("[") ? value.slice(0, value.indexOf("]") + 1) : value.split(":")[0]!;
  return host.replace(/\.$/, "");
}

/** Read from a stream until `done(data)` is true; then the stream pauses. */
function readUntil(stream: Duplex, done: (data: Buffer) => boolean, timeoutMs = 10_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.pause();
      if (error) reject(error);
      else resolve(data);
    };
    const onData = (chunk: Buffer) => {
      data = Buffer.concat([data, Buffer.from(chunk)]);
      if (done(data) || data.length > 64 * 1024) finish();
    };
    const onEnd = () => finish(new Error("the connection ended"));
    const timer = setTimeout(() => finish(new Error("no request")), timeoutMs);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.resume();
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export interface RouterOptions {
  dial?: Dial;
  log?: (line: string) => void;
  /** The addresses to listen on. Default 127.0.0.1. */
  hosts?: string[];
  /** The ports (0: a free port, for the tests). Default 80 and 443. */
  httpPort?: number;
  httpsPort?: number;
}

/**
 * The router of the names: on port 80 by the Host header, on port 443 by the server name of TLS. A connection on
 * port 443 goes first to the router, which reads the server name and makes the certificate of the name (at the first
 * use), and then to a TLS server on 127.0.0.1 (a free port) that has the certificates (Bun does not call SNICallback;
 * `addContext` works).
 */
export class Router {
  private table = new Map<string, WebRoute>();
  private readonly listeners = new Map<string, { server: Server | null; failed?: string }>();
  private readonly sockets = new Set<Duplex>();
  private readonly added = new Map<string, string>();
  private readonly dial: Dial;
  private readonly log: (line: string) => void;
  private readonly hosts: string[];
  private readonly httpPort: number;
  private readonly httpsPort: number;
  private certificates: Certificates | null = null;
  private tls: TlsServer | null = null;
  private tlsPort = 0;

  constructor(options: RouterOptions = {}) {
    this.dial = options.dial ?? dialNetwork;
    this.log = options.log ?? ((line) => console.error(line));
    this.hosts = options.hosts ?? ["127.0.0.1"];
    this.httpPort = options.httpPort ?? 80;
    this.httpsPort = options.httpsPort ?? 443;
  }

  hasCertificates(): boolean {
    return this.certificates !== null;
  }

  /** Turn HTTPS on: the TLS server, with the certificate of `sand.localhost` for a connection with no known name. */
  async useCertificates(certificates: Certificates): Promise<void> {
    const cert = await certificates.certificate(NAME_SUFFIX);
    const server = createTlsServer({ key: certificates.key, cert }, (socket) => this.onTls(socket));
    server.on("error", (error) => this.log(`sand-docker-ports: the TLS server: ${error.message}`));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    this.tlsPort = (server.address() as { port: number }).port;
    this.tls = server;
    this.certificates = certificates;
    this.added.set(NAME_SUFFIX, cert);
  }

  /** The names that route now. */
  names(): string[] {
    return [...this.table.keys()];
  }

  /** The port of a listener (for the tests): "http" or "https" on a host. */
  port(kind: "http" | "https", host = this.hosts[0]!): number | undefined {
    const server = this.listeners.get(`${host}|${kind}`)?.server;
    const address = server?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }

  /** Use a new table of names. `taken`: the host ports of the published ports (a published port 80 or 443 wins). */
  async apply(routes: WebRoute[], taken: Set<number> = new Set()): Promise<void> {
    this.table = new Map(routes.map((route) => [route.host, route]));
    const kinds: Array<["http" | "https", number]> = [["http", this.httpPort]];
    if (this.tls) kinds.push(["https", this.httpsPort]);
    for (const host of this.hosts) {
      for (const [kind, port] of kinds) {
        const key = `${host}|${kind}`;
        const listener = this.listeners.get(key);
        if (port !== 0 && taken.has(port)) {
          if (listener?.server) {
            listener.server.close();
            this.log(`sand-docker-ports: ${host}:${port} is a published port now: the router stops on it`);
          }
          this.listeners.delete(key);
          continue;
        }
        if (listener?.server) continue;
        await this.listen(key, host, port, kind);
      }
    }
  }

  close(): void {
    for (const listener of this.listeners.values()) listener.server?.close();
    this.listeners.clear();
    this.tls?.close();
    this.tls = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.certificates?.close();
  }

  private listen(key: string, host: string, port: number, kind: "http" | "https"): Promise<void> {
    const listener = this.listeners.get(key) ?? { server: null };
    this.listeners.set(key, listener);
    return new Promise((resolve) => {
      const server = createServer({ allowHalfOpen: true }, (client) => (kind === "http" ? this.onHttp(client) : this.onHttps(client)));
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EADDRNOTAVAIL" && error.code !== "EAFNOSUPPORT" && listener.failed !== error.code) {
          this.log(`sand-docker-ports: the router cannot listen on ${host}:${port}: ${error.message}`);
        }
        listener.failed = error.code;
        resolve();
      });
      server.listen(port, host, () => {
        listener.server = server;
        listener.failed = undefined;
        this.log(`sand-docker-ports: ${kind}://*.${NAME_SUFFIX} on ${host}:${(server.address() as { port: number }).port}`);
        resolve();
      });
    });
  }

  private track(stream: Duplex): void {
    this.sockets.add(stream);
    stream.once("close", () => this.sockets.delete(stream));
  }

  private onHttp(client: Socket): void {
    this.track(client);
    client.on("error", () => client.destroy());
    readUntil(client, hasHead)
      .then((head) => {
        const host = hostHeader(head);
        const route = this.table.get(host);
        if (route) this.join(client, route, head);
        else this.page(client, host);
      })
      .catch(() => client.destroy());
  }

  private onHttps(client: Socket): void {
    this.track(client);
    client.on("error", () => client.destroy());
    readUntil(client, (data) => serverName(data) !== undefined)
      .then(async (hello) => {
        const name = serverName(hello);
        if (name && isSandName(name) && this.certificates && this.tls) {
          const cert = await this.certificates.certificate(name);
          if (this.added.get(name) !== cert) {
            this.tls.addContext(name, { key: this.certificates.key, cert });
            this.added.set(name, cert);
          }
        }
        const inner = connect({ host: "127.0.0.1", port: this.tlsPort, allowHalfOpen: true });
        this.track(inner);
        const close = () => {
          client.destroy();
          inner.destroy();
        };
        inner.on("error", close);
        inner.on("close", close);
        client.on("close", close);
        inner.write(hello);
        client.pipe(inner);
        inner.pipe(client);
        client.resume();
      })
      .catch((error: unknown) => {
        this.log(`sand-docker-ports: an HTTPS connection: ${(error as Error).message}`);
        client.destroy();
      });
  }

  private onTls(socket: TLSSocket): void {
    this.track(socket);
    socket.on("error", () => socket.destroy());
    const name = (socket.servername || "").toLowerCase();
    const route = this.table.get(name);
    if (route) return this.join(socket, route, Buffer.alloc(0));
    readUntil(socket, hasHead)
      .then(() => this.page(socket, name))
      .catch(() => socket.destroy());
  }

  /** Pipe a connection to the container of a route. `first`: the bytes that the router read already. */
  private join(client: Duplex, route: WebRoute, first: Buffer): void {
    let upstream: Duplex | null = null;
    const close = () => {
      client.destroy();
      upstream?.destroy();
    };
    client.on("close", close);
    // The data that comes during the dial: Bun loses the data of a socket that has no reader (as in connection()).
    const early: Buffer[] = first.length > 0 ? [first] : [];
    let earlyEnd = false;
    const keep = (chunk: Buffer) => void early.push(chunk);
    const ended = () => void (earlyEnd = true);
    client.on("data", keep);
    client.once("end", ended);
    Promise.resolve()
      .then(() => this.dial(route.target))
      .then((stream) => {
        upstream = stream;
        this.track(stream);
        if (client.destroyed) return close();
        stream.on("error", close);
        stream.on("close", close);
        client.off("data", keep);
        client.off("end", ended);
        for (const chunk of early.splice(0)) stream.write(chunk);
        if (earlyEnd) stream.end();
        else client.pipe(stream);
        stream.pipe(client);
      })
      .catch((error: unknown) => {
        this.log(`sand-docker-ports: cannot connect to ${route.names.container}:${route.target.port}: ${(error as Error).message}`);
        const text = `The container "${route.names.container}" does not answer on port ${route.target.port}. Set its port with the label sand.http.port.\n`;
        client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
      });
  }

  /** The page of an unknown name: the names of the sandbox (status 404; 200 for sand.localhost itself). */
  private page(client: Duplex, host: string): void {
    const known = host === NAME_SUFFIX;
    const items = [...this.table.values()]
      .map((route) => `<li><a href="https://${escapeHtml(route.host)}/">${escapeHtml(route.host)}</a> &rarr; ${escapeHtml(route.names.container)}:${route.target.port}</li>`)
      .join("\n");
    const body =
      `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${NAME_SUFFIX}</title></head><body>\n` +
      (known ? "" : `<p>No container has the name <b>${escapeHtml(host || "(no name)")}</b>.</p>\n`) +
      `<p>The names of the containers in this sandbox:</p>\n<ul>\n${items || "<li>(none)</li>"}\n</ul>\n</body></html>\n`;
    const status = known ? "200 OK" : "404 Not Found";
    client.end(`HTTP/1.1 ${status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  }
}

/** The answer of `GET /sand/ports`. */
export interface PortsAnswer {
  epoch: string;
  version: number;
  ports: PortEntry[];
  names?: NameEntry[];
}

export interface BrokerAddress {
  host: string;
  port: number;
}

export function brokerAddress(value: string | undefined): BrokerAddress {
  const match = /^tcp:\/\/([^:/]+):(\d+)\/?$/.exec(value ?? "");
  if (!match) throw new Error(`the broker must be "tcp://<host>:<port>" (SAND_PORTS_BROKER or DOCKER_HOST): "${value ?? ""}"`);
  return { host: match[1]!, port: Number(match[2]) };
}

/** One long poll of the broker. node:http, not fetch: no proxy variable applies. */
export function fetchPorts(broker: BrokerAddress, applied: string, waitMs: number): Promise<PortsAnswer> {
  return new Promise((resolve, reject) => {
    const path = `/sand/ports?applied=${encodeURIComponent(applied)}&wait=${waitMs}`;
    const req = request({ host: broker.host, port: broker.port, path, method: "GET", timeout: waitMs + 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}: ${text.slice(0, 200)}`));
        try {
          resolve(JSON.parse(text) as PortsAnswer);
        } catch (error) {
          reject(error as Error);
        }
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", reject);
    req.end();
  });
}

/** Ask the broker for the ports again and again, and apply them. Ends when `signal` aborts. */
/**
 * Give the names of an answer of `/sand/ports` to the router. HTTPS starts when the authority is in `authorityDir`. A
 * published host port 80 or 443 is the port of its container: the router does not take it. `state.error`: the last
 * error of the authority (one log line for each new error).
 */
export async function applyNames(
  router: Router,
  answer: PortsAnswer,
  authorityDir: string | undefined,
  log: (line: string) => void,
  state: { error: string },
): Promise<void> {
  if (!router.hasCertificates() && authorityDir) {
    try {
      const certificates = Certificates.open(authorityDir);
      if (certificates) await router.useCertificates(certificates);
    } catch (error) {
      const message = (error as Error).message;
      if (message !== state.error) log(`sand-docker-ports: no HTTPS for the names: ${message}`);
      state.error = message;
    }
  }
  const taken = new Set(answer.ports.filter((port) => port.protocol === "tcp").map((port) => port.hostPort));
  await router.apply(webRoutesOf(answer.names ?? []), taken);
}

export async function runForwarder(options: {
  broker: BrokerAddress;
  forwarder: Forwarder;
  hosts?: string[];
  waitMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** The router of the names, and the folder of their certificate authority (HTTPS starts when it is there). */
  router?: Router;
  authorityDir?: string;
}): Promise<void> {
  const log = options.log ?? ((line: string) => console.error(line));
  let applied = "";
  let lastError = "";
  const authority = { error: "" };
  while (!options.signal?.aborted) {
    try {
      const answer = await fetchPorts(options.broker, applied, options.waitMs ?? 2000);
      await options.forwarder.apply(routesOf(answer.ports, options.hosts));
      if (options.router) await applyNames(options.router, answer, options.authorityDir, log, authority);
      applied = `${answer.epoch}:${answer.version}`;
      lastError = "";
    } catch (error) {
      const message = (error as Error).message;
      if (message !== lastError) log(`sand-docker-ports: the broker does not answer: ${message}`);
      lastError = message;
      await Bun.sleep(1000);
    }
  }
  options.forwarder.close();
  options.router?.close();
}

if (import.meta.main && process.argv[2] === "ca") {
  // The certificate authority of the names: make it if it is not there, and write its certificate.
  process.stdout.write(makeAuthority(process.env.SAND_NAMES_CA_DIR || AUTHORITY_DIR));
  process.exit(0);
} else if (import.meta.main) {
  const broker = brokerAddress(process.env.SAND_PORTS_BROKER || process.env.DOCKER_HOST);
  const hosts = (process.env.SAND_PORTS_LISTEN || "127.0.0.1,::1").split(",").map((host) => host.trim()).filter(Boolean);
  const forwarder = new Forwarder();
  const router = process.env.SAND_NAMES === "0" ? undefined : new Router({ hosts });
  const controller = new AbortController();
  process.on("SIGTERM", () => {
    forwarder.close();
    router?.close();
    process.exit(0);
  });
  console.error(`sand-docker-ports: broker ${broker.host}:${broker.port}`);
  await runForwarder({ broker, forwarder, hosts, router, authorityDir: process.env.SAND_NAMES_CA_DIR || AUTHORITY_DIR, signal: controller.signal });
}
