import type { ByteStream, ByteStreamHandlers } from "../contract/backend.ts";
import { SandError } from "../contract/types.ts";
import { DIAL_MAGIC, FrameReader, frame } from "../docker-host/dial.ts";

/**
 * A byte stream to a port in an Azure Docker host, through the exec stream of the Azure API (the WebSocket of
 * azure-terminal.ts). The exec stream runs `sand-docker-dial` (src/docker-host/dial.ts) in the Docker host. The
 * program writes DIAL_MAGIC first, then sand frames on stdout; it reads sand frames on stdin.
 *
 * The exec stream carries stdin and stdout as base64 in JSON frames. The magic line lets the reader skip each byte
 * before it (an echo of a terminal, or a message of the shell), thus the bridge also works when the API gives a TTY.
 */

export interface ExecDialOptions {
  /** The address of the exec stream (AzureApi.terminal). */
  url: string;
  token: string;
  /** The path of the program in the Docker host. */
  command: string;
  /** The start frame for the program (JSON). */
  start: object;
  /** True: ask the API for a TTY. Default false: the bytes pass as they are. */
  tty?: boolean;
  /** The time for the start of the program, the engine and the connection. Default: 180 s. */
  timeoutMs?: number;
}

/** The largest piece of data in one stdin frame of the exec stream. */
const CHUNK = 48 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAGIC = encoder.encode(DIAL_MAGIC);

interface ExecFrame {
  type: string;
  data?: string | null;
  exitCode?: number | null;
}

/** The position after the magic line in the data, or -1. */
function afterMagic(data: Uint8Array): number {
  outer: for (let i = 0; i + MAGIC.length <= data.length; i++) {
    for (let j = 0; j < MAGIC.length; j++) if (data[i + j] !== MAGIC[j]) continue outer;
    return i + MAGIC.length;
  }
  return -1;
}

export function dialExec(options: ExecDialOptions): Promise<ByteStream> {
  return new Promise<ByteStream>((resolve, reject) => {
    // Bun accepts headers in the second argument. The browser type does not know this.
    const socket = new WebSocket(options.url, { headers: { authorization: `Bearer ${options.token}` } } as never);
    socket.binaryType = "arraybuffer";
    const reader = new FrameReader();
    /** The bytes before the magic line. */
    let preamble = new Uint8Array(0);
    let synced = false;
    let ready = false;
    let closed = false;
    let stderr = "";
    let exitCode: number | null = null;
    let handlers: ByteStreamHandlers | null = null;
    /** Events before `attach`. */
    const pending: Array<(h: ByteStreamHandlers) => void> = [];
    const emit = (event: (h: ByteStreamHandlers) => void) => (handlers ? event(handlers) : pending.push(event));

    const timer = setTimeout(() => fail(`no answer in ${Math.round((options.timeoutMs ?? 180_000) / 1000)} s`), options.timeoutMs ?? 180_000);

    const sendStdin = (data: Uint8Array) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: "stdin", data: Buffer.from(data).toString("base64") }));
    };
    const sendFrame = (kind: string, data?: Uint8Array) => {
      if (!data || data.length <= CHUNK) return sendStdin(frame(kind, data));
      for (let at = 0; at < data.length; at += CHUNK) sendStdin(frame(kind, data.subarray(at, at + CHUNK)));
    };

    const finish = (error?: string) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
      if (!ready) {
        reject(new SandError("backend", `azure: the Docker host connection failed: ${error ?? "the exec stream closed"}`));
        return;
      }
      emit((h) => h.close(error));
    };
    const fail = (error: string) => finish(error);

    const stream: ByteStream = {
      write: (data) => {
        if (!closed) sendFrame("d", data);
      },
      end: () => {
        if (!closed) sendFrame("c");
      },
      close: () => finish(),
      attach: (next) => {
        handlers = next;
        for (const event of pending.splice(0)) event(next);
      },
    };

    const onFrames = (data: Uint8Array) => {
      for (const { kind, data: body } of reader.push(data)) {
        if (kind === "r" && !ready) {
          ready = true;
          clearTimeout(timer);
          resolve(stream);
        } else if (kind === "d") emit((h) => h.data(body));
        else if (kind === "c") emit((h) => h.end());
        else if (kind === "e") return fail(decoder.decode(body));
        else if (kind === "x") return finish();
      }
    };

    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "start", start: { command: options.command, environment: {}, tty: options.tty === true, width: 80, height: 24 } }));
    };
    socket.onmessage = (event) => {
      let message: ExecFrame;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : decoder.decode(event.data as ArrayBuffer)) as ExecFrame;
      } catch {
        return;
      }
      if (message.type === "stdout" && message.data) {
        const bytes = new Uint8Array(Buffer.from(message.data, "base64"));
        if (synced) return onFrames(bytes);
        const joined = new Uint8Array(preamble.length + bytes.length);
        joined.set(preamble);
        joined.set(bytes, preamble.length);
        const at = afterMagic(joined);
        if (at < 0) {
          // Keep only the end: the magic line can be cut between two frames.
          preamble = joined.slice(Math.max(0, joined.length - 4096));
          return;
        }
        synced = true;
        preamble = new Uint8Array(0);
        // The program is ready for its start frame.
        sendFrame("s", encoder.encode(JSON.stringify(options.start)));
        onFrames(joined.subarray(at));
      } else if (message.type === "stderr" && message.data) {
        stderr = (stderr + Buffer.from(message.data, "base64").toString("utf8")).slice(-2000);
      } else if (message.type === "exit_code") {
        exitCode = message.exitCode ?? 0;
      } else if (message.type === "error") {
        fail(message.data ?? "unknown error");
      }
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      const detail = stderr.trim() || (exitCode !== null && exitCode !== 0 ? `the program stopped with the code ${exitCode}` : "");
      if (!ready) fail(detail || `the exec stream closed (${event.reason || event.code})`);
      else finish(exitCode !== null && exitCode !== 0 ? detail || undefined : undefined);
    };
  });
}
