import type { Link, LinkStream } from "./link.ts";
import type { SandboxEntry } from "./store.ts";
import { exitCode, frame, FrameReader, sizeFrame, startFrame } from "../link/frames.ts";

/**
 * One terminal of the web app: the join between a WebSocket of a browser and
 * a stream of the connection program in the sandbox (see docs/web.md).
 *
 * The browser sends:
 * - a text message with JSON: {"type":"start","command":"agent"|"shell","cols":N,"rows":N},
 *   then {"type":"resize","cols":N,"rows":N} when the size changes;
 * - a binary message: terminal input.
 * The service sends:
 * - a binary message: terminal output;
 * - a text message with JSON: {"type":"exit","code":N} or {"type":"error","message":"..."}.
 */

/** The browser side. `serve` gives an object that writes to the WebSocket. */
export interface TerminalPeer {
  binary(data: Uint8Array): void;
  text(message: { type: "exit"; code: number } | { type: "error"; message: string }): void;
  close(): void;
}

/** The largest input frame. The connection program refuses a frame of more than 1 MiB. */
const INPUT_CHUNK = 64 * 1024;
const SHELL = ["bash", "-l"];

export class TerminalSession {
  private stream: LinkStream | undefined;
  private readonly reader = new FrameReader();
  private started = false;
  private done = false;

  constructor(
    private readonly link: Link,
    private readonly entry: SandboxEntry,
    private readonly peer: TerminalPeer,
  ) {}

  /** A message from the browser. */
  async message(data: string | Uint8Array): Promise<void> {
    if (this.done) return;
    if (typeof data !== "string") {
      for (let offset = 0; offset < data.length; offset += INPUT_CHUNK) {
        this.stream?.write(frame("d", data.subarray(offset, offset + INPUT_CHUNK)));
      }
      return;
    }
    let message: { type?: unknown; command?: unknown; cols?: unknown; rows?: unknown };
    try {
      message = JSON.parse(data);
    } catch {
      return this.fail("the message is not JSON");
    }
    const cols = Number(message.cols) || 80;
    const rows = Number(message.rows) || 24;
    if (message.type === "resize") {
      this.stream?.write(sizeFrame(cols, rows));
    } else if (message.type === "start" && !this.started) {
      this.started = true;
      // A sandbox with no agent session (for example "sand new" with no prompt) gets a shell, not an error:
      // the web app opens the terminal of such a session as "agent", and before it showed nothing.
      const noAgent = message.command !== "shell" && !this.entry.command;
      const argv = message.command === "shell" || !this.entry.command ? SHELL : this.entry.command;
      try {
        this.stream = await this.link.open(this.entry.endpoint!, {
          data: (chunk) => this.fromSandbox(chunk),
          close: () => this.fail("the sandbox did not accept the connection, or the connection stopped. Make sure that the sandbox runs."),
        });
      } catch (error) {
        return this.fail(`no connection to the sandbox: ${error instanceof Error ? error.message : error}`);
      }
      if (this.done) return this.stream.close();
      if (noAgent) this.peer.binary(new TextEncoder().encode(`sand: the sandbox ${this.entry.name} has no agent session, so this is a shell.\r\n`));
      this.stream.write(
        startFrame({ argv, cwd: "/workspace", env: { TERM: "xterm-256color", COLORTERM: "truecolor" }, cols, rows }),
      );
    }
  }

  /** The browser closed the connection. The connection program then stops the terminal, and the agent continues. */
  closed(): void {
    this.done = true;
    this.stream?.close();
  }

  private fromSandbox(chunk: Uint8Array): void {
    for (const { kind, data } of this.reader.push(chunk)) {
      if (this.done) return;
      if (kind === "d") this.peer.binary(data);
      else if (kind === "x") this.end({ type: "exit", code: exitCode(data) });
      else if (kind === "e") this.fail(new TextDecoder().decode(data));
    }
  }

  private fail(message: string): void {
    this.end({ type: "error", message });
  }

  private end(message: Parameters<TerminalPeer["text"]>[0]): void {
    if (this.done) return;
    this.done = true;
    this.peer.text(message);
    this.peer.close();
    this.stream?.close();
  }
}
