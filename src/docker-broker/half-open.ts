/**
 * TCP and Unix sockets with a real half-close, as Node streams (for the broker).
 *
 * `node:net` in Bun 1.3 ignores `allowHalfOpen`: a server socket that got the end of the data of its peer cannot write
 * any more, and a client socket that called `end()` gets no more data. A hijacked Docker stream (attach, exec, `run`)
 * needs both: the Docker CLI closes its side after the upgrade, and the output comes after that. The sockets of Bun
 * (`Bun.listen`, `Bun.connect` with `allowHalfOpen`, and `shutdown()` for the half-close) keep a half-closed connection
 * open, so this module wraps them in a `Duplex` with `allowHalfOpen`: `end()` is a half-close, and the stream reads
 * until the peer ends its data.
 *
 * The data of the socket always goes into the buffer of the stream (Bun loses the data of a `node:net` socket that has
 * no reader; this stream keeps it until a reader comes). A full buffer pauses the socket.
 *
 * A limit of Bun 1.3: a Unix socket listener ignores `allowHalfOpen`. It closes a connection when it reads the end of
 * the data of the peer (a write in the `end` handler still goes out, a later one does not). A socket that is paused does
 * not read the end, so `holdReads()` keeps such a connection open for writes: the broker uses it for a hijacked stream
 * with no stdin on its Unix socket (the scoped socket).
 */

import { Duplex } from "node:stream";

type BunSocket = Bun.Socket<HalfOpenSocket>;

export class HalfOpenSocket extends Duplex {
  remoteAddress: string | undefined;
  private socket: BunSocket | null = null;
  /** The write that waits for the socket (a connect), or for a drain (a write of Bun can take only a part). */
  private pending: { data: Uint8Array; callback: (error?: Error | null) => void } | null = null;
  private ending = false;
  private readEnded = false;
  /** The socket is closed: a write goes nowhere. */
  private socketClosed = false;
  /** Read no more from the socket (holdReads). */
  private held = false;

  /** `unixListener`: a connection of a Unix socket listener, which closes at the end of the data of its peer. */
  constructor(readonly unixListener = false) {
    super({ allowHalfOpen: true });
  }

  /** Read no more from the socket, so that a Unix socket listener does not read the end of the data and close. */
  holdReads(): void {
    this.held = true;
    this.socket?.pause();
  }

  /** The socket is open. */
  attach(socket: BunSocket): void {
    this.socket = socket;
    this.remoteAddress = socket.remoteAddress;
    if (this.destroyed) return void socket.end();
    if (this.held) socket.pause();
    this.flush();
    if (this.ending && !this.pending) socket.shutdown();
  }

  override _read(): void {
    if (!this.held) this.socket?.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.pending = { data: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), callback };
    this.flush();
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.ending = true;
    // _final comes after the last write is done; with no socket yet, attach() sends the half-close.
    this.socket?.shutdown();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const pending = this.pending;
    this.pending = null;
    pending?.callback(error ?? new Error("the socket is closed"));
    if (this.socket) {
      if (error) this.socket.terminate();
      else this.socket.end();
    }
    callback(error);
  }

  private flush(): void {
    const socket = this.socket;
    const pending = this.pending;
    if (!pending) return;
    if (this.socketClosed) {
      this.pending = null;
      return pending.callback();
    }
    if (!socket) return;
    const written = socket.write(pending.data);
    if (written < 0) {
      this.pending = null;
      return pending.callback();
    }
    if (written < pending.data.length) {
      pending.data = pending.data.subarray(written);
      return;
    }
    this.pending = null;
    pending.callback();
  }

  /** The handlers of the Bun socket. */
  static readonly handlers: Bun.SocketHandler<HalfOpenSocket> = {
    data(socket, chunk) {
      if (!socket.data.push(Buffer.from(chunk))) socket.pause();
    },
    drain(socket) {
      socket.data.flush();
    },
    end(socket) {
      socket.data.endRead();
    },
    close(socket, error) {
      socket.data.onClose(error);
    },
    error(socket, error) {
      socket.data.destroy(error);
    },
  };

  /** The socket closed. The rest of the read buffer stays for the reader; then the stream is destroyed ("close"). */
  private onClose(error?: Error): void {
    this.socketClosed = true;
    this.flush();
    if (error) return void this.destroy(error);
    this.endRead();
    if (this.readableEnded) this.destroy();
    else this.once("end", () => this.destroy());
  }

  private endRead(): void {
    if (this.readEnded) return;
    this.readEnded = true;
    this.push(null);
  }
}

/** Listen on "<port>"/"<host>:<port>" (TCP) or a Unix socket path, with a half-open stream for each connection. */
export function listenHalfOpen(
  address: { hostname: string; port: number } | { unix: string },
  onConnection: (stream: HalfOpenSocket) => void,
): Bun.SocketListener<HalfOpenSocket> {
  return Bun.listen<HalfOpenSocket>({
    ...address,
    allowHalfOpen: true,
    socket: {
      ...HalfOpenSocket.handlers,
      open(socket) {
        const stream = new HalfOpenSocket("unix" in address);
        socket.data = stream;
        stream.attach(socket);
        onConnection(stream);
      },
    },
  } as Bun.TCPSocketListenOptions<HalfOpenSocket>);
}

/** Connect to a TCP port or a Unix socket. The stream takes writes at once; they go out when the socket is open. */
export function connectHalfOpen(address: { hostname: string; port: number } | { unix: string }): HalfOpenSocket {
  const stream = new HalfOpenSocket();
  Bun.connect<HalfOpenSocket>({
    ...address,
    allowHalfOpen: true,
    data: stream,
    socket: HalfOpenSocket.handlers,
  } as Bun.TCPSocketConnectOptions<HalfOpenSocket>).then(
    (socket) => stream.attach(socket),
    (error: unknown) => stream.destroy(error instanceof Error ? error : new Error(String(error))),
  );
  return stream;
}
