import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BehindHandover, Handoff, LeaseLost, type Lock, type Replica, sqliteHandoverMark } from "@sand/handoff/handoff.ts";
import { acceptBehind } from "../src/control/serve.ts";

/**
 * The handover record of the handoff library (docs/control-plane.md, "The handover record"), with real SQLite files
 * and substitutes for the blob lease and for Litestream. The "blob store" is a copy of the whole file: a sync
 * serializes the committed state of the local file (as Litestream sends its pages), a restore writes it back. The
 * tests wait for log lines and for the promises of the library, not for time.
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
  epoch = 0;
  /** The handover record next to the lease. Null: none. */
  record: number | null = null;
  /** The file in the blob store. Null: no copy. */
  remote: Uint8Array | null = null;
  /** Set: the restore gives this in place of `remote` (an old or missing copy). */
  stale: { file: Uint8Array | null } | null = null;
  failSync = false;
  readonly logs: string[] = [];
  private readonly waiters: { text: string; count: number; resolve: () => void }[] = [];

  /** Resolves when `count` log lines contain `text` (counted from now on). */
  logged(text: string, count = 1): Promise<void> {
    const wait = deferred();
    this.waiters.push({ text, count, resolve: wait.resolve });
    return wait.promise;
  }

  private log(name: string, message: string): void {
    this.logs.push(`${name}: ${message}`);
    for (const waiter of [...this.waiters]) {
      if (!message.includes(waiter.text) || --waiter.count > 0) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  }

  lock(name: string, options: { record?: boolean } = {}): Lock {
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
        if (this.holder === name) this.holder = null;
      },
      nextEpoch: async () => ++this.epoch,
      request: async () => {},
      requests: async () => "",
    };
    // A lock of an older version has no record.
    if (options.record === false) return lock;
    lock.handover = async () => this.record;
    lock.recordHandover = async (epoch) => {
      if (this.holder !== name) throw new LeaseLost();
      this.record = epoch > 0 ? epoch : null;
    };
    return lock;
  }

  replica(): Replica<Database> {
    return {
      exists: async () => this.remote !== null,
      openReader: async () => new Database(":memory:"),
      restore: async (path) => {
        for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
        const file = this.stale ? this.stale.file : this.remote;
        if (file) writeFileSync(path, file);
      },
      replicate: (path) => {
        const exited = deferred();
        return {
          exited: exited.promise,
          stop: async () => {
            exited.resolve();
            if (this.failSync) throw new Error("the upload failed");
            // The last sync sends what is committed at this time.
            const db = new Database(path, { readonly: true });
            this.remote = db.serialize();
            db.close();
          },
          kill: () => exited.resolve(),
        };
      },
    };
  }

  instance(name: string, options: { acceptBehind?: number; record?: boolean; behindMaxMs?: number } = {}): Handoff<Database> {
    const dir = mkdtempSync(join(tmpdir(), "sand-handoff-record-"));
    dirs.push(dir);
    return new Handoff<Database>({
      lock: this.lock(name, options),
      replica: this.replica(),
      path: join(dir, "db.sqlite"),
      openWriter: (path) => {
        const db = new Database(path);
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
        return db;
      },
      retryMs: 5,
      renewMs: 60_000,
      checkMs: 1_000_000,
      holdMs: 60_000,
      acceptBehind: options.acceptBehind,
      behindMaxMs: options.behindMaxMs,
      log: (message) => this.log(name, message),
    });
  }

  /** A database file of a version before the handover mark: no table `handoff_position`. */
  oldFile(values: string[]): Uint8Array {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (v TEXT)");
    for (const v of values) db.query("INSERT INTO t VALUES (?)").run(v);
    const file = db.serialize();
    db.close();
    return file;
  }
}

const rows = (db: Database) => db.query<{ v: string }, []>("SELECT v FROM t ORDER BY rowid").all().map((row) => row.v);

/** Start an instance, write rows as the writer, and stop it with the last sync. */
async function writeAndStop(world: World, name: string, values: string[]): Promise<void> {
  const instance = world.instance(name);
  await instance.start();
  const db = await instance.write();
  for (const v of values) db.query("INSERT INTO t VALUES (?)").run(v);
  await instance.close();
}

test("a rollout: the old writer records its handover mark after the last sync, and the next writer checks it", async () => {
  const world = new World();
  await writeAndStop(world, "a", ["one"]);
  expect(world.record).toBe(1);
  expect(world.logs).toContain("a: recorded the handover at mark 1");

  const b = world.instance("b");
  await b.start();
  const db = await b.write();
  expect(b.epoch).toBe(2);
  expect(rows(db)).toEqual(["one"]);
  expect(world.logs).toContain("b: the restored copy has handover mark 1, the record is 1");
  db.query("INSERT INTO t VALUES (?)").run("two");
  await b.close();
  expect(world.record).toBe(2);
});

test("a failed last sync records nothing: the record of the handover before stays", async () => {
  const world = new World();
  await writeAndStop(world, "a", ["one"]);
  const b = world.instance("b");
  await b.start();
  (await b.write()).query("INSERT INTO t VALUES (?)").run("not synced");
  world.failSync = true;
  await b.close();
  // No release and no record: the lease ends after its time, as after a crash.
  expect(world.holder).toBe("b");
  expect(world.record).toBe(1);
  expect(world.logs.some((line) => line.startsWith("b: recorded"))).toBe(false);

  // The lease ends. The next writer restores the last good sync: it is not behind the record, thus it starts. The
  // write after that sync is lost, as the documentation says (not detected).
  world.holder = null;
  world.failSync = false;
  const c = world.instance("c");
  await c.start();
  expect(rows(await c.write())).toEqual(["one"]);
  await c.close();
});

test("a restore behind the record: no writer, the lease goes back, the restore is tried again", async () => {
  const world = new World();
  const old = world.oldFile(["one"]);
  await writeAndStop(world, "a", ["one", "two"]);
  expect(world.record).toBe(1);
  // The blob store gives an older copy (a copy with no handover mark).
  world.stale = { file: old };

  const refused = world.logged("BehindHandover", 2);
  const b = world.instance("b");
  await b.start();
  await refused;
  expect(b.role).not.toBe("writer");
  expect(world.holder).toBe(null);
  expect(world.record).toBe(1);
  const line = world.logs.find((entry) => entry.includes("BehindHandover"))!;
  expect(line).toContain("its handover mark is 0, the record is 1");
  expect(line).toContain("SAND_DB_ACCEPT_BEHIND=1");

  // The blob store has the full copy again: the next try restores it and becomes the writer.
  const writer = world.logged("this instance is the writer");
  world.stale = null;
  await writer;
  expect(rows(await b.write())).toEqual(["one", "two"]);
  await b.close();
});

test("a refused restore waits longer each time (up to behindMaxMs)", async () => {
  const world = new World();
  await writeAndStop(world, "a", ["one"]);
  world.stale = { file: world.oldFile([]) };
  const waits = () =>
    world.logs.filter((line) => line.startsWith("b: the next restore after a refusal is in")).map((line) => Number(/in (\d+) ms/.exec(line)![1]));

  const four = world.logged("the next restore after a refusal is in", 4);
  const b = world.instance("b", { behindMaxMs: 40 });
  await b.start();
  await four;
  // retryMs is 5: 10, 20, 40, then the maximum.
  expect(waits().slice(0, 4)).toEqual([10, 20, 40, 40]);

  const writer = world.logged("this instance is the writer");
  world.stale = null;
  await writer;
  expect(rows(await b.write())).toEqual(["one"]);
  await b.close();
});

test("a record and an empty blob store: no writer, it does not start empty", async () => {
  const world = new World();
  await writeAndStop(world, "a", ["one"]);
  world.stale = { file: null };

  const refused = world.logged("the blob store has no copy");
  const b = world.instance("b");
  await b.start();
  await refused;
  expect(b.role).not.toBe("writer");
  await b.close();
});

test("the escape accepts the older copy for the record that it names, and removes the record", async () => {
  const world = new World();
  const old = world.oldFile(["one"]);
  await writeAndStop(world, "a", ["one", "two"]);
  world.stale = { file: old };

  // A different number does not accept.
  const refused = world.logged("BehindHandover");
  const wrong = world.instance("wrong", { acceptBehind: 7 });
  await wrong.start();
  await refused;
  await wrong.close();

  const b = world.instance("b", { acceptBehind: 1 });
  await b.start();
  const db = await b.write();
  expect(rows(db)).toEqual(["one"]);
  expect(world.record).toBe(null);
  expect(world.logs.some((line) => line.startsWith("b: ") && line.includes("The operator accepts the older copy"))).toBe(true);
  await b.close();
  // Its own good handover records again.
  expect(world.record).toBe(world.epoch);
});

test("no record (a first start): the writer starts with no check", async () => {
  const world = new World();
  const a = world.instance("a");
  await a.start();
  const db = await a.write();
  expect(rows(db)).toEqual([]);
  expect(world.logs.some((line) => line.includes("handover mark"))).toBe(false);
  await a.close();
  expect(world.record).toBe(1);
});

test("an existing deployment (a database with no mark, no record) starts unchanged, and its first handover adds the mark", async () => {
  const world = new World();
  world.remote = world.oldFile(["old"]);
  world.epoch = 41;

  const b = world.instance("b");
  await b.start();
  const db = await b.write();
  expect(rows(db)).toEqual(["old"]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'handoff_position'").get()).toBe(null);
  await b.close();
  expect(world.record).toBe(42);

  // The file in the blob store has the mark: additive, one table with one row.
  const path = join(dirs[0]!, "copy.sqlite");
  writeFileSync(path, world.remote!);
  expect(sqliteHandoverMark.read(path)).toBe(42);
  const copy = new Database(path, { readonly: true });
  expect(rows(copy)).toEqual(["old"]);
  copy.close();
});

test("a lock of an older version (no record methods): the gate writes the mark, nothing is recorded, nothing is checked", async () => {
  const world = new World();
  const a = world.instance("a", { record: false });
  await a.start();
  (await a.write()).query("INSERT INTO t VALUES (?)").run("one");
  await a.close();
  expect(world.record).toBe(null);
  const b = world.instance("b", { record: false });
  await b.start();
  expect(rows(await b.write())).toEqual(["one"]);
  await b.close();
});

test("SAND_DB_ACCEPT_BEHIND takes the number of the record only", () => {
  expect(acceptBehind(undefined)).toBe(undefined);
  expect(acceptBehind("")).toBe(undefined);
  expect(acceptBehind("12")).toBe(12);
  expect(() => acceptBehind("yes")).toThrow("SAND_DB_ACCEPT_BEHIND");
  expect(() => acceptBehind("0")).toThrow("SAND_DB_ACCEPT_BEHIND");
  expect(new BehindHandover(null, 3).message).toContain("the blob store has no copy");
});
