/**
 * The relay mode of the Docker tunnel client (docs/docker-design.md, "The tunnel through a relay in the VNet (design)",
 * slice 1). The exec tunnel (a WebSocket to the control plane for each connection, tunnel.ts) stays the default.
 *
 * 1. Before the first Docker connection the client asks the control plane: `POST /docker/v1/connect` with the endpoint
 *    ID of this sandbox (`sand-iroh id`; the key stays in its file). The answer is `{ mode: "exec", reason }` (keep
 *    the exec tunnel and log the reason; asked again after 5 minutes) or `{ mode: "relay", url, endpoint, grant }`:
 *    the control plane made or started the Docker host and started its listener for this endpoint.
 * 2. The client runs `sand-iroh connect --relay <url> --endpoint <endpoint> --listen 127.0.0.1:0` (one process) and
 *    opens each Docker connection as a TCP connection to it: one QUIC stream through the relay to
 *    `sand-docker-dial serve` in the Docker host. The stream starts with the frame "s" `{ port, container?, passive? }`;
 *    the answer is the frame "r" (connected) or "e" (the reason), then the bytes pass as they are.
 * 3. The control plane sees no relay traffic. Each `USE_EVERY_MS` the client sends `POST /docker/v1/use` while it has a
 *    connection open, had one since the last report, or the poll of the ports shows a container: the control plane
 *    then keeps the Docker host alive, as an open exec tunnel does.
 * 4. A connection that the relay path cannot open (the listener or the Docker host stopped) asks the control plane
 *    again, one time; a second failure uses the exec tunnel for 30 s. An error of the target (a port that is not
 *    published) is the answer, as with the exec tunnel.
 *
 * The protocol names a grant and endpoint IDs, not a Docker pair: the grant record and the relay rules are slice 2.
 */

import { existsSync } from "node:fs";
import { firstFrame, frame } from "./dial.ts";
import type { DialOptions, TunnelAddress, TunnelConnection } from "./tunnel.ts";

/** The answer of `POST /docker/v1/connect`. */
export type ConnectAnswer = { mode: "exec"; reason?: string } | { mode: "relay"; url: string; endpoint: string; grant: string };

/** An endpoint ID of iroh: 32 bytes, hexadecimal. */
export const ENDPOINT_ID = /^[0-9a-f]{64}$/;
/** The time between two use reports (less than the 5 minutes after which Azure may suspend an idle sandbox). */
export const USE_EVERY_MS = 4 * 60_000;
/** After an answer "exec", the next question waits this long. */
export const EXEC_AGAIN_MS = 5 * 60_000;
/** After a failure of the question, the next one waits this long. */
const RETRY_MS = 30_000;

/** The target refused the connection (frame "e"): an answer, not a failure of the relay path. */
export class TargetError extends Error {}

export interface RelaySettings {
  address: () => TunnelAddress;
  /** The exec tunnel: the fallback, and the mode while the control plane answers "exec". */
  execDial: (port: number, address: TunnelAddress, options: DialOptions) => Promise<TunnelConnection>;
  /** sand-iroh (default: SAND_IROH or /usr/local/bin/sand-iroh). Not there: exec only. */
  iroh?: string;
  /** The key file of this sandbox (default: the default of sand-iroh). */
  key?: string;
  log?: (line: string) => void;
  useEveryMs?: number;
  now?: () => number;
}

interface Session {
  url: string;
  endpoint: string;
  grant: string;
  /** The local port of `sand-iroh connect`. */
  port: number;
}

interface Connector {
  url: string;
  endpoint: string;
  port: number;
  process: Bun.Subprocess;
}

/** The address of a control plane path from the token file. */
function controlUrl(address: TunnelAddress, path: string): string {
  return `${address.base}${path}`;
}

/**
 * A POST to the control plane, on a new connection each time (`keepalive: false`). The requests are rare (a connect,
 * a use report each 4 minutes), and a connection kept in the pool of fetch does not survive a stop and start of the
 * sandbox: the sandbox resumes with the socket open, but the path behind it (the egress proxy, the ingress of the
 * control plane) has forgotten it, and the next request on it failed with "The socket connection was closed
 * unexpectedly" (seen on the POC: the first connect after `sand stop` and `sand start`).
 */
export async function postJson(address: TunnelAddress, path: string, body: unknown): Promise<unknown> {
  const response = await fetch(controlUrl(address, path), {
    method: "POST",
    keepalive: false,
    headers: { "content-type": "application/json", ...(address.token ? { authorization: `Bearer ${address.token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: status ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as unknown;
}

/** Check the answer of `/docker/v1/connect`. Anything else is "exec". */
export function parseConnectAnswer(value: unknown): ConnectAnswer {
  const answer = value as Partial<{ mode: string; url: string; endpoint: string; grant: string; reason: unknown }> | null;
  if (answer?.mode !== "relay") {
    const reason = typeof answer?.reason === "string" ? answer.reason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    return reason ? { mode: "exec", reason } : { mode: "exec" };
  }
  if (typeof answer.url !== "string" || !/^https?:\/\/[^\s]+$/.test(answer.url)) return { mode: "exec" };
  if (typeof answer.endpoint !== "string" || !ENDPOINT_ID.test(answer.endpoint)) return { mode: "exec" };
  if (typeof answer.grant !== "string" || answer.grant === "") return { mode: "exec" };
  return { mode: "relay", url: answer.url, endpoint: answer.endpoint, grant: answer.grant };
}

/** Read lines of a stream until one matches. */
async function waitForLine(stream: ReadableStream<Uint8Array>, match: RegExp, timeoutMs: number): Promise<RegExpExecArray> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timer = setTimeout(() => void reader.cancel().catch(() => undefined), timeoutMs);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`sand-iroh ended before "${match.source}"`);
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
 * One connection through `sand-iroh connect` (see the top of the file). The promise resolves after the frame "r";
 * the frame "e" rejects it with a TargetError; a close before an answer rejects it with an Error (the relay path).
 */
export function relayConnection(localPort: number, target: { port: number; container?: string; passive?: boolean }, onClose?: () => void): Promise<TunnelConnection> {
  return new Promise((resolve, reject) => {
    let head = new Uint8Array(0);
    let ready = false;
    let settled = false;
    let closed = false;
    let ending = false;
    const queue: Uint8Array[] = [];
    let queued = 0;
    let closeHandler: (error?: string) => void = () => undefined;
    let attached = false;
    const pending: (() => void)[] = [];
    const deliver = (event: () => void) => (attached ? event() : void pending.push(event));
    let socket: Bun.Socket<undefined> | null = null;
    const flush = () => {
      if (!socket) return;
      while (queue.length > 0) {
        const next = queue[0]!;
        const written = socket.write(next);
        if (written < 0) {
          queue.length = 0;
          queued = 0;
          break;
        }
        queued -= written;
        if (written < next.length) {
          queue[0] = next.subarray(written);
          return;
        }
        queue.shift();
      }
      if (ending) socket.shutdown();
    };
    const write = (data: Uint8Array) => {
      if (closed) return;
      queue.push(data);
      queued += data.length;
      if (queue.length === 1) flush();
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      onClose?.();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      finish();
      socket?.end();
      reject(error);
    };
    const connection: TunnelConnection = {
      write,
      end: () => {
        if (closed || ending) return;
        ending = true;
        if (queue.length === 0) socket?.shutdown();
      },
      close: () => {
        finish();
        socket?.end();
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
        return queued;
      },
    };
    const data = (chunk: Uint8Array) => {
      if (ready) return deliver(() => connection.ondata(chunk));
      const joined = new Uint8Array(head.length + chunk.length);
      joined.set(head);
      joined.set(chunk, head.length);
      const first = firstFrame(joined);
      if (!first) {
        head = joined;
        return;
      }
      if (first.kind === "e") return fail(new TargetError(new TextDecoder().decode(first.data)));
      if (first.kind !== "r") return fail(new Error("the Docker host answered with no start frame"));
      ready = true;
      settled = true;
      resolve(connection);
      if (first.rest.length > 0) {
        const rest = first.rest;
        deliver(() => connection.ondata(rest));
      }
    };
    Bun.connect({
      hostname: "127.0.0.1",
      port: localPort,
      allowHalfOpen: true,
      socket: {
        open(opened) {
          socket = opened;
          const start = { port: target.port, ...(target.container ? { container: target.container } : {}), ...(target.passive ? { passive: true } : {}) };
          write(frame("s", new TextEncoder().encode(JSON.stringify(start))));
        },
        data: (_socket, chunk) => data(new Uint8Array(chunk)),
        drain: () => flush(),
        end: () => {
          if (!ready) return fail(new Error("the relay closed the connection before the Docker host answered"));
          deliver(() => connection.onend());
        },
        close: (_socket, error) => {
          if (!ready) return fail(new Error(`the relay connection failed${error ? `: ${error.message}` : ""}`));
          finish();
          deliver(() => closeHandler(error ? error.message : undefined));
        },
        error: (_socket, error) => {
          if (!ready) return fail(new Error(`the relay connection failed: ${error.message}`));
        },
      },
    } as Bun.TCPSocketConnectOptions<undefined>).catch((error: unknown) => fail(new Error(`sand-iroh does not answer: ${error instanceof Error ? error.message : String(error)}`)));
  });
}

/** The relay mode of the client: the choice of the mode, the connector process, and the use reports. */
export class RelayTunnel {
  private session: Session | null = null;
  private asking: Promise<Session | null> | null = null;
  private connector: Connector | null = null;
  private ownId: string | null | undefined;
  /** No question to the control plane before this time (ms). */
  private execUntil = 0;
  private open = 0;
  private used = false;
  private containers = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly iroh: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly settings: RelaySettings) {
    this.iroh = settings.iroh ?? (process.env.SAND_IROH || "/usr/local/bin/sand-iroh");
    this.log = settings.log ?? ((line) => console.error(`sand-docker-tunnel: ${line}`));
    this.now = settings.now ?? Date.now;
  }

  /** The mode now: "relay" with a session, else "exec". For tests and logs. */
  get mode(): "exec" | "relay" {
    return this.session ? "relay" : "exec";
  }

  /** The poll of the ports saw this many published ports and names: a sign of running containers. */
  noteContainers(count: number): void {
    this.containers = count;
  }

  /** The endpoint ID of this sandbox. Null: no sand-iroh (an image before it): exec only. */
  private async endpointId(): Promise<string | null> {
    if (this.ownId !== undefined) return this.ownId;
    if (!existsSync(this.iroh)) return (this.ownId = null);
    const child = Bun.spawn([this.iroh, "id", ...(this.settings.key ? ["--key", this.settings.key] : [])], { stdout: "pipe", stderr: "pipe" });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const id = text.trim();
    if (code !== 0 || !ENDPOINT_ID.test(id)) {
      this.log(`sand-iroh id failed (exit code ${code}): ${(await new Response(child.stderr).text()).trim().slice(0, 300)}`);
      return null;
    }
    return (this.ownId = id);
  }

  /** The session of the relay, asked of the control plane if needed. Null: use the exec tunnel. */
  private connect(): Promise<Session | null> {
    if (this.session) return Promise.resolve(this.session);
    if (this.now() < this.execUntil) return Promise.resolve(null);
    if (this.asking) return this.asking;
    this.asking = this.ask().finally(() => (this.asking = null));
    return this.asking;
  }

  private async ask(): Promise<Session | null> {
    try {
      const id = await this.endpointId();
      if (!id) {
        this.execUntil = Number.POSITIVE_INFINITY;
        return null;
      }
      const answer = parseConnectAnswer(await postJson(this.settings.address(), "/docker/v1/connect", { endpoint: id }));
      if (answer.mode !== "relay") {
        this.execUntil = this.now() + EXEC_AGAIN_MS;
        this.log(`the control plane answers exec (${answer.reason ?? "no reason given"}); the exec tunnel is used, the next question in ${EXEC_AGAIN_MS / 60_000} min`);
        return null;
      }
      const port = await this.ensureConnector(answer.url, answer.endpoint);
      this.session = { url: answer.url, endpoint: answer.endpoint, grant: answer.grant, port };
      this.startReports();
      this.log(`relay mode: ${answer.url} (grant ${answer.grant})`);
      return this.session;
    } catch (error) {
      this.log(`the relay is not available, the exec tunnel is used: ${error instanceof Error ? error.message : String(error)}`);
      this.execUntil = this.now() + RETRY_MS;
      return null;
    }
  }

  /** One `sand-iroh connect` for the relay and the endpoint; a new one if they changed. */
  private async ensureConnector(url: string, endpoint: string): Promise<number> {
    const current = this.connector;
    if (current && current.url === url && current.endpoint === endpoint && current.process.exitCode === null) return current.port;
    if (current) current.process.kill();
    this.connector = null;
    const argv = [this.iroh, "connect", "--relay", url, "--endpoint", endpoint, "--listen", "127.0.0.1:0", ...(this.settings.key ? ["--key", this.settings.key] : [])];
    const child = Bun.spawn(argv, { stdout: "pipe", stderr: "inherit" });
    let line: RegExpExecArray;
    try {
      line = await waitForLine(child.stdout, /^listening 127\.0\.0\.1:(\d+)$/, 15_000);
    } catch (error) {
      child.kill();
      throw error;
    }
    const port = Number(line[1]);
    const connector: Connector = { url, endpoint, port, process: child };
    this.connector = connector;
    void child.exited.then(() => {
      if (this.connector !== connector) return;
      this.connector = null;
      this.session = null;
    });
    return port;
  }

  /** The relay path failed: ask the control plane again at the next connection. */
  invalidate(): void {
    this.session = null;
  }

  /** A connection to a port of the Docker host: through the relay, or the exec tunnel. */
  async dial(port: number, options: DialOptions = {}): Promise<TunnelConnection> {
    const address = this.settings.address();
    // The poll of the ports is passive: it never asks the control plane to start anything.
    if (options.passive) {
      const session = this.session;
      if (!session) return this.settings.execDial(port, address, options);
      try {
        return await relayConnection(session.port, { port, passive: true });
      } catch (error) {
        if (!(error instanceof TargetError)) this.invalidate();
        throw error;
      }
    }
    this.used = true;
    const target = { port, ...(options.container ? { container: options.container } : {}) };
    for (let attempt = 0; ; attempt += 1) {
      const session = await this.connect();
      if (!session) return this.settings.execDial(port, address, options);
      this.open += 1;
      let counted = true;
      const release = () => {
        if (!counted) return;
        counted = false;
        this.open -= 1;
      };
      try {
        return await relayConnection(session.port, target, release);
      } catch (error) {
        release();
        if (error instanceof TargetError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        this.invalidate();
        if (attempt > 0) {
          // The relay path failed twice: the exec tunnel for a while.
          this.log(`the relay connection failed again (${reason}); the exec tunnel is used for ${RETRY_MS / 1000} s`);
          this.execUntil = this.now() + RETRY_MS;
          return this.settings.execDial(port, address, options);
        }
        // The listener or the Docker host is gone: the control plane starts them again.
        this.log(`the relay connection failed (${reason}); asking the control plane again`);
      }
    }
  }

  private startReports(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.report(), this.settings.useEveryMs ?? USE_EVERY_MS);
  }

  /** Report a use to the control plane if there was one (see the top of the file). */
  async report(): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (this.open <= 0 && !this.used && this.containers <= 0) return;
    this.used = false;
    try {
      const answer = (await postJson(this.settings.address(), "/docker/v1/use", { grant: session.grant })) as { running?: boolean } | null;
      if (answer?.running === false) this.invalidate();
    } catch (error) {
      this.log(`the use report failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.connector?.process.kill();
    this.connector = null;
    this.session = null;
  }
}
