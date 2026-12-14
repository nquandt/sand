/**
 * The local agent (docs/host-agent.md): the files of a registered computer, the check of each connection and request,
 * the accept loop on the ALPN `sand/host/1`, and the heartbeat.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  bytesOf,
  COMPUTER_ID,
  decodeRequest,
  encodeReply,
  ENDPOINT_ID,
  HOST_ALPN,
  HostError,
  MAX_HOST_MESSAGE,
  type HostConnection,
  type HostEndpoint,
  type HostIroh,
} from "./protocol.ts";
import type { HostOps } from "./ops.ts";

// ------------------------------------------------------------------------------------------------ the files

/** The folder of the agent: `~/.sand/host`. */
export const hostDir = (home: string) => join(home, "host");

/** The registration of this computer (`computer.json`). The token is in its own file. */
export interface ComputerFile {
  id: string;
  name: string;
  /** The address of the control plane. */
  control: string;
  /** The endpoint ID of the host endpoint of the control plane: the agent accepts only this ID. */
  controlEndpoint: string;
  images: string[];
}

/** Write a file that only the person can read (mode 0600; on Windows the profile folder protects it). */
function writePrivate(path: string, text: string): void {
  const next = `${path}.new`;
  writeFileSync(next, text, { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, path);
}

/** The secret key of the agent (64 hexadecimal characters). Made at the first call. */
export function agentKey(home: string): string {
  const path = join(hostDir(home), "key");
  if (existsSync(path)) {
    const text = readFileSync(path, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`the key file ${path} is not valid; delete it and run "sand host enable" again`);
    return text;
  }
  mkdirSync(hostDir(home), { recursive: true });
  const key = randomBytes(32).toString("hex");
  writePrivate(path, `${key}\n`);
  return key;
}

export function readComputer(home: string): { computer: ComputerFile; token: string } | null {
  const file = join(hostDir(home), "computer.json");
  const tokenFile = join(hostDir(home), "token");
  if (!existsSync(file) || !existsSync(tokenFile)) return null;
  const computer = JSON.parse(readFileSync(file, "utf8")) as ComputerFile;
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!COMPUTER_ID.test(computer.id) || !ENDPOINT_ID.test(computer.controlEndpoint) || !token) return null;
  return { computer, token };
}

export function writeComputer(home: string, computer: ComputerFile, token?: string): void {
  mkdirSync(hostDir(home), { recursive: true });
  writePrivate(join(hostDir(home), "computer.json"), `${JSON.stringify(computer, null, 2)}\n`);
  if (token !== undefined) writePrivate(join(hostDir(home), "token"), `${token}\n`);
}

/** Forget the registration: the token, the record and the key. The log stays. */
export function forgetComputer(home: string): void {
  for (const name of ["token", "computer.json", "key"]) rmSync(join(hostDir(home), name), { force: true });
}

/** The log of the agent: `~/.sand/host/host.log`, at most 1 MiB, then the file starts again. */
export function hostLog(home: string, now: () => Date = () => new Date()): (line: string) => void {
  const path = join(hostDir(home), "host.log");
  return (line) => {
    try {
      mkdirSync(hostDir(home), { recursive: true });
      if (existsSync(path) && statSync(path).size > 1024 * 1024) writeFileSync(path, "");
      appendFileSync(path, `${now().toISOString()} ${line}\n`);
    } catch {
      // A log that cannot be written must not stop the agent.
    }
  };
}

// ------------------------------------------------------------------------------------------- the requests

export interface HostAgentOptions {
  ops: HostOps;
  /** The endpoint ID that the agent accepts now (the heartbeat can change it). */
  controlEndpoint(): string;
  /** After the answer to `revoked`: delete the token and stop. */
  revoked(): void;
  log(line: string): void;
}

/** The checks and the work of the agent, with no transport: the tests call it directly. */
export class HostAgent {
  constructor(private readonly options: HostAgentOptions) {}

  /** True: the connection is from the control plane. Each other connection is closed before a byte is read. */
  accepts(remoteId: string): boolean {
    return remoteId.toLowerCase() === this.options.controlEndpoint();
  }

  /** One request: its bytes in, the bytes of the answer out. An operation outside the list is refused. */
  async handle(bytes: Uint8Array): Promise<{ reply: Uint8Array; revoked: boolean }> {
    let op = "?";
    try {
      const request = decodeRequest(bytes);
      op = request.op;
      const result = await this.options.ops.run(request.op, request.args as never);
      if (op !== "ping") this.options.log(`${[op, describe(request.args)].filter(Boolean).join(" ")}: ok`);
      return { reply: encodeReply({ v: 1, ok: true, result }), revoked: op === "revoked" };
    } catch (error) {
      const failure = error instanceof HostError ? error : new HostError("backend", error instanceof Error ? error.message : String(error));
      this.options.log(`${op}: ${failure.code}: ${failure.message}`);
      return { reply: encodeReply({ v: 1, ok: false, error: { code: failure.code, message: failure.message } }), revoked: false };
    }
  }

  /** Serve one connection: one stream, one request, one answer. */
  async serve(connection: HostConnection): Promise<void> {
    const remote = connection.remoteId().toString();
    if (!this.accepts(remote)) {
      this.options.log(`refused a connection from ${remote}: not the control plane`);
      connection.close(1n, bytesOf("not allowed"));
      return;
    }
    let revoked = false;
    try {
      const stream = await connection.acceptBi();
      const bytes = new Uint8Array(await stream.recv.readToEnd(MAX_HOST_MESSAGE));
      const answer = await this.handle(bytes);
      revoked = answer.revoked;
      await stream.send.writeAll([...answer.reply]);
      await stream.send.finish();
      // The control plane closes the connection when it has the answer.
      await connection.closed();
    } catch (error) {
      this.options.log(`a connection failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      connection.close(0n, []);
    }
    if (revoked) this.options.revoked();
  }

  /** Accept connections until the endpoint closes. */
  async listen(endpoint: HostEndpoint): Promise<void> {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      void (async () => {
        try {
          const connection = await (await incoming.accept()).connect();
          await this.serve(connection);
        } catch (error) {
          this.options.log(`a connection did not open: ${error instanceof Error ? error.message : String(error)}`);
        }
      })();
    }
  }
}

function describe(args: unknown): string {
  const value = args as { sandboxId?: string; name?: string };
  return [value.sandboxId, value.name].filter(Boolean).join(" ");
}

/** Bind the endpoint of the agent with its key, for the ALPN `sand/host/1` only. */
export async function bindAgent(iroh: HostIroh, keyHex: string): Promise<HostEndpoint> {
  return iroh.Endpoint.bind({ secretKey: [...Buffer.from(keyHex, "hex")], alpns: [bytesOf(HOST_ALPN)] });
}

// -------------------------------------------------------------------------------------------- the heartbeat

/** The time between two heartbeats. */
export const HEARTBEAT_MS = 60_000;

export type HeartbeatResult = { kind: "ok"; controlEndpoint: string | null } | { kind: "revoked" } | { kind: "failed"; reason: string };

/**
 * One heartbeat: `POST /v1/computers/self/hello`. 401: the computer is revoked (or the token is not valid any more).
 * Another failure (no network, a restart of the control plane) is not fatal.
 */
export async function heartbeat(
  control: string,
  token: string,
  facts: { version: string; platform: string },
  fetcher: typeof fetch = fetch,
): Promise<HeartbeatResult> {
  try {
    const response = await fetcher(new URL("/v1/computers/self/hello", control), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-sand-client": `sand/${facts.version}` },
      body: JSON.stringify(facts),
    });
    if (response.status === 401) return { kind: "revoked" };
    if (!response.ok) return { kind: "failed", reason: `status ${response.status}` };
    const body = (await response.json()) as { controlEndpoint?: unknown };
    return { kind: "ok", controlEndpoint: typeof body.controlEndpoint === "string" && ENDPOINT_ID.test(body.controlEndpoint) ? body.controlEndpoint : null };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
