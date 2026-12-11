import { SandError } from "../contract/types.ts";

/**
 * The life cycle of the relay of the deployment (docs/docker-design.md, "The start and the stop" and "Slice 3 of the
 * relay: built"): one ACI container group in a /29 of the VNet, stopped when no grant needs it.
 *
 * - The state is `stopped`, `starting`, `running` or `stopping` (and `unknown` before the first read, `failed` after
 *   a start that did not finish). Only the writer of the control plane starts or stops the relay.
 * - **Start on use.** A connect (`hold`) while the relay is stopped starts it (the ARM action `start`) and polls its
 *   state until it runs with an address. A connect during a start waits for the same start: many sandboxes, one start.
 * - **Stop at the last grant**, at once: the end of a grant (and the end of a connect) asks for a stop; the relay stops
 *   when no connect holds it and no grant is live. **Never while starting**: a stop sent during a start broke the
 *   container group in the POC (Pending with 0.0.0.0 for more than 14 minutes). A stop first reads the state again and
 *   sends nothing unless the group runs.
 * - **A connect during a stop** waits for the stop, then starts the relay again.
 * - **A start that does not finish in time** (default 150 s, under the 240 s request limit of the ingress) is
 *   reported; the connects answer exec for 5 minutes, then a connect reads the state again. The control plane never
 *   deletes or recreates the group (its role has only read, start and stop).
 * - **The address** changes at each start: the relay gets one of the 3 usable addresses of its /29. The URL for a run is
 *   the configured URL with the address of this run; the egress rules name all 3 addresses, so they never change.
 * - **After a restart** of the control plane the state is read from Azure; the sweep (each minute, the writer) stops a
 *   relay that runs with no grant, and never touches a relay that is starting.
 * - **The relay also stops itself** (docs/docker-design.md, "The idle stop of the relay"): its supervisor ends the
 *   container after 10 minutes with no client connection, and the group (restart policy OnFailure) is then Stopped or
 *   Succeeded, which reads as `stopped` here. Thus an idle relay stops also while the control plane is scaled to zero. The
 *   next connect reads that state and sends the action `start`, as for a relay that the control plane stopped. A
 *   listener that cannot reach the relay (it stopped after the last read) calls `forget`: the next connect reads the
 *   state again instead of the state of the last 30 s.
 */

/** The state of the container group as Azure reports it. */
export interface RelayGroupState {
  state: "running" | "starting" | "stopped" | "missing";
  /** The private address, when the group runs with one. */
  ip?: string;
  /** The raw state of Azure, for the logs. */
  detail: string;
}

/** The container group of the relay (ARM). The control plane has a role with only these actions on it. */
export interface RelayGroup {
  read(): Promise<RelayGroupState>;
  /** Send the action `start` (it returns at once; the caller polls the state). */
  start(): Promise<void>;
  /** Send the action `stop`. */
  stop(): Promise<void>;
}

export type RelayPhase = "unknown" | "stopped" | "starting" | "running" | "stopping" | "failed";

export interface RelayLifeOptions {
  group: RelayGroup;
  /** SAND_DOCKER_RELAY_URL: its scheme, port and path; the host is the address of the run. */
  url: string;
  /** SAND_DOCKER_RELAY_ADDRESSES: the addresses that the egress rules name. */
  addresses: string[];
  /** The number of live grants of the deployment (all users). */
  liveGrants(): Promise<number>;
  /** True: this copy of the control plane is the writer. Only the writer starts or stops the relay. */
  active?(): boolean;
  /**
   * The time for a start to reach Running with an address. Default: 150 s (a start takes about 30 s): the connect waits
   * for it, and its answer must come before the 240 s request limit of the ingress of Container Apps.
   */
  startTimeoutMs?: number;
  /** The time for a stop to reach Stopped. Default: 120 s. */
  stopTimeoutMs?: number;
  /** The time between two reads of the state during a start or a stop. Default: 2 s. */
  pollMs?: number;
  /** A running state read this long ago is used with no new read. Default: 30 s. */
  freshMs?: number;
  /** After a failed start, the connects answer exec for this time. Default: 5 minutes. */
  failedMs?: number;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  log?(line: string): void;
}

/** The relay cannot be used now: the connect answers exec. Not "bad_state" (that is an error of the Docker host). */
export class RelayUnavailable extends SandError {
  constructor(message: string) {
    super("backend", message);
  }
}

/** A connect that uses the relay: the URL of this run. `release` when the grant is made (or the connect failed). */
export interface RelayHold {
  url: string;
  release(): void;
}

/** An IPv4 address that a group can have (not the 0.0.0.0 of a group that waits). */
function usable(ip: string | undefined): ip is string {
  return !!ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== "0.0.0.0";
}

export class RelayLife {
  private readonly options: RelayLifeOptions;
  private phaseNow: RelayPhase = "unknown";
  private address: string | undefined;
  private checkedAt = 0;
  private failedUntil = 0;
  /** The start or the stop in progress (one at a time). */
  private op: Promise<void> | null = null;
  /** The stop checks in progress (`maybeStop`, which the callers do not wait for). */
  private readonly checks = new Set<Promise<void>>();
  /** The connects that wait for the relay or use it before their grant is made. */
  private holds = 0;
  /** The number of `start` actions sent (for the logs and the tests). */
  starts = 0;
  /** The number of `stop` actions sent. */
  stops = 0;

  constructor(options: RelayLifeOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return this.options.sleep ? this.options.sleep(ms) : Bun.sleep(ms);
  }

  private log(line: string): void {
    (this.options.log ?? console.log)(`relay: ${line}`);
  }

  private active(): boolean {
    return this.options.active?.() ?? true;
  }

  /**
   * The relay may not run any more (a listener could not reach it): the next connect reads the state of Azure, not the
   * state of the last read. The relay can stop itself (its idle exit) between a read and the use.
   */
  forget(): void {
    this.checkedAt = 0;
  }

  /** The state that this copy knows. */
  get phase(): RelayPhase {
    return this.phaseNow;
  }

  /** The URL of the relay at an address: the configured URL with that host. */
  urlOf(ip: string): string {
    if (!this.options.addresses.includes(ip)) {
      throw new RelayUnavailable(`the relay has the address ${ip}, which is not in SAND_DOCKER_RELAY_ADDRESSES: the egress rules do not cover it`);
    }
    return this.options.url.replace(/^(https?:\/\/)[^/:]+/i, `$1${ip}`);
  }

  /**
   * A connect needs the relay: start it if needed and wait until it runs with an address. The hold keeps the relay
   * from a stop until `release` (call it when the grant is made, or when the connect fails). Throws RelayUnavailable
   * when the relay cannot be used now; the connect then answers exec.
   */
  async hold(): Promise<RelayHold> {
    this.holds += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      void this.maybeStop();
    };
    try {
      return { url: await this.ensure(), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async ensure(): Promise<string> {
    for (;;) {
      if (!this.active()) throw new RelayUnavailable("this copy of the control plane is not the writer");
      if (this.op) {
        // A start (wait for it) or a stop (wait for it, then start again).
        await this.op;
        continue;
      }
      if (this.now() < this.failedUntil) throw new RelayUnavailable("the last start of the relay did not finish; the exec tunnel is used for a while");
      if (this.phaseNow === "running" && this.address && this.now() - this.checkedAt < (this.options.freshMs ?? 30_000)) return this.urlOf(this.address);
      const seen = await this.options.group.read();
      if (this.op) continue;
      if (seen.state === "missing") {
        this.phaseNow = "unknown";
        throw new RelayUnavailable("the container group of the relay does not exist");
      }
      if (seen.state === "running" && usable(seen.ip)) {
        this.running(seen.ip);
        return this.urlOf(seen.ip);
      }
      // Stopped: start it. Starting (by Azure, or by another copy before a restart): wait for the same start.
      this.op = this.track(this.runStart(seen.state === "stopped"));
    }
  }

  private running(ip: string): void {
    if (this.address && this.address !== ip) this.log(`the address changed: ${this.address} -> ${ip}`);
    this.phaseNow = "running";
    this.address = ip;
    this.checkedAt = this.now();
  }

  /** Clear `op` when the work is done, and look again at the stop. */
  private track(work: Promise<void>): Promise<void> {
    const done: Promise<void> = work.finally(() => {
      if (this.op === done) this.op = null;
      void this.maybeStop();
    });
    return done;
  }

  private async runStart(send: boolean): Promise<void> {
    this.phaseNow = "starting";
    const began = this.now();
    const end = began + (this.options.startTimeoutMs ?? 150_000);
    try {
      if (send) {
        this.starts += 1;
        this.log("starting the relay");
        await this.options.group.start();
      } else {
        this.log("the relay is starting; waiting for it");
      }
      let last = "";
      for (;;) {
        await this.sleep(this.options.pollMs ?? 2000);
        const seen = await this.options.group.read().catch((error: unknown) => {
          // A read that fails is tried again until the end of the time.
          last = error instanceof Error ? error.message : String(error);
          return null;
        });
        if (seen) last = seen.detail;
        if (seen?.state === "running" && usable(seen.ip)) {
          this.running(seen.ip);
          this.log(`running at ${seen.ip} after ${Math.round((this.now() - began) / 1000)} s`);
          return;
        }
        if (seen?.state === "missing") throw new Error("the container group of the relay does not exist");
        if (this.now() >= end) throw new Error(`no address after ${Math.round((this.now() - began) / 1000)} s (state ${last || "unknown"})`);
      }
    } catch (error) {
      // Never a stop here: the group can still be starting. The sweep reads it again later.
      this.phaseNow = "failed";
      this.address = undefined;
      this.failedUntil = this.now() + (this.options.failedMs ?? 300_000);
      console.error(`relay: the start did not finish: ${error instanceof Error ? error.message : error}; the exec tunnel is used for ${Math.round((this.options.failedMs ?? 300_000) / 60_000)} minutes`);
    }
  }

  /**
   * Stop the relay if no connect holds it and no grant is live (the end of a grant, the end of a connect, the sweep).
   * Never during a start or a stop. Never throws. The callers do not wait for it; `settled` does.
   */
  maybeStop(): Promise<void> {
    const check = this.stopCheck();
    this.checks.add(check);
    void check.finally(() => this.checks.delete(check));
    return check;
  }

  /**
   * The work in the background is done: no stop check, no start and no stop in progress. For the tests and a clean
   * shutdown: an event to wait on, not a time.
   */
  async settled(): Promise<void> {
    while (this.checks.size > 0 || this.op) await Promise.all([...this.checks, this.op]);
  }

  private async stopCheck(): Promise<void> {
    try {
      if (!this.active() || this.holds > 0 || this.op || this.phaseNow !== "running") return;
      const live = await this.options.liveGrants();
      if (live > 0 || this.holds > 0 || this.op || this.phaseNow !== "running") return;
      this.op = this.track(this.runStop());
    } catch (error) {
      console.error(`relay: the stop check failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async runStop(): Promise<void> {
    this.phaseNow = "stopping";
    try {
      // The state again: only a group that runs gets a stop (a stop during a start breaks the group).
      const seen = await this.options.group.read();
      if (seen.state !== "running") {
        this.phaseNow = seen.state === "stopped" ? "stopped" : seen.state === "starting" ? "starting" : "unknown";
        if (seen.state === "stopped") this.address = undefined;
        return;
      }
      this.stops += 1;
      this.log("no grant needs the relay: stopping it");
      await this.options.group.stop();
      const end = this.now() + (this.options.stopTimeoutMs ?? 120_000);
      for (;;) {
        const now = await this.options.group.read().catch(() => null);
        if (now?.state === "stopped" || now?.state === "missing") break;
        if (this.now() >= end) throw new Error(`still ${now?.detail ?? "unknown"}`);
        await this.sleep(this.options.pollMs ?? 2000);
      }
      this.phaseNow = "stopped";
      this.address = undefined;
      this.log("stopped");
    } catch (error) {
      // The next connect or sweep reads the state again.
      this.phaseNow = "unknown";
      this.address = undefined;
      console.error(`relay: the stop did not finish: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * The sweep (each minute, the writer; and once at the start of the control plane): read the state of Azure, and stop
   * a relay that runs with no grant. A group that is starting is left alone. Never throws.
   */
  async sweep(): Promise<void> {
    if (!this.active() || this.op || this.holds > 0) return;
    try {
      const seen = await this.options.group.read();
      if (this.op || this.holds > 0) return;
      if (seen.state === "running" && usable(seen.ip)) {
        this.running(seen.ip);
        await this.maybeStop();
      } else if (seen.state === "stopped") {
        if (this.phaseNow === "running") this.log(`the relay stopped by itself (${seen.detail}): no client for its idle time`);
        this.phaseNow = "stopped";
        this.address = undefined;
      } else if (seen.state === "starting") {
        if (this.phaseNow !== "failed") this.phaseNow = "starting";
        this.log(`the container group is ${seen.detail}; left alone (never a stop while it starts)`);
      } else {
        this.phaseNow = "unknown";
        this.log("the container group of the relay does not exist");
      }
    } catch (error) {
      console.error(`relay: the sweep could not read the relay: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/** The API version of Azure Container Instances (also in infra/relay.bicep). */
export const ACI_API_VERSION = "2025-09-01";

/** The resource ID of a container group. */
export const CONTAINER_GROUP_ID = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ContainerInstance\/containerGroups\/[^/]+$/i;

/** The state of a container group from its ARM body. */
export function aciState(body: unknown): RelayGroupState {
  const properties = (body as { properties?: { provisioningState?: string; instanceView?: { state?: string }; ipAddress?: { ip?: string } } } | null)?.properties ?? {};
  const provisioning = properties.provisioningState ?? "";
  const instance = properties.instanceView?.state ?? "";
  const ip = properties.ipAddress?.ip;
  const detail = [instance || "no instance state", provisioning && `provisioning ${provisioning}`].filter(Boolean).join(", ");
  const busy = /^(pending|creating|updating|unhealthy|repairing|starting|waiting)$/i;
  if (busy.test(provisioning)) return { state: "starting", detail };
  if (/^running$/i.test(instance)) return usable(ip) ? { state: "running", ip, detail } : { state: "starting", detail };
  if (/^(stopped|succeeded|failed|terminated)$/i.test(instance)) return { state: "stopped", detail };
  if (/^deleting$/i.test(provisioning)) return { state: "missing", detail };
  // Pending, Waiting, or no instance view yet.
  return { state: "starting", detail };
}

/** The container group of the relay through ARM, with the managed identity of the control plane. */
export class AciRelayGroup implements RelayGroup {
  constructor(
    private readonly options: {
      /** The resource ID of the container group (SAND_DOCKER_RELAY_ID). */
      id: string;
      /** An ARM token (https://management.azure.com/.default). */
      token(): Promise<string>;
      fetch?: typeof fetch;
      /** Only for tests. */
      endpoint?: string;
    },
  ) {
    if (!CONTAINER_GROUP_ID.test(options.id)) throw new Error(`SAND_DOCKER_RELAY_ID must be the resource ID of a container group (given: ${options.id})`);
  }

  private async call(method: "GET" | "POST", action = ""): Promise<Response> {
    const url = `${this.options.endpoint ?? "https://management.azure.com"}${this.options.id}${action}?api-version=${ACI_API_VERSION}`;
    return (this.options.fetch ?? fetch)(url, {
      method,
      headers: { authorization: `Bearer ${await this.options.token()}`, ...(method === "POST" ? { "content-length": "0" } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
  }

  private async fail(response: Response, action: string): Promise<never> {
    const text = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`the ${action} of the relay container group failed (${response.status}): ${text}`);
  }

  async read(): Promise<RelayGroupState> {
    const response = await this.call("GET");
    if (response.status === 404) return { state: "missing", detail: "not found" };
    if (!response.ok) return this.fail(response, "read");
    return aciState(await response.json());
  }

  async start(): Promise<void> {
    const response = await this.call("POST", "/start");
    if (!response.ok) return this.fail(response, "start");
    await response.body?.cancel();
  }

  async stop(): Promise<void> {
    const response = await this.call("POST", "/stop");
    if (!response.ok) return this.fail(response, "stop");
    await response.body?.cancel();
  }
}
