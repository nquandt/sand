import { expect, test } from "bun:test";
import { Handoff, LeaseLost, UnavailableError, type Lock, type Replica } from "@sand/handoff/handoff.ts";
import { Changes, watchCalls } from "./changes.ts";

/**
 * The sequence of the handoff library, with substitutes for the blob lease
 * and for Litestream. The "blob store" is one array of rows that all
 * instances share: a sync copies the local rows to it.
 */

interface Db {
  rows: string[];
  readonly: boolean;
  closed: boolean;
  close(): void;
}

class World {
  holder: string | null = null;
  epoch = 0;
  /** The copy in the blob store. Null: no copy. */
  remote: string[] | null = null;
  events: string[] = [];
  requestCount = 0;
  local = new Map<string, Db>();
  /** The calls of `requests` by each instance: a writer looks for a request at each check. */
  checks = new Map<string, number>();
  /** Each call of the lock and the replica, and each log line of an instance (each change of its role logs). */
  readonly changes = new Changes();

  lock(name: string): Lock {
    const lock: Lock = {
      acquire: async () => {
        if (this.holder && this.holder !== name) return false;
        this.holder = name;
        return true;
      },
      renew: async () => {
        if (this.holder !== name) throw new LeaseLost();
      },
      release: async () => {
        if (this.holder === name) {
          this.holder = null;
          this.events.push(`${name} release`);
        }
      },
      nextEpoch: async () => ++this.epoch,
      request: async () => {
        this.requestCount++;
        this.events.push(`${name} request`);
      },
      requests: async () => {
        this.checks.set(name, (this.checks.get(name) ?? 0) + 1);
        return String(this.requestCount);
      },
    };
    watchCalls(lock, ["acquire", "renew", "release", "nextEpoch", "request", "requests"], this.changes);
    return lock;
  }

  replica(name: string): Replica<Db> {
    const replica: Replica<Db> = {
      exists: async () => this.remote !== null,
      openReader: async () => {
        const world = this;
        const db: Db = {
          get rows() {
            return world.remote ?? [];
          },
          readonly: true,
          closed: false,
          close() {
            db.closed = true;
          },
        };
        return db;
      },
      restore: async () => {
        this.events.push(`${name} restore`);
        this.local.set(name, { rows: [...(this.remote ?? [])], readonly: false, closed: false, close() { this.closed = true; } });
      },
      replicate: () => {
        let done!: () => void;
        const exited = new Promise<void>((resolve) => (done = resolve));
        const replication = {
          exited,
          stop: async () => {
            this.remote = [...this.local.get(name)!.rows];
            this.events.push(`${name} sync`);
            done();
          },
          kill: () => {
            this.events.push(`${name} kill`);
            done();
          },
        };
        watchCalls(replication, ["stop", "kill"], this.changes);
        return replication;
      },
    };
    watchCalls(replica, ["exists", "openReader", "restore", "replicate"], this.changes);
    return replica;
  }

  instance(name: string, options: { mode?: "reader" | "writer"; holdMs?: number; leaseSeconds?: number; checkMs?: number } = {}) {
    return new Handoff<Db>({
      lock: this.lock(name),
      replica: this.replica(name),
      path: name,
      openWriter: () => this.local.get(name)!,
      retryMs: 5,
      renewMs: 10,
      checkMs: options.checkMs ?? 5,
      leaseSeconds: options.leaseSeconds,
      holdMs: options.holdMs ?? 300,
      mode: options.mode,
      log: this.changes.bump,
    });
  }
}

test("the first instance has no copy to read, then it becomes the writer", async () => {
  const world = new World();
  const a = world.instance("a");
  await a.start();
  (await a.write()).rows.push("one");
  expect(a.role).toBe("writer");
  expect(a.epoch).toBe(1);
  expect(a.ready).toBe(true);
  await a.close();
  expect(world.remote).toEqual(["one"]);
  expect(world.events).toEqual(["a restore", "a sync", "a release"]);
});

test("a rollout: the new instance reads at once, holds a write, and gets each write of the old one", async () => {
  const world = new World();
  const a = world.instance("a");
  await a.start();
  (await a.write()).rows.push("one");
  await a.release();
  // Become the writer again, thus there is a copy in the blob store and a writer that holds the lease.
  // This test is for the stop signal, thus the old writer does not look for requests.
  const old = world.instance("old", { checkMs: 1_000_000 });
  await old.start();
  (await old.write()).rows.push("two");

  const next = world.instance("next", { holdMs: 2000 });
  await next.start();
  expect(next.role).toBe("reader");
  expect(next.ready).toBe(true);
  expect(next.read().rows).toEqual(["one"]);
  expect(next.read().readonly).toBe(true);

  const held = next.write();
  // The write waits and asks the writer for the role. The old writer does not look for requests: no change.
  await world.changes.when(() => world.events.includes("next request"));
  expect(next.role).toBe("reader");
  await old.release();
  // The old instance refuses writes after the release, and reads continue.
  await expect(old.write()).rejects.toBeInstanceOf(UnavailableError);
  expect(old.read().rows).toEqual(["one", "two"]);

  (await held).rows.push("three");
  expect(next.role).toBe("writer");
  expect(next.epoch).toBe(world.epoch);
  expect(next.read().rows).toEqual(["one", "two", "three"]);
  // The sync and the release of the old writer come before the restore of the new one.
  const tail = world.events.filter((event) => !event.endsWith("request")).slice(-3);
  expect(tail).toEqual(["old sync", "old release", "next restore"]);
  await old.close();
  await next.close();
});

test("a write that waits too long gets the error for a 503", async () => {
  const world = new World();
  // This writer does not look for requests, as a writer that is too busy.
  const a = world.instance("a", { checkMs: 1_000_000 });
  await a.start();
  await a.write();
  const b = world.instance("b", { holdMs: 40 });
  await b.start();
  const error = await b.write().catch((e) => e);
  expect(error).toBeInstanceOf(UnavailableError);
  expect(error.retryAfterSeconds).toBe(1);
  await b.close();
  await a.close();
});

test("a writer that loses its lease stops immediately, with no sync, and becomes a reader", async () => {
  const world = new World();
  const a = world.instance("a", { holdMs: 40 });
  await a.start();
  (await a.write()).rows.push("one");
  await a.release();
  const b = world.instance("b", { holdMs: 40 });
  await b.start();
  const db = await b.write();
  db.rows.push("not synced");

  // A different process takes the lease, as after a long pause of this one.
  world.holder = "thief";
  await world.changes.when(() => b.role !== "writer");
  expect(world.events).toContain("b kill");
  expect(world.events).not.toContain("b sync");
  expect(db.closed).toBe(true);
  expect(world.remote).toEqual(["one"]);
  await expect(b.write()).rejects.toBeInstanceOf(UnavailableError);
  expect(b.read().rows).toEqual(["one"]);

  // When the lease is free again, the instance restores and writes again.
  world.holder = null;
  await world.changes.when(() => b.role === "writer");
  expect((await b.write()).rows).toEqual(["one"]);
  await b.close();
});

test("a reader instance never takes the lease", async () => {
  const world = new World();
  const reader = world.instance("r", { mode: "reader" });
  await reader.start();
  expect(reader.ready).toBe(false);
  expect(() => reader.read()).toThrow(UnavailableError);

  const a = world.instance("a");
  await a.start();
  (await a.write()).rows.push("one");
  await a.close();

  await world.changes.when(() => reader.ready);
  expect(reader.read().rows).toEqual(["one"]);
  await expect(reader.write()).rejects.toBeInstanceOf(UnavailableError);
  expect(world.holder).toBeNull();
  await reader.close();
});

test("a write on a new instance asks the writer for the role, and the writer gives it one time", async () => {
  const world = new World();
  // The old instance retires for the time of one lease after it gives the role away. On a slow computer the steps
  // below can take more than 200 ms, and then the old instance can ask for the role again. Thus the lease is 1 s.
  const old = world.instance("old", { holdMs: 40, leaseSeconds: 1 });
  await old.start();
  (await old.write()).rows.push("one");
  const next = world.instance("next", { holdMs: 2000 });
  await next.start();
  // With no write on the new instance, the old one keeps the role: two checks of the writer find no request.
  const checked = world.checks.get("old") ?? 0;
  await world.changes.when(() => (world.checks.get("old") ?? 0) >= checked + 2);
  expect(old.role).toBe("writer");
  expect(next.role).not.toBe("writer");

  (await next.write()).rows.push("two");
  expect(next.role).toBe("writer");
  expect(world.events.slice(-4)).toEqual(["next request", "old sync", "old release", "next restore"]);
  expect(old.role).toBe("reader");
  expect(old.read().rows).toEqual(["one"]);
  // The old instance does not ask for the role again, thus the role does not move back.
  await expect(old.write()).rejects.toBeInstanceOf(UnavailableError);
  expect(world.requestCount).toBe(1);
  expect(next.role).toBe("writer");

  // If the new instance stops, the old one becomes the writer again after the time of one lease.
  await next.close();
  await world.changes.when(() => old.role === "writer");
  expect((await old.write()).rows).toEqual(["one", "two"]);
  await old.close();
});
