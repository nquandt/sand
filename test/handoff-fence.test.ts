import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Handoff, LeaseLost, UnavailableError, type Lock, type Replica } from "@sand/handoff/handoff.ts";

/**
 * The write gate and the last sync of the handoff library, with a real SQLite file and substitutes for the blob lease
 * and for Litestream. A sync copies the committed rows of the local file (read on a second connection, as Litestream
 * does) to the "blob store". The tests wait for events of the substitutes and for log lines, not for time.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the folder of a database that a failed test did not close stays. The failure is in the test.
    }
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

class World {
  holder: string | null = null;
  /** The committed rows in the blob store. */
  remote: string[] = [];
  requestCount = 0;
  failSync = false;
  events: string[] = [];
  /** Resolves when the replication of the writer gets the stop (the last sync starts). */
  readonly stopped = deferred();
  /** Resolves when the writer releases the lease. */
  readonly released = deferred();
  private readonly waiters: { text: string; resolve: () => void }[] = [];
  readonly logs: string[] = [];

  /** Resolves on the next log line that contains `text`. */
  logged(text: string): Promise<void> {
    const wait = deferred();
    this.waiters.push({ text, resolve: wait.resolve });
    return wait.promise;
  }

  private log(message: string): void {
    this.logs.push(message);
    for (const waiter of [...this.waiters]) {
      if (!message.includes(waiter.text)) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  }

  private lock(name: string): Lock {
    return {
      acquire: async () => {
        if (this.holder && this.holder !== name) return false;
        this.holder = name;
        return true;
      },
      renew: async () => {
        if (this.holder !== name) throw new LeaseLost();
      },
      release: async () => {
        if (this.holder !== name) return;
        this.holder = null;
        this.events.push(`${name} release`);
        this.released.resolve();
      },
      nextEpoch: async () => 1,
      request: async () => {
        this.requestCount++;
      },
      requests: async () => String(this.requestCount),
    };
  }

  private replica(name: string): Replica<Database> {
    return {
      exists: async () => true,
      openReader: async () => new Database(":memory:"),
      restore: async (path) => {
        const db = new Database(path);
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("CREATE TABLE t (v TEXT)");
        for (const v of this.remote) db.query("INSERT INTO t VALUES (?)").run(v);
        db.close();
      },
      replicate: (path) => {
        const exited = deferred();
        return {
          exited: exited.promise,
          stop: async () => {
            // The last sync reads what is committed at this time.
            const db = new Database(path, { readonly: true });
            const rows = db.query<{ v: string }, []>("SELECT v FROM t ORDER BY rowid").all().map((row) => row.v);
            db.close();
            this.events.push(`${name} sync`);
            this.stopped.resolve();
            exited.resolve();
            if (this.failSync) throw new Error("the upload failed");
            this.remote = rows;
          },
          kill: () => exited.resolve(),
        };
      },
    };
  }

  instance(name: string, checkMs: number): Handoff<Database> {
    const dir = mkdtempSync(join(tmpdir(), "sand-handoff-"));
    dirs.push(dir);
    return new Handoff<Database>({
      lock: this.lock(name),
      replica: this.replica(name),
      path: join(dir, "db.sqlite"),
      openWriter: (path) => {
        const db = new Database(path);
        db.exec("PRAGMA journal_mode = WAL");
        return db;
      },
      checkMs,
      holdMs: 60_000,
      log: (message) => this.log(message),
    });
  }
}

const NEVER = 1_000_000;
const rows = (db: Database) => db.query<{ v: string }, []>("SELECT v FROM t ORDER BY rowid").all().map((row) => row.v);

test("a stop: the write gate waits for the write transaction that runs, thus its commit is in the last sync", async () => {
  const world = new World();
  const a = world.instance("a", NEVER);
  await a.start();
  const db = await a.write();
  db.run("INSERT INTO t VALUES ('before')");
  db.exec("BEGIN IMMEDIATE");
  db.run("INSERT INTO t VALUES ('in flight')");

  const waits = world.logged("the write gate waits");
  const released = a.release();
  // Without a gate the last sync starts now, before the commit.
  await Promise.race([world.stopped.promise, waits]);
  // The commit succeeds, thus the caller tells its client that the write is done.
  db.exec("COMMIT");
  await released;

  expect(world.remote).toEqual(["before", "in flight"]);
  expect(world.events).toEqual(["a sync", "a release"]);
  // After the gate, the writer refuses each write, and reads continue.
  expect(() => db.run("INSERT INTO t VALUES ('late')")).toThrow();
  expect(() => db.exec("BEGIN IMMEDIATE")).toThrow();
  expect(rows(a.read())).toEqual(["before", "in flight"]);
  await expect(a.write()).rejects.toBeInstanceOf(UnavailableError);
  await a.close();
});

test("a request for the role: the write gate waits for the write transaction that runs, thus its commit is in the last sync", async () => {
  const world = new World();
  const a = world.instance("a", 5);
  await a.start();
  const db = await a.write();
  db.exec("BEGIN IMMEDIATE");
  db.run("INSERT INTO t VALUES ('in flight')");

  const waits = world.logged("the write gate waits");
  // A different instance asks for the role.
  world.requestCount++;
  await Promise.race([world.stopped.promise, waits]);
  db.exec("COMMIT");
  await world.released.promise;

  expect(world.remote).toEqual(["in flight"]);
  expect(world.events).toEqual(["a sync", "a release"]);
  await a.close();
});

test("a stop with a last sync that fails does not release the lease", async () => {
  const world = new World();
  const a = world.instance("a", NEVER);
  await a.start();
  (await a.write()).run("INSERT INTO t VALUES ('not synced')");
  world.failSync = true;

  await a.release();

  expect(world.holder).toBe("a");
  expect(world.events).toEqual(["a sync"]);
  expect(world.remote).toEqual([]);
  expect(world.logs.some((line) => line.includes("the last sync failed") && line.includes("does not release the lease"))).toBe(true);
  await expect(a.write()).rejects.toBeInstanceOf(UnavailableError);
  await a.close();
  expect(world.holder).toBe("a");
});

test("a request for the role with a last sync that fails does not release the lease", async () => {
  const world = new World();
  const a = world.instance("a", 5);
  await a.start();
  (await a.write()).run("INSERT INTO t VALUES ('not synced')");
  world.failSync = true;

  const reads = world.logged("reads use the copy in the blob store");
  world.requestCount++;
  await reads;

  expect(a.role).toBe("reader");
  expect(world.holder).toBe("a");
  expect(world.events).toEqual(["a sync"]);
  expect(world.logs.some((line) => line.includes("does not release the lease"))).toBe(true);
  await a.close();
  expect(world.holder).toBe("a");
});
