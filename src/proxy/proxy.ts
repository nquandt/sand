/**
 * sand-proxy: the local egress proxy of a Docker sandbox with the credentials outside
 * (see docs/agent-identity.md). It runs in a second container (the proxy container)
 * on the private network of the sandbox, with the network name "sand-proxy". This program
 * holds the sandbox token; the sandbox does not. The requests of the sandbox come here in two ways:
 *
 * - The control path: a plain HTTP request to the proxy itself (for example
 *   `POST http://sand-proxy:3128/gateway/v1/messages`). The settings of the harnesses, the
 *   Git proxy address and IDENTITY_ENDPOINT in the sandbox point here. The proxy sends the
 *   request to the control plane (`control` in rules.json) over HTTPS, with the headers of
 *   the rule for the control plane host. The proxy sends only the paths that have a rule
 *   ("/gateway/*", "/git/*", "/bridge/*", "/github/v1/*", "/relay/*", GET "/identity/token"). A different path gets 403,
 *   with no token.
 * - The HTTP proxy (HTTPS_PROXY), for the other hosts:
 *
 * - A request to a host with a rule: the proxy reads it (with a certificate of its
 *   own certificate authority), sets the headers of the rule (the sandbox token), and
 *   sends it to the host, or to the forward address of the rule. A CONNECT to such a host
 *   is permitted only on port 443.
 * - A request to a different host: the proxy sends the bytes on, and it does not read them.
 *   This applies also to the control plane host: the proxy reads its requests only on the control path.
 * - The egress mode (SAND_PROXY_EGRESS, see ProxyEgress): with "deny" or "allow-list", a request to a host
 *   that the mode does not permit gets 403.
 *
 * The base image has this file (/usr/local/lib/sand/proxy.ts) and Bun. The file
 * uses only Bun and the built-in modules, thus it runs with no other file of sand.
 *
 * Files in the folder of the proxy (SAND_PROXY_DIR, default /proxy, a Docker volume):
 * - ca.key, ca.crt: the certificate authority. The proxy makes it at the first start.
 *   The sandbox gets ca.crt only.
 * - rules.json: the rules with the sandbox token. `sand` writes it (see RulesFile).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, connect, isIP, type Socket } from "node:net";
import { join } from "node:path";

/** One rule. The same format as RequestRule in src/contract/backend.ts. */
export interface ProxyRule {
  host: string;
  scheme?: "http" | "https";
  /** Not there: the default port of the scheme. */
  port?: number;
  /** Not there: all paths. A last "*" matches all text that follows. */
  path?: string;
  /** Not there: all methods. */
  methods?: string[];
  headers: Record<string, string>;
  forward?: { host: string; scheme?: "http" | "https"; path: string };
}

/** The format of rules.json. */
export interface RulesFile {
  /** The names of the headers that tell the forward path the original host and target. */
  forwardHeaders: { host: string; target: string };
  rules: ProxyRule[];
  /** The address of the control plane, for example "https://control.example". The control path sends its requests there. */
  control?: string;
  /**
   * More hosts ("name" or "*.domain") that the modes "deny" and "allow-list" let out, with no rule: the public feeds
   * and the content hosts of the feeds of the sandbox (docs/package-feeds.md). The control plane gives them.
   */
  allowHosts?: string[];
}

/**
 * The egress mode of the sandbox: the same as EgressPolicy in src/contract/types.ts. It is fixed for
 * the proxy container (SAND_PROXY_EGRESS). "open": each host. "deny": only the hosts with rules.
 * "allow-list": the hosts with rules and `allowHosts` ("name" or "*.domain").
 */
export interface ProxyEgress {
  mode: "open" | "deny" | "allow-list";
  allowHosts: string[];
}

export const OPEN_EGRESS: ProxyEgress = { mode: "open", allowHosts: [] };

/** The file in the proxy folder that tells the mode that the proxy applies. The Docker backend reads it. */
export const EGRESS_FILE = "egress";

/** Read SAND_PROXY_EGRESS. A value that is not valid stops the proxy: a wrong value must not open the egress. */
export function parseEgress(value: string | undefined): ProxyEgress {
  if (value === undefined || value === "") return OPEN_EGRESS;
  const egress = JSON.parse(value) as Partial<ProxyEgress>;
  const hosts = egress.allowHosts ?? [];
  if (
    (egress.mode !== "open" && egress.mode !== "deny" && egress.mode !== "allow-list") ||
    !Array.isArray(hosts) ||
    hosts.some((host) => typeof host !== "string" || host === "" || host === "*")
  ) {
    throw new Error(`SAND_PROXY_EGRESS is not valid: ${value}`);
  }
  return { mode: egress.mode, allowHosts: hosts.map((host) => host.toLowerCase().replace(/\.$/, "")) };
}

/** True if the host matches one of the patterns ("name" or "*.domain"). */
function hostIn(patterns: readonly unknown[], name: string): boolean {
  return patterns.some((item) => {
    if (typeof item !== "string" || item === "" || item === "*") return false;
    const pattern = item.toLowerCase().replace(/\.$/, "");
    return pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern;
  });
}

/**
 * True if the egress mode lets a request to this host go out. The hosts with rules, and the `allowHosts` of the rules
 * file (the feeds of the sandbox), always go out.
 */
export function egressAllows(egress: ProxyEgress, file: RulesFile | null, host: string): boolean {
  if (egress.mode === "open") return true;
  const name = host.toLowerCase().replace(/\.$/, "");
  if ((file?.rules ?? []).some((rule) => rule.host.toLowerCase() === name)) return true;
  if (Array.isArray(file?.allowHosts) && hostIn(file.allowHosts, name)) return true;
  if (egress.mode === "deny") return false;
  return hostIn(egress.allowHosts, name);
}

/** The address of the control plane in the rules. Null: no valid address. */
export function controlOf(file: RulesFile | null): URL | null {
  if (!file?.control) return null;
  try {
    const url = new URL(file.control);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** The headers of one connection. They do not go to the next hop (RFC 9110, section 7.6.1). */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
/** The largest head of a request to the proxy. */
const MAX_HEAD = 64 * 1024;
/** The largest body of a plain HTTP request that the proxy reads. */
const MAX_PLAIN_BODY = 64 * 1024 * 1024;

/** The parts of a request that a rule can match. Not there: the part is not known yet (a CONNECT). */
export interface RuleMatch {
  host: string;
  scheme: "http" | "https";
  /** Not there: the default port of the scheme. */
  port?: number;
  path?: string;
  method?: string;
}

function defaultPort(scheme: "http" | "https"): number {
  return scheme === "https" ? 443 : 80;
}

/** True if the path of a rule matches the path of a request. A last "*" matches all text that follows. */
export function pathMatches(pattern: string, path: string): boolean {
  return pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern;
}

/** The rules of a host, a scheme and a port, with no check of the path and the method. */
export function hostRules(file: RulesFile | null, host: string, scheme: "http" | "https", port?: number): ProxyRule[] {
  const name = host.toLowerCase().replace(/\.$/, "");
  const at = port ?? defaultPort(scheme);
  return (file?.rules ?? []).filter(
    (rule) => rule.host.toLowerCase() === name && (rule.scheme ?? "https") === scheme && (rule.port ?? defaultPort(scheme)) === at,
  );
}

/**
 * The first rule that matches a request: the host, the scheme, the port, the path and the method.
 * Null: no rule; the request gets no headers of a rule.
 */
export function findRule(file: RulesFile | null, match: RuleMatch): ProxyRule | null {
  const method = match.method?.toUpperCase();
  return (
    hostRules(file, match.host, match.scheme, match.port).find(
      (rule) =>
        (rule.path === undefined || (match.path !== undefined && pathMatches(rule.path, match.path))) &&
        (rule.methods === undefined || (method !== undefined && rule.methods.map((m) => m.toUpperCase()).includes(method))),
    ) ?? null
  );
}

/** True if the proxy reads the requests to this host (a host with rules), on any port. */
export function readsHost(file: RulesFile | null, host: string, scheme: "http" | "https"): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (file?.rules ?? []).some((rule) => rule.host.toLowerCase() === name && (rule.scheme ?? "https") === scheme);
}

/**
 * The request that goes out for a request that the proxy read. The headers of the
 * rule replace the headers of the sandbox. A rule with `forward` sends the request to
 * the forward address, with the original host and target in the forward headers.
 */
export function outgoing(
  file: RulesFile,
  rule: ProxyRule,
  scheme: "http" | "https",
  host: string,
  target: string,
  headers: Headers,
): { url: string; headers: Headers } {
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const out = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || named.includes(lower) || lower === "host" || lower === "content-length" || lower === "accept-encoding") continue;
    // The sandbox cannot set the forward headers: only the proxy sets them.
    if (lower === file.forwardHeaders.host.toLowerCase() || lower === file.forwardHeaders.target.toLowerCase()) continue;
    out.append(name, value);
  }
  for (const [name, value] of Object.entries(rule.headers)) out.set(name, value);
  if (rule.forward) {
    out.set(file.forwardHeaders.host, host);
    out.set(file.forwardHeaders.target, target);
    return { url: `${rule.forward.scheme ?? "https"}://${rule.forward.host}${rule.forward.path}`, headers: out };
  }
  return { url: `${scheme}://${host}${target}`, headers: out };
}

/**
 * The answer headers for the sandbox. `fetch` decodes the body, thus the encoding and the length do not apply. An
 * answer with no body (`bodiless`: a HEAD, a 304) keeps a Content-Length with no encoding: it is the length of the
 * body of a GET, and a client reads it (containerd, thus BuildKit, refuses a manifest HEAD with a length of 0).
 */
export function answerHeaders(headers: Headers, bodiless = false): Headers {
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const encoding = (headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  const keepLength = bodiless && encoding === "identity";
  const out = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || named.includes(lower) || lower === "content-encoding") continue;
    if (lower === "content-length" && !keepLength) continue;
    out.append(name, value);
  }
  return out;
}

/** The parts of the head of a request to the proxy. */
export interface ProxyHead {
  method: string;
  /** For CONNECT: "host:port". Else the address in the request line. */
  target: string;
  version: string;
  /** The head lines after the request line, with no end of line. */
  lines: string[];
}

/** Read the head of a request. Null: the text is not a request head. */
export function parseHead(text: string): ProxyHead | null {
  const lines = text.split("\r\n");
  const match = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? "");
  if (!match) return null;
  return { method: match[1]!, target: match[2]!, version: match[3]!, lines: lines.slice(1).filter((line) => line !== "") };
}

/** Split "host:port" (also "[::1]:port"). Null: not valid. */
export function splitHostPort(value: string, defaultPort: number): { host: string; port: number } | null {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(value);
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (!(port > 0 && port < 65536)) return null;
  return { host: match[1]!.replace(/^\[|\]$/g, ""), port };
}

export class Proxy {
  private rulesCache: { mtimeMs: number; file: RulesFile | null } | null = null;
  /** One local server for each host and scheme that the proxy reads. */
  private readonly inner = new Map<string, Promise<number>>();
  private readonly servers: { stop(force?: boolean): unknown }[] = [];

  /** Stop the local servers. For tests. */
  stop(): void {
    for (const server of this.servers.splice(0)) server.stop(true);
    this.inner.clear();
    this.controlServer = null;
  }

  constructor(
    private readonly dir: string,
    private readonly egress: ProxyEgress = OPEN_EGRESS,
  ) {}

  /** The rules now. The proxy reads the file again after each change. */
  rules(): RulesFile | null {
    const path = join(this.dir, "rules.json");
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.rulesCache = null;
      return null;
    }
    if (this.rulesCache?.mtimeMs !== mtimeMs) {
      let file: RulesFile | null = null;
      try {
        const value = JSON.parse(readFileSync(path, "utf8")) as RulesFile;
        if (Array.isArray(value.rules) && value.forwardHeaders?.host && value.forwardHeaders?.target) file = value;
      } catch {
        file = null;
      }
      if (!file) console.error("sand-proxy: rules.json is not valid; the proxy reads no requests");
      this.rulesCache = { mtimeMs, file };
    }
    return this.rulesCache.file;
  }

  /** Make the certificate authority, one time. */
  ensureAuthority(): void {
    const key = join(this.dir, "ca.key");
    const cert = join(this.dir, "ca.crt");
    if (existsSync(key) && existsSync(cert)) return;
    const csr = join(this.dir, "ca.csr");
    openssl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", csr, "-subj", "/CN=sand proxy"]);
    sign({
      csr,
      out: cert,
      days: 3650,
      signer: { selfKey: key },
      extensions: ["basicConstraints=critical,CA:TRUE,pathlen:0", "keyUsage=critical,keyCertSign,cRLSign", "subjectKeyIdentifier=hash"],
    });
    rmSync(csr, { force: true });
  }

  /** A certificate for one host, from the certificate authority. */
  private leaf(host: string): { key: string; cert: string } {
    const work = join(process.env.TMPDIR ?? "/tmp", "sand-proxy");
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const base = join(work, host.replace(/[^A-Za-z0-9.-]/g, "_"));
    const alt = isIP(host) ? `IP:${host}` : `DNS:${host}`;
    openssl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${base}.key`, "-out", `${base}.csr`, "-subj", "/CN=sand proxy host"]);
    sign({
      csr: `${base}.csr`,
      out: `${base}.crt`,
      days: 397,
      signer: { cert: join(this.dir, "ca.crt"), key: join(this.dir, "ca.key") },
      extensions: [
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=serverAuth",
        `subjectAltName=${alt}`,
        "subjectKeyIdentifier=hash",
        "authorityKeyIdentifier=keyid:always",
      ],
    });
    return { key: readFileSync(`${base}.key`, "utf8"), cert: readFileSync(`${base}.crt`, "utf8") };
  }

  /** The port of the local server that reads the requests for one host and port. */
  innerPort(scheme: "http" | "https", host: string, port: number): Promise<number> {
    const authority = authorityOf(scheme, host, port);
    const key = `${scheme}://${authority}`;
    let inner = this.inner.get(key);
    if (!inner) {
      inner = Promise.resolve().then(() => {
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          ...(scheme === "https" ? { tls: this.leaf(host) } : {}),
          fetch: (request) => this.handle(request, scheme, host, authority),
        });
        this.servers.push(server);
        return server.port!;
      });
      inner.catch(() => this.inner.delete(key));
      this.inner.set(key, inner);
    }
    return inner;
  }

  /** The port of the local HTTP server of the control path (see toControl). */
  private controlServer: Promise<number> | null = null;

  /**
   * One request on the control path: the proxy sends it to the control plane with the rule headers.
   * Only a request that a rule for the control plane matches goes on. A different path (for example
   * "/v1/sandboxes/<id>/token") gets 403 here: it does not go to the control plane, and it gets no token.
   */
  async control(request: Request): Promise<Response> {
    const control = controlOf(this.rules());
    if (!control) {
      console.error("sand-proxy: the rules have no address of the control plane");
      return Response.json(
        { error: { code: "no_rules", message: 'the proxy has no rules; run "sand agent <name>" on the computer' } },
        { status: 502 },
      );
    }
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const scheme = control.protocol === "https:" ? "https" : "http";
    const host = control.hostname.replace(/^\[|\]$/g, "");
    const port = control.port ? Number(control.port) : undefined;
    if (!findRule(this.rules(), { host, scheme, port, path: url.pathname, method })) {
      console.log(`sand-proxy: ${method} control ${url.pathname} 403`);
      return Response.json(
        {
          error: {
            code: "forbidden",
            message: "the proxy sends only the gateway, the Git proxy, the chat bridge, the GitHub bot, the service relay and the identity endpoint to the control plane",
          },
        },
        { status: 403 },
      );
    }
    const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
    return this.handle(
      new Request(`${control.origin}${url.pathname}${url.search}`, { method, headers: request.headers, body }),
      scheme,
      host,
      control.host,
    );
  }

  /** Give a connection on the control path to the local HTTP server of the control path. */
  private toControl(client: Socket, first: Buffer): void {
    this.controlServer ??= Promise.resolve().then(() => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => this.control(request) });
      this.servers.push(server);
      return server.port!;
    });
    void this.controlServer.then(
      (port) => {
        const upstream = connect(port, "127.0.0.1");
        upstream.once("connect", () => {
          upstream.write(first);
          pipe(client, upstream);
        });
        upstream.once("error", () => client.destroy());
      },
      () => client.destroy(),
    );
  }

  /** One request that the proxy read. `authority` is the host, with the port if it is not the default port. */
  async handle(request: Request, scheme: "http" | "https", host: string, authority: string): Promise<Response> {
    const url = new URL(request.url);
    const target = `${url.pathname}${url.search}`;
    const file = this.rules();
    // The port of the original request is in `authority`: the URL of an inner server has a local port.
    const port = splitHostPort(authority, scheme === "https" ? 443 : 80)?.port ?? -1;
    const rule = findRule(file, { host, scheme, port, path: url.pathname, method: request.method });
    const out = file && rule
      ? outgoing(file, rule, scheme, authority, target, request.headers)
      : { url: `${scheme}://${authority}${target}`, headers: answerHeaders(request.headers) };
    const method = request.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
    // A HEAD asks for no encoding: its Content-Length is then the length of the decoded body of a GET.
    if (method === "HEAD") out.headers.set("accept-encoding", "identity");
    let answer: Response;
    try {
      // No reuse of connections: a connection that the far end closed makes a request fail.
      answer = await fetch(out.url, { method, headers: out.headers, body, redirect: "manual", keepalive: false });
    } catch (error) {
      console.error(`sand-proxy: ${method} ${scheme}://${authority}${url.pathname}: ${error instanceof Error ? error.message : error}`);
      return Response.json({ error: { code: "upstream", message: `the proxy cannot reach ${authority}` } }, { status: 502 });
    }
    console.log(`sand-proxy: ${method} ${scheme}://${authority}${url.pathname} ${rule?.forward ? "forward " : ""}${answer.status}`);
    const bodiless = method === "HEAD" || answer.status === 304;
    return new Response(bodiless ? null : answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: answerHeaders(answer.headers, bodiless),
    });
  }

  /** One connection from the sandbox. */
  connection(client: Socket): void {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffer.length > MAX_HEAD) client.destroy();
        return;
      }
      client.off("data", onData);
      client.pause();
      const head = parseHead(buffer.subarray(0, end).toString("latin1"));
      const rest = buffer.subarray(end + 4);
      if (!head) return void client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      // A request with only a path is for the proxy itself: the control path.
      if (head.method !== "CONNECT" && head.target.startsWith("/")) return this.toControl(client, buffer);
      void this.route(client, head, rest).catch((error) => {
        console.error(`sand-proxy: ${error instanceof Error ? error.message : error}`);
        client.destroy();
      });
    };
    client.on("data", onData);
    client.on("error", () => client.destroy());
  }

  private async route(client: Socket, head: ProxyHead, rest: Buffer): Promise<void> {
    if (head.method === "CONNECT") {
      const target = splitHostPort(head.target, 443);
      if (!target) return void client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      // The proxy does not read the requests to the control plane host here: the sandbox
      // uses the control path for them. Thus a request on this way has only the placeholder.
      const file = this.rules();
      const name = target.host.toLowerCase().replace(/\.$/, "");
      if (!egressAllows(this.egress, file, name)) {
        console.log(`sand-proxy: CONNECT ${name}:${target.port} 403 (egress ${this.egress.mode})`);
        return void client.end(`${head.version} 403 Forbidden\r\nconnection: close\r\n\r\n`);
      }
      const read = readsHost(file, name, "https") && name !== controlOf(file)?.hostname;
      // The proxy reads a host with rules only on port 443. A different port could go around the rules
      // (for example to a different service on the same host), thus the proxy refuses it.
      if (read && target.port !== 443) {
        console.log(`sand-proxy: CONNECT ${name}:${target.port} 403`);
        return void client.end(`${head.version} 403 Forbidden\r\nconnection: close\r\n\r\n`);
      }
      const upstream = read
        ? connect(await this.innerPort("https", name, target.port), "127.0.0.1")
        : connect(target.port, target.host);
      upstream.once("connect", () => {
        client.write(`${head.version} 200 Connection Established\r\n\r\n`);
        if (rest.length > 0) upstream.write(rest);
        pipe(client, upstream);
      });
      upstream.once("error", () => {
        if (!client.destroyed) client.end(`${head.version} 502 Bad Gateway\r\nconnection: close\r\n\r\n`);
      });
      return;
    }
    // A plain HTTP request has the full address in the request line.
    let url: URL;
    try {
      url = new URL(head.target);
    } catch {
      return void client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    }
    if (url.protocol !== "http:") return void client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = Number(url.port || 80);
    if (!egressAllows(this.egress, this.rules(), host)) {
      console.log(`sand-proxy: ${head.method} ${host}:${port} 403 (egress ${this.egress.mode})`);
      return void client.end(`${head.version} 403 Forbidden\r\nconnection: close\r\n\r\n`);
    }
    if (readsHost(this.rules(), host, "http")) return this.plainRead(client, head, rest, url, host, port);
    // One request on each connection: the proxy reads only the first head.
    const lines = head.lines.filter((line) => !/^(proxy-connection|connection|keep-alive)\s*:/i.test(line));
    const text = [`${head.method} ${url.pathname}${url.search} ${head.version}`, ...lines, "connection: close", "", ""].join("\r\n");
    const upstream = connect(port, host);
    upstream.once("connect", () => {
      upstream.write(text, "latin1");
      if (rest.length > 0) upstream.write(rest);
      pipe(client, upstream);
    });
    upstream.once("error", () => {
      if (!client.destroyed) client.end(`${head.version} 502 Bad Gateway\r\nconnection: close\r\n\r\n`);
    });
  }

  /**
   * A plain HTTP request that the proxy reads. The proxy reads the body (only with
   * Content-Length), and the end of the connection is the end of the answer.
   */
  private async plainRead(client: Socket, head: ProxyHead, rest: Buffer, url: URL, host: string, port: number): Promise<void> {
    const headers = new Headers();
    for (const line of head.lines) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    if (headers.has("transfer-encoding")) {
      return void client.end(`${head.version} 411 Length Required\r\nconnection: close\r\n\r\n`);
    }
    const length = Number(headers.get("content-length") ?? 0);
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_PLAIN_BODY) {
      return void client.end(`${head.version} 413 Content Too Large\r\nconnection: close\r\n\r\n`);
    }
    let body = rest;
    if (body.length < length) {
      const complete = await new Promise<boolean>((resolve) => {
        const onData = (chunk: Buffer) => {
          body = Buffer.concat([body, chunk]);
          if (body.length >= length) done(true);
        };
        const onEnd = () => done(false);
        const done = (value: boolean) => {
          client.off("data", onData).off("end", onEnd).off("close", onEnd);
          client.pause();
          resolve(value);
        };
        client.on("data", onData).on("end", onEnd).on("close", onEnd);
        client.resume();
      });
      if (!complete) return void client.destroy();
    }
    const method = head.method.toUpperCase();
    const request = new Request(`http://${authorityOf("http", host, port)}${url.pathname}${url.search}`, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : body.subarray(0, length),
    });
    const answer = await this.handle(request, "http", host, authorityOf("http", host, port));
    const lines = [`HTTP/1.1 ${answer.status} ${answer.statusText || "-"}`];
    for (const [name, value] of answer.headers) lines.push(`${name}: ${value}`);
    client.write([...lines, "connection: close", "", ""].join("\r\n"), "latin1");
    if (answer.body) {
      for await (const chunk of answer.body) {
        if (client.destroyed) return;
        client.write(chunk);
      }
    }
    client.end();
  }
}

/** The host, with the port if it is not the default port of the scheme. */
export function authorityOf(scheme: "http" | "https", host: string, port: number): string {
  const name = host.includes(":") ? `[${host}]` : host;
  return port === (scheme === "https" ? 443 : 80) ? name : `${name}:${port}`;
}

function pipe(a: Socket, b: Socket): void {
  a.pipe(b);
  b.pipe(a);
  a.resume();
  const close = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", close).on("close", close);
  b.on("error", close).on("close", close);
}

/**
 * A certificate starts this number of seconds in the past. Thus a small change of the clock after the proxy makes
 * the certificate does not make it "not yet valid" (seen on a CI runner).
 */
export const CERT_BACKDATE_SECONDS = 600;

/** The start date of a new certificate, in the form of `openssl ca -startdate` (YYMMDDHHMMSSZ). */
function startDate(): string {
  const d = new Date(Date.now() - CERT_BACKDATE_SECONDS * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getUTCFullYear() % 100)}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;
}

/**
 * Sign a certificate request. `openssl ca` is the only command that sets the start date before OpenSSL 3.4
 * (`-not_before`); the images have OpenSSL 3.0. The CA database is temporary.
 */
function sign(input: { csr: string; out: string; days: number; signer: { selfKey: string } | { cert: string; key: string }; extensions: string[] }): void {
  const work = mkdtempSync(join(tmpdir(), "sand-ca-"));
  // OpenSSL reads a backslash in its configuration as an escape character.
  const path = (p: string) => p.replace(/\\/g, "/");
  try {
    writeFileSync(join(work, "index.txt"), "");
    writeFileSync(join(work, "serial"), `${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}\n`);
    writeFileSync(join(work, "ext.cnf"), input.extensions.join("\n") + "\n");
    writeFileSync(join(work, "ca.cnf"), [
      "[ca]",
      "default_ca = sand",
      "[sand]",
      `database = ${path(join(work, "index.txt"))}`,
      `new_certs_dir = ${path(work)}`,
      `serial = ${path(join(work, "serial"))}`,
      "default_md = sha256",
      "policy = any",
      "unique_subject = no",
      "copy_extensions = none",
      "[any]",
      "commonName = supplied",
      "",
    ].join("\n"));
    const signer = "selfKey" in input.signer
      ? ["-selfsign", "-keyfile", input.signer.selfKey]
      : ["-cert", input.signer.cert, "-keyfile", input.signer.key];
    openssl([
      "ca", "-batch", "-notext", "-config", join(work, "ca.cnf"), ...signer,
      "-in", input.csr, "-out", input.out, "-startdate", startDate(), "-days", String(input.days), "-extfile", join(work, "ext.cnf"),
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function openssl(args: string[]): void {
  const result = spawnSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
  if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr?.toString().trim()}`);
}

if (import.meta.main) {
  const dir = process.env.SAND_PROXY_DIR ?? "/proxy";
  const port = Number(process.env.SAND_PROXY_PORT ?? 3128);
  const egress = parseEgress(process.env.SAND_PROXY_EGRESS);
  const proxy = new Proxy(dir, egress);
  // Before the authority: when ca.crt is there, the file of the mode is there too.
  writeFileSync(join(dir, EGRESS_FILE), `${JSON.stringify(egress)}\n`);
  proxy.ensureAuthority();
  const server = createServer((socket) => proxy.connection(socket));
  server.listen(port, "0.0.0.0", () => console.log(`sand-proxy: listening on port ${port}, egress ${egress.mode}`));
}
