/**
 * A small SQL layer for the session store, on SQLite.
 *
 * - Write the SQL with `?` for each parameter.
 * - JSON values are TEXT. Times are ISO 8601 text in UTC.
 */
import type { Database } from "bun:sqlite";
import type { DatabaseSource } from "../store.ts";

export type Row = Record<string, unknown>;

export interface Tx {
  all<T = Row>(sql: string, ...params: unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, ...params: unknown[]): Promise<T | null>;
  run(sql: string, ...params: unknown[]): Promise<void>;
}

export interface Db extends Tx {
  /** Run `work` in one transaction. A throw rolls back all its changes. The writes of the store go one at a time. */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Let only one async task at a time use a resource. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await before;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

const sqliteValue = (value: unknown): unknown => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value);

function sqliteTx(db: Database): Tx {
  return {
    async all<T>(sql: string, ...params: unknown[]) {
      return db.query(sql).all(...(params.map(sqliteValue) as never[])) as T[];
    },
    async get<T>(sql: string, ...params: unknown[]) {
      return (db.query(sql).get(...(params.map(sqliteValue) as never[])) as T | null) ?? null;
    },
    async run(sql: string, ...params: unknown[]) {
      db.query(sql).run(...(params.map(sqliteValue) as never[]));
    },
  };
}

/**
 * The SQLite engine. It uses the database source of the main store, thus the session tables are in the same file.
 * A transaction holds the write database for the full time of `work`. The mutex keeps other writes out.
 */
export class SqliteDb implements Db {
  private readonly lock = new Mutex();

  constructor(private readonly source: DatabaseSource) {}

  all<T>(sql: string, ...params: unknown[]) {
    return sqliteTx(this.source.read()).all<T>(sql, ...params);
  }
  get<T>(sql: string, ...params: unknown[]) {
    return sqliteTx(this.source.read()).get<T>(sql, ...params);
  }
  run(sql: string, ...params: unknown[]) {
    return this.tx((tx) => tx.run(sql, ...params));
  }

  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.lock.run(async () => {
      const db = await this.source.write();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = await work(sqliteTx(db));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /** Run a statement with no parameters on the write database. For the schema. */
  async exec(statement: string): Promise<void> {
    await this.lock.run(async () => (await this.source.write()).exec(statement));
  }

  async close(): Promise<void> {}
}
