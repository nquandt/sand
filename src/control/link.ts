import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkProgram } from "../link/frames.ts";

/**
 * The connection of the control plane to the sandboxes. One `sand-link bridge`
 * process holds the iroh endpoint of the service. For each terminal, the
 * service opens a TCP connection to the bridge on 127.0.0.1, and the bridge
 * joins it to a stream of the sandbox.
 */

export interface LinkStream {
  write(data: Uint8Array): void;
  close(): void;
}

export interface LinkHandlers {
  data(chunk: Uint8Array): void;
  close(): void;
}

/** What the service needs from the bridge. A test gives a different object. */
export interface Link {
  /** The endpoint ID of the control plane. Each sandbox must have it in its allow list. */
  readonly endpoint: string;
  open(endpoint: string, handlers: LinkHandlers): Promise<LinkStream>;
}

export interface BridgeOptions {
  /** The secret key of the endpoint, as 64 hexadecimal characters. Not there: `keyFile` holds it. */
  key?: string;
  /** The key file. The bridge makes the file if it does not exist. */
  keyFile?: string;
  program?: string;
}

export class LinkBridge implements Link {
  private constructor(
    private readonly child: Bun.Subprocess<"pipe", "pipe", "inherit">,
    private readonly port: number,
    private readonly secret: string,
    readonly endpoint: string,
  ) {}

  static async start(options: BridgeOptions = {}): Promise<LinkBridge> {
    let keyFile = options.keyFile;
    if (options.key) {
      if (!/^[0-9a-f]{64}$/.test(options.key)) throw new Error("the link key must be 64 hexadecimal characters");
      const dir = join(tmpdir(), `sand-link-${process.pid}`);
      mkdirSync(dir, { recursive: true });
      keyFile = join(dir, "key");
      writeFileSync(keyFile, options.key, { mode: 0o600 });
      chmodSync(keyFile, 0o600);
    }
    if (!keyFile) throw new Error("give the link key or a key file");
    const child = Bun.spawn([options.program ?? linkProgram(), "bridge", "--key", keyFile], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    // The first line tells the port, the secret and the endpoint ID.
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the sand-link bridge did not start");
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const info = JSON.parse(text.slice(0, text.indexOf("\n"))) as { port: number; secret: string; endpoint: string };
    return new LinkBridge(child, info.port, info.secret, info.endpoint);
  }

  async open(endpoint: string, handlers: LinkHandlers): Promise<LinkStream> {
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: this.port,
      socket: {
        data: (_socket, chunk) => handlers.data(new Uint8Array(chunk)),
        close: () => handlers.close(),
        error: () => handlers.close(),
      },
    });
    socket.write(`${this.secret} ${endpoint}\n`);
    return {
      write: (data) => {
        socket.write(data);
        socket.flush();
      },
      close: () => socket.end(),
    };
  }

  async stop(): Promise<void> {
    // The bridge stops when its standard input closes.
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 2000);
    await this.child.exited;
    clearTimeout(timer);
  }
}
