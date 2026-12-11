/**
 * The answer of the broker to `buildctl dial-stdio` when the builder of the sandbox cannot run (docs/docker-design.md,
 * "Errors of the builder"): the image cannot be pulled, the host has no AppArmor profile for it, the engine refuses it.
 *
 * buildx (the remote driver, `docker-container://sand-builder`) runs `docker exec -i sand-builder buildctl dial-stdio`
 * and speaks gRPC over its stdin and stdout. An error of `docker exec` goes to the stderr of that command, which buildx
 * keeps for its debug log only, and the connection error is `Unavailable`, which the BuildKit client retries until
 * "[internal] waiting for connection: context deadline exceeded" (buildx driver/remote, BuildKit client.Wait). An
 * answer of the server with another gRPC status ends the wait at once, and buildx prints its message. So the broker
 * answers the exec itself: a minimal HTTP/2 server (no HPACK decoding: it needs only the stream IDs) that answers each
 * request with the gRPC status FAILED_PRECONDITION and the `sand:` message, in the stdout frames of a Docker exec stream
 * (no TTY). The message also goes to stderr, for a person who runs the exec.
 *
 * The same HTTP/2 framing serves the held dial (docs/docker-design.md, "A slow start of the builder"): while the builder
 * starts, the broker answers the dial with its own SETTINGS at once (the gRPC handshake is done, so the connect
 * deadline of the BuildKit client no longer runs) and holds the bytes of the client until buildkitd is there.
 * SettingsAckFilter takes out the one frame that buildkitd must not get: the ACK of the SETTINGS of the broker.
 *
 * The file uses only the built-in modules, thus it compiles with broker.ts.
 */

/** The gRPC status of the answer: the builder cannot serve (not UNAVAILABLE, which the client retries). */
export const GRPC_FAILED_PRECONDITION = 9;
/** The client connection preface of HTTP/2 (RFC 9113, section 3.4). */
const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
const FRAME_HEADERS = 0x1;
const FRAME_SETTINGS = 0x4;
const FRAME_PING = 0x6;
const FRAME_GOAWAY = 0x7;
const FLAG_ACK = 0x1;
const FLAG_END_STREAM = 0x1;
const FLAG_END_HEADERS = 0x4;

/** One HTTP/2 frame: a 9-byte header (length, type, flags, stream) and the payload. */
export function h2Frame(type: number, flags: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head[3] = type;
  head[4] = flags;
  head.writeUInt32BE(stream & 0x7fffffff, 5);
  return Buffer.concat([head, payload]);
}

/** An HPACK integer with a prefix of `bits` bits; `first`: the high bits of the first byte (RFC 7541, 5.1). */
function hpackInteger(value: number, bits: number, first: number): Buffer {
  const max = (1 << bits) - 1;
  if (value < max) return Buffer.from([first | value]);
  const bytes = [first | max];
  let rest = value - max;
  while (rest >= 128) {
    bytes.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

/** An HPACK string, not Huffman coded. */
function hpackString(text: string): Buffer {
  const bytes = Buffer.from(text, "latin1");
  return Buffer.concat([hpackInteger(bytes.length, 7, 0), bytes]);
}

/** A literal header field without indexing, with a new name (RFC 7541, 6.2.2): no table of the decoder changes. */
function literal(name: string, value: string): Buffer {
  return Buffer.concat([Buffer.from([0]), hpackString(name), hpackString(value)]);
}

/** The percent-encoding of grpc-message: UTF-8, each byte outside 0x20-0x7E and "%" as %XX. */
export function grpcMessage(message: string): string {
  let out = "";
  for (const byte of Buffer.from(message, "utf8")) {
    out += byte >= 0x20 && byte <= 0x7e && byte !== 0x25 ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** The header block of a trailers-only gRPC answer: `:status: 200` (static table index 8), the type, the status. */
export function grpcErrorBlock(code: number, message: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x88]),
    literal("content-type", "application/grpc"),
    literal("grpc-status", String(code)),
    literal("grpc-message", grpcMessage(message)),
  ]);
}

/**
 * An HTTP/2 server that answers each request with a gRPC error. `write` gets the bytes for the client; `push` takes
 * the bytes of the client and gives false when the connection is over (a GOAWAY, or no HTTP/2 preface).
 */
export class GrpcRefusal {
  private buffer: Buffer = Buffer.alloc(0);
  private prefaced = false;
  private readonly answered = new Set<number>();
  private readonly block: Buffer;

  constructor(message: string, private readonly write: (bytes: Buffer) => void) {
    this.block = grpcErrorBlock(GRPC_FAILED_PRECONDITION, message);
  }

  /** The server preface: an empty SETTINGS frame. */
  start(): void {
    this.write(h2Frame(FRAME_SETTINGS, 0, 0));
  }

  push(chunk: Buffer): boolean {
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (!this.prefaced) {
      const length = Math.min(this.buffer.length, PREFACE.length);
      if (!this.buffer.subarray(0, length).equals(PREFACE.subarray(0, length))) return false;
      if (this.buffer.length < PREFACE.length) return true;
      this.buffer = this.buffer.subarray(PREFACE.length);
      this.prefaced = true;
    }
    while (this.buffer.length >= 9) {
      const length = this.buffer.readUIntBE(0, 3);
      if (this.buffer.length < 9 + length) break;
      const type = this.buffer[3]!;
      const flags = this.buffer[4]!;
      const stream = this.buffer.readUInt32BE(5) & 0x7fffffff;
      const payload = this.buffer.subarray(9, 9 + length);
      this.buffer = this.buffer.subarray(9 + length);
      if (type === FRAME_SETTINGS && !(flags & FLAG_ACK)) this.write(h2Frame(FRAME_SETTINGS, FLAG_ACK, 0));
      else if (type === FRAME_PING && !(flags & FLAG_ACK)) this.write(h2Frame(FRAME_PING, FLAG_ACK, 0, Buffer.from(payload)));
      else if (type === FRAME_HEADERS && stream % 2 === 1 && !this.answered.has(stream)) {
        this.answered.add(stream);
        this.write(h2Frame(FRAME_HEADERS, FLAG_END_STREAM | FLAG_END_HEADERS, stream, this.block));
      } else if (type === FRAME_GOAWAY) return false;
    }
    return true;
  }
}

/** One frame of a Docker exec stream with no TTY: 1 stdout, 2 stderr; 3 zero bytes; the length (big-endian). */
export function stdFrame(stream: 1 | 2, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
}

/** The SETTINGS frame of a server preface with no setting (all the defaults): the first frame of the held dial. */
export function h2Settings(): Buffer {
  return h2Frame(FRAME_SETTINGS, 0, 0);
}

/**
 * The bytes of the client of a held dial, for buildkitd: all of them but the first SETTINGS ACK, which acknowledges the
 * SETTINGS of the broker (buildkitd sent no such frame). The client sends it after its preface and its SETTINGS, before
 * or after buildkitd is there; the ACK of the SETTINGS of buildkitd comes later and goes on. Bytes that are not HTTP/2
 * go on as they are.
 */
export class SettingsAckFilter {
  private held: Buffer = Buffer.alloc(0);
  private prefaced = false;
  private done = false;

  /** The bytes to give buildkitd now (a frame that is not whole yet waits for the next chunk). */
  push(chunk: Buffer): Buffer {
    if (this.done) return chunk;
    const data = this.held.length > 0 ? Buffer.concat([this.held, chunk]) : chunk;
    const out: Buffer[] = [];
    let at = 0;
    if (!this.prefaced) {
      const length = Math.min(data.length, PREFACE.length);
      if (!data.subarray(0, length).equals(PREFACE.subarray(0, length))) {
        this.done = true;
        this.held = Buffer.alloc(0);
        return data;
      }
      if (data.length < PREFACE.length) {
        this.held = Buffer.from(data);
        return Buffer.alloc(0);
      }
      this.prefaced = true;
      at = PREFACE.length;
      out.push(data.subarray(0, at));
    }
    while (data.length - at >= 9) {
      const end = at + 9 + data.readUIntBE(at, 3);
      if (data.length < end) break;
      if (data[at + 3] === FRAME_SETTINGS && (data[at + 4]! & FLAG_ACK) !== 0) {
        this.done = true;
        this.held = Buffer.alloc(0);
        out.push(data.subarray(end));
        return Buffer.concat(out);
      }
      out.push(data.subarray(at, end));
      at = end;
    }
    this.held = Buffer.from(data.subarray(at));
    return Buffer.concat(out);
  }
}

// == The held dial, shared by the broker and the tunnel client of a cloud sandbox

/** The name of the builder for the agent: `docker-container://sand-builder` (builder.ts re-exports it). */
export const BUILDER_NAME = "sand-builder";
/** The only command of an exec in the builder: the buildx remote driver runs it through `docker exec -i`. */
export const DIAL_STDIO = ["buildctl", "dial-stdio"];
/** The longest `sand:` message in a gRPC answer (one HTTP/2 frame). */
export const MAX_DIAL_MESSAGE = 4000;

/**
 * The header of the two layers of the held dial (docs/docker-design.md, "A slow start of the builder"). The tunnel
 * client in a cloud sandbox (src/docker-host/held-dial.ts) answers the dial itself while the Docker host starts: it
 * sent the SETTINGS of a server to the client and takes out the client's ACK of them. When it then starts the exec in
 * the broker, it sends `X-Sand-Dial: answered`: the broker holds that start as before, but sends no SETTINGS of its
 * own and takes out no ACK (the bytes that it gets are the ones for buildkitd). With no header (the Docker backend, a
 * direct request) the broker answers as the only layer.
 */
export const DIAL_ANSWERED_HEADER = "X-Sand-Dial";
export const DIAL_ANSWERED = "answered";

/** True if the request head has `X-Sand-Dial: answered` (any case of the name). */
export function dialAnswered(headers: string[]): boolean {
  return headers.some((header) => /^x-sand-dial:\s*answered\s*$/i.test(header));
}

/**
 * True for the exec body of `buildctl dial-stdio` as the buildx remote driver sends it: exactly that command, with no
 * user, no environment, no working directory, no TTY and no privilege.
 */
export function isDialStdio(spec: Record<string, unknown>): boolean {
  const cmd = spec.Cmd;
  const exact = Array.isArray(cmd) && cmd.length === DIAL_STDIO.length && cmd.every((part, index) => part === DIAL_STDIO[index]);
  const empty = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  return exact && spec.Privileged !== true && spec.Tty !== true && empty(spec.User) && empty(spec.Env) && empty(spec.WorkingDir);
}

/** The answer head of an exec start (no TTY): 101 for a hijack (`Upgrade: tcp`), else 200 and the stream. */
export function execStreamHead(upgrade: boolean): string {
  return upgrade
    ? "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"
    : "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: close\r\n\r\n";
}

/** The answer of an inspect of the builder while it starts: it is there, not running yet (and the last error). */
export function startingBuilderInspect(error = ""): Record<string, unknown> {
  return { Id: "", Name: `/${BUILDER_NAME}`, State: { Status: "created", Running: false, ExitCode: 0, Error: error }, Config: { Labels: {} } };
}

/** The inspect of a held exec that has no exec of the engine: running while held, else ended with the code 1. */
export function heldExecInspect(id: string, failed: boolean, stdin: boolean): Record<string, unknown> {
  return { ID: id, Running: !failed, ExitCode: failed ? 1 : 0, ContainerID: "", OpenStdin: stdin, ProcessConfig: { entrypoint: "buildctl", arguments: ["dial-stdio"], tty: false } };
}
