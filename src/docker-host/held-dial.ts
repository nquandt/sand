/**
 * The held dial in the sandbox (docs/docker-design.md, "A slow start of the builder"): the tunnel client of a cloud
 * sandbox (tunnel.ts) answers the dial of buildx itself while the Docker host starts.
 *
 * buildx (the remote driver, `docker-container://sand-builder`) runs `docker exec -i sand-builder buildctl dial-stdio`
 * and gives its gRPC connect 20 s, and then 20 s more to the bootstrap. The broker holds the dial while it makes the
 * builder (broker.ts, "the held dial"), but the broker runs in the Docker host: a cold Docker host (15 s for one, 43 s
 * for three at the same moment on Azure) counted against those deadlines before the broker could answer. So the first
 * requests of the dial get their answers here, with no Docker host:
 *
 * - `/_ping` (the docker CLI asks it first, with a deadline of 2.5 s): the API version of the last answer of the
 *   broker that this program saw, else FALLBACK_API_VERSION;
 * - the inspect of `sand-builder`: there, not running (as the broker answers while it makes the builder);
 * - the exec create of exactly `buildctl dial-stdio` with stdin: an exec ID of this program (HELD_EXEC);
 * - the start of that exec: 101 and the SETTINGS frame of an HTTP/2 server at once (the gRPC connect is done; the
 *   first request, `ListWorkers`, has no deadline). The client's bytes are kept, with no ACK of those SETTINGS
 *   (SettingsAckFilter). Then the exec create goes to the broker (the dial waits there for the Docker host), then the
 *   start of that exec with `X-Sand-Dial: answered`, the kept bytes, and the stream both ways.
 *
 * Only while the connection of the request is not ready: the Docker host has not answered (the exec tunnel has no
 * "ready" yet, or the relay has no "r"). A ready connection, or any other request, goes to the broker as before. A
 * short wait (`graceMs`) lets a running Docker host answer first; once a wait ended with no answer, the next requests
 * are answered at once, until a connection is ready.
 *
 * The two layers: this program sends the one SETTINGS and takes out the one ACK. The broker holds the start the same
 * way when it makes the builder, but with `X-Sand-Dial: answered` it sends no SETTINGS and takes out nothing. A broker
 * of an older recipe (no header) sends its own SETTINGS too and takes out the first ACK that reaches it: the client
 * then acknowledges two SETTINGS in order, and each layer takes out the ACK of its own, so that also works.
 *
 * A failure (the Docker host cannot start, the exec is refused, no answer in `holdMs`, 5 minutes by default) answers
 * the dial with the `sand:` message on stderr and a gRPC FAILED_PRECONDITION for each request, as the broker does.
 *
 * The file uses only Bun, the built-in modules and src/docker-broker/dial-error.ts (it compiles into the tunnel).
 */
import {
  BUILDER_NAME,
  DIAL_ANSWERED,
  DIAL_ANSWERED_HEADER,
  execStreamHead,
  GrpcRefusal,
  h2Settings,
  heldExecInspect,
  isDialStdio,
  MAX_DIAL_MESSAGE,
  SettingsAckFilter,
  startingBuilderInspect,
  stdFrame,
} from "../docker-broker/dial-error.ts";
import type { Dialer, TunnelConnection } from "./tunnel.ts";

/** The port of the broker in the Docker host. */
const BROKER = 2375;
/** The prefix of the exec IDs of this program (not hex: not an exec of the engine, nor of the broker). */
export const HELD_EXEC = "sand-dial-held-";
/** The most held execs that are kept (the oldest goes). */
const MAX_HELD = 64;
/** The longest wait for the Docker host and the exec of the builder. */
export const HOLD_MS = 5 * 60_000;
/** The wait for the answer of a running Docker host before the answer of this program. */
export const GRACE_MS = 1500;
/**
 * The API version of a ping answer before this program saw one of the broker: the API of Docker Engine 29.0, which
 * each 29.x engine serves (the minimum is 1.44). The Docker host runs the engine of the same base image as the docker
 * CLI of the sandbox (images/base/Dockerfile, DOCKER_CLI_VERSION 29.x; a test checks the major version).
 */
export const FALLBACK_API_VERSION = "1.52";

/** One request head of the client (the first request of a connection). */
export interface RequestHead {
  method: string;
  target: string;
  /** The path with no API version (`/v1.52`) and no query. */
  path: string;
  headers: string[];
  /** The bytes of the head and of its separator. */
  headLength: number;
  /** The length of the body (Content-Length). */
  bodyLength: number;
  chunked: boolean;
}

/** The head of the first request in `bytes`. null: not whole yet. "other": not an HTTP request that this file reads. */
export function parseRequest(bytes: Buffer): RequestHead | null | "other" {
  const text = bytes.toString("latin1");
  const match = /\r?\n\r?\n/.exec(text);
  if (!match) return bytes.length > 64 * 1024 ? "other" : null;
  const [line = "", ...headers] = text.slice(0, match.index).split(/\r?\n/);
  const request = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
  if (!request) return "other";
  let path: string;
  try {
    path = new URL(request[2]!, "http://docker").pathname.replace(/^\/v[\d.]+\//, "/");
  } catch {
    return "other";
  }
  const length = headers.find((header) => /^content-length:/i.test(header));
  return {
    method: request[1]!,
    target: request[2]!,
    path,
    headers,
    headLength: match.index + match[0].length,
    bodyLength: length ? Number(length.split(":")[1]) || 0 : 0,
    chunked: headers.some((header) => /^transfer-encoding:\s*chunked/i.test(header)),
  };
}

/** The kinds of the requests of the dial. */
export type DialRequest = "ping" | "inspect" | "create" | "held";

/** The client of one connection, for the answers of this program. */
export interface HeldClient {
  write(data: Uint8Array): void;
  /** The end of the answer (the connection closes after it). */
  end(): void;
  /** Close at once (an error). */
  destroy(): void;
  /** Read no more of the client / read again (the tunnel has much to send). */
  pause(): void;
  resume(): void;
}

/** The bytes of the client after the head, while this program answers. */
export interface LocalStream {
  push(chunk: Buffer): void;
  /** The client ended its data (a half-close). */
  end(): void;
  /** The client is gone. */
  close(): void;
}

/** The outcome of a request: an answer of this program, or bytes for the broker (the same request, changed). */
export type Outcome = { local: LocalStream } | { pipe: Buffer };

interface HeldExec {
  /** The exec create of the client: its target and body. */
  target: string;
  body: Buffer;
  /** The exec of the broker, once it is made. */
  exec?: string;
  failed?: boolean;
}

export interface HeldDialOptions {
  dialer: Dialer;
  graceMs?: number;
  holdMs?: number;
  /** A connection to the broker got an answer (the Docker host runs). */
  onUse?: () => void;
  log?: (line: string) => void;
}

/** A message of the dial: `sand:` first, one HTTP/2 frame at most. */
function dialMessage(text: string): string {
  return (text.startsWith("sand:") ? text : `sand: ${text}`).slice(0, MAX_DIAL_MESSAGE);
}

/** An answer with a body, and the end of the connection. */
function answer(client: HeldClient, status: number, headers: string[], body: string, head = false): LocalStream {
  const reason = status === 201 ? "Created" : "OK";
  const bytes = Buffer.from(body);
  client.write(Buffer.from(`HTTP/1.1 ${status} ${reason}\r\n${[...headers, `Content-Length: ${head ? 0 : bytes.length}`, "Connection: close"].join("\r\n")}\r\n\r\n`));
  if (!head && bytes.length > 0) client.write(bytes);
  client.end();
  return { push: () => undefined, end: () => undefined, close: () => undefined };
}

/** An HTTP answer of the broker, read whole (Content-Length, chunked, or up to the end). */
export interface Answer {
  status: number;
  body: string;
}

function parseAnswer(bytes: Buffer): Answer {
  const text = bytes.toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) throw new Error("the answer has no HTTP head");
  const head = text.slice(0, end);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? Number.NaN);
  if (!Number.isFinite(status)) throw new Error("the answer has no HTTP status");
  let body = bytes.subarray(end + 4);
  const length = /\r\ncontent-length:\s*(\d+)/i.exec(head);
  if (length) body = body.subarray(0, Number(length[1]));
  else if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) {
    const parts: Buffer[] = [];
    for (let rest = body; rest.length > 0; ) {
      const line = rest.indexOf("\r\n");
      if (line < 0) break;
      const size = Number.parseInt(rest.subarray(0, line).toString(), 16);
      if (!(size > 0)) break;
      parts.push(rest.subarray(line + 2, line + 2 + size));
      rest = rest.subarray(line + 2 + size + 2);
    }
    body = Buffer.concat(parts);
  }
  return { status, body: body.toString() };
}

/** One request to the broker through the tunnel, on its own connection; the whole answer. */
export async function requestThrough(dialer: Dialer, request: Buffer): Promise<Answer> {
  const connection = await dialer(BROKER);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      connection.close();
      if (error && chunks.length === 0) return reject(new Error(error));
      try {
        resolve(parseAnswer(Buffer.concat(chunks)));
      } catch (failure) {
        reject(error ? new Error(error) : failure);
      }
    };
    connection.ondata = (data) => void chunks.push(Buffer.from(data));
    connection.onend = () => finish();
    connection.onclose = (error) => finish(error);
    connection.write(request);
  });
}

/** The message of an error answer of the broker (`{"message": ...}`), else its text. */
function answerMessage(answer: Answer): string {
  try {
    const message = (JSON.parse(answer.body) as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  } catch {
    // Not JSON.
  }
  return `status ${answer.status}${answer.body.trim() ? `: ${answer.body.trim().slice(0, 500)}` : ""}`;
}

/** The held dials of one tunnel client (see the top of the file). */
export class HeldDials {
  private readonly execs = new Map<string, HeldExec>();
  private coldHost = false;
  private learned: string | null = null;
  readonly graceMs: number;
  readonly holdMs: number;

  constructor(private readonly options: HeldDialOptions) {
    this.graceMs = options.graceMs ?? GRACE_MS;
    this.holdMs = options.holdMs ?? HOLD_MS;
  }

  /** A wait for the Docker host ended with no answer: the next requests of the dial are answered at once. */
  get cold(): boolean {
    return this.coldHost;
  }

  noteCold(): void {
    this.coldHost = true;
  }

  /** A connection is ready: the Docker host answers. */
  noteReady(): void {
    this.coldHost = false;
  }

  /** The API version of a ping answer of the broker (the first chunk of the answer). */
  learn(chunk: Uint8Array): void {
    const version = /\r\napi-version:\s*(\d+\.\d+)\s*\r\n/i.exec(Buffer.from(chunk).toString("latin1"))?.[1];
    if (version) this.learned = version;
  }

  get apiVersion(): string {
    return this.learned ?? FALLBACK_API_VERSION;
  }

  /** True for an exec create in the builder with a small body: its body decides (kind). */
  needsBody(request: RequestHead): boolean {
    return request.method === "POST" && request.path === `/containers/${BUILDER_NAME}/exec` && !request.chunked && request.bodyLength <= 64 * 1024;
  }

  /**
   * The kind of a request that this program can answer, else null. `body`: the bytes after the head (the whole body of
   * an exec create is needed). "held": an exec of this program (answered here even when the Docker host runs).
   */
  kind(request: RequestHead, body: Buffer): DialRequest | null {
    const { method, path } = request;
    const held = /^\/exec\/([^/]+)\/(start|json|resize)$/.exec(path);
    if (held && this.execs.has(decodeURIComponent(held[1]!))) return "held";
    if ((method === "GET" || method === "HEAD") && path === "/_ping") return "ping";
    if (method === "GET" && path === `/containers/${BUILDER_NAME}/json`) return "inspect";
    if (this.needsBody(request) && body.length >= request.bodyLength) {
      try {
        const spec = JSON.parse(body.subarray(0, request.bodyLength).toString() || "{}") as Record<string, unknown>;
        // Only the dial of buildx (stdin); a person's exec waits for the broker.
        if (isDialStdio(spec) && spec.AttachStdin === true) return "create";
      } catch {
        return null;
      }
    }
    return null;
  }

  /** The answer of this program to a request of kind `kind`. `bytes`: the head, the body, and any bytes after them. */
  answer(kind: DialRequest, request: RequestHead, bytes: Buffer, client: HeldClient): Outcome {
    const body = bytes.subarray(request.headLength, request.headLength + request.bodyLength);
    const json = ["Content-Type: application/json"];
    if (kind === "ping") {
      const headers = [`Api-Version: ${this.apiVersion}`, "Builder-Version: 2", "Docker-Experimental: false", "Ostype: linux", "Swarm: inactive", "Cache-Control: no-cache, no-store, must-revalidate", "Pragma: no-cache", "Content-Type: text/plain; charset=utf-8"];
      return { local: answer(client, 200, headers, "OK", request.method === "HEAD") };
    }
    if (kind === "inspect") return { local: answer(client, 200, json, JSON.stringify(startingBuilderInspect())) };
    if (kind === "create") {
      const id = `${HELD_EXEC}${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
      this.execs.set(id, { target: request.target, body: Buffer.from(body) });
      if (this.execs.size > MAX_HELD) this.execs.delete(this.execs.keys().next().value!);
      return { local: answer(client, 201, json, JSON.stringify({ Id: id })) };
    }
    const [, id = "", action] = /^\/exec\/([^/]+)\/(start|json|resize)$/.exec(request.path)!;
    const exec = this.execs.get(decodeURIComponent(id))!;
    if (action === "json") {
      // The exec of the broker: its inspect, through the broker.
      if (exec.exec) {
        const target = request.target.replace(`/exec/${id}/`, `/exec/${encodeURIComponent(exec.exec)}/`);
        const line = bytes.indexOf("\n");
        return { pipe: Buffer.concat([Buffer.from(`${request.method} ${target} HTTP/1.1\r\n`), bytes.subarray(line + 1)]) };
      }
      if (exec.failed) this.execs.delete(decodeURIComponent(id));
      return { local: answer(client, 200, json, JSON.stringify(heldExecInspect(decodeURIComponent(id), exec.failed === true, true))) };
    }
    if (action === "resize" || request.method !== "POST") return { local: answer(client, 200, [], "") };
    const upgrade = request.headers.some((header) => /^upgrade:/i.test(header));
    this.options.log?.(`the dial of the builder is held while the Docker host starts (at most ${Math.round(this.holdMs / 1000)} s)`);
    return { local: new Hold(exec, request, body, bytes.subarray(request.headLength + request.bodyLength), upgrade, client, this.options, this.holdMs) };
  }
}

/** Stop the reads of the client while the tunnel has this much to send. */
const HIGH_WATER = 4 * 1024 * 1024;

/** The start of a held exec: the answer at once, the hold, then the stream through the broker. */
class Hold implements LocalStream {
  private readonly filter = new SettingsAckFilter();
  /** All bytes of the client (for the gRPC error), and those for buildkitd. */
  private readonly raw: Buffer[] = [];
  private readonly kept: Buffer[] = [];
  private ended = false;
  private gone = false;
  private settled = false;
  private upstream: TunnelConnection | null = null;
  private piping = false;
  private refusal: GrpcRefusal | null = null;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly exec: HeldExec,
    private readonly request: RequestHead,
    private readonly startBody: Buffer,
    rest: Buffer,
    upgrade: boolean,
    private readonly client: HeldClient,
    private readonly options: HeldDialOptions,
    holdMs: number,
  ) {
    client.write(Buffer.from(execStreamHead(upgrade)));
    // The gRPC connect of buildx is done with this frame (the exec has stdin: only such an exec is held).
    client.write(stdFrame(1, h2Settings()));
    if (rest.length > 0) this.push(Buffer.from(rest));
    this.timer = setTimeout(
      () => this.fail(`sand: the Docker host of the sandbox did not answer in ${Math.round(holdMs / 1000)} s, so the BuildKit builder cannot start; run the build again`),
      holdMs,
    );
    void this.run();
  }

  push(chunk: Buffer): void {
    if (this.refusal) {
      if (!this.refusal.push(chunk)) this.client.end();
      return;
    }
    if (this.piping) return this.forward(this.filter.push(chunk));
    if (this.settled) return;
    this.raw.push(chunk);
    this.kept.push(this.filter.push(chunk));
  }

  end(): void {
    this.ended = true;
    if (this.piping) this.upstream?.end();
    else if (this.refusal) this.client.end();
  }

  close(): void {
    this.gone = true;
    clearTimeout(this.timer);
    this.upstream?.close();
  }

  private forward(bytes: Buffer): void {
    const upstream = this.upstream!;
    if (bytes.length > 0) upstream.write(bytes);
    if (upstream.buffered >= HIGH_WATER) {
      this.client.pause();
      const wait = () => (this.gone || upstream.buffered < HIGH_WATER ? this.client.resume() : setTimeout(wait, 5));
      setTimeout(wait, 5);
    }
  }

  private async run(): Promise<void> {
    const log = this.options.log ?? (() => undefined);
    let made: Answer;
    try {
      // The exec create of the client: the dial waits here for the Docker host.
      const head = `POST ${this.exec.target} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${this.exec.body.length}\r\nConnection: close\r\n\r\n`;
      made = await requestThrough(this.options.dialer, Buffer.concat([Buffer.from(head), this.exec.body]));
    } catch (error) {
      return this.fail(`sand: the Docker host of the sandbox cannot start, so the BuildKit builder cannot start: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.settled || this.gone) return;
    this.options.onUse?.();
    if (made.status !== 201) return this.fail(dialMessage(`the BuildKit builder of the sandbox: the exec of buildctl dial-stdio failed: ${answerMessage(made)}`));
    let id = "";
    try {
      id = String((JSON.parse(made.body) as { Id?: unknown }).Id ?? "");
    } catch {
      // Below.
    }
    if (!id) return this.fail("sand: the BuildKit builder of the sandbox: the exec of buildctl dial-stdio has no ID");
    this.exec.exec = id;
    let upstream: TunnelConnection;
    try {
      upstream = await this.options.dialer(BROKER);
    } catch (error) {
      return this.fail(`sand: the Docker host of the sandbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.settled || this.gone) return upstream.close();
    this.upstream = upstream;
    const ownId = /^\/exec\/([^/]+)\/start$/.exec(this.request.path)![1]!;
    const target = this.request.target.replace(`/exec/${ownId}/`, `/exec/${encodeURIComponent(id)}/`);
    let head: Buffer | null = Buffer.alloc(0);
    upstream.ondata = (data) => {
      if (head === null) return this.client.write(data);
      head = Buffer.concat([head, Buffer.from(data)]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString())?.[1] ?? 0);
      const after = head.subarray(end + 4);
      head = null;
      if (status !== 101 && status !== 200) {
        this.exec.exec = undefined;
        return this.fail(dialMessage(`the BuildKit builder of the sandbox: the start of buildctl dial-stdio failed: status ${status} ${after.toString().trim().slice(0, 500)}`));
      }
      this.settled = true;
      clearTimeout(this.timer);
      this.piping = true;
      log(`the held dial of the builder goes on to the exec ${id}`);
      if (after.length > 0) this.client.write(after);
      // The kept bytes (no ACK of the SETTINGS of this program), then the stream.
      this.forward(Buffer.concat(this.kept));
      this.kept.length = 0;
      this.raw.length = 0;
      if (this.ended) upstream.end();
    };
    upstream.onend = () => {
      if (this.piping) this.client.end();
    };
    upstream.onclose = (error) => {
      if (!this.piping) return this.fail(`sand: the Docker host of the sandbox closed the dial of the builder${error ? `: ${error}` : ""}`);
      if (error) this.client.destroy();
      else this.client.end();
    };
    const startHead = [
      `POST ${target} HTTP/1.1`,
      "Host: docker",
      "Content-Type: application/json",
      `Content-Length: ${this.startBody.length}`,
      "Connection: Upgrade",
      "Upgrade: tcp",
      `${DIAL_ANSWERED_HEADER}: ${DIAL_ANSWERED}`,
    ].join("\r\n");
    upstream.write(Buffer.concat([Buffer.from(`${startHead}\r\n\r\n`), this.startBody]));
  }

  /** The `sand:` message on stderr, and the gRPC error for each request (the SETTINGS went out at the start). */
  private fail(message: string): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.exec.failed = true;
    const upstream = this.upstream;
    this.upstream = null;
    upstream?.close();
    (this.options.log ?? (() => undefined))(message);
    if (this.gone) return;
    this.client.write(stdFrame(2, Buffer.from(`${message}\n`)));
    const refusal = new GrpcRefusal(message, (bytes) => this.client.write(stdFrame(1, bytes)));
    this.refusal = refusal;
    const open = refusal.push(Buffer.concat(this.raw));
    this.raw.length = 0;
    this.kept.length = 0;
    if (!open || this.ended) this.client.end();
  }
}
