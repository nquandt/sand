import type { ByteStream } from "../contract/backend.ts";
import type { DockerHostManager } from "./docker-host.ts";
import type { SandboxEntry } from "./store.ts";

/**
 * One connection of the Docker tunnel in the control plane (`GET /docker/v1/<port>`, a WebSocket;
 * docs/docker-design.md, section 4). The tunnel client in the sandbox (src/docker-host/tunnel.ts) opens one WebSocket
 * for each TCP connection. The messages:
 * - binary: bytes, in each direction;
 * - text "eof": the sender ends its data (a half-close); the other direction stays open;
 * - text "ready" (to the sandbox): the connection to the port in the Docker host is open;
 * - text "error <message>" (to the sandbox): the connection failed; the WebSocket closes after it.
 */

export const TUNNEL_READY = "ready";
export const TUNNEL_EOF = "eof";
export const TUNNEL_ERROR = "error ";

/** `?passive=1`: no create, no start, not a use. `?container=<id>`: a container port of that container. */
export interface DockerTunnelOptions {
  passive?: boolean;
  container?: string;
}

export interface TunnelSocket {
  binary(data: Uint8Array): void;
  text(message: string): void;
  close(code: number, reason?: string): void;
}

export class DockerTunnel {
  private stream: ByteStream | null = null;
  /** The messages of the sandbox before the stream is open. */
  private readonly early: Array<Uint8Array | string> = [];
  private closed = false;
  private release: (() => void) | null = null;

  constructor(
    private readonly hosts: DockerHostManager,
    private readonly entry: SandboxEntry,
    private readonly port: number,
    private readonly socket: TunnelSocket,
    /** The options of the route (`?passive=1`, `?container=<id>`; see DockerHostManager.dial). */
    private readonly options: DockerTunnelOptions = {},
  ) {}

  /** The WebSocket is open: connect to the port in the Docker host. */
  async open(): Promise<void> {
    let stream: ByteStream;
    try {
      stream = await this.hosts.dial(this.entry, this.port, this.options);
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.socket.text(`${TUNNEL_ERROR}${message}`);
      this.socket.close(1011, "the Docker host connection failed");
      this.closed = true;
      return;
    }
    if (this.closed) return stream.close();
    this.stream = stream;
    // A passive connection (the port list of the forwarder) does not keep the Docker host in use.
    if (!this.options.passive) this.release = this.hosts.track(this.entry);
    stream.attach({
      data: (chunk) => this.socket.binary(chunk),
      end: () => this.socket.text(TUNNEL_EOF),
      close: (error) => {
        if (this.closed) return;
        if (error) this.socket.text(`${TUNNEL_ERROR}${error}`);
        this.finish();
        this.socket.close(1000);
      },
    });
    this.socket.text(TUNNEL_READY);
    for (const message of this.early.splice(0)) this.message(message);
  }

  /** A message of the sandbox. */
  message(message: Uint8Array | string): void {
    if (this.closed) return;
    if (!this.stream) {
      this.early.push(message);
      return;
    }
    if (typeof message !== "string") this.stream.write(message);
    else if (message === TUNNEL_EOF) this.stream.end();
  }

  /** The WebSocket closed. */
  closedBySandbox(): void {
    this.stream?.close();
    this.finish();
  }

  private finish(): void {
    this.closed = true;
    this.release?.();
    this.release = null;
  }
}
