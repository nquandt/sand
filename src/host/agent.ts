/**
 * The local agent (docs/host-agent.md): the files of a registered computer, the check of each connection and request,
 * the accept loop on the ALPN `sand/host/1`, and the heartbeat.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import {
  bytesOf,
  COMPUTER_ID,
  COMPUTER_REVOKED,
  COMPUTER_UNKNOWN,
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
  /**
   * When the person accepted the network reach of the sandboxes of the agent (ISO 8601; docs/host-agent.md, section
   * 8.1), at `sand host enable`. The agent does not run without it.
   */
  networkReachAccepted?: string;
  /** True: the sandboxes of the agent get the Docker broker (`sand host enable --docker`; section 3.3). */
  docker?: boolean;
}

/**
 * Windows: the command that gives only the person rights on a file. It removes the inherited rights: a `SAND_HOME`
 * outside the profile (for example `C:\sand`) gives the group Users read rights by default.
 */
export function privateAclCommand(path: string, user: string): string[] {
  return ["icacls", path, "/inheritance:r", "/grant:r", `${user}:F`];
}

/** The `DOMAIN\user` of this process on Windows. */
export function windowsUser(env: Record<string, string | undefined> = process.env, name: string = userInfo().username): string {
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
}

/** Write a file that only the person can read: mode 0600, and on Windows an ACL of the person only, before the text. */
function writePrivate(path: string, text: string): void {
  const next = `${path}.new`;
  writeFileSync(next, "", { mode: 0o600 });
  chmodSync(next, 0o600);
  if (process.platform === "win32") {
    const argv = privateAclCommand(next, windowsUser());
    const result = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      rmSync(next, { force: true });
      throw new Error(`"${argv.join(" ")}" failed (exit code ${result.exitCode}): ${`${result.stdout}${result.stderr}`.trim()}`);
    }
  }
  writeFileSync(next, text);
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

/** The most connections that the agent serves at the same time. A connection over the limit is refused. */
export const MAX_CONNECTIONS = 16;
/** The time from a new connection to the end of its request. */
export const REQUEST_MS = 30_000;
/** The time from the answer to the close of the connection by the control plane. */
export const CLOSE_MS = 30_000;

/** A timer of the agent; a test gives its own clock. */
export type HostTimer = (ms: number, done: () => void) => { cancel(): void };
const realTimer: HostTimer = (ms, done) => {
  const handle = setTimeout(done, ms);
  return { cancel: () => clearTimeout(handle) };
};

export interface HostAgentOptions {
  ops: HostOps;
  /** The ID of this computer: each request must name it. */
  computerId(): string;
  /** The endpoint ID that the agent accepts now (the heartbeat can change it). */
  controlEndpoint(): string;
  /** After the answer to `revoked`: stop the sandboxes of the agent, delete the token, and stop. */
  revoked(): void | Promise<void>;
  /**
   * Why the agent does no operation now (the control plane did not take the token at the last heartbeat, for a reason
   * that is not a revoke). Null: the agent works. `revoked` is still done: only the host endpoint can dial it.
   */
  blocked?(): string | null;
  log(line: string): void;
  timer?: HostTimer;
}

/** The value of `work`, or a failure after `ms` on the timer. */
function within<T>(timer: HostTimer, ms: number, what: string, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = timer(ms, () => reject(new Error(`${what} took more than ${ms / 1000} s`)));
    work.then(
      (value) => {
        deadline.cancel();
        resolve(value);
      },
      (error: unknown) => {
        deadline.cancel();
        reject(error);
      },
    );
  });
}

/** The checks and the work of the agent, with no transport: the tests call it directly. */
export class HostAgent {
  private readonly timer: HostTimer;
  private active = 0;

  constructor(private readonly options: HostAgentOptions) {
    this.timer = options.timer ?? realTimer;
  }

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
      // The endpoint ID of the agent is public: the request must be for the registration of this computer.
      if (request.computer !== this.options.computerId()) throw new HostError("refused", `the request is for the computer ${request.computer}, not for this computer`);
      const blocked = op === "revoked" ? null : (this.options.blocked?.() ?? null);
      if (blocked) throw new HostError("unavailable", blocked);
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
      // A connection that sends no request in time is closed (the close also ends the read).
      const { stream, bytes } = await within(this.timer, REQUEST_MS, "the request", (async () => {
        const stream = await connection.acceptBi();
        return { stream, bytes: new Uint8Array(await stream.recv.readToEnd(MAX_HOST_MESSAGE)) };
      })());
      const answer = await this.handle(bytes);
      revoked = answer.revoked;
      await stream.send.writeAll([...answer.reply]);
      await stream.send.finish();
      // The control plane closes the connection when it has the answer.
      await within(this.timer, CLOSE_MS, "the close", connection.closed());
    } catch (error) {
      this.options.log(`a connection failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      connection.close(0n, []);
    }
    if (revoked) await this.options.revoked();
  }

  /** Accept connections until the endpoint closes. */
  async listen(endpoint: HostEndpoint): Promise<void> {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      if (this.active >= MAX_CONNECTIONS) {
        this.options.log(`refused a connection: ${MAX_CONNECTIONS} connections are open`);
        void incoming.refuse().catch(() => {});
        continue;
      }
      this.active += 1;
      void (async () => {
        try {
          const connection = await within(this.timer, REQUEST_MS, "the handshake", (async () => (await incoming.accept()).connect())());
          await this.serve(connection);
        } catch (error) {
          this.options.log(`a connection did not open: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          this.active -= 1;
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

// -------------------------------------------------------------------------------------------- the parent

/** The time between two checks of the parent process. */
export const PARENT_CHECK_MS = 2_000;

/** True while the process `pid` runs (signal 0 sends nothing). */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * On Windows the scheduled task runs `conhost.exe --headless`, and conhost runs the agent. `schtasks /End` (in
 * `sand host disable`) ends conhost only; the agent goes on with no parent. Thus the agent checks its parent and
 * calls `gone` one time when the parent has ended.
 */
export function watchParent(pid: number, gone: () => void, parts: { runs?: (pid: number) => boolean; timer?: HostTimer } = {}): { cancel(): void } {
  const runs = parts.runs ?? processRuns;
  const timer = parts.timer ?? realTimer;
  let next: { cancel(): void } | null = null;
  const check = () => {
    if (!runs(pid)) {
      next = null;
      gone();
      return;
    }
    next = timer(PARENT_CHECK_MS, check);
  };
  next = timer(PARENT_CHECK_MS, check);
  return { cancel: () => next?.cancel() };
}

// -------------------------------------------------------------------------------------------- the heartbeat

/** The time between two heartbeats. */
export const HEARTBEAT_MS = 60_000;

export type HeartbeatResult =
  | { kind: "ok"; controlEndpoint: string | null }
  /** The control plane says that it revoked this computer (a 401 with the code `computer_revoked`). */
  | { kind: "revoked" }
  /** The control plane does not know the token (a 401 with the code `computer_unknown`). */
  | { kind: "unknown" }
  /** A 401 with no code of sand (for example from a proxy in front of the control plane). */
  | { kind: "unauthorized"; reason: string }
  | { kind: "failed"; reason: string };

/**
 * One heartbeat: `POST /v1/computers/self/hello`. Only a 401 with the error code of sand is a revoke or an unknown
 * computer (docs/host-agent.md, section 4.5); a different 401 can come from a proxy, and is not fatal. Another
 * failure (no network, a restart of the control plane) is not fatal.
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
    if (response.status === 401) {
      const text = await response.text().catch(() => "");
      let code: unknown;
      try {
        code = (JSON.parse(text) as { error?: { code?: unknown } }).error?.code;
      } catch {
        code = undefined;
      }
      if (code === COMPUTER_REVOKED) return { kind: "revoked" };
      if (code === COMPUTER_UNKNOWN) return { kind: "unknown" };
      return { kind: "unauthorized", reason: `status 401${typeof code === "string" ? ` (${code})` : " with no error code of sand"}` };
    }
    if (!response.ok) return { kind: "failed", reason: `status ${response.status}` };
    const body = (await response.json()) as { controlEndpoint?: unknown };
    return { kind: "ok", controlEndpoint: typeof body.controlEndpoint === "string" && ENDPOINT_ID.test(body.controlEndpoint) ? body.controlEndpoint : null };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** What the agent does after a heartbeat (src/cli/host.ts gives the real steps; a test gives fakes). */
export interface HeartbeatSteps {
  /** The control plane revoked this computer: the steps of a revoke (section 4.5). */
  revoke(): Promise<void>;
  /** The control plane does not know this computer: stop the sandboxes, keep the files, stop the agent. */
  unknown(): Promise<void>;
  /** Do no operation until the next good heartbeat (null: work again). */
  block(reason: string | null): void;
  /** A new host endpoint of the control plane. */
  endpoint(id: string): void;
  log(line: string): void;
}

/**
 * The action for one heartbeat. Only the error code of sand starts the steps that delete or stop: a 401 of a proxy
 * blocks the operations until a heartbeat succeeds again, and deletes nothing.
 */
export async function onHeartbeat(result: HeartbeatResult, current: { controlEndpoint: string }, steps: HeartbeatSteps): Promise<void> {
  switch (result.kind) {
    case "revoked":
      return steps.revoke();
    case "unknown":
      return steps.unknown();
    case "unauthorized":
      steps.log(`the control plane did not take the token (${result.reason}); no operation until the next heartbeat succeeds. The files stay.`);
      steps.block(`the control plane did not take the token of this computer at the last heartbeat (${result.reason})`);
      return;
    case "failed":
      steps.log(`the heartbeat failed: ${result.reason}`);
      return;
    case "ok":
      steps.block(null);
      if (result.controlEndpoint && result.controlEndpoint !== current.controlEndpoint) steps.endpoint(result.controlEndpoint);
      return;
  }
}
