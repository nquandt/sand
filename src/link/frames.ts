import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The frames of a terminal stream of sand-link (see link/src/main.rs).
 * One byte for the type, four bytes for the length (big-endian), then the data.
 *
 * To the sandbox:   "s" start (JSON), "d" terminal input, "w" size.
 * From the sandbox: "d" terminal output, "x" exit code, "e" error text.
 */

export interface TerminalStart {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface Frame {
  kind: string;
  data: Uint8Array;
}

export function frame(kind: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.length);
  out[0] = kind.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, data.length);
  out.set(data, 5);
  return out;
}

export const startFrame = (start: TerminalStart) => frame("s", new TextEncoder().encode(JSON.stringify(start)));

export function sizeFrame(cols: number, rows: number): Uint8Array {
  const data = new Uint8Array(4);
  const view = new DataView(data.buffer);
  view.setUint16(0, Math.min(Math.max(Math.trunc(cols) || 80, 1), 1000));
  view.setUint16(2, Math.min(Math.max(Math.trunc(rows) || 24, 1), 1000));
  return frame("w", data);
}

/** Make frames from the chunks of a byte stream. */
export class FrameReader {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    const frames: Frame[] = [];
    while (this.buffer.length >= 5) {
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(1);
      if (this.buffer.length < 5 + length) break;
      frames.push({ kind: String.fromCharCode(this.buffer[0]!), data: this.buffer.slice(5, 5 + length) });
      this.buffer = this.buffer.slice(5 + length);
    }
    return frames;
  }
}

export const exitCode = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset).getUint32(0);

/** An endpoint ID of iroh: a public key as 64 hexadecimal characters. */
export const isEndpointId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/**
 * The path of the sand-link program on this computer: the variable
 * SAND_LINK_PROGRAM, then the build result in this repository, then the folder
 * of a built sand program, then the PATH.
 */
export function linkProgram(): string {
  if (process.env.SAND_LINK_PROGRAM) return process.env.SAND_LINK_PROGRAM;
  const name = process.platform === "win32" ? "sand-link.exe" : "sand-link";
  const built = join(import.meta.dir, "..", "..", "link", "target", "release", name);
  if (existsSync(built)) return built;
  const beside = join(dirname(process.execPath), name);
  return existsSync(beside) ? beside : "sand-link";
}
