import { join } from "node:path";
import { SandError } from "../contract/types.ts";
import { exitCode, frame, FrameReader, isEndpointId, linkProgram, sizeFrame, startFrame, type TerminalStart } from "../link/frames.ts";

/**
 * The CLI side of the connection program (sand-link, see docs/web.md):
 * - the endpoint ID of this computer,
 * - the start of the program in a sandbox,
 * - a terminal that goes to the sandbox through the connection program.
 */

/** The secret key of this computer for connections to sandboxes. */
export const deviceKeyPath = (home: string) => join(home, "link-key");

/** The endpoint ID of this computer. Null: the sand-link program is not on this computer. */
export async function deviceEndpoint(home: string): Promise<string | null> {
  try {
    const child = Bun.spawn([linkProgram(), "id", "--key", deviceKeyPath(home)], { stdout: "pipe", stderr: "ignore" });
    const id = (await new Response(child.stdout).text()).trim();
    return (await child.exited) === 0 && isEndpointId(id) ? id : null;
  } catch {
    return null;
  }
}

/** The part of the engine that this module uses. */
export interface SandboxExec {
  exec(name: string, command: { argv: string[]; cwd?: string }): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>;
}

/** Add the endpoint IDs to the allow list (one ID in each line), then start the program and print its endpoint ID. */
const START_SCRIPT =
  'f="$HOME/.sand/link-allow"; mkdir -p "$HOME/.sand" && touch "$f" && ' +
  '{ cat "$f"; printf "%s\\n" "$@"; } | sort -u >"$f.new" && mv "$f.new" "$f" && exec sand-link-start';

/**
 * Make sure that the connection program runs in the sandbox, and that it
 * accepts the endpoints in `allow`. Return the endpoint ID of the sandbox.
 * Null: the image of the sandbox does not have the program.
 */
export async function ensureLink(engine: SandboxExec, name: string, allow: string[]): Promise<string | null> {
  const ids = allow.filter(isEndpointId);
  const result = await engine.exec(name, { argv: ["sh", "-c", START_SCRIPT, "sh", ...ids], cwd: "/tmp" });
  const lines = new TextDecoder().decode(result.stdout).trim().split("\n");
  const id = lines[lines.length - 1]?.trim();
  return result.exitCode === 0 && isEndpointId(id) ? id : null;
}

/** The result of a copy through the stream protocol (the JSON line of "sand-link get" or "sand-link put"). */
export interface LinkCopy {
  kind: "file" | "dir";
  /** The path of the copy: in the sandbox for "put", on this computer for "get". */
  path: string;
  /** The bytes of the tar stream. */
  bytes: number;
  /** The files, folders and links that the copy wrote. */
  entries: number;
  /** The links and special files that the copy did not write. */
  skipped: number;
}

/**
 * The local sand-link did not reach the sandbox: the address lookup of iroh (the TXT record
 * `_iroh.<endpoint>.dns.iroh.link`) has no record, or no path opened. A new sandbox publishes its record a few seconds
 * after `sand-link-start` gave its endpoint ID (first the home relay, then an HTTPS PUT to `dns.iroh.link`, through the
 * egress proxy on Azure), thus the first copy of "sand new --from" can come before the record. The bytes did not go:
 * the caller can copy through the file API of the backend.
 */
export class LinkUnreachableError extends SandError {
  constructor(message: string) {
    super("backend", message);
    this.name = "LinkUnreachableError";
  }
}

/** True for the reason of a sand-link that did not reach the sandbox (see LinkUnreachableError). */
export function linkUnreachable(reason: string): boolean {
  // "cannot connect to the sandbox:" is the connect step of link/src/stream.rs (`open`): no byte went yet.
  return /^cannot connect to the sandbox:|Service '?dns'? failed|Failed to resolve TXT record/i.test(reason.trim());
}

/** The error of a copy that failed, with a clear message for a local sand-link that has no copy. */
export function copyFailure(reason: string, program: string): SandError {
  if (/image is too old/.test(reason)) return new SandError("unsupported", `the copy failed: ${reason}`);
  if (linkUnreachable(reason)) return new LinkUnreachableError(`the copy failed: sand-link did not reach the sandbox: ${reason}`);
  if (/unknown command: (get|put)/.test(reason)) {
    return new SandError(
      "backend",
      `the copy failed: the local sand-link (${program}) is older than 0.7.0 and has no "get" and "put". ` +
        `Build it again ("cargo build --release" in the folder link/ of the sand repository), or set SAND_LINK_PROGRAM to a new sand-link`,
    );
  }
  return new SandError("backend", `the copy failed: ${reason}`);
}

/**
 * Copy a file or a folder through the stream protocol (sand/stream/1), with no
 * encoding and with no full copy in memory. "put": from `from` on this computer
 * to `to` in the sandbox. "get": from `from` in the sandbox to `to` on this computer.
 * A copy that does not complete does not change the destination.
 */
export async function linkCopy(home: string, endpoint: string, direction: "get" | "put", from: string, to: string): Promise<LinkCopy> {
  const child = Bun.spawn([linkProgram(), direction, "--key", deviceKeyPath(home), endpoint, from, to], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    const reason = stderr.trim().split("\n").pop()?.replace(/^sand-link: /, "") || `exit code ${code}`;
    throw copyFailure(reason, linkProgram());
  }
  const reply = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as Partial<LinkCopy>;
  return { kind: reply.kind ?? "file", path: reply.path ?? to, bytes: reply.bytes ?? 0, entries: reply.entries ?? 0, skipped: reply.skipped ?? 0 };
}

/**
 * Run a terminal in the sandbox through the connection program. The terminal
 * of this process becomes the terminal of the command. Return the exit code.
 */
export async function runLinkTerminal(home: string, endpoint: string, start: TerminalStart): Promise<number> {
  const { stdin, stdout } = process;
  const tty = Boolean(stdin.isTTY && stdout.isTTY);
  const child = Bun.spawn([linkProgram(), "connect", "--key", deviceKeyPath(home), endpoint], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const write = (data: Uint8Array) => {
    try {
      child.stdin.write(data);
      child.stdin.flush();
    } catch {
      // The program stopped. The loop below sees the end of its output.
    }
  };
  write(startFrame({ ...start, cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }));

  const onInput = (chunk: Buffer) => write(frame("d", chunk));
  const onResize = () => write(sizeFrame(stdout.columns ?? 80, stdout.rows ?? 24));
  // The input is complete (a pipe, not a terminal): send the end-of-file character.
  const onEnd = () => write(frame("d", new Uint8Array([4])));
  // Raw mode: each key goes to the sandbox, also Ctrl+C.
  if (tty) stdin.setRawMode(true);
  stdin.on("data", onInput);
  stdin.on("end", onEnd);
  stdout.on("resize", onResize);
  stdin.resume();

  const reader = new FrameReader();
  let code: number | null = null;
  let failure: string | null = null;
  try {
    for await (const chunk of child.stdout) {
      for (const { kind, data } of reader.push(chunk)) {
        if (kind === "d") stdout.write(data);
        else if (kind === "x") code = exitCode(data);
        else if (kind === "e") failure = new TextDecoder().decode(data);
      }
      if (code !== null || failure !== null) break;
    }
  } finally {
    stdin.off("data", onInput);
    stdin.off("end", onEnd);
    stdout.off("resize", onResize);
    if (tty) stdin.setRawMode(false);
    stdin.pause();
    child.kill();
  }
  if (failure !== null) throw new SandError("backend", `the sandbox refused the terminal: ${failure}`);
  if (code === null) {
    throw new SandError(
      "backend",
      "the sandbox did not accept the connection, or the connection stopped. Make sure that the sandbox runs.",
    );
  }
  return code;
}
