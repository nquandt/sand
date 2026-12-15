import { openDatabase, type DatabaseSource } from "../store.ts";
import { SqliteDb, type Db } from "./db.ts";
import { migrate } from "./schema.ts";
import { SessionStore } from "./store.ts";

export interface OpenedStores {
  sessions: SessionStore;
}

/** The session store on the SQLite database of the main store. With no source: a new database in memory. */
export async function sqliteSessionStore(source?: DatabaseSource): Promise<SessionStore> {
  if (!source) {
    const db = openDatabase(":memory:");
    source = { read: () => db, write: async () => db };
  }
  const db = new SqliteDb(source);
  await migrate(db);
  return await started(new SessionStore(db));
}

/**
 * The session store on ONE `Db` instance. Two SqliteDb instances on one file have separate write mutexes, so
 * a second store on the same file must share the instance. A string is a database file path.
 */
export async function openStores(source?: DatabaseSource | string): Promise<OpenedStores> {
  let databaseSource: DatabaseSource;
  if (typeof source === "string") {
    const db = openDatabase(source);
    databaseSource = { read: () => db, write: async () => db, close: () => db.close() };
  } else if (source) {
    databaseSource = source;
  } else {
    const db = openDatabase(":memory:");
    databaseSource = { read: () => db, write: async () => db };
  }
  const db = new SqliteDb(databaseSource);
  await migrate(db);
  return { sessions: await started(new SessionStore(db)) };
}

/** The start task: a session with no repository takes those of its sandbox. A failure is not fatal. */
async function started(store: SessionStore): Promise<SessionStore> {
  await store.backfillRepos().catch((error) =>
    console.error(`the backfill of the session repositories failed: ${error instanceof Error && error.name === "AbortError" ? "startup fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`),
  );
  return store;
}

/**
 * The session store on a `Db` of its own engine (db-libsql.ts: a remote database). The control store (store-db.ts)
 * must use the same instance: one write mutex for the process.
 */
export async function dbSessionStore(db: Db): Promise<SessionStore> {
  await migrate(db);
  return await started(new SessionStore(db));
}
