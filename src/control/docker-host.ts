import { BROKER_SANDBOX_ENV } from "../backends/docker.ts";
import { isPinnedImage } from "../docker-broker/builder.ts";
import type { Backend, ByteStream, DockerHosts, RequestRule } from "../contract/backend.ts";
import { SandError, type Placement } from "../contract/types.ts";
import { KEEP_ALIVE_MS } from "./keep-alive.ts";
import type { SandboxEntry, Store } from "./store.ts";

/**
 * The Docker host sandboxes of the cloud sandboxes (docs/docker-design.md, section 4, "Slice 4: decisions").
 *
 * - The first Docker request of a sandbox makes its Docker host. The record keeps it in `cloud.dockerHost`.
 * - A tunnel connection starts a stopped Docker host. While a tunnel is open, the control plane keeps it alive.
 * - The sweep (each minute, the writer only) stops a Docker host when its agent sandbox does not run, or when it had no
 *   tunnel for the idle time and runs no container. It removes a Docker host that no record knows.
 * - A stop of the agent sandbox stops its Docker host. A removal or a retirement removes it.
 */

/** The broker port in the Docker host and in the agent sandbox. */
export const DOCKER_BROKER_PORT = 2375;

export interface DockerHostSettings {
  enabled: boolean;
  cpus: number;
  memoryMb: number;
  diskGb: number;
  /** The time with no tunnel and no running container before the sweep stops a Docker host. */
  idleMs: number;
  /**
   * The disk image (SAND_DOCKER_HOST_IMAGE). Not there: the default image of the control plane. A sandbox made with an
   * image of its own gets a Docker host on that image instead (dockerHostImage).
   */
  image?: string;
  /**
   * The Docker tunnel (docs/docker-design.md, "The tunnel through a relay in the VNet (design)"): "exec" (the default)
   * sends each connection through the exec stream of the Docker host; "relay" lets the clients connect through the
   * relay at `relayUrl` (`POST /docker/v1/connect`).
   */
  tunnel: "exec" | "relay";
  /** The relay of the VNet (SAND_DOCKER_RELAY_URL), as the sandboxes reach it. Required with `tunnel: "relay"`. */
  relayUrl?: string;
  /**
   * The addresses that the relay can have (SAND_DOCKER_RELAY_ADDRESSES: the 3 usable addresses of its /29). The
   * egress rules name each of them, thus a new address of the relay changes no rule. Required with `tunnel: "relay"`;
   * the host of `relayUrl` must be one of them.
   */
  relayAddresses?: string[];
  /**
   * The master secret of the relay (SAND_DOCKER_RELAY_TOKEN). Since 0.32.0 no egress rule holds it: the rules hold a
   * grant token derived from it (src/control/relay-token.ts), which the relay checks. Never in a log, an answer, a
   * policy or a sandbox. Required with `tunnel: "relay"`.
   */
  relayToken?: string;
  /**
   * The image of the BuildKit builder in the Docker hosts, by digest (SAND_DOCKER_BUILDKIT_IMAGE): the mirror of the
   * pinned moby/buildkit in the registry of the deployment. Not set: the broker pulls the pinned image of Docker Hub.
   * The broker falls back to Docker Hub when the engine cannot pull the mirror.
   */
  buildkitImage?: string;
}

/** A host name or an IPv4 address (an address of the relay). */
const RELAY_ADDRESS = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

/**
 * The VNet connection of new compute, if the backend made it in one (the Azure backend with SAND_AZURE_VNET_CONNECTION
 * puts `network` on the placement it gives). Not a field of the contract: the image of the sandboxes needs no change.
 */
export function networkOf(placement: Placement): string | undefined {
  const network = (placement as { network?: unknown }).network;
  return typeof network === "string" && network ? network : undefined;
}

/**
 * The disk image of a new Docker host of the sandbox: the image that the person gave for the sandbox (`spec.image`),
 * else SAND_DOCKER_HOST_IMAGE, else the default image of the control plane (SAND_AZURE_IMAGE). The image of the sandbox
 * comes first: its tunnel client and the broker of its Docker host are then of the same recipe, and a disk image under
 * a test name (the deploy option --stage-image) tests the broker too. A sandbox on the default image has no image in
 * its spec: it gets SAND_DOCKER_HOST_IMAGE or the default, as before.
 */
export function dockerHostImage(entry: Pick<SandboxEntry, "cloud">, settings: Pick<DockerHostSettings, "image">, defaultImage: string): string {
  return entry.cloud?.spec?.image || settings.image || defaultImage;
}

/** The settings from the environment (src/control/serve.ts has the list). */
export function dockerHostSettings(env: Record<string, string | undefined>): DockerHostSettings {
  const number = (name: string, fallback: number) => {
    const value = env[name];
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number (given: ${value})`);
    return parsed;
  };
  const tunnel = env.SAND_DOCKER_TUNNEL || "exec";
  if (tunnel !== "exec" && tunnel !== "relay") throw new Error(`SAND_DOCKER_TUNNEL must be exec or relay (given: ${tunnel})`);
  const relayUrl = env.SAND_DOCKER_RELAY_URL || undefined;
  if (relayUrl !== undefined && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(relayUrl)) {
    throw new Error(`SAND_DOCKER_RELAY_URL must be an http or https URL (given: ${relayUrl})`);
  }
  if (tunnel === "relay" && !relayUrl) throw new Error("SAND_DOCKER_TUNNEL=relay needs SAND_DOCKER_RELAY_URL");
  const addresses = (env.SAND_DOCKER_RELAY_ADDRESSES ?? "").split(/[\s,]+/).filter(Boolean).map((address) => address.toLowerCase());
  for (const address of addresses) {
    if (!RELAY_ADDRESS.test(address)) throw new Error(`SAND_DOCKER_RELAY_ADDRESSES must be host names or IPv4 addresses (given: ${address})`);
  }
  const relayToken = env.SAND_DOCKER_RELAY_TOKEN || undefined;
  // The value is a secret: the error never names it.
  if (relayToken !== undefined && !/^[\x21-\x7e]{16,512}$/.test(relayToken)) {
    throw new Error("SAND_DOCKER_RELAY_TOKEN must be 16 to 512 visible ASCII characters");
  }
  if (tunnel === "relay") {
    // The egress rules add the header on plain HTTP (port 80) only, for each address of the relay.
    if (!relayUrl!.startsWith("http://")) throw new Error("with SAND_DOCKER_TUNNEL=relay, SAND_DOCKER_RELAY_URL must be an http URL");
    if (addresses.length === 0) throw new Error("SAND_DOCKER_TUNNEL=relay needs SAND_DOCKER_RELAY_ADDRESSES");
    if (!relayToken) throw new Error("SAND_DOCKER_TUNNEL=relay needs SAND_DOCKER_RELAY_TOKEN");
    const host = new URL(relayUrl!).hostname.toLowerCase();
    if (!addresses.includes(host)) throw new Error(`the host of SAND_DOCKER_RELAY_URL (${host}) must be one of SAND_DOCKER_RELAY_ADDRESSES`);
  }
  const buildkitImage = env.SAND_DOCKER_BUILDKIT_IMAGE || undefined;
  if (buildkitImage && !isPinnedImage(buildkitImage)) {
    throw new Error(`SAND_DOCKER_BUILDKIT_IMAGE must be an image by digest, <registry>/<path>@sha256:<digest> (given: ${buildkitImage})`);
  }
  return {
    enabled: env.SAND_DOCKER_HOSTS !== "0",
    cpus: number("SAND_DOCKER_HOST_CPUS", 2),
    memoryMb: number("SAND_DOCKER_HOST_MEMORY_MB", 4096),
    diskGb: number("SAND_DOCKER_HOST_DISK_GB", 40),
    idleMs: number("SAND_DOCKER_HOST_IDLE_MINUTES", 30) * 60_000,
    ...(env.SAND_DOCKER_HOST_IMAGE ? { image: env.SAND_DOCKER_HOST_IMAGE } : {}),
    tunnel,
    ...(relayUrl ? { relayUrl } : {}),
    ...(addresses.length > 0 ? { relayAddresses: addresses } : {}),
    ...(relayToken ? { relayToken } : {}),
    ...(buildkitImage ? { buildkitImage } : {}),
  };
}

/**
 * The fixed relay rules of a sandbox with a live relay grant (docs/docker-design.md, "The fixed egress rules"): for
 * each address of the relay, `http://<address>/relay*` (the WebSocket of iroh) and `http://<address>/ping*` (its
 * latency probe) get `Authorization: Bearer <token>`. `token`: the grant token (src/control/relay-token.ts), never the
 * master secret; empty: the shape of the rules. In the egress mode "deny" the rules also allow these requests; in
 * "open" they only add the header (the egress proxy reads port 80 of a host that has a rule).
 */
export function relayRules(settings: Pick<DockerHostSettings, "relayAddresses">, token: string): RequestRule[] {
  return (settings.relayAddresses ?? []).flatMap((host) =>
    ["/relay*", "/ping*"].map((path): RequestRule => ({ host, scheme: "http", path, headers: { authorization: `Bearer ${token}` } })),
  );
}

/** An endpoint ID of iroh (32 bytes, hexadecimal): the form that `sand-iroh id` prints. */
export const ENDPOINT_ID = /^[0-9a-f]{64}$/;

/** A new ID of a connection grant (src/control/store.ts, ConnectionGrant). */
export function newGrantId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `grt_${Buffer.from(bytes).toString("hex")}`;
}

/** The form of a grant ID. */
export const GRANT_ID = /^grt_[0-9a-f]{24}$/;

/** The answer of `POST /docker/v1/connect`. */
export type DockerConnectAnswer = { mode: "exec"; reason: string } | { mode: "relay"; url: string; endpoint: string; grant: string };

export interface DockerHostOptions {
  backend: Backend & { dockerHosts: DockerHosts };
  store: Pick<Store, "getSandbox" | "putSandbox">;
  settings: DockerHostSettings;
  /** The default image of the control plane. */
  image: string;
  now?: () => Date;
  /** The time between two keep-alive requests while a tunnel is open. Default: KEEP_ALIVE_MS. */
  keepAliveMs?: number;
  /** A ready Docker host is not inspected again for this time. Default: 30 s. */
  readyMs?: number;
}

interface Known {
  userId: string;
  sandboxId: string;
  ref: string;
  /** The last time that a tunnel was open (ms). */
  lastUse: number;
  /** The last time that the Docker host was seen running (ms). 0: not known as running. */
  readyAt: number;
  open: number;
  alive?: ReturnType<typeof setInterval>;
}

const key = (userId: string, sandboxId: string) => `${userId}/${sandboxId}`;

function notFound(error: unknown): boolean {
  return error instanceof SandError && error.code === "not_found";
}

export class DockerHostManager {
  private readonly backend: Backend & { dockerHosts: DockerHosts };
  private readonly store: Pick<Store, "getSandbox" | "putSandbox">;
  private readonly settings: DockerHostSettings;
  private readonly image: string;
  private readonly now: () => Date;
  private readonly keepAliveMs: number;
  private readonly readyMs: number;
  /** One find-or-start at a time for each sandbox. */
  private readonly ensuring = new Map<string, Promise<Placement>>();
  private readonly known = new Map<string, Known>();
  private sweeping = false;
  /**
   * The relay grants (src/control/relay-grants.ts) hear of each Docker host that the sweep stops or removes, or finds
   * not running: their grants end. Only with `tunnel: "relay"`.
   */
  onHostEnd?: (host: { userId: string; sandboxId: string; ref: string; state: "running" | "stopped" | "gone" }) => Promise<void>;
  /**
   * The service hears of each Docker host that `ensure` made, started or found running (not one that was ready a short
   * time ago): it sets the feed rules of the agent sandbox on the Docker host if they changed (docs/package-feeds.md,
   * "The Docker host"). `ensure` waits for it, so a new Docker host has its rules before the first build. A failure is
   * in the log: the next `ensure` tries again.
   */
  onReady?: (entry: SandboxEntry, placement: Placement) => Promise<void>;

  constructor(options: DockerHostOptions) {
    this.backend = options.backend;
    this.store = options.store;
    this.settings = options.settings;
    this.image = options.image;
    this.now = options.now ?? (() => new Date());
    this.keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
    this.readyMs = options.readyMs ?? 30_000;
  }

  private placement(ref: string): Placement {
    return { backend: this.backend.kind, ref, generation: 0 };
  }

  /** The Docker host of the sandbox, running. Make it or start it if necessary. */
  ensure(entry: SandboxEntry): Promise<Placement> {
    const id = key(entry.userId, entry.sandboxId);
    const current = this.ensuring.get(id);
    if (current) return current;
    const done = this.ensureOnce(entry.userId, entry.sandboxId).finally(() => this.ensuring.delete(id));
    this.ensuring.set(id, done);
    return done;
  }

  private async ensureOnce(userId: string, sandboxId: string): Promise<Placement> {
    const entry = await this.store.getSandbox(userId, sandboxId);
    if (!entry?.cloud || entry.state === "retired" || entry.state === "lost") {
      throw new SandError("bad_state", "the sandbox has no compute; its Docker host cannot start");
    }
    const now = this.now().getTime();
    const ref = entry.cloud.dockerHost?.ref;
    if (ref) {
      const known = this.known.get(key(userId, sandboxId));
      if (known?.ref === ref && now - known.readyAt < this.readyMs) return this.placement(ref);
      const info = await this.backend.inspect(this.placement(ref)).catch((error: unknown) => {
        if (notFound(error)) return null;
        throw error;
      });
      if (info && info.state !== "failed") {
        if (info.state !== "running") await this.backend.start(this.placement(ref));
        await this.ready(entry, this.placement(ref));
        this.mark(userId, sandboxId, ref).readyAt = this.now().getTime();
        return this.placement(ref);
      }
      // Gone or failed: make a new one.
      if (info) await this.backend.remove(this.placement(ref), { keepState: false }).catch(() => undefined);
    }
    const egress = entry.cloud.spec?.egress ?? { mode: "open" as const, allowHosts: [] };
    const image = dockerHostImage(entry, this.settings, this.image);
    const placement = await this.backend.dockerHosts.create({
      sandboxId,
      userId,
      name: entry.name,
      image,
      limits: { cpus: this.settings.cpus, memoryMb: this.settings.memoryMb, diskGb: this.settings.diskGb },
      egress,
    });
    // The record can change during the create (a stop, a removal): read it again.
    const fresh = await this.store.getSandbox(userId, sandboxId);
    if (!fresh?.cloud || fresh.cloud.ref !== entry.cloud.ref || fresh.state === "retired" || fresh.state === "lost") {
      await this.backend.remove(placement, { keepState: false }).catch(() => undefined);
      throw new SandError("bad_state", "the sandbox changed during the start of its Docker host");
    }
    const network = networkOf(placement);
    const dockerHost = { ref: placement.ref, createdAt: this.now().toISOString(), image, ...(network ? { network } : {}) };
    const made = { ...fresh, cloud: { ...fresh.cloud, dockerHost } };
    await this.store.putSandbox(made);
    await this.ready(made, placement);
    this.mark(userId, sandboxId, placement.ref).readyAt = this.now().getTime();
    return placement;
  }

  /** The hook `onReady`; its failure does not stop the Docker request. */
  private async ready(entry: SandboxEntry, placement: Placement): Promise<void> {
    if (!this.onReady) return;
    try {
      await this.onReady(entry, placement);
    } catch (error) {
      console.error(`docker hosts: the rules of the Docker host of the sandbox ${entry.sandboxId} were not set: ${error instanceof Error ? error.message : error}`);
    }
  }

  private mark(userId: string, sandboxId: string, ref: string): Known {
    const id = key(userId, sandboxId);
    let known = this.known.get(id);
    if (!known || known.ref !== ref) {
      if (known?.alive) clearInterval(known.alive);
      known = { userId, sandboxId, ref, lastUse: this.now().getTime(), readyAt: 0, open: known?.open ?? 0 };
      this.known.set(id, known);
    }
    return known;
  }

  /** The Docker host of the sandbox if it runs now; else an error. No create, no start. */
  private async running(entry: SandboxEntry): Promise<Placement> {
    const ref = entry.cloud?.dockerHost?.ref;
    if (!ref) throw new SandError("bad_state", "the sandbox has no Docker host");
    const known = this.known.get(key(entry.userId, entry.sandboxId));
    if (known?.ref === ref && this.now().getTime() - known.readyAt < this.readyMs) return this.placement(ref);
    const info = await this.backend.inspect(this.placement(ref)).catch(() => null);
    if (info?.state !== "running") throw new SandError("bad_state", "the Docker host of the sandbox does not run");
    this.mark(entry.userId, entry.sandboxId, ref).readyAt = this.now().getTime();
    return this.placement(ref);
  }

  /**
   * A byte stream to a port in the Docker host of the sandbox. A failure on a Docker host that was ready a short time
   * ago (Azure can stop it) tries one more time after a full check.
   *
   * `passive`: only a Docker host that runs now (the port forwarder asks for the ports): no create, no start, no second
   * try. `container`: a container port of that container (a route of the port forwarder).
   */
  async dial(entry: SandboxEntry, port: number, options: { passive?: boolean; container?: string } = {}): Promise<ByteStream> {
    const egress = entry.cloud?.spec?.egress?.mode === "open" || !entry.cloud?.spec?.egress ? "open" : "deny";
    const target = {
      port,
      sandboxId: entry.sandboxId,
      egress,
      ...(options.container ? { container: options.container } : {}),
      ...(this.settings.buildkitImage ? { buildkitImage: this.settings.buildkitImage } : {}),
    } as const;
    if (options.passive) return this.backend.dockerHosts.dial(await this.running(entry), target);
    const placement = await this.ensure(entry);
    try {
      return await this.backend.dockerHosts.dial(placement, target);
    } catch (error) {
      // A Docker host that runs gave the error (for example, a port that is not published): no second try.
      const info = await this.backend.inspect(placement).catch(() => null);
      if (info?.state === "running") throw error;
      const known = this.known.get(key(entry.userId, entry.sandboxId));
      if (known) known.readyAt = 0;
      return this.backend.dockerHosts.dial(await this.ensure(entry), target);
    }
  }

  /** The mode of the Docker tunnel for the clients (the setting SAND_DOCKER_TUNNEL). */
  get tunnelMode(): "exec" | "relay" {
    const { tunnel, relayUrl, relayAddresses, relayToken } = this.settings;
    return tunnel === "relay" && relayUrl && relayAddresses?.length && relayToken ? "relay" : "exec";
  }

  /** The settings of the relay (src/control/relay-grants.ts). */
  get relaySettings(): Pick<DockerHostSettings, "relayUrl" | "relayAddresses" | "relayToken"> {
    return { relayUrl: this.settings.relayUrl, relayAddresses: this.settings.relayAddresses, relayToken: this.settings.relayToken };
  }

  /** The placement of a Docker host by its ref. */
  hostPlacement(ref: string): Placement {
    return this.placement(ref);
  }

  /**
   * The relay mode (docs/docker-design.md, "The tunnel through a relay in the VNet (design)"): start in the Docker host
   * (one exec, RELAY_LISTEN_START) `sand-docker-dial serve` and `sand-iroh listen`, with the allow file of the
   * listener set to `allow` (the endpoint IDs of the live grants of this Docker host). The answer has the endpoint ID of
   * the Docker host. Null: the image of the Docker host has no sand-iroh (before recipe 19); the client then uses the
   * exec tunnel. The caller made or started the Docker host (`ensure`) and made the grant. `relayUrl`: the URL of the
   * relay for this run (slice 3: the address changes at each start of the relay); default SAND_DOCKER_RELAY_URL. A new
   * URL restarts the listener.
   */
  async relayListen(entry: SandboxEntry, placement: Placement, allow: string[], relayUrl?: string): Promise<{ url: string; endpoint: string } | null> {
    const url = relayUrl ?? this.settings.relayUrl;
    if (this.tunnelMode !== "relay" || !url) return null;
    if (allow.length === 0 || !allow.every((id) => ENDPOINT_ID.test(id))) throw new SandError("invalid", "the endpoint ID is not valid");
    const egress = entry.cloud?.spec?.egress?.mode === "open" || !entry.cloud?.spec?.egress ? "open" : "deny";
    const result = await this.backend.exec(placement, {
      argv: ["bash", "-c", RELAY_LISTEN_START, "sand-relay-listen", url, entry.sandboxId, egress, this.settings.buildkitImage ?? ""],
      env: { SAND_RELAY_ALLOW: allow.join("\n") },
      timeoutMs: 60_000,
    });
    const out = new TextDecoder().decode(result.stdout).trim().split(/\r?\n/).map((line) => line.trim());
    if (result.exitCode !== 0) {
      const reason = new TextDecoder().decode(result.stderr).trim().split(/\r?\n/).pop() || `exit code ${result.exitCode}`;
      throw new SandError("backend", `the relay listener of the Docker host did not start: ${reason}`);
    }
    if (out.includes("no-relay")) return null;
    const endpoint = out.map((line) => /^endpoint ([0-9a-f]{64})$/.exec(line)?.[1]).find(Boolean);
    if (!endpoint) throw new SandError("backend", "the relay listener of the Docker host gave no endpoint ID");
    this.mark(entry.userId, entry.sandboxId, placement.ref).lastUse = this.now().getTime();
    return { url, endpoint };
  }

  /**
   * A revocation on a Docker host that runs (RELAY_ALLOW_SET): the allow file gets `allow` (the endpoint IDs of the
   * grants that still hold; empty for none), and the listener stops, which closes the connections that are open. The
   * next `connect` of a grant that holds starts it again.
   */
  async relayRevoke(placement: Placement, allow: string[]): Promise<void> {
    const result = await this.backend.exec(placement, {
      argv: ["bash", "-c", RELAY_ALLOW_SET, "sand-relay-allow", "revoke"],
      env: { SAND_RELAY_ALLOW: allow.filter((id) => ENDPOINT_ID.test(id)).join("\n") },
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0) {
      const reason = new TextDecoder().decode(result.stderr).trim().split(/\r?\n/).pop() || `exit code ${result.exitCode}`;
      throw new SandError("backend", `the allow file of the Docker host was not written: ${reason}`);
    }
  }

  /**
   * A client of the relay mode reports a use (`POST /docker/v1/use`): the control plane sees no relay traffic, thus
   * this is the use that an open exec tunnel gives (the idle time starts again, and a keep-alive request goes to the
   * Docker host). False: the Docker host does not run (the client asks `connect` again at its next connection).
   */
  async use(entry: SandboxEntry): Promise<boolean> {
    const ref = entry.cloud?.dockerHost?.ref;
    if (!ref) return false;
    const known = this.mark(entry.userId, entry.sandboxId, ref);
    known.lastUse = this.now().getTime();
    try {
      await this.backend.exec(this.placement(ref), { argv: ["true"] });
      return true;
    } catch {
      known.readyAt = 0;
      return false;
    }
  }

  /** A tunnel is open: keep the Docker host alive. Call the result when the tunnel closes. */
  track(entry: SandboxEntry): () => void {
    const known = this.known.get(key(entry.userId, entry.sandboxId));
    if (!known) return () => undefined;
    known.open += 1;
    known.lastUse = this.now().getTime();
    if (!known.alive) {
      known.alive = setInterval(() => void this.keepAlive(known), this.keepAliveMs);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      known.open -= 1;
      known.lastUse = this.now().getTime();
      if (known.open <= 0 && known.alive) {
        clearInterval(known.alive);
        known.alive = undefined;
      }
    };
  }

  private async keepAlive(known: Known): Promise<void> {
    try {
      await this.backend.exec(this.placement(known.ref), { argv: ["true"] });
    } catch (error) {
      console.error(`keep-alive of the Docker host of the sandbox ${known.sandboxId} failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** The agent sandbox stops: stop its Docker host. */
  async stopFor(entry: SandboxEntry): Promise<void> {
    const ref = entry.cloud?.dockerHost?.ref;
    if (!ref) return;
    const known = this.known.get(key(entry.userId, entry.sandboxId));
    if (known) known.readyAt = 0;
    try {
      await this.backend.stop(this.placement(ref));
    } catch (error) {
      if (!notFound(error)) throw error;
    }
  }

  /** The compute of the agent sandbox goes: remove its Docker host. The caller removes `cloud.dockerHost` from the record. */
  async removeFor(entry: SandboxEntry): Promise<void> {
    const ref = entry.cloud?.dockerHost?.ref;
    const id = key(entry.userId, entry.sandboxId);
    const known = this.known.get(id);
    if (known?.alive) clearInterval(known.alive);
    this.known.delete(id);
    if (!ref) return;
    try {
      await this.backend.remove(this.placement(ref), { keepState: false });
    } catch (error) {
      if (!notFound(error)) throw error;
    }
  }

  /**
   * The number of running containers of the agent in the Docker host (the label sand.broker). Not the BuildKit builder
   * of the sandbox (sand-builder, the label sand.builder): an idle builder does not keep the host. Null: the count failed.
   */
  private async runningContainers(ref: string): Promise<number | null> {
    try {
      // The engine socket is for root: sudo first. No engine: no container.
      const script = "{ sudo -n docker ps -q --filter label=sand.broker 2>/dev/null || docker ps -q --filter label=sand.broker 2>/dev/null; } | wc -l";
      const result = await this.backend.exec(this.placement(ref), { argv: ["sh", "-c", script] });
      if (result.exitCode !== 0) return null;
      const count = Number(new TextDecoder().decode(result.stdout).trim());
      return Number.isFinite(count) ? count : null;
    } catch {
      return null;
    }
  }

  /**
   * Stop the Docker hosts that have no use, and remove the Docker hosts that no record knows. The service calls this on
   * a timer (only the writer). Return what it did, for the log and the tests.
   */
  async sweep(): Promise<{ stopped: string[]; removed: string[] }> {
    const stopped: string[] = [];
    const removed: string[] = [];
    if (this.sweeping) return { stopped, removed };
    this.sweeping = true;
    try {
      const now = this.now().getTime();
      for (const host of await this.backend.dockerHosts.list()) {
        const id = key(host.userId, host.sandboxId);
        if (host.state !== "running" && host.state !== "starting") {
          // A Docker host that Azure (or a stop) stopped: its relay grants end.
          if (this.onHostEnd && host.userId && !this.ensuring.has(id)) {
            await this.onHostEnd({ userId: host.userId, sandboxId: host.sandboxId, ref: host.placement.ref, state: "stopped" }).catch((error: unknown) =>
              console.error(`the relay grants of the Docker host of the sandbox ${host.sandboxId} did not end: ${error instanceof Error ? error.message : error}`),
            );
          }
          continue;
        }
        if (this.ensuring.has(id)) continue;
        try {
          const entry = host.userId ? await this.store.getSandbox(host.userId, host.sandboxId) : null;
          if (!entry?.cloud || entry.cloud.dockerHost?.ref !== host.placement.ref || entry.state === "retired" || entry.state === "lost") {
            // No record knows this Docker host (a removal that failed, or a create that stopped).
            if (this.onHostEnd && host.userId) await this.onHostEnd({ userId: host.userId, sandboxId: host.sandboxId, ref: host.placement.ref, state: "gone" });
            await this.backend.remove(host.placement, { keepState: false });
            this.known.delete(id);
            removed.push(host.sandboxId);
            continue;
          }
          // A Docker host after a restart of the control plane: its idle time starts now.
          const known = this.mark(host.userId, host.sandboxId, host.placement.ref);
          if (known.open > 0) continue;
          const agent = await this.backend.inspect({ backend: this.backend.kind, ref: entry.cloud.ref, generation: entry.cloud.generation }).catch(() => null);
          const agentRuns = agent?.state === "running" && entry.cloud.desired !== "stopped";
          let stop = !agentRuns;
          if (!stop) {
            // The count is a request to the Docker host: Azure sees activity, thus a host with containers stays.
            const running = await this.runningContainers(host.placement.ref);
            stop = running === 0 && now - known.lastUse >= this.settings.idleMs;
          }
          if (stop) {
            known.readyAt = 0;
            // The grants end first: the allow file is emptied while the Docker host still runs.
            if (this.onHostEnd) await this.onHostEnd({ userId: host.userId, sandboxId: host.sandboxId, ref: host.placement.ref, state: "running" });
            await this.backend.stop(host.placement);
            stopped.push(host.sandboxId);
          }
        } catch (error) {
          console.error(`the sweep of the Docker host of the sandbox ${host.sandboxId} failed: ${error instanceof Error ? error.message : error}`);
        }
      }
    } catch (error) {
      console.error(`the Docker host sweep failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.sweeping = false;
    }
    return { stopped, removed };
  }

  /** Stop the keep-alive timers (the stop of the service). */
  close(): void {
    for (const known of this.known.values()) if (known.alive) clearInterval(known.alive);
  }
}

/**
 * Start the Docker tunnel client in a cloud sandbox (src/docker-host/tunnel.ts, compiled as sand-docker-tunnel; it is
 * also the port forwarder of slice 3), and write ~/.sand/docker.env, which /etc/sand-env reads: DOCKER_HOST and the
 * Testcontainers variables of the Docker backend (BROKER_SANDBOX_ENV). The script prints "no-tunnel" for an image with
 * no tunnel client (before recipe 17). It runs as the user of the sandbox, with bash (BASH_ENV gives the certificate of
 * the egress proxy to Bun). The forwarder listens on the published ports as that user: the script lets it use the
 * ports below 1024 if sudo allows it (as the Docker backend does with a sysctl of the container).
 * The names (slice 3b): `sand-docker-ports ca` makes the authority of the names in /state as that user, and the script
 * adds its certificate to the system list with `sudo -n` (no sudo: the names work with HTTP, and HTTPS does not
 * verify). The tunnel client is also the router of the names.
 */
const TUNNEL_ENV = [
  ...Object.entries({ ...BROKER_SANDBOX_ENV, DOCKER_HOST: `tcp://127.0.0.1:${DOCKER_BROKER_PORT}` }).map(([name, value]) => `export ${name}=${value}`),
  // The names <name>.sand.localhost go to the router in the sandbox, not to the egress proxy.
  ...["NO_PROXY", "no_proxy"].map((name) => `case ",\${${name}:-}," in *,.localhost,*) ;; *) export ${name}="\${${name}:+\$${name},}.localhost" ;; esac`),
].join("\n");

/**
 * docker.env reaches only a shell (/etc/sand-env: a login shell, an interactive one, bash with BASH_ENV). A command
 * with no shell (`sand exec <sandbox> -- docker ps`, a tool of a harness that runs docker itself) had no DOCKER_HOST,
 * and the docker CLI took the local socket, where no engine runs. The docker CLI context "sand" (in ~/.docker, as the
 * user of the sandbox) sends each docker command to the tunnel; the docker CLI keeps the rest of config.json. A
 * context that the user chose (not "default") stays current, and DOCKER_HOST, where it is set, still wins. Not fatal:
 * an image with no docker CLI has only docker.env.
 */
export const DOCKER_CONTEXT_SCRIPT = `if command -v docker >/dev/null 2>&1; then
  (
    unset DOCKER_HOST DOCKER_CONTEXT
    docker context update sand --docker host=tcp://127.0.0.1:${DOCKER_BROKER_PORT} >/dev/null 2>&1 \\
      || docker context create sand --docker host=tcp://127.0.0.1:${DOCKER_BROKER_PORT} >/dev/null 2>&1
    if [ "$(docker context show 2>/dev/null)" = default ]; then docker context use sand >/dev/null 2>&1; fi
  ) || true
fi`;

export const DOCKER_TUNNEL_START =`f=/usr/local/bin/sand-docker-tunnel
d="\${HOME:-/state/home}/.sand"
if [ ! -x "$f" ]; then rm -f "$d/docker.env"; echo no-tunnel; exit 0; fi
mkdir -p "$d"
printf '${TUNNEL_ENV}\n' >"$d/docker.env"
${DOCKER_CONTEXT_SCRIPT}
sudo -n sysctl -q -w net.ipv4.ip_unprivileged_port_start=0 >/dev/null 2>&1 || true
n=/usr/local/share/ca-certificates/sand-names.crt
c=$(/usr/local/bin/sand-docker-ports ca 2>/dev/null) || c=""
if [ -n "$c" ] && [ "$(cat "$n" 2>/dev/null)" != "$c" ]; then
  printf '%s\\n' "$c" | sudo -n tee "$n" >/dev/null 2>&1 && sudo -n update-ca-certificates >/dev/null 2>&1 || true
fi
# Anchored: the command line of this script (bash -c "f=...") has the path too, and must not count as the client.
if ! pgrep -u "$(id -u)" -f -- "^$f( |\$)" >/dev/null; then
  trap '' HUP
  setsid nohup "$f" >"$d/docker-tunnel.log" 2>&1 </dev/null &
fi
echo started
`;

/** The port of `sand-docker-dial serve` in a Docker host (src/docker-host/dial.ts, RELAY_DIAL_PORT). */
export const RELAY_DIAL_PORT = 2390;

/**
 * Start the relay side of a Docker host (docs/docker-design.md, "The tunnel through a relay in the VNet (design)",
 * slice 1). It runs with one exec as the user of the Docker host: `bash -c <script> sand-relay-listen <relay URL>
 * <sandbox ID> <egress> [<BuildKit image>]`, with SAND_RELAY_ALLOW (the endpoint IDs that may connect, one a line).
 *
 * 1. `sand-docker-dial serve` on 127.0.0.1:2390 (root, through its sudo wrapper; started again if the sandbox or the
 *    egress changed). It checks each target as the exec bridge does.
 * 2. The allow file of the listener, replaced at once (the listener reads it at each connection).
 * 3. `sand-iroh listen` (the user of the Docker host, the key in $HOME/.sand/iroh): started again if the relay URL
 *    changed or it does not run; the script waits for its line "ready" (it is online at the relay). The log of the
 *    listener before it is removed first: the background start empties the log only later, and its old line "ready"
 *    would end the wait before the new listener is online. Before it starts
 *    the listener, the script waits (about 25 s at most) until `<relay>/ping` answers 200 through the egress proxy:
 *    on a new Docker host on Azure the first requests to the relay can hang for about 5 s (and the rules of a host
 *    in deny mode can still be on their way: 403), and the listener of image recipe 19 gives up when the probes of
 *    its first net report fail (docs/docker-design.md, "The first connection of a new Docker host"). With no curl it
 *    does not wait; after the bound it starts the listener all the same.
 * 4. It prints "endpoint <ID>". An image with no sand-iroh (before recipe 19) prints "no-relay".
 *
 * The background processes write to files, thus they do not keep the exec open.
 */
export const RELAY_LISTEN_START = `i=/usr/local/bin/sand-iroh
if [ ! -x "$i" ] || [ ! -x /usr/local/bin/sand-docker-dial ]; then echo no-relay; exit 0; fi
url="$1"; sandbox="$2"; egress="$3"; buildkit="\${4:-}"
d="\${HOME:-/state/home}/.sand/iroh"
mkdir -p "$d" && chmod 0700 "$d" || exit 1
trap '' HUP
dial="^/usr/local/bin/bun /usr/local/lib/sand/docker-dial.ts serve( |\\$)"
args="--sandbox $sandbox --egress $egress --listen 127.0.0.1:${RELAY_DIAL_PORT}\${buildkit:+ --buildkit-image $buildkit}"
if [ "$(cat "$d/dial.args" 2>/dev/null)" != "$args" ] || ! pgrep -f -- "$dial" >/dev/null; then
  sudo -n pkill -f -- "$dial" >/dev/null 2>&1 || true
  printf '%s\\n' "$args" >"$d/dial.args"
  setsid nohup /usr/local/bin/sand-docker-dial serve $args >"$d/dial.log" 2>&1 </dev/null &
fi
printf '%s\\n' "$SAND_RELAY_ALLOW" >"$d/allow.new" && mv -f "$d/allow.new" "$d/allow" || exit 1
listen="^$i listen( |\\$)"
if [ "$(cat "$d/listen.url" 2>/dev/null)" != "$url" ] || ! pgrep -u "$(id -u)" -f -- "$listen" >/dev/null; then
  pkill -u "$(id -u)" -f -- "$listen" >/dev/null 2>&1 || true
  n=0
  while pgrep -u "$(id -u)" -f -- "$listen" >/dev/null && [ "$n" -lt 40 ]; do n=$((n + 1)); sleep 0.1; done
  printf '%s\\n' "$url" >"$d/listen.url"
  if command -v curl >/dev/null 2>&1; then
    n=0
    until [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "\${url%/}/ping" 2>/dev/null)" = 200 ]; do
      n=$((n + 1))
      if [ "$n" -ge 10 ]; then break; fi
      sleep "\${SAND_DOCKER_RELAY_PING_POLL_SECONDS:-0.5}"
    done
  fi
  rm -f "$d/listen.log"
  setsid nohup "$i" listen --relay "$url" --allow-file "$d/allow" --to 127.0.0.1:${RELAY_DIAL_PORT} --key "$d/key" >"$d/listen.log" 2>&1 </dev/null &
  n=0
  until case "$(head -n 1 "$d/listen.log" 2>/dev/null)" in ready*) true ;; *) false ;; esac; do
    n=$((n + 1))
    if [ "$n" -gt 100 ]; then rm -f "$d/listen.url"; echo "sand-iroh listen: $(tail -n 1 "$d/listen.log" 2>/dev/null)" >&2; exit 1; fi
    sleep 0.2
  done
fi
echo "endpoint $("$i" id --key "$d/key")"
`;

/**
 * A revocation in a Docker host (slice 2 of the relay): `bash -c <script> sand-relay-allow revoke`, with
 * SAND_RELAY_ALLOW (the endpoint IDs of the grants that still hold, one a line; empty: none). It replaces the allow
 * file at once, then stops `sand-iroh listen` (SIGTERM: from image recipe 21 the listener sends a QUIC close on each
 * connection, so the peers know at once, not at the idle timeout of 30 s) and waits up to 4 s for it to exit. The next
 * `connect` starts it again (RELAY_LISTEN_START). A Docker host with no relay folder has nothing to do.
 */
export const RELAY_ALLOW_SET = `d="\${HOME:-/state/home}/.sand/iroh"
if [ ! -d "$d" ]; then echo none; exit 0; fi
if [ -n "$SAND_RELAY_ALLOW" ]; then printf '%s\\n' "$SAND_RELAY_ALLOW"; fi >"$d/allow.new" && mv -f "$d/allow.new" "$d/allow" || exit 1
if [ "$1" = revoke ]; then
  listen="^/usr/local/bin/sand-iroh listen( |\\$)"
  pkill -u "$(id -u)" -f -- "$listen" >/dev/null 2>&1 || true
  rm -f "$d/listen.url"
  n=0
  while pgrep -u "$(id -u)" -f -- "$listen" >/dev/null && [ "$n" -lt 40 ]; do n=$((n + 1)); sleep 0.1; done
fi
echo done
`;
