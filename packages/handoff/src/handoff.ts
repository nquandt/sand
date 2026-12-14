/**
 * The handoff library: one writer and many readers for one SQLite database
 * that Litestream keeps in a blob store.
 *
 * Each instance starts as a reader. It becomes the writer only after it holds
 * the lease and has restored the latest data. The writer before it closes its
 * write gate (it waits for a write transaction that runs, then refuses each
 * write), syncs, and only then releases the lease, thus the restore gets each
 * committed write. If the last sync fails, it does not release the lease.
 *
 * A platform can move the traffic to a new instance a long time before it
 * stops the old one. Thus an instance that gets a write and is not the writer
 * asks the writer for the role. The writer syncs, releases the lease, and
 * stays a reader. Run only one instance that can write for each revision:
 * two such instances that get writes would move the role all the time.
 *
 * The handover record (as `lease.handoff.json` of sqliteless): at the gate, the writer writes its epoch number into
 * the database as its last write (`handoff_position`). After a good last sync, it records the same number next to the
 * lease. The next writer restores, and becomes the writer only if the restored file has that number or a higher one.
 * Thus a restore that is behind the last good handover never serves as the writer. A crash and a failed last sync
 * record nothing: then the check is against the record of the handover before (the "last second" of a crash can go).
 *
 * This file has the sequence only. It does not know Azure or Litestream: the
 * `Lock` and the `Replica` do that work (see `azure.ts`). Thus a test can run
 * the sequence with substitutes, and a different service can use it.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

/** A request cannot get a database now. The caller must try again. HTTP: 503 with `Retry-After`. */
/**
 * The time in ms for the lease, renewal and retire durations. It is monotonic: a step of the wall clock (an NTP
 * correction) does not make a lease look safe when it is not, and does not end a retire window early.
 */
const monotonicNow = () => performance.now();

export class UnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 1,
  ) {
    super(message);
    this.name = "UnavailableError";
  }
}

/** A different process has the lease now. The instance must stop its writes immediately. */
export class LeaseLost extends Error {
  constructor(message = "a different process has the lease") {
    super(message);
    this.name = "LeaseLost";
  }
}

/** The write lock. The instance that holds the lease is the writer. */
export interface Lock {
  /**
   * The handover record: the epoch of the last writer that synced all its writes before it released the lease. Null:
   * no record. Optional: a lock without it has no record, and the next writer does no check.
   */
  handover?(): Promise<number | null>;
  /** Write the handover record. Only the holder can do this. 0 removes the record. */
  recordHandover?(epoch: number): Promise<void>;
  /** Try to get the lease. False: a different process holds it. */
  acquire(seconds: number): Promise<boolean>;
  /** Extend the lease. Throw `LeaseLost` if it is gone; a different error means "not known". */
  renew(): Promise<void>;
  /** Give the lease back immediately. */
  release(): Promise<void>;
  /** Increase the epoch number in the lock, and return the new number. Only the holder can do this. */
  nextEpoch(): Promise<number>;
  /** Ask the holder to give the lease to a different instance. */
  request(): Promise<void>;
  /** A mark that changes with each `request`. */
  requests(): Promise<string>;
}

/** A replication that runs. */
export interface Replication {
  /** Do a last sync, then stop. */
  stop(): Promise<void>;
  /** Stop immediately, with no sync. For a writer that lost its lease. */
  kill(): void;
  /** Resolves when the replication stops, for any cause. */
  readonly exited: Promise<unknown>;
}

/** The copy of the database in the blob store. */
export interface Replica<D> {
  /** True if the blob store has a copy. */
  exists(): Promise<boolean>;
  /** Open the copy directly from the blob store, read-only. */
  openReader(): Promise<D>;
  /** Replace the local file with the latest copy. If there is no copy, remove the local file only. */
  restore(path: string): Promise<void>;
  /** Start to send the changes of the local file to the blob store. */
  replicate(path: string): Replication;
}

export type Role = "starting" | "reader" | "writer" | "stopped";

export interface HandoffOptions<D> {
  lock: Lock;
  replica: Replica<D>;
  /** The path of the local database file. Use a disk that only this instance has. */
  path: string;
  /** Open the local file to write. Set the pragmas and run the schema migrations here: only the writer runs it. */
  openWriter(path: string): D;
  /** "reader": this instance never tries to get the lease. Default "writer". */
  mode?: "writer" | "reader";
  /** The length of the lease. Default 30. */
  leaseSeconds?: number;
  /** The time between two renewals. Default 10 000. */
  renewMs?: number;
  /** The time between two tries to get the lease, or to find the first copy. Default 1 000. */
  retryMs?: number;
  /** The longest time that a write waits for the writer role. Default 5 000. */
  holdMs?: number;
  /** The time between two checks of the writer for a request to give the role away. Default 1 000. */
  checkMs?: number;
  /**
   * Close the write gate of the writer database before the last sync. Return false while a write transaction runs:
   * the library tries again after a short time. Return true when the gate is closed: from then on the database must
   * refuse each write, and reads must continue. Default: `closeSqliteGate`.
   */
  closeGate?: (db: D) => boolean;
  /**
   * The handover mark in the database: its last write before the gate, and the check after the restore. Default:
   * `sqliteHandoverMark`. Null: no mark, no record and no check.
   */
  handoverMark?: HandoverMark<D> | null;
  /**
   * The operator escape: accept a restored copy that is behind the handover record of this epoch, for one start. The
   * writer then removes the record. A different record is not accepted. Sand: the variable SAND_DB_ACCEPT_BEHIND.
   */
  acceptBehind?: number;
  /** The longest wait before the next restore after a refusal (`BehindHandover`); it doubles from `retryMs`. Default 60 000. */
  behindMaxMs?: number;
  log?: (message: string) => void;
}

/** The handover mark: the epoch of the writer, written in the database as its last write. */
export interface HandoverMark<D> {
  /**
   * Write `epoch` as the last write of the writer, immediately before the gate closes (in the same turn of the event
   * loop). "busy": a write transaction runs, try again. "skipped": this database has no mark (do not record).
   */
  write(db: D, epoch: number): "written" | "busy" | "skipped";
  /** The mark in the restored file at `path`. Null: there is no file. 0: a file with no mark. */
  read(path: string): number | null;
}

/** The restored copy is behind the handover record. The instance does not become the writer. */
export class BehindHandover extends Error {
  constructor(
    readonly restored: number | null,
    readonly recorded: number,
  ) {
    super(
      `the restored copy is behind the handover record: ${restored === null ? "the blob store has no copy" : `its handover mark is ${restored}`}, ` +
        `the record is ${recorded}. This instance does not become the writer, and tries the restore again. ` +
        `To accept the older copy for one start, set acceptBehind to ${recorded} (Sand: SAND_DB_ACCEPT_BEHIND=${recorded})`,
    );
    this.name = "BehindHandover";
  }
}

/** The part of a bun:sqlite `Database` that the default write gate uses. */
interface SqliteLike {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
}

/**
 * The default write gate, for a bun:sqlite database (one connection). It waits until no transaction is open, then sets
 * `PRAGMA query_only`: each later write and each `BEGIN IMMEDIATE` on the connection fails at once, and reads continue.
 * A lock on a second connection cannot do this in one process: a write would wait for `busy_timeout` and stop the
 * event loop, thus the transaction that the gate waits for could not end. A database that is not SQLite has no gate.
 */
export function closeSqliteGate(db: unknown): boolean {
  const sqlite = db as Partial<SqliteLike>;
  if (typeof sqlite.exec !== "function" || typeof sqlite.inTransaction !== "boolean") return true;
  if (sqlite.inTransaction) return false;
  sqlite.exec("PRAGMA query_only = ON");
  return true;
}

/** The table of the handover mark. One row. Additive: a database of an older version gets it at its first handover. */
const MARK_TABLE = "handoff_position";

/**
 * The default handover mark, for a bun:sqlite database. A database that is not SQLite has no mark. The library writes
 * the mark with the write gate, thus a later write in the same turn is not possible.
 */
export const sqliteHandoverMark: HandoverMark<unknown> = {
  write(db, epoch) {
    const sqlite = db as Partial<SqliteLike>;
    if (typeof sqlite.exec !== "function" || typeof sqlite.inTransaction !== "boolean") return "skipped";
    if (sqlite.inTransaction) return "busy";
    if (!Number.isSafeInteger(epoch) || epoch < 1) return "skipped";
    sqlite.exec(`CREATE TABLE IF NOT EXISTS ${MARK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL)`);
    sqlite.exec(`INSERT INTO ${MARK_TABLE} (id, epoch) VALUES (1, ${epoch}) ON CONFLICT (id) DO UPDATE SET epoch = excluded.epoch`);
    return "written";
  },
  read(path) {
    if (!existsSync(path)) return null;
    const db = new Database(path, { readonly: true });
    try {
      const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(MARK_TABLE);
      if (!table) return 0;
      return db.query<{ epoch: number }, []>(`SELECT epoch FROM ${MARK_TABLE} WHERE id = 1`).get()?.epoch ?? 0;
    } finally {
      db.close();
    }
  },
};

/** The time between two tries to close the write gate. */
const GATE_RETRY_MS = 10;

interface Closable {
  close(): void;
}

export class Handoff<D extends Closable> {
  private state: Role = "starting";
  private reader: D | null = null;
  private writer: D | null = null;
  private replication: Replication | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private renewedAt = 0;
  /** The request mark when this instance became the writer. */
  private requestMark = "";
  private requestedAt = Number.NEGATIVE_INFINITY;
  /** This instance gave the role away. It does not try to get the lease again before this time. */
  private retiredUntil = 0;
  private busy = false;
  /** A different instance held the lease at the last try. */
  private contended = false;
  private holds = new Set<() => void>();
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readonly writerListeners = new Set<() => void>();
  private currentEpoch = 0;
  /** The refusals (`BehindHandover`) in a row: the wait before the next restore doubles with each. */
  private behindTries = 0;
  private readonly behindMaxMs: number;
  /** The gate wrote the handover mark of this epoch: the record can follow a good last sync. */
  private marked = false;

  private readonly leaseSeconds: number;
  private readonly renewMs: number;
  private readonly retryMs: number;
  private readonly holdMs: number;
  private readonly checkMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: HandoffOptions<D>) {
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.renewMs = options.renewMs ?? 10_000;
    this.retryMs = options.retryMs ?? 1_000;
    this.holdMs = options.holdMs ?? 5_000;
    this.checkMs = options.checkMs ?? 1_000;
    this.behindMaxMs = options.behindMaxMs ?? 60_000;
    this.log = options.log ?? ((message) => console.log(`handoff: ${message}`));
  }

  get role(): Role {
    return this.state;
  }

  /** The epoch number of this writer. 0 if this instance was never the writer. */
  get epoch(): number {
    return this.currentEpoch;
  }

  /** True if a read can get a database now. Use it for the readiness probe. */
  get ready(): boolean {
    return this.state !== "stopped" && (this.writer !== null || this.reader !== null);
  }

  /** Subscribe to writer promotions. The listener also runs immediately when this instance is already the writer. */
  onWriter(listener: () => void): () => void {
    this.writerListeners.add(listener);
    if (this.state === "writer") this.notifyWriter(listener);
    return () => this.writerListeners.delete(listener);
  }

  private notifyWriter(listener?: () => void): void {
    for (const notify of listener ? [listener] : this.writerListeners) {
      try {
        notify();
      } catch (error) {
        this.log(`a writer listener failed: ${error}`);
      }
    }
  }

  /** Start as a reader, then try to become the writer in the background. */
  async start(): Promise<void> {
    await this.openReader();
    this.loop = this.run();
  }

  /** The database for a read. */
  read(): D {
    const db = this.writer ?? this.reader;
    if (!db) throw new UnavailableError("the database is not ready");
    return db;
  }

  /** The database for a write. It waits a short time for the writer role. */
  async write(): Promise<D> {
    if (this.state === "writer" && this.writer) return this.writer;
    if (this.state !== "stopped" && this.options.mode !== "reader") {
      this.askForRole();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.holds.delete(done);
          resolve();
        };
        const timer = setTimeout(done, this.holdMs);
        this.holds.add(done);
      });
      if (this.state === "writer" && this.writer) return this.writer;
    }
    throw new UnavailableError("this instance is not the writer now");
  }

  /**
   * The first part of a shutdown: refuse writes, close the write gate, do the
   * last sync, and release the lease (not if the last sync fails). Reads
   * continue until `close`.
   */
  async release(): Promise<void> {
    if (this.state === "stopped") return;
    // If the writer gives the role away now, let it complete its last sync.
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 20));
    const wasWriter = this.state === "writer";
    this.state = "stopped";
    this.endHolds();
    this.wake?.();
    await this.loop?.catch(() => {});
    this.stopRenewals();
    if (!wasWriter) return;
    await this.closeGate();
    const replication = this.replication;
    this.replication = null;
    if (!(await this.lastSync(replication))) return;
    await this.recordHandover();
    await this.options.lock.release().catch((error) => this.log(`the release of the lease failed: ${error}`));
    this.log("released the lease");
  }

  /** The last part of a shutdown: close the databases. */
  async close(): Promise<void> {
    await this.release();
    this.writer?.close();
    this.reader?.close();
    this.writer = this.reader = null;
  }

  // ---- internals

  /** A write came to this instance, thus the traffic is here now. Ask the writer for the role. */
  private askForRole(): void {
    const now = monotonicNow();
    if (!this.contended || now < this.retiredUntil || now - this.requestedAt < 3_000) return;
    this.requestedAt = now;
    this.options.lock.request().catch((error) => this.log(`the request for the writer role failed: ${error}`));
  }

  /** The writer: look for a request, and give the role away if there is one. */
  private async check(): Promise<void> {
    if (this.busy || this.state !== "writer") return;
    this.busy = true;
    try {
      if ((await this.options.lock.requests()) === this.requestMark) return;
      if (this.state !== "writer") return;
      this.log("a different instance asked for the writer role");
      this.state = "starting";
      this.retiredUntil = monotonicNow() + this.leaseSeconds * 1000;
      this.stopRenewals();
      await this.closeGate();
      const replication = this.replication;
      this.replication = null;
      const synced = await this.lastSync(replication);
      this.writer?.close();
      this.writer = null;
      if (synced) {
        await this.recordHandover();
        await this.options.lock.release().catch((error) => this.log(`the release of the lease failed: ${error}`));
        this.log("released the lease");
      }
      await this.openReader();
    } catch (error) {
      this.log(`the check for a request failed: ${error}`);
    } finally {
      this.busy = false;
    }
  }

  /**
   * The write fence before the last sync: wait until no write transaction runs, then make the writer database refuse
   * each write. Thus no write can commit after the last sync and be lost.
   */
  private async closeGate(): Promise<void> {
    const db = this.writer;
    if (!db) return;
    const close = this.options.closeGate ?? closeSqliteGate;
    const mark = this.options.handoverMark === undefined ? sqliteHandoverMark : this.options.handoverMark;
    this.marked = false;
    let waited = false;
    for (;;) {
      // The mark and the gate are in the same turn of the event loop: no write can come between them.
      let state: "written" | "busy" | "skipped" = "skipped";
      try {
        state = mark ? mark.write(db, this.currentEpoch) : "skipped";
      } catch (error) {
        this.log(`the write of the handover mark failed: ${error}; this handover records nothing`);
      }
      if (state !== "busy" && close(db)) {
        this.marked = state === "written";
        break;
      }
      if (!waited) this.log("the write gate waits for a write transaction to end");
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, GATE_RETRY_MS));
    }
    this.log(this.marked ? `the write gate is closed, handover mark ${this.currentEpoch}` : "the write gate is closed");
  }

  /** After a good last sync: record the handover mark next to the lease, for the next writer. */
  private async recordHandover(): Promise<void> {
    const { lock } = this.options;
    if (!this.marked || !lock.recordHandover) return;
    this.marked = false;
    try {
      await lock.recordHandover(this.currentEpoch);
      this.log(`recorded the handover at mark ${this.currentEpoch}`);
    } catch (error) {
      this.log(`the record of the handover failed: ${error}; the next writer checks against the record before`);
    }
  }

  /**
   * After the restore, before the first write: the restored file must have the handover mark of the record, or a
   * higher one. Else throw `BehindHandover` (the escape `acceptBehind` accepts it and removes the record).
   */
  private async checkHandover(recorded: number | null): Promise<void> {
    const mark = this.options.handoverMark === undefined ? sqliteHandoverMark : this.options.handoverMark;
    if (recorded === null || recorded <= 0 || !mark) return;
    const restored = mark.read(this.options.path);
    if (restored !== null && restored >= recorded) {
      this.log(`the restored copy has handover mark ${restored}, the record is ${recorded}`);
      return;
    }
    const behind = new BehindHandover(restored, recorded);
    if (this.options.acceptBehind !== recorded) throw behind;
    this.log(`${behind.message}. The operator accepts the older copy (acceptBehind ${recorded}): the record is removed`);
    await this.options.lock.recordHandover?.(0);
  }

  /**
   * Stop the replication with its last sync. True: the blob store has each committed write, and the lease can go.
   * False: the sync failed. Then the instance does not release the lease: it ends after its time, with no renewals,
   * as after a crash. A release would tell the next writer that the copy in the blob store is complete, and it is not.
   */
  private async lastSync(replication: Replication | null): Promise<boolean> {
    try {
      await replication?.stop();
      this.log("the last sync is complete");
      return true;
    } catch (error) {
      this.log(
        `the last sync failed: ${error}; this instance does not release the lease, it ends in ${this.leaseSeconds} s. ` +
          "The writes after the last good sync are only on the local disk, and the next writer does not get them",
      );
      return false;
    }
  }

  private endHolds(): void {
    for (const done of [...this.holds]) done();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private async openReader(): Promise<void> {
    if (this.reader || this.state === "stopped") return;
    try {
      if (!(await this.options.replica.exists())) return;
      this.reader = await this.options.replica.openReader();
      if (this.state === "starting") this.state = "reader";
      this.log("reads use the copy in the blob store");
    } catch (error) {
      this.log(`cannot open the copy in the blob store: ${error}`);
    }
  }

  private async run(): Promise<void> {
    while (this.state !== "stopped") {
      if (this.state === "writer") {
        await this.sleep(this.retryMs);
        continue;
      }
      try {
        if (this.options.mode === "reader" || monotonicNow() < this.retiredUntil) {
          await this.openReader();
        } else if (await this.options.lock.acquire(this.leaseSeconds)) {
          this.contended = false;
          await this.promote();
          this.behindTries = 0;
          continue;
        } else {
          this.contended = true;
          // A write waits here, thus the traffic is here now.
          if (this.holds.size > 0) this.askForRole();
          if (!this.reader) await this.openReader();
        }
      } catch (error) {
        this.log(`${error}`);
        if (error instanceof BehindHandover) {
          // The restore gives the same copy until a new handover or the operator: wait longer each time.
          const wait = Math.min(this.retryMs * 2 ** ++this.behindTries, this.behindMaxMs);
          this.log(`the next restore after a refusal is in ${wait} ms`);
          await this.sleep(wait);
          continue;
        }
      }
      await this.sleep(this.retryMs);
    }
  }

  private async promote(): Promise<void> {
    const { lock, replica, path } = this.options;
    this.renewedAt = monotonicNow();
    // The restore can be longer than the lease, thus the renewals start first.
    this.renewTimer = setInterval(() => void this.renew(), this.renewMs);
    try {
      this.currentEpoch = await lock.nextEpoch();
      this.requestMark = await lock.requests();
      const recorded = (await lock.handover?.()) ?? null;
      await replica.restore(path);
      if (this.state === "stopped" || !this.renewTimer) throw new LeaseLost("the lease ended during the restore");
      await this.checkHandover(recorded);
      this.writer = this.options.openWriter(path);
      const replication = replica.replicate(path);
      this.replication = replication;
      void replication.exited.then(() => {
        if (this.replication === replication) void this.demote("the replication stopped");
      });
    } catch (error) {
      this.stopRenewals();
      this.writer?.close();
      this.writer = null;
      this.replication?.kill();
      this.replication = null;
      await lock.release().catch(() => {});
      throw error;
    }
    if (this.state === ("stopped" as Role)) return;
    this.state = "writer";
    this.log(`this instance is the writer, epoch ${this.currentEpoch}`);
    this.checkTimer = setInterval(() => void this.check(), this.checkMs);
    const reader = this.reader;
    this.reader = null;
    reader?.close();
    this.endHolds();
    this.notifyWriter();
  }

  private stopRenewals(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
  }

  private async renew(): Promise<void> {
    try {
      await this.options.lock.renew();
      this.renewedAt = monotonicNow();
    } catch (error) {
      // An error that is not "lost" can be a short network problem. The lease is safe
      // until its end, less a margin for a sync that is in progress.
      const margin = Math.min(this.renewMs, (this.leaseSeconds * 1000) / 3);
      const safe = monotonicNow() - this.renewedAt < this.leaseSeconds * 1000 - margin;
      if (error instanceof LeaseLost || !safe) await this.demote(`the renewal of the lease failed: ${error}`);
      else this.log(`the renewal of the lease failed, try again: ${error}`);
    }
  }

  /** Stop the writes immediately and become a reader again. */
  private async demote(reason: string): Promise<void> {
    if (!this.renewTimer && this.state !== "writer") return;
    this.log(`${reason}; this instance stops its writes`);
    this.stopRenewals();
    const wasStopped = this.state === "stopped";
    if (!wasStopped) this.state = "starting";
    const replication = this.replication;
    this.replication = null;
    // No last sync: a writer without the lease must not upload.
    replication?.kill();
    this.writer?.close();
    this.writer = null;
    // If this instance has the lease still, the next writer must not wait for its end.
    await this.options.lock.release().catch(() => {});
    if (!wasStopped) await this.openReader();
  }
}
