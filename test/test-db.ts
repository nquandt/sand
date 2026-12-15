/**
 * The stores of the store tests: the file store (SqliteStore, bun:sqlite), the control store over `Db` on a local
 * SQLite memory database (DbStore on SqliteDb: the SQL of the remote store, with no server), and, with
 * SAND_TEST_SQLITELESS_URL (and SAND_TEST_SQLITELESS_TOKEN when the server has auth), the same on a remote database
 * over Hrana (DbStore on LibsqlDb, db-libsql.ts): a local sqliteless with Azurite, as the CI job test-sqliteless runs it.
 *
 * There is one remote database for the test process. `reset` drops every table, index, view and trigger in it: test
 * files run one at a time (Bun's default), and a test that resets uses one store at a time.
 */
import { Database } from "bun:sqlite";
import { LibsqlDb } from "../src/control/db-libsql.ts";
import { dbSessionStore, sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteDb, type Db, type Statement, type Tx } from "../src/control/sessions/db.ts";
import { openDbStore } from "../src/control/store-db.ts";
import { SqliteStore, type Store } from "../src/control/store.ts";

export const sqlitelessUrl = process.env.SAND_TEST_SQLITELESS_URL?.trim() || null;

/** A Db whose close does nothing: the remote client stays open for the next test. */
class Shared implements Db {
  constructor(private readonly db: Db) {}
  all<T>(sql: string, ...params: unknown[]) {
    return this.db.all<T>(sql, ...params);
  }
  get<T>(sql: string, ...params: unknown[]) {
    return this.db.get<T>(sql, ...params);
  }
  run(sql: string, ...params: unknown[]) {
    return this.db.run(sql, ...params);
  }
  tx<T>(work: (tx: Tx) => Promise<T>) {
    return this.db.tx(work);
  }
  write(statements: readonly Statement[]) {
    return this.db.write(statements);
  }
  exec(statement: string) {
    return this.db.exec(statement);
  }
  async close() {}
}

let remote: LibsqlDb | null = null;

/** The remote database of the test process (one client). */
export function sqlitelessDb(): Db {
  if (!sqlitelessUrl) throw new Error("set SAND_TEST_SQLITELESS_URL");
  const token = process.env.SAND_TEST_SQLITELESS_TOKEN?.trim();
  remote ??= LibsqlDb.open({ url: sqlitelessUrl, ...(token ? { authToken: token } : {}) });
  return new Shared(remote);
}

/** Drop all objects of the database, in one batch. Not the tables of SQLite (sqlite_*) or of Litestream (_litestream_*). */
export async function dropAll(db: Db): Promise<void> {
  const objects = await db.all<{ type: string; name: string }>(
    `SELECT type, name FROM sqlite_master
     WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'
       AND type IN ('table', 'view', 'trigger') ORDER BY type DESC`,
  );
  await db.write(objects.map(({ type, name }) => ({ sql: `DROP ${type.toUpperCase()} IF EXISTS "${name.replaceAll('"', '""')}"` })));
}

/** A control store and a session store on the same database. */
export interface TestStores {
  store: Store;
  /** The session store on the database of `store` (the file store: a database of its own, as sqliteSessionStore). */
  sessions(): Promise<SessionStore>;
}

export type StoreKind = "sqlite" | "db" | "sqliteless";

/** The kinds of this run: always "sqlite" and "db"; "sqliteless" with SAND_TEST_SQLITELESS_URL. */
export const storeKinds: StoreKind[] = ["sqlite", "db", ...(sqlitelessUrl ? (["sqliteless"] as const) : [])];

/** A local SQLite memory database as a Db, with no tables: the migration of store-db.ts makes them. */
export function memoryDb(): Db {
  const db = new Database(":memory:");
  return new SqliteDb({ read: () => db, write: async () => db, close: () => db.close() });
}

/**
 * New stores of a kind. `reset`: the remote database starts empty (each call); without it, old rows stay and the test
 * must use new identifiers.
 */
export async function openTestStores(kind: StoreKind, options: { reset?: boolean } = {}): Promise<TestStores> {
  if (kind === "sqlite") return { store: new SqliteStore(), sessions: () => sqliteSessionStore() };
  const db = kind === "db" ? memoryDb() : sqlitelessDb();
  if (kind === "sqliteless" && options.reset) await dropAll(db);
  const store = await openDbStore(db);
  return { store, sessions: () => dbSessionStore(db) };
}
