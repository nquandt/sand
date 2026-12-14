import { Database, constants } from "bun:sqlite";
import { mkdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { LeaseLost, type Lock, type Replica, type Replication } from "./handoff.ts";

/**
 * The Azure parts of the handoff library:
 * - the lock is a lease on the blob `<path>/leader.lock`; a request for the
 *   lease is a write to the blob `<path>/leader.wanted`; the metadata of the
 *   lock blob has the epoch and the handover record (`handover`);
 * - the replica is Litestream on Azure Blob Storage (`abs`).
 *
 * In Azure, the managed identity of the container signs in: there are no
 * keys. The variable AZURE_CLIENT_ID selects a user-assigned identity. For
 * the Azurite emulator, set `endpoint` and the variable
 * LITESTREAM_AZURE_ACCOUNT_KEY.
 */

export interface AzureReplicaOptions {
  /** The storage account. */
  account: string;
  /** The blob container. */
  container: string;
  /** The folder of this database in the container. */
  path: string;
  /** The address of the blob service. Only for the emulator. */
  endpoint?: string;
  /** The time between two syncs to the blob store, for example "1s" (the default) or "60s". A crash loses the writes after the last sync. */
  syncInterval?: string;
  /** The `litestream` program. Default: the variable LITESTREAM_BIN, then "litestream". */
  litestream?: string;
  /** The VFS extension of Litestream. Default: the variable LITESTREAM_VFS, then "/opt/litestream/litestream.so". */
  vfs?: string;
}

const accountKey = () => process.env.LITESTREAM_AZURE_ACCOUNT_KEY;

/** The address of the replica in the form that Litestream reads. */
export function replicaUrl(options: AzureReplicaOptions): string {
  const query = options.endpoint ? `?endpoint=${options.endpoint}` : "";
  return `abs://${options.account}@${options.container}/${options.path}${query}`;
}

async function containerClient(options: AzureReplicaOptions) {
  // The imports are here, thus a service that uses a different store does not load the Azure SDK.
  const { BlobServiceClient, StorageSharedKeyCredential } = await import("@azure/storage-blob");
  const url = options.endpoint ?? `https://${options.account}.blob.core.windows.net`;
  const key = accountKey();
  if (key) {
    return new BlobServiceClient(url, new StorageSharedKeyCredential(options.account, key)).getContainerClient(
      options.container,
    );
  }
  const { DefaultAzureCredential } = await import("@azure/identity");
  return new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(options.container);
}

const status = (error: unknown): number | undefined => (error as { statusCode?: number }).statusCode;

/** The lease on the blob `<path>/leader.lock`. */
export class BlobLock implements Lock {
  private lease: import("@azure/storage-blob").BlobLeaseClient | undefined;
  private blob: import("@azure/storage-blob").BlockBlobClient | undefined;

  constructor(private readonly options: AzureReplicaOptions) {}

  private async client() {
    if (this.blob) return this.blob;
    const container = await containerClient(this.options);
    // The deployment makes the container. The emulator starts empty.
    if (this.options.endpoint) await container.createIfNotExists();
    const blob = container.getBlockBlobClient(`${this.options.path}/leader.lock`);
    try {
      await blob.upload("", 0, { conditions: { ifNoneMatch: "*" } });
    } catch (error) {
      // 409: the blob is there. 412: the blob is there and has a lease.
      if (status(error) !== 409 && status(error) !== 412) throw error;
    }
    return (this.blob = blob);
  }

  async acquire(seconds: number): Promise<boolean> {
    const blob = await this.client();
    const lease = blob.getBlobLeaseClient();
    try {
      await lease.acquireLease(seconds);
    } catch (error) {
      if (status(error) === 409) return false;
      throw error;
    }
    this.lease = lease;
    return true;
  }

  async renew(): Promise<void> {
    if (!this.lease) throw new LeaseLost("this instance has no lease");
    try {
      await this.lease.renewLease({ abortSignal: AbortSignal.timeout(5_000) });
    } catch (error) {
      if (status(error) === 409 || status(error) === 412) throw new LeaseLost();
      throw error;
    }
  }

  async release(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    await lease?.releaseLease();
  }

  private async wanted() {
    return (await containerClient(this.options)).getBlockBlobClient(`${this.options.path}/leader.wanted`);
  }

  async request(): Promise<void> {
    const text = `${hostname()} ${new Date().toISOString()}`;
    await (await this.wanted()).upload(text, text.length);
  }

  async requests(): Promise<string> {
    try {
      return (await (await this.wanted()).getProperties({ abortSignal: AbortSignal.timeout(5_000) })).etag ?? "";
    } catch (error) {
      if (status(error) === 404) return "";
      throw error;
    }
  }

  async nextEpoch(): Promise<number> {
    const blob = await this.client();
    if (!this.lease) throw new LeaseLost("this instance has no lease");
    const conditions = { leaseId: this.lease.leaseId };
    const metadata = (await blob.getProperties({ conditions })).metadata ?? {};
    const before = Number(metadata.epoch ?? 0);
    const epoch = (Number.isFinite(before) ? before : 0) + 1;
    // Keep the handover record: the metadata is replaced as one.
    await blob.setMetadata({ ...metadata, epoch: String(epoch), holder: hostname(), since: new Date().toISOString() }, { conditions });
    return epoch;
  }

  async handover(): Promise<number | null> {
    const blob = await this.client();
    const value = (await blob.getProperties()).metadata?.handover;
    const epoch = Number(value);
    return value && Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
  }

  async recordHandover(epoch: number): Promise<void> {
    const blob = await this.client();
    if (!this.lease) throw new LeaseLost("this instance has no lease");
    const conditions = { leaseId: this.lease.leaseId };
    const { handover: _, ...metadata } = (await blob.getProperties({ conditions })).metadata ?? {};
    await blob.setMetadata(epoch > 0 ? { ...metadata, handover: String(epoch) } : metadata, { conditions });
  }
}

let vfsLoaded = false;

/** The longest time for the last sync, with the start of Litestream. */
const LAST_SYNC_SECONDS = 20;

/** The most starts of "litestream replicate" after an end by a signal from outside (see `replicate`). */
const RESTARTS_AT_MOST = 3;

/** The control socket of Litestream, next to the database (a Unix socket path has at most 107 characters). */
const socketPath = (path: string) => join(dirname(path), "litestream.sock");

/** Litestream with Azure Blob Storage. */
export class LitestreamReplica implements Replica<Database> {
  private readonly bin: string;
  private readonly vfs: string;

  constructor(private readonly options: AzureReplicaOptions) {
    this.bin = options.litestream ?? process.env.LITESTREAM_BIN ?? "litestream";
    this.vfs = options.vfs ?? process.env.LITESTREAM_VFS ?? "/opt/litestream/litestream.so";
  }

  async exists(): Promise<boolean> {
    const container = await containerClient(this.options);
    for await (const _ of container.listBlobsFlat({ prefix: `${this.options.path}/ltx/` })) return true;
    return false;
  }

  async openReader(): Promise<Database> {
    if (!vfsLoaded) {
      // The extension reads the address from the variables of the process when it loads.
      if (process.env.LITESTREAM_REPLICA_URL !== replicaUrl(this.options)) {
        throw new Error(`set the variable LITESTREAM_REPLICA_URL to "${replicaUrl(this.options)}"`);
      }
      const loader = new Database(":memory:");
      loader.loadExtension(this.vfs, "sqlite3_litestreamvfs_init");
      loader.close();
      vfsLoaded = true;
    }
    const db = new Database("file:replica.db?vfs=litestream", constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    // The open does not read. This statement makes sure that reads work.
    db.query("SELECT count(*) FROM sqlite_master").get();
    return db;
  }

  /** Write the configuration file of Litestream, and return its path. */
  private async config(path: string): Promise<string> {
    const file = join(dirname(path), "litestream.yml");
    const lines = [
      // The control socket: `litestream sync -wait` before the stop (see `lastSync`).
      "socket:",
      "  enabled: true",
      `  path: ${socketPath(path)}`,
      // More snapshots give a faster restore.
      "snapshot:",
      "  interval: 1h",
      "  retention: 24h",
      "dbs:",
      `  - path: ${path}`,
      "    replica:",
      "      type: abs",
      `      account-name: ${this.options.account}`,
      `      bucket: ${this.options.container}`,
      `      path: ${this.options.path}`,
      ...(this.options.endpoint ? [`      endpoint: ${this.options.endpoint}`] : []),
      ...(this.options.syncInterval ? [`      sync-interval: ${this.options.syncInterval}`] : []),
    ];
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(file, `${lines.join("\n")}\n`);
    return file;
  }

  async restore(path: string): Promise<void> {
    const config = await this.config(path);
    // A WAL file or Litestream metadata from a database before this one would damage the restored file.
    const meta = join(dirname(path), `.${basename(path)}-litestream`);
    for (const old of [path, `${path}-wal`, `${path}-shm`, meta]) await rm(old, { recursive: true, force: true });
    const child = Bun.spawn(
      [this.bin, "restore", "-config", config, "-if-replica-exists", "-integrity-check", "quick", path],
      { stdout: "inherit", stderr: "inherit" },
    );
    const code = await child.exited;
    if (code !== 0) throw new Error(`"litestream restore" failed with the exit code ${code}`);
  }

  /**
   * The replicate process. A platform that stops the container can send SIGTERM to each process in it, not only to the
   * main process (Azure Container Apps does: Litestream logs "signal received" before the service starts its stop).
   * Litestream then ends with the exit code 0 (or by the signal, if it came before Litestream set its handler), before
   * the write gate and the last sync. Thus such an end that this process did not ask for starts Litestream again (at
   * most `RESTARTS_AT_MOST` times): the replication continues, the last sync has a process to sync, and the end is not
   * a reason to give up the writer role. A different end (an exit code that is not 0, SIGKILL) is a failure: `exited`
   * resolves.
   */
  replicate(path: string): Replication {
    const config = join(dirname(path), "litestream.yml");
    const spawn = () => Bun.spawn([this.bin, "replicate", "-config", config], { stdout: "inherit", stderr: "inherit" });
    let child = spawn();
    /** This process stops Litestream (`stop` or `kill`): an end now is not started again. */
    let stopping = false;
    let ended = false;
    let restarts = 0;
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (finish = resolve));
    const watch = (current: typeof child) => {
      void current.exited.then((code) => {
        // Exit code 0: Litestream had its signal handler. SIGTERM or SIGINT as the end: the signal came before it.
        const signalled = code === 0 || current.signalCode === "SIGTERM" || current.signalCode === "SIGINT";
        if (signalled && !stopping && restarts < RESTARTS_AT_MOST) {
          restarts++;
          console.log(
            `handoff: "litestream replicate" ended (${current.signalCode ?? `exit code ${code}`}), and this process did not stop it ` +
              "(a signal from outside: the platform stops the container); it starts again for the last sync",
          );
          child = spawn();
          watch(child);
          return;
        }
        ended = true;
        finish(code);
      });
    };
    watch(child);
    return {
      exited,
      kill: () => {
        stopping = true;
        child.kill("SIGKILL");
      },
      stop: async () => {
        // The last sync is "litestream sync -wait", not the sync of SIGTERM: Litestream 0.5.18 opens the database at its
        // first check (1 s after the start), and a SIGTERM before that ends it with no sync and the exit code 0. The
        // sync command opens the database if necessary and tells the positions: it is the proof that the blob store has
        // each committed write.
        let synced: { txid: number; replicated: number };
        try {
          synced = await this.lastSync(path, () => ended);
        } catch (error) {
          // Litestream also stops after a failed last sync; its exit code is not a proof (it can be 0).
          stopping = true;
          child.kill("SIGTERM");
          const code = await exited;
          throw new Error(`${error instanceof Error ? error.message : String(error)} ("litestream replicate" then stopped with the exit code ${code})`);
        }
        stopping = true;
        child.kill("SIGTERM");
        const code = await exited;
        if (code !== 0) throw new Error(`"litestream replicate" stopped with the exit code ${code}`);
        console.log(`handoff: the blob store has the local position (txid ${synced.txid}, in the blob store ${synced.replicated})`);
      },
    };
  }

  /**
   * `litestream sync -wait` through the control socket of the replicate process. It tries again while that process starts
   * (no socket yet, or the database is not open yet), for at most `LAST_SYNC_SECONDS`. It throws if the sync fails, or if
   * the position in the blob store is lower than the local position.
   */
  private async lastSync(path: string, ended: () => boolean): Promise<{ txid: number; replicated: number }> {
    const deadline = performance.now() + LAST_SYNC_SECONDS * 1000;
    for (;;) {
      if (ended()) throw new Error('"litestream replicate" ended before the last sync');
      const left = Math.max(1, Math.ceil((deadline - performance.now()) / 1000));
      const child = Bun.spawn(
        [this.bin, "sync", "-wait", "-json", "-timeout", String(left), "-socket", socketPath(path), path],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code === 0) {
        const result = JSON.parse(out) as { txid?: number; replica_txid?: number };
        const txid = Number(result.txid ?? 0);
        const replicated = Number(result.replica_txid ?? -1);
        if (replicated < txid) throw new Error(`the last sync is incomplete: local txid ${txid}, in the blob store ${replicated}`);
        return { txid, replicated };
      }
      const starting = /failed to connect to control socket|database not open/i.test(err);
      if (!starting || performance.now() >= deadline) throw new Error(`"litestream sync" failed with the exit code ${code}: ${err.trim()}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
