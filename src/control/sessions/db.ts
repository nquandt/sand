/**
 * A small SQL layer for the session store and the control store on a remote database (store-db.ts), on SQLite.
 *
 * Two engines: SqliteDb (here) on the database source of the main store (bun:sqlite, the file store), and LibsqlDb
 * (../db-libsql.ts) on a remote SQLite database over Hrana (sqliteless).
 *
 * - Write the SQL with `?` for each parameter.
 * - JSON values are TEXT. Times are ISO 8601 text in UTC.
 */
import type { Database } from "bun:sqlite";
import type { DatabaseSource } from "../store.ts";

export type Row = Record<string, unknown>;

/** One statement of a batch. */
export interface Statement {
  sql: string;
  params?: readonly unknown[];
}

/**
 * The answer of one statement of `Db.write`: its rows (a RETURNING clause) and the count of the rows it changed. Only
 * for writes: the count of a SELECT in a batch is not defined.
 */
export interface WriteResult {
  rows: Row[];
  changes: number;
}

export interface Tx {
  all<T = Row>(sql: string, ...params: unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, ...params: unknown[]): Promise<T | null>;
  /**
   * A write. On a remote database the write can wait in the transaction and go to the server with the next read or the
   * commit (one round trip for many writes); an error of it can thus come from a later call of the same transaction.
   */
  run(sql: string, ...params: unknown[]): Promise<void>;
}

export interface Db extends Tx {
  /** Run `work` in one transaction. A throw rolls back all its changes. The writes of the store go one at a time. */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Run the statements in order in one write transaction of their own, and give the answer of each. On a remote
   * database this is one round trip. All or nothing: an error rolls back each statement of the batch.
   */
  write(statements: readonly Statement[]): Promise<WriteResult[]>;
  /** Run a statement with no parameters on the write database. For the schema. */
  exec(statement: string): Promise<void>;
  close(): Promise<void>;
}

/** Let only one async task at a time use a resource. */
export class Mutex {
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

  write(statements: readonly Statement[]): Promise<WriteResult[]> {
    return this.lock.run(async () => {
      const db = await this.source.write();
      return db.transaction(() =>
        statements.map(({ sql, params = [] }) => {
          // Not the statement cache of `query`: the schema statements run once, and a cached statement of a database that
          // is closed keeps its file open on Windows.
          const query = db.prepare(sql);
          try {
            const args = params.map(sqliteValue) as never[];
            // A statement with columns (a write with RETURNING) gives its rows: one row for each changed row.
            if (query.columnNames.length > 0) {
              const rows = query.all(...args) as Row[];
              return { rows, changes: rows.length };
            }
            return { rows: [], changes: query.run(...args).changes };
          } finally {
            query.finalize();
          }
        }),
      )();
    });
  }

  /** Run a statement with no parameters on the write database. For the schema. */
  async exec(statement: string): Promise<void> {
    await this.lock.run(async () => (await this.source.write()).exec(statement));
  }

  async close(): Promise<void> {}
}
