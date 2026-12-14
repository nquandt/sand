import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobLock, LitestreamReplica, type AzureReplicaOptions } from "@sand/handoff/azure.ts";
import { Handoff } from "@sand/handoff/handoff.ts";

/**
 * The handover record with the real pieces (docs/control-plane.md, "The handover record"): `BlobLock`,
 * `LitestreamReplica` and Litestream 0.5.18 against Azurite. It needs SAND_TEST_LITESTREAM=1, SAND_TEST_AZURITE (the
 * blob address of Azurite, with the account), LITESTREAM_AZURE_ACCOUNT_KEY (the public key of Azurite) and the
 * `litestream` program of the control image. `bun run scripts/handoff-litestream.ts` makes all that in local Docker
 * containers and runs this file.
 *
 * The blob traffic of the in-process instances goes through a TCP forwarder of this test, thus a test can make the
 * blob store unreachable. The tests wait for log lines and for the promises of the library, not for time.
 */

const UPSTREAM = process.env.SAND_TEST_AZURITE ?? "";
const enabled = process.env.SAND_TEST_LITESTREAM === "1" && UPSTREAM !== "" && process.platform !== "win32";

/** A TCP forwarder to Azurite. `down()` closes each connection and refuses new ones (the blob store is unreachable). */
class Forwarder {
  private up = true;
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;

  async start(): Promise<string> {
    const target = new URL(UPSTREAM);
    this.server = createServer((client) => {
      if (!this.up) return client.destroy();
      const peer = connect(Number(target.port), target.hostname);
      for (const socket of [client, peer]) {
        this.sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => {
          this.sockets.delete(socket);
          client.destroy();
          peer.destroy();
        });
      }
      client.pipe(peer);
      peer.pipe(client);
    });
    const server = this.server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}${target.pathname}`;
  }

  down(): void {
    this.up = false;
    for (const socket of [...this.sockets]) socket.destroy();
  }

  restore(): void {
    this.up = true;
  }

  stop(): void {
    this.down();
    this.server?.close();
  }
}

const forwarder = new Forwarder();
let endpoint = "";
const logs: string[] = [];
const waiters: { text: string; resolve: () => void }[] = [];

function log(name: string, message: string): void {
  const line = `${name}: ${message}`;
  logs.push(line);
  console.log(line);
  for (const waiter of [...waiters]) {
    if (!line.includes(waiter.text)) continue;
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.resolve();
  }
}

/** Resolves on the next log line (from now on) that contains `text`. */
function logged(text: string): Promise<void> {
  return new Promise((resolve) => waiters.push({ text, resolve }));
}

let folder = 0;
/** A new blob folder: each test has its own lease, record and copy. */
const newPath = (name: string) => `handoff-${name}-${process.pid}-${++folder}`;

function options(path: string, via = endpoint): AzureReplicaOptions {
  return { account: "devstoreaccount1", container: "sqlite", path, endpoint: via, syncInterval: "1s" };
}

function instance(name: string, path: string, extra: { acceptBehind?: number; checkMs?: number } = {}): Handoff<Database> {
  const dir = mkdtempSync(join(tmpdir(), `handoff-ls-${name}-`));
  return new Handoff<Database>({
    lock: new BlobLock(options(path)),
    replica: new LitestreamReplica(options(path)),
    path: join(dir, "db.sqlite"),
    openWriter: (at) => {
      const db = new Database(at);
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
      return db;
    },
    leaseSeconds: 15,
    renewMs: 5_000,
    retryMs: 200,
    holdMs: 600_000,
    checkMs: extra.checkMs ?? 1_000_000,
    acceptBehind: extra.acceptBehind,
    log: (message) => log(name, message),
  });
}

const rows = (db: Database) => db.query<{ v: string }, []>("SELECT v FROM t ORDER BY rowid").all().map((row) => row.v);
const mark = (db: Database) =>
  db.query<{ epoch: number }, []>("SELECT epoch FROM handoff_position WHERE id = 1").get()?.epoch ?? 0;
const refusals = () => logs.filter((line) => line.includes("BehindHandover")).length;

/** Write `values` as the writer: the last one in a transaction committed immediately before the stop. Returns ms of the stop. */
async function writeAndStop(handoff: Handoff<Database>, values: string[]): Promise<number> {
  const db = await handoff.write();
  for (const v of values.slice(0, -1)) db.query("INSERT INTO t VALUES (?)").run(v);
  db.exec("BEGIN IMMEDIATE");
  db.query("INSERT INTO t VALUES (?)").run(values.at(-1)!);
  db.exec("COMMIT");
  const start = performance.now();
  await handoff.close();
  return performance.now() - start;
}

/** Become the writer, and check the rows and the mark of the restore. */
async function takeOver(handoff: Handoff<Database>, expected: string[], expectedMark: number): Promise<Database> {
  await handoff.start();
  const db = await handoff.write();
  expect(rows(db)).toEqual(expected);
  expect(mark(db)).toBe(expectedMark);
  return db;
}

describe.skipIf(!enabled)("the handover record with Litestream 0.5.18 and Azurite", () => {
  beforeAll(async () => {
    endpoint = await forwarder.start();
  });
  afterAll(() => {
    forwarder.stop();
    const stops = logs.filter((line) => line.includes("stop took")).map((line) => Number(/stop took (\d+)/.exec(line)![1]));
    console.log(`summary: ${stops.length} stops with a last sync; ms min ${Math.min(...stops)}, max ${Math.max(...stops)}; ${refusals()} refusals in all`);
  });

  test("20 rollouts and back: each writer records, each next writer passes the check and has every row", async () => {
    const path = newPath("loop");
    const expected: string[] = [];
    let handovers = 0;
    let previous = instance("a0", path);
    await previous.start();
    for (let round = 0; round < 40; round++) {
      const values = [`r${round}-1`, `r${round}-2`, `r${round}-tx`];
      expected.push(...values);
      const epoch = previous.epoch || (await previous.write(), previous.epoch);
      const ms = await writeAndStop(previous, values);
      log("loop", `stop took ${Math.round(ms)} ms, epoch ${epoch}`);
      expect(await new BlobLock(options(path)).handover()).toBe(epoch);
      const next = instance(round % 2 === 0 ? `b${round}` : `a${round}`, path);
      await takeOver(next, expected, epoch);
      expect(next.epoch).toBe(epoch + 1);
      handovers++;
      previous = next;
    }
    await previous.close();
    log("loop", `${handovers} handovers, ${refusals()} refusals`);
    expect(refusals()).toBe(0);
  });

  test("the role request (check): the writer gives the role away with mark, sync and record", async () => {
    const path = newPath("request");
    const a = instance("ra", path, { checkMs: 200 });
    await a.start();
    const db = await a.write();
    db.query("INSERT INTO t VALUES ('one')").run();
    db.exec("BEGIN IMMEDIATE");
    db.query("INSERT INTO t VALUES ('two')").run();
    db.exec("COMMIT");
    const epoch = a.epoch;

    const b = instance("rb", path);
    await b.start();
    // The first write of b finds the lease taken, asks for the role, and waits for it.
    const bdb = await b.write();
    expect(rows(bdb)).toEqual(["one", "two"]);
    expect(mark(bdb)).toBe(epoch);
    expect(a.role).not.toBe("writer");
    expect(await new BlobLock(options(path)).handover()).toBe(epoch);
    await b.close();
    await a.close();
    expect(refusals()).toBe(0);
  });

  test("scale to zero: the last writer stops, a new process starts later from an empty disk", async () => {
    const path = newPath("zero");
    const first = instance("z1", path);
    await first.start();
    // The first start has no record: no check.
    await writeAndStop(first, ["one", "tx"]);
    const second = instance("z2", path);
    const db = await takeOver(second, ["one", "tx"], first.epoch);
    db.query("INSERT INTO t VALUES ('three')").run();
    await second.close();
    const third = instance("z3", path);
    await takeOver(third, ["one", "tx", "three"], second.epoch);
    await third.close();
    expect(refusals()).toBe(0);
  });

  test("kill -9 of the writer: no record change, the next writer starts after the lease ends", async () => {
    const path = newPath("kill");
    const a = instance("ka", path);
    await a.start();
    await writeAndStop(a, ["clean-1", "clean-tx"]);
    const recorded = a.epoch;

    const dir = mkdtempSync(join(tmpdir(), "handoff-ls-child-"));
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "fixtures", "handoff-litestream-writer.ts"), endpoint, path, join(dir, "db.sqlite"), "crash-1", "crash-2"],
      { detached: true, stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("written") && resolve());
      child.on("exit", (code) => reject(new Error(`the writer process ended with ${code}`)));
    });
    // The process group: Bun and its Litestream child, as a crash of the container.
    process.kill(-child.pid!, "SIGKILL");
    expect(await new BlobLock(options(path)).handover()).toBe(recorded);

    const b = instance("kb", path);
    const writer = logged("kb: this instance is the writer");
    await b.start();
    await writer;
    const db = await b.write();
    // The rows of the crashed writer that Litestream sent before the kill are there; the check passes on the older mark.
    expect(rows(db).slice(0, 2)).toEqual(["clean-1", "clean-tx"]);
    expect(mark(db)).toBe(recorded);
    log("kill", `after the crash the next writer has ${rows(db).length - 2} of 2 crash rows`);
    await b.close();
    expect(refusals()).toBe(0);
  });

  /**
   * The stop of a writer process at SIGTERM (as src/control/serve.ts). `to: "process"`: the signal goes to the Bun
   * process only, as `docker stop` does to PID 1. `to: "group"`: the signal goes to each process, Bun and its Litestream
   * child, as Azure Container Apps does (Litestream logs "signal received" before the service starts its stop). The
   * fixture writes a row after the signal and waits for the test before its stop: for "group", the test waits until
   * Litestream has shut down, thus the stop always finds Litestream ended. The signal goes only when Litestream runs.
   */
  async function stopAtSigterm(name: string, to: "process" | "group") {
    const path = newPath(name);
    const dir = mkdtempSync(join(tmpdir(), "handoff-ls-term-"));
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "fixtures", "handoff-litestream-writer.ts"), endpoint, path, join(dir, "db.sqlite"), "before-1", "before-2"],
      { detached: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HANDOFF_STOP_ON_SIGTERM: "1" } },
    );
    let output = "";
    const waits: { text: string; resolve: () => void }[] = [];
    const seen = (text: string) => new Promise<void>((resolve) => (output.includes(text) ? resolve() : waits.push({ text, resolve })));
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.on("data", (chunk: Buffer) => {
        process.stdout.write(`${name}| ${chunk}`);
        output += chunk.toString();
        for (const wait of [...waits]) if (output.includes(wait.text)) waits.splice(waits.indexOf(wait), 1), wait.resolve();
      });
    }
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await Promise.race([seen("written"), exited.then((code) => Promise.reject(new Error(`the writer process ended with ${code}`)))]);
    const epoch = Number(/written (\d+)/.exec(output)![1]);
    // Litestream runs (its signal handler is set before this line), as at a stop in production.
    await seen("control socket listening");
    process.kill(to === "group" ? -child.pid! : child.pid!, "SIGTERM");
    await seen("signalled");
    if (to === "group") await seen("litestream shut down");
    child.stdin!.write("go\n");
    expect(await exited).toBe(0);
    return { path, epoch, output };
  }

  test("SIGTERM to the Bun process only (docker stop): mark, last sync, record, release", async () => {
    const { path, epoch, output } = await stopAtSigterm("term-pid", "process");
    expect(output).toContain("child: the last sync is complete");
    expect(output).toContain("child: released the lease");
    expect(await new BlobLock(options(path)).handover()).toBe(epoch);
    const next = instance("tp", path);
    await takeOver(next, ["before-1", "before-2", "after-signal"], epoch);
    await next.close();
  });

  test("SIGTERM to each process (Azure Container Apps): Litestream starts again, and the stop is complete", async () => {
    const { path, epoch, output } = await stopAtSigterm("term-group", "group");
    // The rows (also the row after the signal, when Litestream had ended already) are in the copy of the next writer.
    const next = instance("tg", path);
    await takeOver(next, ["before-1", "before-2", "after-signal"], epoch);
    await next.close();
    expect(output).toContain("it starts again for the last sync");
    expect(output).not.toContain("the replication stopped");
    expect(output).not.toContain("the last sync failed");
    expect(output).toContain("child: the last sync is complete");
    expect(output).toContain("child: released the lease");
  });

  test("a record ahead of the copy is refused, and the escape accepts it", async () => {
    const path = newPath("escape");
    const a = instance("ea", path);
    await a.start();
    await writeAndStop(a, ["one", "tx"]);
    // An operator-made record ahead of the copy: the lease holder writes it, as the library does.
    const lock = new BlobLock(options(path));
    expect(await lock.acquire(15)).toBe(true);
    await lock.recordHandover(99);
    await lock.release();
    expect(await new BlobLock(options(path)).handover()).toBe(99);

    const before = refusals();
    const refused = logged("eb: BehindHandover");
    const b = instance("eb", path);
    await b.start();
    await refused;
    expect(b.role).not.toBe("writer");
    await b.close();
    expect(refusals()).toBeGreaterThan(before);

    const c = instance("ec", path, { acceptBehind: 99 });
    await takeOver(c, ["one", "tx"], a.epoch);
    expect(await new BlobLock(options(path)).handover()).toBe(null);
    await c.close();
    expect(await new BlobLock(options(path)).handover()).toBe(c.epoch);
  });

  test("a record and no copy in the blob store is refused", async () => {
    const path = newPath("empty");
    const lock = new BlobLock(options(path));
    expect(await lock.acquire(15)).toBe(true);
    await lock.recordHandover(5);
    await lock.release();
    const refused = logged("e2: BehindHandover");
    const b = instance("e2", path);
    await b.start();
    await refused;
    expect(logs.some((line) => line.startsWith("e2:") && line.includes("the blob store has no copy"))).toBe(true);
    await b.close();
  });

  test("the blob store is unreachable at the stop: what Litestream and the library do", async () => {
    const path = newPath("down");
    const a = instance("da", path);
    await a.start();
    const db = await a.write();
    db.query("INSERT INTO t VALUES ('synced')").run();
    const lock = new BlobLock(options(path));
    expect(await lock.handover()).toBe(null);
    db.query("INSERT INTO t VALUES ('not synced')").run();
    forwarder.down();
    const start = performance.now();
    const stopped = logged("da: the last sync");
    await a.close();
    await stopped;
    const line = logs.filter((entry) => entry.startsWith("da: the last sync")).at(-1)!;
    log("down", `stop took ${Math.round(performance.now() - start)} ms with the blob store unreachable: ${line}`);
    forwarder.restore();
    // Whatever Litestream says, no record may claim the copy is complete.
    expect(await lock.handover()).toBe(null);
  });
});

test.skipIf(enabled)("the Litestream handoff test needs SAND_TEST_LITESTREAM=1 (bun run scripts/handoff-litestream.ts)", () => {
  expect(existsSync(join(import.meta.dir, "..", "scripts", "handoff-litestream.ts"))).toBe(true);
});
