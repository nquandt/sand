/**
 * A `Db` (sessions/db.ts) on a remote SQLite database served over Hrana, the libSQL protocol: sqliteless
 * (github.com/nquandt/sqliteless), where the lease, the restore and Litestream run inside the database service, not in
 * this process. Selected by SAND_DB_URL (serve.ts); the default store stays the local file (store.ts).
 *
 * - The client is `@libsql/client/web` (HTTP only): no native module in the image. A `file:` URL is not supported by
 *   it; the default store covers a local file.
 * - The mutex keeps the writes of this process one at a time, as SqliteDb does: a `tx`, a `write` batch and a single
 *   `run`. Reads outside a transaction do not wait for it.
 * - `tx` is a Hrana interactive transaction (BEGIN IMMEDIATE on the server), held across `await`, as SqliteDb's is; the
 *   server keeps one writer connection, so a slow `work` blocks the other writers. To save round trips, `run` in a
 *   transaction does not send the write at once: the writes wait, and go with the next read of the same transaction
 *   (one request), or with the commit. A transaction with no read is one request (`client.batch`, "write").
 * - Values: integers come back as JS numbers (`intMode: "number"`; a value past 2^53-1 throws RangeError), a boolean
 *   argument is 1 or 0, `undefined` is NULL, a blob is an ArrayBuffer (bun:sqlite: Uint8Array; the schema has no blob).
 * - Rows are copied to plain objects: libSQL rows are array-like objects with the columns as extra properties.
 */
import { createClient, type Client, type InStatement, type InValue, type ResultSet, type Transaction } from "@libsql/client/web";
import { UnavailableError } from "@sand/handoff/handoff.ts";
import { Mutex, type Db, type Row, type Statement, type Tx, type WriteResult } from "./sessions/db.ts";

export interface LibsqlSettings {
  /** http(s)://host/<db>/ (sqliteless: the database URL, for example ending in /app/). */
  url: string;
  /** The bearer token of the database (sqliteless token mode); unset for an open local server. */
  authToken?: string;
}

const libsqlValue = (value: unknown): InValue => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : (value as InValue));

const libsqlStatement = ({ sql, params = [] }: Statement): InStatement => ({ sql, args: params.map(libsqlValue) });

function rows<T>(result: ResultSet): T[] {
  const { columns } = result;
  return result.rows.map((row) => {
    const plain: Row = {};
    for (let i = 0; i < columns.length; i++) plain[columns[i]!] = row[i];
    return plain as T;
  });
}

/**
 * The database service is not there for a moment: a restart, a handover to a new revision, or a cold start behind the
 * ingress (502/503/504, a reset or refused connection, a closed stream). The libSQL client does not retry; the caller
 * gets UnavailableError (HTTP 503 with Retry-After, service.ts), as for an instance that is not the writer with the
 * handoff library.
 *
 * The shapes (@libsql/client 0.18 on Bun): a reset is an Error with code ECONNRESET, a refused connection one with
 * code ConnectionRefused; a gateway status is a LibsqlError (SERVER_ERROR) whose cause, an HttpServerError, has
 * `status`. Thus the check walks the causes.
 */
export function unavailable(error: unknown): unknown {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current);) {
    seen.add(current);
    const e = current as { code?: unknown; message?: unknown; cause?: unknown; status?: unknown };
    const text = `${String(e.code ?? "")} ${String(e.message ?? "")}`;
    if (UNAVAILABLE_STATUS.has(Number(e.status)) || UNAVAILABLE_TEXT.test(text)) {
      return new UnavailableError(`the database is not available now: ${String(e.message ?? error)}`);
    }
    current = e.cause;
  }
  return error;
}

const UNAVAILABLE_STATUS = new Set([502, 503, 504]);
const UNAVAILABLE_TEXT = /ECONNRESET|ECONNREFUSED|ConnectionRefused|socket connection was closed|HTTP status 50[234]|STREAM_EXPIRED|stream .*closed/i;

async function guard<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw unavailable(error);
  }
}

/**
 * The `Tx` of one transaction. The writes wait in `pending` until the next read (they go in its request, before it)
 * or the end. The Hrana transaction starts with the first read (its BEGIN goes in the same request).
 */
class PendingTx implements Tx {
  private pending: InStatement[] = [];
  private transaction: Transaction | null = null;

  constructor(private readonly client: Client) {}

  private async read(statement: InStatement): Promise<ResultSet> {
    this.transaction ??= await this.client.transaction("write");
    const statements = [...this.pending, statement];
    this.pending = [];
    const results = await this.transaction.batch(statements);
    return results[results.length - 1]!;
  }

  async all<T>(sql: string, ...params: unknown[]) {
    return rows<T>(await this.read(libsqlStatement({ sql, params })));
  }
  async get<T>(sql: string, ...params: unknown[]) {
    return rows<T>(await this.read(libsqlStatement({ sql, params })))[0] ?? null;
  }
  async run(sql: string, ...params: unknown[]) {
    this.pending.push(libsqlStatement({ sql, params }));
  }

  /** Send the waiting writes and commit. */
  async commit(): Promise<void> {
    if (!this.transaction) {
      // No read: the writes are one request, in one write transaction of the server.
      if (this.pending.length) await this.client.batch(this.pending, "write");
      this.pending = [];
      return;
    }
    if (this.pending.length) await this.transaction.batch(this.pending);
    this.pending = [];
    await this.transaction.commit();
  }

  async rollback(): Promise<void> {
    this.pending = [];
    if (!this.transaction) return;
    try {
      await this.transaction.rollback();
    } catch {
      // The stream may be gone (a restart of the server); the server rolls back a closed stream itself.
    }
  }

  close(): void {
    this.transaction?.close();
  }
}

export class LibsqlDb implements Db {
  private readonly lock = new Mutex();

  constructor(private readonly client: Client) {}

  static open(settings: LibsqlSettings): LibsqlDb {
    return new LibsqlDb(createClient({ url: settings.url, ...(settings.authToken ? { authToken: settings.authToken } : {}), intMode: "number" }));
  }

  all<T>(sql: string, ...params: unknown[]) {
    return guard(this.client.execute(libsqlStatement({ sql, params })).then((result) => rows<T>(result)));
  }
  get<T>(sql: string, ...params: unknown[]) {
    return guard(this.client.execute(libsqlStatement({ sql, params })).then((result) => rows<T>(result)[0] ?? null));
  }
  async run(sql: string, ...params: unknown[]) {
    await guard(this.lock.run(() => this.client.execute(libsqlStatement({ sql, params }))));
  }

  /**
   * A commit that fails on the network (UnavailableError) may still have committed on the server: the client cannot
   * tell. A retry of the request is safe only where the write is idempotent.
   */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return guard(this.lock.run(async () => {
      const tx = new PendingTx(this.client);
      try {
        const result = await work(tx);
        await tx.commit();
        return result;
      } catch (error) {
        await tx.rollback();
        throw error;
      } finally {
        tx.close();
      }
    }));
  }

  /** One request: the server runs the statements in one write transaction. */
  async write(statements: readonly Statement[]): Promise<WriteResult[]> {
    if (statements.length === 0) return [];
    const results = await guard(this.lock.run(() => this.client.batch(statements.map(libsqlStatement), "write")));
    // A statement with RETURNING: the count of its rows, as SqliteDb gives (sqliteless answers 0 rows affected for it).
    return results.map((result) => ({ rows: rows<Row>(result), changes: result.columns.length > 0 ? result.rows.length : result.rowsAffected }));
  }

  /** One statement. Not `executeMultiple`: quicSQL answers a Hrana `sequence` that fails with "internal error" and no SQLite message. */
  async exec(statement: string): Promise<void> {
    await guard(this.lock.run(() => this.client.execute(statement)));
  }

  /** After the writes that wait for the mutex: a write that is sent and then cut off can hold the lock of the server. */
  async close(): Promise<void> {
    await this.lock.run(async () => this.client.close());
  }
}
