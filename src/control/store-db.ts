/**
 * The control store on a `Db` (sessions/db.ts): the same tables and the same SQL as SqliteStore (store.ts), on a remote
 * SQLite database over Hrana (db-libsql.ts, selected by SAND_DB_URL). SqliteStore stays the store of a local file.
 *
 * - Each write is one request. A write that is more than one statement (replaceSandboxToken, deleteSandbox,
 *   addActivity) is one `Db.write` batch: one write transaction on the server, all or nothing, as the bun:sqlite
 *   transaction of SqliteStore.
 * - The write order of the service (for example policyTokenNow in service.ts: the token, the pending rules, the cloud,
 *   the rules, the old token) is the order of its awaits; each write is committed before the next one starts.
 * - The session store must use the same `Db` instance (one write mutex for the process): serve.ts opens both.
 */
import type { Db, Statement } from "./sessions/db.ts";
import {
  MAX_ACTIVITY_ROWS, SCHEMA_STATEMENTS, connectionGrantValues, toActivity, toAudit, toComputer, toConnectionGrant, toCredential,
  toSandbox, toServiceGrant, toToken, toUsageSum, usageSumSql,
  type ActivityEntry, type ActivityInput, type AuditEntry, type AuditFilter, auditFilterSql, type ComputerRecord, type ComputerRow, type ConnectionGrant,
  type ConnectionGrantRow, type Credential, type CredentialRow, type NewNotification, type NotificationAttempt,
  type NotificationKind, type NotificationOutboxEntry, type RulesRecord, type SandboxEntry, type SandboxRow, type SandboxToken,
  type ServiceGrantRecord, type ServiceGrantRow, type Store, type TokenRow, type UsageEntry, type UsageQuery, type UsageSum,
  type UsageSumRow, type User, type UserAdmission,
} from "./store.ts";

/** The columns that a database of an older version lacks (as in openDatabase, store.ts). */
const ADDED_COLUMNS: [string, string][] = [
  ...["cloud", "identity", "credentials", "rules", "via", "labels", "created_at", "feeds"].map((column): [string, string] => ["sandboxes", column]),
  ["audit", "via"],
  ["usage", "via"],
  ["usage", "session_id"],
];

/**
 * Make the tables of the control store, and add the columns of the newer versions. Three round trips: the tables in
 * one batch, the columns in one read, the new columns and the backfill of `created_at` in one batch.
 */
export async function migrateControl(db: Db): Promise<void> {
  await db.write(SCHEMA_STATEMENTS.map((sql) => ({ sql })));
  const tables = [...new Set(ADDED_COLUMNS.map(([table]) => table))];
  const have = await db.all<{ tbl: string; name: string }>(
    `SELECT m.name AS tbl, p.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) p ` +
      `WHERE m.type = 'table' AND m.name IN (${tables.map(() => "?").join(", ")})`,
    ...tables,
  );
  const present = new Set(have.map((row) => `${row.tbl}.${row.name}`));
  await db.write([
    ...ADDED_COLUMNS.filter(([table, column]) => !present.has(`${table}.${column}`))
      .map(([table, column]): Statement => ({ sql: `ALTER TABLE ${table} ADD COLUMN ${column} TEXT` })),
    // 0.20.0 (names are not unique): the newest sandbox of a name needs the time of the create.
    { sql: "UPDATE sandboxes SET created_at = updated_at WHERE created_at IS NULL" },
  ]);
}

type NotificationRow = {
  id: string; owner: string; session_id: string; request_id: string | null; prompt_id: string | null; kind: string;
  due_at: string; attempts: number; sent_at: string | null; last_attempt_at: string | null; last_status: string | null;
  finished_at: string | null; dedupe_key: string; created_at: string; updated_at: string;
};

type AdmissionRow = { objectId: string; email: string; enabled: number; updatedAt: string };

export class DbStore implements Store {
  /** The store on `db`. Call `migrateControl(db)` first (serve.ts: `openDbStore`). */
  constructor(readonly db: Db) {}

  async close(): Promise<void> {
    await this.db.close();
  }

  /** One write statement; the count of the rows it changed. */
  private async change(sql: string, ...params: unknown[]): Promise<number> {
    const [result] = await this.db.write([{ sql, params }]);
    return result!.changes;
  }

  async upsertUser(user: User): Promise<void> {
    // This runs for each request of an engineer. Thus it writes only if a value is different.
    const current = await this.getUser(user.id);
    if (current && current.tenant === user.tenant && current.login === user.login) return;
    await this.change(
      "INSERT INTO users (id, tenant, login) VALUES (?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET tenant = excluded.tenant, login = excluded.login",
      user.id, user.tenant, user.login,
    );
  }

  async getUser(id: string): Promise<User | null> {
    return await this.db.get<User>("SELECT id, tenant, login FROM users WHERE id = ?", id);
  }

  async putAdmission(entry: UserAdmission): Promise<void> {
    await this.change(
      "INSERT INTO user_admissions (object_id, email, enabled, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (object_id) DO UPDATE SET email = excluded.email, enabled = excluded.enabled, " +
        "updated_at = excluded.updated_at",
      entry.objectId.toLowerCase(), entry.email, Number(entry.enabled), entry.updatedAt,
    );
  }

  async getAdmission(objectId: string): Promise<UserAdmission | null> {
    const row = await this.db.get<AdmissionRow>(
      "SELECT object_id AS objectId, email, enabled, updated_at AS updatedAt FROM user_admissions WHERE object_id = ?",
      objectId.toLowerCase(),
    );
    return row ? { ...row, enabled: Number(row.enabled) === 1 } : null;
  }

  async listAdmissions(): Promise<UserAdmission[]> {
    const rows = await this.db.all<AdmissionRow>(
      "SELECT object_id AS objectId, email, enabled, updated_at AS updatedAt FROM user_admissions ORDER BY object_id",
    );
    return rows.map((row) => ({ ...row, enabled: Number(row.enabled) === 1 }));
  }

  async putCredential(c: Credential): Promise<void> {
    await this.change(
      "INSERT INTO credentials (user_id, provider, sealed, status, refresh_at, last_error, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, provider) DO UPDATE SET " +
        "sealed = excluded.sealed, status = excluded.status, refresh_at = excluded.refresh_at, " +
        "last_error = excluded.last_error, updated_at = excluded.updated_at",
      c.userId, c.provider, c.sealed, c.status, c.refreshAt, c.lastError, c.updatedAt,
    );
  }

  async getCredential(userId: string, provider: string): Promise<Credential | null> {
    const row = await this.db.get<CredentialRow>("SELECT * FROM credentials WHERE user_id = ? AND provider = ?", userId, provider);
    return row ? toCredential(row) : null;
  }

  async listCredentials(userId: string): Promise<Credential[]> {
    return (await this.db.all<CredentialRow>("SELECT * FROM credentials WHERE user_id = ? ORDER BY provider", userId)).map(toCredential);
  }

  async deleteCredential(userId: string, provider: string): Promise<boolean> {
    return (await this.change("DELETE FROM credentials WHERE user_id = ? AND provider = ?", userId, provider)) > 0;
  }

  async dueCredentials(now: string, limit: number): Promise<Credential[]> {
    const rows = await this.db.all<CredentialRow>(
      "SELECT * FROM credentials WHERE status = 'ok' AND refresh_at IS NOT NULL AND refresh_at <= ? ORDER BY refresh_at LIMIT ?",
      now, limit,
    );
    return rows.map(toCredential);
  }

  async enqueueNotification(entry: NewNotification): Promise<boolean> {
    const changes = await this.change(
      "INSERT OR IGNORE INTO notifications (id, owner, session_id, request_id, prompt_id, kind, due_at, attempts, " +
        "sent_at, last_attempt_at, last_status, finished_at, dedupe_key, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?)",
      entry.id, entry.owner, entry.sessionId, entry.requestId, entry.promptId, entry.kind, entry.dueAt, entry.dedupeKey,
      entry.createdAt, entry.updatedAt,
    );
    return changes > 0;
  }

  async dueNotifications(now: string, limit: number): Promise<NotificationOutboxEntry[]> {
    const rows = await this.db.all<NotificationRow>(
      "SELECT * FROM notifications WHERE finished_at IS NULL AND due_at <= ? ORDER BY due_at, created_at LIMIT ?",
      now, limit,
    );
    return rows.map((row) => ({
      id: row.id, owner: row.owner, sessionId: row.session_id, requestId: row.request_id, promptId: row.prompt_id,
      kind: row.kind as NotificationKind, dueAt: row.due_at, attempts: Number(row.attempts), sentAt: row.sent_at,
      lastAttemptAt: row.last_attempt_at, lastStatus: row.last_status, finishedAt: row.finished_at,
      dedupeKey: row.dedupe_key, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  async updateNotificationAttempt(entry: NotificationAttempt): Promise<void> {
    await this.change(
      "UPDATE notifications SET attempts = ?, due_at = ?, sent_at = ?, last_attempt_at = ?, last_status = ?, " +
        "finished_at = ?, updated_at = ? WHERE id = ?",
      entry.attempts, entry.dueAt, entry.sentAt, entry.lastAttemptAt, entry.lastStatus, entry.finishedAt, entry.updatedAt, entry.id,
    );
  }

  async notificationAttempts(owner: string, since: string): Promise<{ count: number; oldestAt: string | null }> {
    const row = (await this.db.get<{ count: number; oldest_at: string | null }>(
      "SELECT COUNT(*) AS count, MIN(last_attempt_at) AS oldest_at FROM notifications WHERE owner = ? AND last_attempt_at >= ?",
      owner, since,
    ))!;
    return { count: Number(row.count), oldestAt: row.oldest_at };
  }

  async lastNotificationError(owner: string): Promise<string | null> {
    const row = await this.db.get<{ last_status: string }>(
      "SELECT last_status FROM notifications WHERE owner = ? AND last_status IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
      owner,
    );
    return row && !row.last_status.startsWith("2") ? row.last_status : null;
  }

  async putSandboxToken(t: SandboxToken): Promise<void> {
    await this.change(
      "INSERT INTO sandbox_tokens (hash, user_id, sandbox_id, parent_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)",
      t.hash, t.userId, t.sandboxId, t.parentHash, t.createdAt, t.revokedAt,
    );
  }

  async getSandboxToken(hash: string): Promise<SandboxToken | null> {
    const row = await this.db.get<TokenRow>("SELECT * FROM sandbox_tokens WHERE hash = ?", hash);
    return row ? toToken(row) : null;
  }

  async revokeSandbox(userId: string, sandboxId: string, at: string): Promise<number> {
    // The recursive query follows the parent links, thus it finds each child. It is in the subquery, not before the
    // UPDATE: sqliteless (sha-f455684) counts 0 changed rows for a statement that starts with WITH (the rows change).
    return await this.change(
      "UPDATE sandbox_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND hash IN (" +
        "WITH RECURSIVE tree (hash) AS (" +
        "SELECT hash FROM sandbox_tokens WHERE user_id = ? AND sandbox_id = ? " +
        "UNION SELECT t.hash FROM sandbox_tokens t JOIN tree ON t.parent_hash = tree.hash) " +
        "SELECT hash FROM tree)",
      at, userId, sandboxId,
    );
  }

  async replaceSandboxToken(hash: string, next: string | null, at: string): Promise<number> {
    // One batch: the children move to the new token and the old one is revoked, or neither.
    const statements: Statement[] = [];
    if (next !== null) statements.push({ sql: "UPDATE sandbox_tokens SET parent_hash = ? WHERE parent_hash = ?", params: [next, hash] });
    statements.push({ sql: "UPDATE sandbox_tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL", params: [at, hash] });
    const results = await this.db.write(statements);
    return results[results.length - 1]!.changes;
  }

  async putSandbox(e: SandboxEntry): Promise<void> {
    await this.change(
      "INSERT INTO sandboxes (user_id, sandbox_id, name, backend, location, endpoint, state, command, updated_at, cloud, identity, credentials, via, labels, created_at, feeds) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO UPDATE SET " +
        "name = excluded.name, backend = excluded.backend, location = excluded.location, endpoint = excluded.endpoint, " +
        "state = excluded.state, command = excluded.command, updated_at = excluded.updated_at, cloud = excluded.cloud, " +
        "identity = excluded.identity, credentials = excluded.credentials, " +
        // An entry with no labels keeps the labels of the row; the time of the create never changes.
        "labels = COALESCE(excluded.labels, sandboxes.labels), created_at = COALESCE(sandboxes.created_at, excluded.created_at), " +
        // An entry with no feed selection keeps the selection of the row.
        "feeds = COALESCE(excluded.feeds, sandboxes.feeds)",
      e.userId, e.sandboxId, e.name, e.backend, e.location, e.endpoint, e.state,
      e.command ? JSON.stringify(e.command) : null, e.updatedAt, e.cloud ? JSON.stringify(e.cloud) : null, e.identity,
      e.credentialsOutside ? "outside" : null, e.via ?? null, e.labels ? JSON.stringify(e.labels) : null, e.createdAt ?? e.updatedAt,
      e.feeds ? JSON.stringify(e.feeds) : null,
    );
  }

  async getSandbox(userId: string, sandboxId: string): Promise<SandboxEntry | null> {
    const row = await this.db.get<SandboxRow>("SELECT * FROM sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
    return row ? toSandbox(row) : null;
  }

  async listSandboxes(userId: string): Promise<SandboxEntry[]> {
    const rows = await this.db.all<SandboxRow>("SELECT * FROM sandboxes WHERE user_id = ? ORDER BY name, created_at DESC, sandbox_id", userId);
    return rows.map(toSandbox);
  }

  async deleteSandbox(userId: string, sandboxId: string): Promise<boolean> {
    // The activity rows live as long as the record (docs/research/notes-sandbox-activity-timeline.md, section 6).
    const [, deleted] = await this.db.write([
      { sql: "DELETE FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ?", params: [userId, sandboxId] },
      { sql: "DELETE FROM sandboxes WHERE user_id = ? AND sandbox_id = ?", params: [userId, sandboxId] },
    ]);
    return deleted!.changes > 0;
  }

  async clearSandboxVia(userId: string, sandboxId: string): Promise<void> {
    await this.change("UPDATE sandboxes SET via = NULL WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
  }

  async setSandboxLabels(userId: string, sandboxId: string, labels: Record<string, string>): Promise<boolean> {
    return (await this.change("UPDATE sandboxes SET labels = ? WHERE user_id = ? AND sandbox_id = ?", JSON.stringify(labels), userId, sandboxId)) > 0;
  }

  async setSandboxRules(userId: string, sandboxId: string, rules: RulesRecord | null): Promise<void> {
    await this.change("UPDATE sandboxes SET rules = ? WHERE user_id = ? AND sandbox_id = ?", rules ? JSON.stringify(rules) : null, userId, sandboxId);
  }

  async dueSandboxRules(backend: string, before: string, limit: number): Promise<{ userId: string; sandboxId: string }[]> {
    // Rules with no end time come first (COALESCE ''): the move away from the sandbox token in a policy.
    const rows = await this.db.all<{ user_id: string; sandbox_id: string }>(
      "SELECT user_id, sandbox_id FROM sandboxes WHERE backend = ? AND state = 'running' AND rules IS NOT NULL " +
        "AND json_extract(rules, '$.ref') <> 'local' " +
        "AND COALESCE(json_extract(rules, '$.expiresAt'), '') <= ? " +
        "ORDER BY COALESCE(json_extract(rules, '$.expiresAt'), ''), user_id, sandbox_id LIMIT ?",
      backend, before, limit,
    );
    return rows.map((row) => ({ userId: row.user_id, sandboxId: row.sandbox_id }));
  }

  async addActivity(entry: ActivityInput): Promise<number> {
    // One batch, one write transaction: the next number cannot be taken between the read and the insert. The DELETE
    // reads the new number in SQL (the batch cannot pass the RETURNING value to the next statement).
    const [inserted] = await this.db.write([
      {
        sql:
          "INSERT INTO sandbox_activity (user_id, sandbox_id, seq, at, type, data) " +
          "SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? RETURNING seq",
        params: [entry.userId, entry.sandboxId, entry.at, entry.type, JSON.stringify(entry.data), entry.userId, entry.sandboxId],
      },
      {
        sql:
          "DELETE FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? AND seq <= " +
          "(SELECT MAX(seq) FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ?) - ?",
        params: [entry.userId, entry.sandboxId, entry.userId, entry.sandboxId, MAX_ACTIVITY_ROWS],
      },
    ]);
    return Number((inserted!.rows[0] as { seq: number }).seq);
  }

  async listActivity(userId: string, sandboxId: string, after: number, limit: number): Promise<ActivityEntry[]> {
    const rows = await this.db.all<{ seq: number; at: string; type: string; data: string }>(
      "SELECT seq, at, type, data FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? AND seq > ? ORDER BY seq LIMIT ?",
      userId, sandboxId, after, limit,
    );
    return rows.map(toActivity);
  }

  async audit(entry: AuditEntry): Promise<void> {
    await this.change(
      "INSERT INTO audit (at, actor, action, detail, via) VALUES (?, ?, ?, ?, ?)",
      entry.at, entry.actor, entry.action, JSON.stringify(entry.detail), entry.via ?? null,
    );
  }

  async findAudit(filter: AuditFilter): Promise<AuditEntry[]> {
    const { sql, args } = auditFilterSql(filter);
    const rows = await this.db.all<{ at: string; actor: string; action: string; detail: string; via: string | null }>(sql, ...args);
    return rows.map(toAudit);
  }

  async listAudit(limit: number): Promise<AuditEntry[]> {
    const rows = await this.db.all<{ at: string; actor: string; action: string; detail: string; via: string | null }>(
      "SELECT at, actor, action, detail, via FROM audit ORDER BY seq DESC LIMIT ?",
      limit,
    );
    return rows.map(toAudit);
  }

  async addUsage(u: UsageEntry): Promise<void> {
    await this.change(
      "INSERT INTO usage (at, user_id, sandbox_id, provider, model, input, output, cache_read, cache_write, cost_usd, via, session_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      u.at, u.userId, u.sandboxId, u.provider, u.model, u.input, u.output, u.cacheRead, u.cacheWrite, u.costUsd, u.via ?? null, u.sessionId ?? null,
    );
  }

  async sumUsage(userId: string, since: string, query: UsageQuery = {}): Promise<UsageSum[]> {
    const { sql, params } = usageSumSql(userId, since, query);
    return (await this.db.all<UsageSumRow>(sql, ...params)).map(toUsageSum);
  }

  async putServiceGrant(userId: string, appId: string, at: string): Promise<ServiceGrantRecord> {
    await this.change(
      "INSERT INTO service_grants (user_id, app_id, created_at, revoked_at) VALUES (?, ?, ?, NULL) " +
        "ON CONFLICT (user_id, app_id) DO UPDATE SET created_at = excluded.created_at, revoked_at = NULL",
      userId, appId, at,
    );
    return { userId, appId, createdAt: at, revokedAt: null };
  }

  async getServiceGrant(userId: string, appId: string): Promise<ServiceGrantRecord | null> {
    const row = await this.db.get<ServiceGrantRow>("SELECT * FROM service_grants WHERE user_id = ? AND app_id = ?", userId, appId);
    return row ? toServiceGrant(row) : null;
  }

  async listServiceGrants(userId: string): Promise<ServiceGrantRecord[]> {
    return (await this.db.all<ServiceGrantRow>("SELECT * FROM service_grants WHERE user_id = ? ORDER BY app_id", userId)).map(toServiceGrant);
  }

  async revokeServiceGrant(userId: string, appId: string, at: string): Promise<boolean> {
    return (await this.change("UPDATE service_grants SET revoked_at = ? WHERE user_id = ? AND app_id = ? AND revoked_at IS NULL", at, userId, appId)) > 0;
  }

  async putComputer(computer: ComputerRecord): Promise<void> {
    await this.change(
      "INSERT INTO computers (id, user_id, name, endpoint, token_hash, platform, version, created_at, last_seen_at, revoked_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, endpoint = excluded.endpoint, " +
        "token_hash = excluded.token_hash, platform = excluded.platform, version = excluded.version, " +
        "last_seen_at = excluded.last_seen_at, revoked_at = excluded.revoked_at",
      computer.id, computer.userId, computer.name, computer.endpoint, computer.tokenHash, computer.platform, computer.version,
      computer.createdAt, computer.lastSeenAt, computer.revokedAt,
    );
  }

  async getComputer(id: string): Promise<ComputerRecord | null> {
    const row = await this.db.get<ComputerRow>("SELECT * FROM computers WHERE id = ?", id);
    return row ? toComputer(row) : null;
  }

  async computerByToken(tokenHash: string): Promise<ComputerRecord | null> {
    const row = await this.db.get<ComputerRow>("SELECT * FROM computers WHERE token_hash = ?", tokenHash);
    return row ? toComputer(row) : null;
  }

  async listComputers(userId: string, options: { revoked?: boolean } = {}): Promise<ComputerRecord[]> {
    const where = options.revoked ? "" : " AND revoked_at IS NULL";
    return (await this.db.all<ComputerRow>(`SELECT * FROM computers WHERE user_id = ?${where} ORDER BY created_at, rowid`, userId)).map(toComputer);
  }

  async touchComputer(id: string, at: string, version: string, platform: string): Promise<void> {
    await this.change("UPDATE computers SET last_seen_at = ?, version = ?, platform = ? WHERE id = ?", at, version, platform, id);
  }

  async revokeComputer(id: string, at: string): Promise<boolean> {
    return (await this.change("UPDATE computers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", at, id)) > 0;
  }

  async addComputerSandbox(computerId: string, userId: string, sandboxId: string): Promise<void> {
    await this.change(
      "INSERT INTO computer_sandboxes (user_id, sandbox_id, computer_id) VALUES (?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO NOTHING",
      userId, sandboxId, computerId,
    );
  }

  async computerOfSandbox(userId: string, sandboxId: string): Promise<string | null> {
    const row = await this.db.get<{ computer_id: string }>("SELECT computer_id FROM computer_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
    return row?.computer_id ?? null;
  }

  async sandboxesOfComputer(computerId: string): Promise<string[]> {
    return (await this.db.all<{ sandbox_id: string }>("SELECT sandbox_id FROM computer_sandboxes WHERE computer_id = ?", computerId)).map((row) => row.sandbox_id);
  }

  async removeComputerSandbox(userId: string, sandboxId: string): Promise<void> {
    await this.change("DELETE FROM computer_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
  }

  async liveComputerOfEndpoint(endpoint: string): Promise<ComputerRecord | null> {
    const row = await this.db.get<ComputerRow>("SELECT * FROM computers WHERE endpoint = ? AND revoked_at IS NULL", endpoint);
    return row ? toComputer(row) : null;
  }

  async computerSandboxes(userId: string): Promise<Record<string, string>> {
    const rows = await this.db.all<{ sandbox_id: string; computer_id: string }>("SELECT sandbox_id, computer_id FROM computer_sandboxes WHERE user_id = ?", userId);
    return Object.fromEntries(rows.map((row) => [row.sandbox_id, row.computer_id]));
  }

  async putConnectionGrant(grant: ConnectionGrant): Promise<void> {
    await this.change(
      "INSERT INTO connection_grants (id, user_id, kind, source_sandbox_id, source_docker_host, source_port, audience_kind, " +
        "audience_id, source_endpoint, audience_endpoint, created_at, expires_at, revoked_at, end_reason) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET " +
        "source_docker_host = excluded.source_docker_host, source_port = excluded.source_port, " +
        "source_endpoint = excluded.source_endpoint, audience_endpoint = excluded.audience_endpoint, " +
        "expires_at = excluded.expires_at, revoked_at = excluded.revoked_at, end_reason = excluded.end_reason",
      ...connectionGrantValues(grant),
    );
  }

  async getConnectionGrant(id: string): Promise<ConnectionGrant | null> {
    const row = await this.db.get<ConnectionGrantRow>("SELECT * FROM connection_grants WHERE id = ?", id);
    return row ? toConnectionGrant(row) : null;
  }

  async openConnectionGrants(userId?: string, sandboxId?: string): Promise<ConnectionGrant[]> {
    // Oldest first; a tie of `created_at` (one millisecond) goes to the insert order, never the random ID.
    const order = " ORDER BY created_at, rowid";
    if (userId === undefined) {
      return (await this.db.all<ConnectionGrantRow>(`SELECT * FROM connection_grants WHERE revoked_at IS NULL${order}`)).map(toConnectionGrant);
    }
    if (sandboxId === undefined) {
      return (await this.db.all<ConnectionGrantRow>(`SELECT * FROM connection_grants WHERE revoked_at IS NULL AND user_id = ?${order}`, userId))
        .map(toConnectionGrant);
    }
    const rows = await this.db.all<ConnectionGrantRow>(
      "SELECT * FROM connection_grants WHERE revoked_at IS NULL AND user_id = ? " +
        `AND (source_sandbox_id = ? OR (audience_kind = 'sandbox' AND audience_id = ?))${order}`,
      userId, sandboxId, sandboxId,
    );
    return rows.map(toConnectionGrant);
  }

  async revokeConnectionGrant(id: string, at: string, reason: string): Promise<boolean> {
    return (await this.change("UPDATE connection_grants SET revoked_at = ?, end_reason = ? WHERE id = ? AND revoked_at IS NULL", at, reason, id)) > 0;
  }
}

/** The control store on `db`, with its tables made. The session store must use the same `db` (sessions/open.ts). */
export async function openDbStore(db: Db): Promise<DbStore> {
  await migrateControl(db);
  return new DbStore(db);
}
