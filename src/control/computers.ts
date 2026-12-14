/**
 * The control plane side of the local agent (docs/host-agent.md): the dial to the agent of a computer, the online
 * state, and the token of a computer.
 */
import {
  bytesOf,
  decodeReply,
  encodeRequest,
  HOST_ALPN,
  HostError,
  hostKey,
  loadHostIroh,
  MAX_HOST_MESSAGE,
  type HostArgs,
  type HostConnection,
  type HostEndpoint,
  type HostIroh,
  type HostOp,
  type HostResult,
} from "../host/protocol.ts";
import { COMPUTER_TOKEN_PREFIX } from "../host/protocol.ts";
import type { HostTimer } from "../host/agent.ts";

const realTimer: HostTimer = (ms, done) => {
  const handle = setTimeout(done, ms);
  return { cancel: () => clearTimeout(handle) };
};

/** How long a ping waits. */
export const PING_MS = 5_000;
/** How long the result of a ping is kept. */
export const STATUS_KEEP_MS = 20_000;
/** How long `create` waits: the start of a sandbox, its token and its settings. */
export const CREATE_MS = 5 * 60_000;
/** How long the other operations wait. */
export const OPERATION_MS = 2 * 60_000;

/** The computer of a dial: its ID and the endpoint ID of its agent. */
export interface HostTarget {
  id: string;
  endpoint: string;
}

/** What the control plane needs to call the agent of a computer. A test gives a different object. */
export interface HostDialer {
  /** The endpoint ID of the host endpoint of the control plane. Each agent accepts only this ID. */
  readonly endpoint: string;
  /**
   * Do one operation on the agent of a computer: the dial goes to `endpoint`, and the request names `id` (the agent
   * refuses a request for a different computer). A refusal or a failure is a HostError.
   */
  call<O extends HostOp>(computer: HostTarget, op: O, args: HostArgs<O>, timeoutMs: number): Promise<HostResult<O>>;
  close?(): Promise<void>;
}

/** The dial over iroh: one connection and one stream for each operation. */
export class IrohHostDialer implements HostDialer {
  private constructor(
    private readonly iroh: HostIroh,
    private readonly ep: HostEndpoint,
    readonly endpoint: string,
    private readonly timer: HostTimer,
  ) {}

  /**
   * Bind the host endpoint with the key that comes from the link key (docs/host-agent.md, section 4.2). A test gives
   * its own iroh library and clock.
   */
  static async start(linkKeyHex: string, load: () => Promise<HostIroh> = loadHostIroh, timer: HostTimer = realTimer): Promise<IrohHostDialer> {
    const iroh = await load();
    // No ALPN to accept: the control plane only dials.
    const ep = await iroh.Endpoint.bind({ secretKey: [...Buffer.from(hostKey(linkKeyHex), "hex")], alpns: [] });
    return new IrohHostDialer(iroh, ep, ep.id().toString(), timer);
  }

  async call<O extends HostOp>(computer: HostTarget, op: O, args: HostArgs<O>, timeoutMs: number): Promise<HostResult<O>> {
    const endpoint = computer.endpoint;
    // After the time-out the connection closes: a computer that does not answer keeps no connection (and no stream).
    let connection: HostConnection | null = null;
    let expired = false;
    const work = async (): Promise<HostResult<O>> => {
      const address = new this.iroh.EndpointAddr(this.iroh.EndpointId.fromString(endpoint), null, []);
      const opened = await this.ep.connect(address, bytesOf(HOST_ALPN));
      if (expired) {
        opened.close(0n, bytesOf("timed out"));
        throw new HostError("unavailable", "the connection opened after the time-out");
      }
      connection = opened;
      try {
        if (opened.remoteId().toString().toLowerCase() !== endpoint) throw new HostError("backend", "the computer has a different endpoint ID");
        const stream = await opened.openBi();
        await stream.send.writeAll([...encodeRequest(computer.id, op, args)]);
        await stream.send.finish();
        const reply = decodeReply(new Uint8Array(await stream.recv.readToEnd(MAX_HOST_MESSAGE)));
        if (!reply.ok) throw new HostError(reply.error.code, reply.error.message);
        return reply.result as HostResult<O>;
      } finally {
        opened.close(0n, []);
      }
    };
    let deadline: { cancel(): void } | null = null;
    try {
      return await new Promise<HostResult<O>>((resolve, reject) => {
        deadline = this.timer(timeoutMs, () => {
          expired = true;
          (connection as HostConnection | null)?.close(0n, bytesOf("timed out"));
          reject(new HostError("unavailable", `the computer did not answer in ${Math.round(timeoutMs / 1000)} s`));
        });
        work().then(resolve, reject);
      });
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError("unavailable", `no connection to the computer: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    } finally {
      (deadline as { cancel(): void } | null)?.cancel();
    }
  }

  async close(): Promise<void> {
    await this.ep.close().catch(() => {});
  }
}

export interface ComputerState {
  online: boolean;
  /** When the control plane last dialed the computer (ISO 8601). */
  checkedAt: string;
  /** The reason when it is offline. */
  detail?: string;
  /** From the ping: is Docker on the computer usable. */
  docker?: "ok" | "unavailable";
}

/**
 * The online state of the computers. A ping is kept for STATUS_KEEP_MS, thus a page that asks often does not dial
 * each time. Two requests at the same time share one ping.
 */
export class ComputerStatus {
  private readonly known = new Map<string, { at: number; state: ComputerState }>();
  private readonly pending = new Map<string, Promise<ComputerState>>();

  constructor(
    private readonly dialer: HostDialer,
    private readonly now: () => Date,
  ) {}

  async of(computer: { id: string; endpoint: string }): Promise<ComputerState> {
    const kept = this.known.get(computer.id);
    if (kept && this.now().getTime() - kept.at < STATUS_KEEP_MS) return kept.state;
    const running = this.pending.get(computer.id);
    if (running) return running;
    const ping = this.ping(computer).finally(() => this.pending.delete(computer.id));
    this.pending.set(computer.id, ping);
    return ping;
  }

  /** Set the state after an operation: it answered, or not. */
  note(id: string, state: ComputerState): void {
    this.known.set(id, { at: this.now().getTime(), state });
  }

  forget(id: string): void {
    this.known.delete(id);
  }

  private async ping(computer: { id: string; endpoint: string }): Promise<ComputerState> {
    let state: ComputerState;
    try {
      const result = await this.dialer.call(computer, "ping", {}, PING_MS);
      state = { online: true, checkedAt: this.now().toISOString(), docker: result.docker };
    } catch (error) {
      state = { online: false, checkedAt: this.now().toISOString(), detail: error instanceof Error ? error.message : String(error) };
    }
    this.note(computer.id, state);
    return state;
  }
}

/** A new computer ID: `cmp_` and 20 hexadecimal characters. */
export function newComputerId(): string {
  return `cmp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

/** A new computer token: `cpt_` and 32 random bytes as base64url. */
export function newComputerToken(): string {
  return `${COMPUTER_TOKEN_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

/** The platforms of the agent. */
export const COMPUTER_PLATFORMS = ["windows", "darwin", "linux"] as const;
