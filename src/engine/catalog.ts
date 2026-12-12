import { Database } from "bun:sqlite";
import { SandError, WORKSPACE_DIR } from "../contract/types.ts";
import type {
  Placement,
  RollbackCopy,
  SandboxEvent,
  SandboxEventType,
  SandboxId,
  SandboxRecord,
  SandboxSpec,
  SandboxState,
  WorkspaceOrigin,
} from "../contract/types.ts";

interface SandboxRow {
  id: string;
  name: string;
  project: string | null;
  state: string;
  generation: number;
  spec: string;
  placement: string | null;
  workspace: string | null;
  previous: string | null;
  image_version: number | null;
  gateway: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  seq: number;
  sandbox_id: string;
  time: string;
  type: string;
  data: string;
}

/**
 * The format number of the catalog. Increase it when a change is such that an
 * older `sand` cannot read or write the catalog correctly. A new column that
 * an older version ignores does not need a new number.
 */
export const CATALOG_SCHEMA = 2;

/** The local record of all sandboxes and their events. */
export class Catalog {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    // The wait comes first: the change to WAL needs a lock too, and another `sand` process (a slow disk sync, an exit
    // that waits for the disk) can hold it. Without the wait, the open fails at once with "database is locked".
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    // Safe in WAL mode (as the store of the control plane): a commit does not wait for a disk sync, only a checkpoint
    // does. With FULL, each statement of the open was one sync, and a slow disk held each `sand` command for seconds.
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandboxes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project TEXT,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        spec TEXT NOT NULL,
        placement TEXT,
        workspace TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        sandbox_id TEXT NOT NULL,
        time TEXT NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_sandbox ON events (sandbox_id, seq);
    `);
    // The format number is in "user_version". A catalog from before the number has 0.
    const found = this.db.query<{ user_version: number }, []>(`PRAGMA user_version`).get()?.user_version ?? 0;
    if (found > CATALOG_SCHEMA) {
      this.db.close();
      throw new SandError(
        "unsupported",
        `the catalog ${path} has the format number ${found}, and this sand knows ${CATALOG_SCHEMA}. Run "sand update".`,
      );
    }
    // Format 2 (0.20.0): a name is not unique. A catalog of format 1 has "name TEXT NOT NULL UNIQUE": make the table
    // again with no UNIQUE (SQLite cannot drop a constraint). An older sand refuses format 2: with two sandboxes of one
    // name, its name lookup could select the wrong one.
    if (found < 2) {
      const table = this.db.query<{ sql: string }, []>(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sandboxes'`).get();
      if (table && /\bUNIQUE\b/i.test(table.sql)) {
        this.db.transaction(() => {
          this.db.exec(`ALTER TABLE sandboxes RENAME TO sandboxes_format1`);
          this.db.exec(table.sql.replace(/\s+UNIQUE\b/i, ""));
          this.db.exec(`INSERT INTO sandboxes SELECT * FROM sandboxes_format1`);
          this.db.exec(`DROP TABLE sandboxes_format1`);
        })();
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS sandboxes_by_name ON sandboxes (name, created_at)`);
    const columns = this.db.query<{ name: string }, []>(`PRAGMA table_info(sandboxes)`).all();
    const add = (name: string, type: string) => {
      if (!columns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE sandboxes ADD COLUMN ${name} ${type}`);
    };
    add("previous", "TEXT");
    add("image_version", "INTEGER");
    add("gateway", "TEXT");
    if (found !== CATALOG_SCHEMA) this.db.exec(`PRAGMA user_version = ${CATALOG_SCHEMA}`);
  }

  close(): void {
    this.db.close();
  }

  insert(record: SandboxRecord): void {
    this.db
      .query(
        `INSERT INTO sandboxes (id, name, project, state, generation, spec, placement, image_version, gateway, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.name,
        record.project,
        record.state,
        record.generation,
        JSON.stringify(record.spec),
        record.placement ? JSON.stringify(record.placement) : null,
        record.imageVersion,
        record.gateway,
        record.createdAt,
        record.updatedAt,
      );
  }

  update(record: SandboxRecord): void {
    this.db
      .query(
        `UPDATE sandboxes SET state = ?, generation = ?, spec = ?, placement = ?, workspace = ?, previous = ?, image_version = ?, gateway = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        record.state,
        record.generation,
        JSON.stringify(record.spec),
        record.placement ? JSON.stringify(record.placement) : null,
        record.workspaces.length > 0 ? JSON.stringify(record.workspaces) : null,
        record.previous ? JSON.stringify(record.previous) : null,
        record.imageVersion,
        record.gateway,
        record.updatedAt,
        record.id,
      );
  }

  delete(id: SandboxId): void {
    this.db.query(`DELETE FROM sandboxes WHERE id = ?`).run(id);
  }

  get(id: SandboxId): SandboxRecord | null {
    const row = this.db.query<SandboxRow, [string]>(`SELECT * FROM sandboxes WHERE id = ?`).get(id);
    return row ? toRecord(row) : null;
  }

  /** The newest sandbox with this name. */
  getByName(name: string): SandboxRecord | null {
    return this.byName(name)[0] ?? null;
  }

  /** The sandboxes with this name, the newest first (0.20.0: a name is not unique). */
  byName(name: string): SandboxRecord[] {
    return this.db
      .query<SandboxRow, [string]>(`SELECT * FROM sandboxes WHERE name = ? ORDER BY created_at DESC, rowid DESC`)
      .all(name)
      .map(toRecord);
  }

  /** The sandboxes whose ID starts with this text. */
  byIdPrefix(prefix: string): SandboxRecord[] {
    return this.db
      .query<SandboxRow, [string, number]>(`SELECT * FROM sandboxes WHERE substr(id, 1, ?2) = ?1`)
      .all(prefix, prefix.length)
      .map(toRecord);
  }

  list(): SandboxRecord[] {
    return this.db
      .query<SandboxRow, []>(`SELECT * FROM sandboxes ORDER BY created_at, id`)
      .all()
      .map(toRecord);
  }

  appendEvent(
    sandboxId: SandboxId,
    time: string,
    type: SandboxEventType,
    data: Record<string, unknown>,
  ): void {
    this.db
      .query(`INSERT INTO events (sandbox_id, time, type, data) VALUES (?, ?, ?, ?)`)
      .run(sandboxId, time, type, JSON.stringify(data));
  }

  events(sandboxId: SandboxId, afterSeq = 0): SandboxEvent[] {
    return this.db
      .query<EventRow, [string, number]>(
        `SELECT * FROM events WHERE sandbox_id = ? AND seq > ? ORDER BY seq`,
      )
      .all(sandboxId, afterSeq)
      .map((row) => ({
        seq: row.seq,
        sandboxId: row.sandbox_id,
        time: row.time,
        type: row.type as SandboxEventType,
        data: JSON.parse(row.data) as Record<string, unknown>,
      }));
  }
}

function toRecord(row: SandboxRow): SandboxRecord {
  return {
    id: row.id,
    name: row.name,
    project: row.project,
    state: row.state as SandboxState,
    generation: row.generation,
    spec: withProjectLabel(JSON.parse(row.spec) as SandboxSpec, row.project),
    placement: row.placement ? (JSON.parse(row.placement) as Placement) : null,
    previous: row.previous ? (JSON.parse(row.previous) as RollbackCopy) : null,
    imageVersion: row.image_version ?? null,
    gateway: row.gateway ?? null,
    workspaces: parseWorkspaces(row.workspace),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * A record from before 0.20.0 can have a project. Since 0.20.0 it is the plain label "project" (Sand gives it no
 * meaning); the record in the file stays as it is.
 */
function withProjectLabel(spec: SandboxSpec, project: string | null): SandboxSpec {
  const value = spec.project ?? project;
  if (!value || spec.labels?.project !== undefined) return spec;
  return { ...spec, labels: { ...spec.labels, project: value } };
}

/** An old record holds one object: a repository in /workspace itself. */
function parseWorkspaces(text: string | null): WorkspaceOrigin[] {
  if (!text) return [];
  const value = JSON.parse(text) as WorkspaceOrigin | WorkspaceOrigin[];
  return Array.isArray(value) ? value : [{ ...value, dir: WORKSPACE_DIR }];
}
