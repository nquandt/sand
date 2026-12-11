import { SandError, type Placement } from "../contract/types.ts";
import { DockerHostManager, ENDPOINT_ID, GRANT_ID, newGrantId } from "./docker-host.ts";
import type { RelayHold, RelayLife } from "./relay-life.ts";
import { grantLive, type ConnectionGrant, type SandboxEntry, type Store } from "./store.ts";

/**
 * The relay grants (docs/docker-design.md, "Slice 2 of the relay: built"; platform ADR 0012). Only with
 * SAND_DOCKER_TUNNEL=relay: in the exec mode the control plane makes no grant and no relay rule.
 *
 * - A grant is a record (src/control/store.ts, ConnectionGrant) with an audit row at its create ("grant.create") and
 *   at its end ("grant.end"). The kind "docker": the Docker host of a sandbox for that sandbox; it lives as long as the
 *   Docker host.
 * - The allow file of the listener in a Docker host holds the audience endpoint IDs of the live grants of that Docker
 *   host. A revocation writes it again and stops the listener (the open connections close).
 * - A sandbox with a live grant (as the source or the audience) has the fixed relay rules in its egress policy: the
 *   agent sandbox in its token rules (the service sets them again, with a new sandbox token, through the existing
 *   mechanism), the Docker host as its only rules. The rules go when the last grant of the sandbox ends.
 * - A grant ends when its Docker host stops or goes, when its agent sandbox stops, goes or rolls, or at its expiry.
 */

/**
 * True: a change of the rules failed because the sandbox does not run (Azure: 409 `SandboxNotRunning`). The egress
 * policy of a stopped sandbox cannot change; the rules are set again at its next start.
 */
export function notRunning(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 409 && error instanceof Error && /SandboxNotRunning|not running/i.test(error.message);
}

/** The state of one side of a grant at its end. "gone": the compute is removed; nothing to change there. */
export type SideState = "running" | "stopped" | "gone";

export interface RelayGrantOptions {
  store: Store;
  hosts: DockerHostManager;
  /**
   * Replace the relay rules of a Docker host (`owner`: its agent sandbox): those of the grant `grant` (with its grant
   * token), or none (null). The service adds the feed rules of the agent sandbox (docs/package-feeds.md, "The Docker
   * host"), so the relay rules are not the only rules of the Docker host.
   */
  setRules(placement: Placement, grant: string | null, owner: { userId: string; sandboxId: string }): Promise<void>;
  /**
   * Set the token rules of a sandbox again (the service: a token request of its owner). The rules then have the relay
   * rules if `wants` is true for it, and not if false.
   */
  refreshRules(userId: string, sandboxId: string): Promise<void>;
  now(): Date;
  /**
   * The life cycle of the relay (slice 3): a connect starts the relay and waits for its address before the listener
   * starts; the end of the last grant stops it. Not there: the relay runs on its own (slices 1 and 2).
   */
  relay?: RelayLife;
}

/** The ID of the newest grant of a list (by create time, then ID), or null. */
function newest(grants: ConnectionGrant[]): string | null {
  const sorted = [...grants].sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)));
  return sorted.at(-1)?.id ?? null;
}

export class RelayGrants {
  private readonly store: Store;
  private readonly hosts: DockerHostManager;
  private readonly options: RelayGrantOptions;
  /** One change of the grants of a sandbox at a time. */
  private readonly changes = new Map<string, Promise<unknown>>();
  /** The Docker hosts whose relay rules this process set (a restart sets them again once). */
  private readonly hostRules = new Set<string>();

  constructor(options: RelayGrantOptions) {
    this.options = options;
    this.store = options.store;
    this.hosts = options.hosts;
    this.hosts.onHostEnd = (host) => this.hostEnded(host);
  }

  private nowText(): string {
    return this.options.now().toISOString();
  }

  /** Run one change of the grants of a sandbox after the change before it. */
  private serial<T>(userId: string, sandboxId: string, work: () => Promise<T>): Promise<T> {
    const id = `${userId}/${sandboxId}`;
    const run = (this.changes.get(id) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.changes.set(id, run);
    void run.catch(() => undefined).finally(() => {
      if (this.changes.get(id) === run) this.changes.delete(id);
    });
    return run;
  }

  /** The grants of a sandbox that hold now (as the source or the audience). */
  async live(userId: string, sandboxId: string): Promise<ConnectionGrant[]> {
    const now = this.nowText();
    return (await this.store.openConnectionGrants(userId, sandboxId)).filter((grant) => grantLive(grant, now));
  }

  /** True: the sandbox has a live grant, thus its egress policy needs the relay rules. */
  async wants(userId: string, sandboxId: string): Promise<boolean> {
    return (await this.live(userId, sandboxId)).length > 0;
  }

  /** The newest live grant of a sandbox, whose token its relay rules hold; null: none, thus no relay rule. */
  async grantOf(userId: string, sandboxId: string): Promise<string | null> {
    return newest(await this.live(userId, sandboxId));
  }

  /** The grant whose token the relay rules of the Docker host `ref` hold: its newest live grant, else null (no rule). */
  async hostGrant(userId: string, sandboxId: string, ref: string): Promise<string | null> {
    return newest(await this.ofHost(userId, sandboxId, ref));
  }

  /** The live grants whose source is the Docker host `ref`. */
  private async ofHost(userId: string, sandboxId: string, ref: string): Promise<ConnectionGrant[]> {
    return (await this.live(userId, sandboxId)).filter((grant) => grant.kind === "docker" && grant.source.dockerHost === ref);
  }

  private async audit(actor: string, action: "grant.create" | "grant.end", grant: ConnectionGrant, extra: Record<string, unknown> = {}): Promise<void> {
    await this.store.audit({
      at: this.nowText(),
      actor,
      action,
      detail: {
        grant: grant.id,
        kind: grant.kind,
        source: grant.source,
        audience: grant.audience,
        ...(grant.sourceEndpoint ? { sourceEndpoint: grant.sourceEndpoint } : {}),
        ...(grant.audienceEndpoint ? { audienceEndpoint: grant.audienceEndpoint } : {}),
        ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
        ...extra,
      },
    });
  }

  /**
   * `POST /docker/v1/connect` in the relay mode: the grant of the Docker host of the sandbox for the sandbox (a live
   * one with the same Docker host and endpoint stays; another one ends as "replaced"), the relay rules on both sides,
   * then the listener with the allow file of the live grants of the Docker host. Null: the image of the Docker host
   * has no sand-iroh; the grant then ends at once. A listener that fails ends the grant and throws.
   */
  connect(entry: SandboxEntry, endpoint: string, actor: string): Promise<{ url: string; endpoint: string; grant: string } | null> {
    if (!ENDPOINT_ID.test(endpoint)) throw new SandError("invalid", "the endpoint ID is not valid");
    return this.serial(entry.userId, entry.sandboxId, () => this.connectNow(entry, endpoint, actor));
  }

  private async connectNow(entry: SandboxEntry, endpoint: string, actor: string): Promise<{ url: string; endpoint: string; grant: string } | null> {
    const { userId, sandboxId } = entry;
    // The relay and the Docker host start at the same time; the listener needs both. A relay that cannot start throws
    // RelayUnavailable before a grant exists: the connect answers exec.
    const holding = this.options.relay?.hold();
    let placement: Placement;
    let hold: RelayHold | undefined;
    try {
      [placement, hold] = await Promise.all([this.hosts.ensure(entry), holding]);
    } catch (error) {
      void holding?.then((item) => item.release(), () => undefined);
      throw error;
    }
    try {
      return await this.connectWith(entry, endpoint, actor, placement, hold?.url);
    } finally {
      // The grant holds the relay now (or the connect failed: then the relay can stop).
      hold?.release();
    }
  }

  private async connectWith(
    entry: SandboxEntry,
    endpoint: string,
    actor: string,
    placement: Placement,
    relayUrl: string | undefined,
  ): Promise<{ url: string; endpoint: string; grant: string } | null> {
    const { userId, sandboxId } = entry;
    const live = await this.live(userId, sandboxId);
    const same = (grant: ConnectionGrant) =>
      grant.kind === "docker" && grant.audience.id === sandboxId && grant.source.sandboxId === sandboxId &&
      grant.source.dockerHost === placement.ref && grant.audienceEndpoint === endpoint;
    let grant = live.find(same);
    const stale = live.filter((item) => item.kind === "docker" && item.audience.id === sandboxId && item !== grant);
    if (stale.length > 0) await this.endNow(stale, "replaced", actor, { agent: "running", host: "running" }, { keepRules: true });
    if (!grant) {
      grant = {
        id: newGrantId(),
        userId,
        kind: "docker",
        source: { sandboxId, dockerHost: placement.ref },
        audience: { kind: "sandbox", id: sandboxId },
        sourceEndpoint: null,
        audienceEndpoint: endpoint,
        createdAt: this.nowText(),
        // A docker grant lives as long as its Docker host.
        expiresAt: null,
        revokedAt: null,
        endReason: null,
      };
      await this.store.putConnectionGrant(grant);
      await this.audit(actor, "grant.create", grant);
    }
    let answer: { url: string; endpoint: string } | null;
    try {
      // The rules first: the listener goes online at the relay through the egress proxy of the Docker host.
      if (!this.hostRules.has(placement.ref)) {
        await this.options.setRules(placement, grant.id, { userId, sandboxId });
        this.hostRules.add(placement.ref);
      }
      await this.options.refreshRules(userId, sandboxId);
      const allow = (await this.ofHost(userId, sandboxId, placement.ref)).map((item) => item.audienceEndpoint).filter((id): id is string => !!id);
      answer = await this.hosts.relayListen(entry, placement, [...new Set(allow)], relayUrl);
    } catch (error) {
      // The relay can have stopped itself after its last read (its idle exit): the next connect reads its state again.
      this.options.relay?.forget();
      await this.endNow([grant], "the relay listener did not start", "control", { agent: "running", host: "running" }).catch(() => undefined);
      throw error;
    }
    if (!answer) {
      await this.endNow([grant], "no relay in the image of the Docker host", "control", { agent: "running", host: "running" });
      return null;
    }
    if (grant.sourceEndpoint !== answer.endpoint) {
      grant = { ...grant, sourceEndpoint: answer.endpoint };
      await this.store.putConnectionGrant(grant);
    }
    return { url: answer.url, endpoint: answer.endpoint, grant: grant.id };
  }

  /**
   * The grant of a `POST /docker/v1/use`: a live "docker" grant with the caller as its audience and the current Docker
   * host of the caller as its source. Null: no such grant.
   */
  async useGrant(entry: SandboxEntry, id: unknown): Promise<ConnectionGrant | null> {
    if (typeof id !== "string" || !GRANT_ID.test(id)) return null;
    const grant = await this.store.getConnectionGrant(id);
    if (!grant || grant.userId !== entry.userId || !grantLive(grant, this.nowText())) return null;
    if (grant.kind !== "docker" || grant.audience.kind !== "sandbox" || grant.audience.id !== entry.sandboxId) return null;
    if (grant.source.sandboxId !== entry.sandboxId || grant.source.dockerHost !== entry.cloud?.dockerHost?.ref) return null;
    return grant;
  }

  /**
   * End the live grants of a sandbox (as the source or the audience). `sides`: the state of the agent sandbox and of
   * its Docker host now, thus what can still change there. Never throws: a failure is in the log, and the sweep or the
   * next change of the rules sets them.
   */
  async endFor(userId: string, sandboxId: string, reason: string, actor: string, sides: { agent: SideState; host: SideState }): Promise<number> {
    try {
      return await this.serial(userId, sandboxId, async () => this.endNow(await this.live(userId, sandboxId), reason, actor, sides));
    } catch (error) {
      console.error(`relay grants: the grants of the sandbox ${sandboxId} did not end: ${error instanceof Error ? error.message : error}`);
      return 0;
    }
  }

  /** The hook of the Docker host sweep (DockerHostManager.onHostEnd): the grants of the Docker host `ref` end. */
  async hostEnded(host: { userId: string; sandboxId: string; ref: string; state: SideState }): Promise<void> {
    try {
      await this.serial(host.userId, host.sandboxId, async () => {
        const grants = await this.ofHost(host.userId, host.sandboxId, host.ref);
        const reason = host.state === "gone" ? "docker host removed" : "docker host stopped";
        await this.endNow(grants, reason, "control", { agent: "running", host: host.state });
      });
    } catch (error) {
      console.error(`relay grants: the grants of the Docker host of the sandbox ${host.sandboxId} did not end: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** End the grants that expired (a timer of the writer, with the Docker host sweep). */
  async sweepExpired(): Promise<string[]> {
    const now = this.nowText();
    const expired = (await this.store.openConnectionGrants()).filter((grant) => grant.expiresAt !== null && grant.expiresAt <= now);
    const ended: string[] = [];
    for (const grant of expired) {
      const sandboxId = grant.audience.id;
      try {
        await this.serial(grant.userId, sandboxId, () => this.endNow([grant], "expired", "control", { agent: "running", host: "running" }));
        ended.push(grant.id);
      } catch (error) {
        console.error(`relay grants: the expired grant ${grant.id} did not end: ${error instanceof Error ? error.message : error}`);
      }
    }
    return ended;
  }

  /**
   * End grants (in the serial order of their sandbox): the record and an audit row each; then on a Docker host that
   * runs, the allow file with the grants that still hold, and the listener stops; the relay rules go from each side
   * with no live grant left (not from a side that is gone). `keepRules`: a replacement, the caller sets the rules.
   */
  private async endNow(
    grants: ConnectionGrant[],
    reason: string,
    actor: string,
    sides: { agent: SideState; host: SideState },
    options: { keepRules?: boolean } = {},
  ): Promise<number> {
    const at = this.nowText();
    let ended = 0;
    const hosts = new Map<string, { userId: string; sandboxId: string }>();
    const sandboxes = new Map<string, string>();
    for (const grant of grants) {
      if (!(await this.store.revokeConnectionGrant(grant.id, at, reason))) continue;
      ended += 1;
      await this.audit(actor, "grant.end", { ...grant, revokedAt: at, endReason: reason }, { reason });
      if (grant.source.dockerHost) hosts.set(grant.source.dockerHost, { userId: grant.userId, sandboxId: grant.source.sandboxId });
      sandboxes.set(`${grant.userId}/${grant.audience.id}`, grant.audience.id);
    }
    if (ended === 0) return 0;
    for (const [ref, owner] of hosts) {
      const placement = this.hosts.hostPlacement(ref);
      const remaining = await this.ofHost(owner.userId, owner.sandboxId, ref);
      if (sides.host === "running") {
        const allow = remaining.map((grant) => grant.audienceEndpoint).filter((id): id is string => !!id);
        await this.hosts.relayRevoke(placement, [...new Set(allow)]).catch((error: unknown) =>
          console.error(`relay grants: the allow file of the Docker host ${ref} was not written: ${error instanceof Error ? error.message : error}`),
        );
      }
      if (remaining.length === 0 && sides.host !== "gone" && !options.keepRules) {
        await this.options.setRules(placement, null, owner).then(
          () => this.hostRules.delete(ref),
          (error: unknown) => {
            if (!notRunning(error)) {
              console.error(`relay grants: the relay rules of the Docker host ${ref} were not removed: ${error instanceof Error ? error.message : error}`);
              return;
            }
            // A stopped Docker host: its rules cannot change now. It starts again only through a connect, which sets
            // its rules first (the entry goes, thus the connect sets them); until then it runs nothing.
            this.hostRules.delete(ref);
            console.log(`relay grants: the Docker host ${ref} does not run; the removal of its relay rules is pending (the next connect sets its rules)`);
          },
        );
      }
      if (sides.host === "gone") this.hostRules.delete(ref);
    }
    if (sides.agent !== "gone" && !options.keepRules) {
      for (const [key, sandboxId] of sandboxes) {
        const userId = key.slice(0, key.length - sandboxId.length - 1);
        if (await this.wants(userId, sandboxId)) continue;
        await this.options.refreshRules(userId, sandboxId).catch((error: unknown) => {
          // A stopped sandbox: the record keeps the shape of the old rules, thus its next token request (at its start)
          // sets the rules with no relay rule. Pending, not an error.
          if (notRunning(error)) console.log(`relay grants: the sandbox ${sandboxId} does not run; the removal of its relay rules is pending (its next token request sets its rules)`);
          else console.error(`relay grants: the relay rules of the sandbox ${sandboxId} were not removed: ${error instanceof Error ? error.message : error}`);
        });
      }
    }
    // The last grant of the deployment ended: the relay stops (never during a start; see RelayLife).
    void this.options.relay?.maybeStop();
    return ended;
  }
}
