import { describe, expect, test } from "bun:test";
import { Changes } from "./changes.ts";
import { AciRelayGroup, aciState, RelayLife, RelayUnavailable, type RelayGroup, type RelayGroupState } from "../src/control/relay-life.ts";

// The life cycle of the relay (docs/docker-design.md, "Slice 3 of the relay: built") with a fake container group: the
// group answers like ACI (a start takes a few reads, the address changes at each start), on a fake clock.

const ADDRESSES = ["10.61.1.4", "10.61.1.5", "10.61.1.6"];

class FakeGroup implements RelayGroup {
  state: RelayGroupState["state"] = "stopped";
  ip: string | undefined;
  /** The reads before a start reaches Running (-1: never). */
  startReads = 2;
  private left = 0;
  private next = 0;
  readonly calls: string[] = [];
  /** A stop during a start: the POC wedged the group so. The tests check that it never happens. */
  wedged = false;

  async read(): Promise<RelayGroupState> {
    this.calls.push("read");
    if (this.state === "starting" && this.startReads >= 0) {
      if (this.left <= 0) {
        this.state = "running";
        this.ip = ADDRESSES[this.next++ % ADDRESSES.length];
      } else this.left -= 1;
    }
    return { state: this.state, ...(this.state === "running" ? { ip: this.ip } : {}), detail: this.state };
  }

  async start(): Promise<void> {
    this.calls.push("start");
    if (this.state === "stopped") {
      this.state = "starting";
      this.left = this.startReads;
    }
  }

  async stop(): Promise<void> {
    this.calls.push("stop");
    if (this.state === "starting") this.wedged = true;
    this.state = "stopped";
    this.ip = undefined;
  }

  count(call: string): number {
    return this.calls.filter((item) => item === call).length;
  }
}

function setup(options: { grants?: () => number; active?: () => boolean; startTimeoutMs?: number } = {}) {
  const group = new FakeGroup();
  let clock = 1_000_000;
  let grants = 0;
  const lines: string[] = [];
  /** Each wait of a poll. A test can hold the polls (`holdPolls`) to look at the relay during a start. */
  const changes = new Changes();
  let polls = 0;
  let held: PromiseWithResolvers<void> | null = null;
  const life = new RelayLife({
    group,
    url: "http://10.61.1.4",
    addresses: ADDRESSES,
    liveGrants: async () => options.grants?.() ?? grants,
    ...(options.active ? { active: options.active } : {}),
    startTimeoutMs: options.startTimeoutMs ?? 20_000,
    pollMs: 2000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      polls += 1;
      changes.bump();
      if (held) await held.promise;
    },
    log: (line) => lines.push(line),
  });
  return {
    group,
    life,
    lines,
    setGrants: (value: number) => (grants = value),
    advance: (ms: number) => (clock += ms),
    /** Hold each poll until the function that this gives back is called; `polls()` counts the waits. */
    holdPolls: () => {
      const gate = (held = Promise.withResolvers<void>());
      return () => {
        held = null;
        gate.resolve();
      };
    },
    polls: () => polls,
    changes,
  };
}

describe("the relay life cycle", () => {
  test("a connect starts a stopped relay, polls, and gets the URL with the address of this run", async () => {
    const { group, life } = setup();
    const hold = await life.hold();
    expect(hold.url).toBe("http://10.61.1.4");
    expect(group.count("start")).toBe(1);
    // The first read (stopped), then the polls until Running with an address.
    expect(group.count("read")).toBeGreaterThanOrEqual(3);
    expect(life.phase).toBe("running");
    hold.release();
  });

  test("the URL keeps its scheme, port and path and takes the address of the run", async () => {
    const group = new FakeGroup();
    const life = new RelayLife({ group, url: "http://10.61.1.4:80/", addresses: ADDRESSES, liveGrants: async () => 0, pollMs: 1, sleep: async () => {} });
    group.state = "running";
    group.ip = "10.61.1.6";
    const hold = await life.hold();
    expect(hold.url).toBe("http://10.61.1.6:80/");
    expect(group.count("start")).toBe(0);
    hold.release();
  });

  test("an address outside SAND_DOCKER_RELAY_ADDRESSES is refused (the egress rules do not cover it)", async () => {
    const group = new FakeGroup();
    group.state = "running";
    group.ip = "10.99.0.4";
    const life = new RelayLife({ group, url: "http://10.61.1.4", addresses: ADDRESSES, liveGrants: async () => 0, sleep: async () => {} });
    await expect(life.hold()).rejects.toBeInstanceOf(RelayUnavailable);
  });

  test("the relay stops when the last grant ends, not before", async () => {
    const { group, life, setGrants } = setup();
    const hold = await life.hold();
    setGrants(1);
    hold.release();
    await life.settled();
    expect(group.count("stop")).toBe(0);
    expect(life.phase).toBe("running");
    setGrants(0);
    await life.maybeStop();
    await life.settled();
    expect(group.count("stop")).toBe(1);
    expect(life.phase).toBe("stopped");
  });

  test("a connect that ends with no grant (a failure) lets the relay stop", async () => {
    const { group, life } = setup();
    const hold = await life.hold();
    hold.release();
    await life.settled();
    expect(group.count("stop")).toBe(1);
  });

  test("never a stop while starting: a grant end during the start waits for Running", async () => {
    const { group, life, holdPolls, polls, changes } = setup();
    group.startReads = 3;
    const go = holdPolls();
    const pending = life.hold();
    // The start sent, the first poll waits.
    await changes.when(() => polls() === 1);
    expect(life.phase).toBe("starting");
    await life.maybeStop();
    await life.sweep();
    expect(group.count("stop")).toBe(0);
    go();
    const hold = await pending;
    expect(group.wedged).toBe(false);
    hold.release();
    await life.settled();
    expect(group.count("stop")).toBe(1);
    expect(group.wedged).toBe(false);
  });

  test("the sweep leaves a group that Azure is starting alone", async () => {
    const { group, life } = setup();
    group.state = "starting";
    group.startReads = -1;
    await life.sweep();
    expect(group.count("stop")).toBe(0);
    expect(life.phase).toBe("starting");
  });

  test("a connect during a stop waits for the stop, then starts the relay again (a new address)", async () => {
    const { group, life, changes } = setup();
    const first = await life.hold();
    expect(first.url).toBe("http://10.61.1.4");
    // The stop polls once before Stopped: make the stop slow.
    const stop = group.stop.bind(group);
    let finish: (() => void) | undefined;
    group.stop = () => new Promise<void>((resolve) => {
      finish = () => void stop().then(resolve);
      changes.bump();
    });
    first.release();
    await changes.when(() => finish !== undefined);
    expect(life.phase).toBe("stopping");
    // The connect sees the stop at once and waits for it: no start meanwhile.
    const second = life.hold();
    expect(group.count("start")).toBe(1);
    finish!();
    const hold = await second;
    expect(group.count("start")).toBe(2);
    expect(hold.url).toBe("http://10.61.1.5");
    hold.release();
  });

  test("a start that does not reach Running in time answers exec, sends no stop, and is tried again later", async () => {
    const { group, life, advance } = setup({ startTimeoutMs: 10_000 });
    group.startReads = -1;
    await expect(life.hold()).rejects.toBeInstanceOf(RelayUnavailable);
    expect(life.phase).toBe("failed");
    expect(group.count("stop")).toBe(0);
    // A connect right after: exec at once, no new start and no read.
    const reads = group.count("read");
    await expect(life.hold()).rejects.toThrow("did not finish");
    expect(group.count("read")).toBe(reads);
    // The sweep sees it still starting: no stop.
    await life.sweep();
    expect(group.count("stop")).toBe(0);
    // After 5 minutes a connect reads the state again; the group is Running now.
    advance(300_000);
    group.state = "running";
    group.ip = "10.61.1.5";
    const hold = await life.hold();
    expect(hold.url).toBe("http://10.61.1.5");
    expect(group.count("start")).toBe(1);
    hold.release();
  });

  test("after a restart the state is read from Azure: a running relay with no grant stops, one with a grant stays", async () => {
    const { group, life, setGrants } = setup();
    group.state = "running";
    group.ip = "10.61.1.6";
    setGrants(1);
    await life.sweep();
    expect(life.phase).toBe("running");
    expect(group.count("stop")).toBe(0);
    // A connect now uses the running relay: no start.
    const hold = await life.hold();
    expect(hold.url).toBe("http://10.61.1.6");
    expect(group.count("start")).toBe(0);
    hold.release();
    setGrants(0);
    await life.sweep();
    await life.settled();
    expect(group.count("stop")).toBe(1);
    expect(life.phase).toBe("stopped");
  });

  test("concurrent connects make one start", async () => {
    const { group, life } = setup();
    const holds = await Promise.all([life.hold(), life.hold(), life.hold(), life.hold()]);
    expect(group.count("start")).toBe(1);
    expect(new Set(holds.map((hold) => hold.url)).size).toBe(1);
    // The relay stops only when all are released.
    for (const hold of holds.slice(0, 3)) hold.release();
    await life.settled();
    expect(group.count("stop")).toBe(0);
    holds[3]!.release();
    await life.settled();
    expect(group.count("stop")).toBe(1);
  });

  test("a copy that is not the writer neither starts nor stops", async () => {
    const { group, life } = setup({ active: () => false });
    await expect(life.hold()).rejects.toBeInstanceOf(RelayUnavailable);
    group.state = "running";
    group.ip = "10.61.1.4";
    await life.sweep();
    await life.maybeStop();
    expect(group.calls.filter((call) => call !== "read")).toEqual([]);
  });

  test("a relay that stopped itself (its idle exit) starts again at the next connect", async () => {
    const { group, life, lines, setGrants, advance } = setup();
    setGrants(1);
    const first = await life.hold();
    first.release();
    expect(group.count("start")).toBe(1);
    // The supervisor ended the container: ACI reads Stopped or Succeeded, as after a stop of the control plane.
    group.state = "stopped";
    group.ip = undefined;
    await life.sweep();
    expect(life.phase).toBe("stopped");
    expect(lines.some((line) => line.includes("stopped by itself"))).toBe(true);
    advance(60_000);
    const second = await life.hold();
    expect(group.count("start")).toBe(2);
    expect(second.url).toBe("http://10.61.1.5");
    // The control plane never sent a stop: the relay stopped itself.
    expect(group.count("stop")).toBe(0);
    second.release();
    await life.settled();
  });

  test("forget: after a listener could not reach the relay, the next connect reads the state again", async () => {
    const { group, life, setGrants } = setup();
    setGrants(1);
    (await life.hold()).release();
    // The relay stops itself right after the read: within 30 s a connect uses the state of that read.
    group.state = "stopped";
    group.ip = undefined;
    const stale = await life.hold();
    stale.release();
    expect(group.count("start")).toBe(1);
    // The listener failed (relay-grants.ts): forget, and the next connect starts the relay.
    life.forget();
    const fresh = await life.hold();
    expect(group.count("start")).toBe(2);
    expect(fresh.url).toBe("http://10.61.1.5");
    fresh.release();
    await life.settled();
  });

  test("a missing container group answers exec", async () => {
    const { group, life } = setup();
    group.read = async () => ({ state: "missing", detail: "not found" });
    await expect(life.hold()).rejects.toThrow("does not exist");
  });
});

describe("the ACI state", () => {
  test("the states of a container group", () => {
    const body = (instance: string | undefined, provisioning: string, ip?: string) => ({
      properties: { provisioningState: provisioning, ...(instance ? { instanceView: { state: instance } } : {}), ipAddress: { ip } },
    });
    expect(aciState(body("Running", "Succeeded", "10.61.1.5"))).toMatchObject({ state: "running", ip: "10.61.1.5" });
    expect(aciState(body("Running", "Succeeded", "0.0.0.0")).state).toBe("starting");
    expect(aciState(body("Stopped", "Succeeded")).state).toBe("stopped");
    expect(aciState(body("Stopped", "Pending")).state).toBe("starting");
    expect(aciState(body("Pending", "Pending", "0.0.0.0")).state).toBe("starting");
    expect(aciState(body(undefined, "Creating")).state).toBe("starting");
    expect(aciState(body("Running", "Unhealthy", "10.61.1.5")).state).toBe("starting");
    expect(aciState(body("Failed", "Failed")).state).toBe("stopped");
    expect(aciState(body("Terminated", "Succeeded")).state).toBe("stopped");
    // The supervisor of the relay exited 0 (restart policy OnFailure): the group ends as Succeeded, or Stopped.
    expect(aciState(body("Succeeded", "Succeeded")).state).toBe("stopped");
  });
});

describe("the ARM client of the relay", () => {
  const ID = "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.ContainerInstance/containerGroups/sand-relay";

  test("it refuses an ID that is not a container group", () => {
    expect(() => new AciRelayGroup({ id: "/subscriptions/sub/resourceGroups/rg", token: async () => "t" })).toThrow("SAND_DOCKER_RELAY_ID");
  });

  test("read, start and stop call ARM with the token", async () => {
    const seen: string[] = [];
    let state = "Stopped";
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname.replace(ID, "")} ${url.searchParams.get("api-version")} ${request.headers.get("authorization")}`);
        if (!url.pathname.startsWith(ID)) return new Response("", { status: 404 });
        if (url.pathname.endsWith("/start")) {
          state = "Running";
          return new Response("", { status: 202 });
        }
        if (url.pathname.endsWith("/stop")) {
          state = "Stopped";
          return new Response("", { status: 204 });
        }
        return Response.json({ properties: { provisioningState: "Succeeded", instanceView: { state }, ipAddress: { ip: state === "Running" ? "10.61.1.4" : undefined } } });
      },
    });
    try {
      const group = new AciRelayGroup({ id: ID, token: async () => "arm-token", endpoint: `http://127.0.0.1:${server.port}` });
      expect((await group.read()).state).toBe("stopped");
      await group.start();
      expect(await group.read()).toMatchObject({ state: "running", ip: "10.61.1.4" });
      await group.stop();
      expect((await group.read()).state).toBe("stopped");
      expect(seen).toEqual([
        "GET  2025-09-01 Bearer arm-token",
        "POST /start 2025-09-01 Bearer arm-token",
        "GET  2025-09-01 Bearer arm-token",
        "POST /stop 2025-09-01 Bearer arm-token",
        "GET  2025-09-01 Bearer arm-token",
      ]);
      const missing = new AciRelayGroup({ id: ID.replace("sand-relay", "none"), token: async () => "arm-token", endpoint: `http://127.0.0.1:${server.port}` });
      expect((await missing.read()).state).toBe("missing");
    } finally {
      server.stop(true);
    }
  });
});
