/**
 * The session tables (docs/ui-architecture.md, section 6), on SQLite. The text index uses FTS5.
 */
import type { Db } from "./db.ts";

const COMMON = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
    owner_user_id TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS projects_personal ON projects (owner_user_id) WHERE kind = 'personal'`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, owner_user_id TEXT NOT NULL,
    visibility TEXT NOT NULL, mode TEXT NOT NULL, source TEXT NOT NULL, harness TEXT NOT NULL,
    status TEXT NOT NULL, status_version INTEGER NOT NULL, attention TEXT NOT NULL,
    current_sandbox_id TEXT, backend TEXT NOT NULL, capabilities TEXT NOT NULL, native TEXT, config TEXT,
    native_key TEXT, payer TEXT, agent_identity TEXT,
    last_seq INTEGER NOT NULL, last_turn_end_seq INTEGER NOT NULL, bridge_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS sessions_owner ON sessions (owner_user_id, updated_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sessions_native ON sessions (owner_user_id, native_key) WHERE native_key IS NOT NULL`,
  // One chat session for each sandbox. The terminal session of a sandbox (syncTerminals) is not in the index.
  // The first index (sessions_sandbox) also held the terminal sessions; no release has it.
  `DROP INDEX IF EXISTS sessions_sandbox`,
  // 0.9.6: scoped by owner, like every lookup of the chat session of a sandbox (chatSessionOnSandbox). The first form
  // was unique on the sandbox alone: drop it (idempotent) and make the new one.
  `DROP INDEX IF EXISTS sessions_chat_sandbox`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sessions_chat_owner_sandbox ON sessions (owner_user_id, current_sandbox_id) WHERE current_sandbox_id IS NOT NULL AND mode = 'chat'`,
  `CREATE TABLE IF NOT EXISTS session_repositories (
    session_id TEXT NOT NULL, position INTEGER NOT NULL, repo TEXT NOT NULL, base_branch TEXT, branch TEXT,
    base_sha TEXT, head_sha TEXT, PRIMARY KEY (session_id, position))`,
  // 0.9.6: the repositories that a sandbox has, as its owner declared them (the CLI --from remotes, the web clone
  // choice). ONLY the owner's declarations: a new session of the sandbox inherits them, so they are trusted like
  // session_repositories (the GitHub authorization reads that table). Scoped by user: a sandbox ID alone is no key.
  // Keys only (src/contract/repo.ts): never a URL with a credential.
  `CREATE TABLE IF NOT EXISTS sandbox_repositories (
    user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, position INTEGER NOT NULL, repo TEXT NOT NULL, base_branch TEXT,
    PRIMARY KEY (user_id, sandbox_id, position))`,
  // 0.9.6: the repositories that the bridge in the sandbox REPORTED (display only). The agent controls this data, so
  // no server code may trust it: it is not read by the GitHub authorization, and no new session inherits it. The
  // session list shows it only for a session that has no repository of its owner. (A separate table, not a column of
  // session_repositories, so that the trusted table keeps its meaning and an old database needs no ALTER TABLE.)
  `CREATE TABLE IF NOT EXISTS session_reported_repositories (
    session_id TEXT NOT NULL, position INTEGER NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (session_id, position))`,
  // R13 (docs/repositories-design.md, section 4): the repositories that the Git proxy saw a sandbox read (a
  // `git-upload-pack` that worked), one row for each sandbox of a person, host and key, with the first and the last
  // time. Keys only: never a URL, a token, a file or a commit. NOT a grant: no authorization reads it. A delete of
  // the sandbox removes its rows. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS sandbox_git_reads (
    user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, host TEXT NOT NULL, repo TEXT NOT NULL,
    first_at TEXT NOT NULL, last_at TEXT NOT NULL, PRIMARY KEY (user_id, sandbox_id, host, repo))`,
  // R13: the keys of sandbox_git_reads that a session got ("used"), in the order of the first read. Display,
  // grouping and search only, like session_reported_repositories: no authorization reads it.
  `CREATE TABLE IF NOT EXISTS session_used_repositories (
    session_id TEXT NOT NULL, position INTEGER NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (session_id, position))`,
  // Slice A2 of docs/repository-approvals.md (section 6.6): a pending request of a sandbox for a repository outside the
  // repository list of the deployment, and the Git grants (an approval, a selection at creation, the migration of
  // the owned keys). Keys only (the lower-case key with its host): never a URL, a token or a file. NOT the reads of
  // R13: no grant comes from sandbox_git_reads. New tables: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS git_access_requests (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, repo TEXT NOT NULL, access TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, grant_id TEXT)`,
  `CREATE INDEX IF NOT EXISTS git_access_requests_sandbox ON git_access_requests (user_id, sandbox_id, status)`,
  `CREATE INDEX IF NOT EXISTS git_access_requests_open ON git_access_requests (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS sandbox_git_grants (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, sandbox_id TEXT, repo TEXT NOT NULL, access TEXT NOT NULL,
    via TEXT NOT NULL, granted_by TEXT NOT NULL, request_id TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    revoked_at TEXT, end_reason TEXT)`,
  `CREATE INDEX IF NOT EXISTS sandbox_git_grants_sandbox ON sandbox_git_grants (user_id, sandbox_id, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS sandbox_git_grants_live ON sandbox_git_grants (revoked_at, expires_at)`,
  // The one-time data migrations of the session store: a row is the mark that the migration ran.
  `CREATE TABLE IF NOT EXISTS store_migrations (name TEXT PRIMARY KEY, at TEXT NOT NULL)`,
  // Opaque labels of a session (docs/control-plane.md, "Session labels"). Sand stores and filters them; it does not
  // read their meaning. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_labels (
    session_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (session_id, key))`,
  `CREATE INDEX IF NOT EXISTS session_labels_kv ON session_labels (key, value)`,
  `CREATE TABLE IF NOT EXISTS session_participants (
    session_id TEXT NOT NULL, principal TEXT NOT NULL, role TEXT NOT NULL, joined_at TEXT NOT NULL,
    last_read_seq INTEGER NOT NULL, PRIMARY KEY (session_id, principal))`,
  `CREATE TABLE IF NOT EXISTS prompts (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, author TEXT NOT NULL, source TEXT NOT NULL,
    content TEXT NOT NULL, intent TEXT NOT NULL, client_request_id TEXT NOT NULL, status TEXT NOT NULL,
    error TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS prompts_request ON prompts (session_id, client_request_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS prompts_processing ON prompts (session_id) WHERE status = 'processing'`,
  `CREATE INDEX IF NOT EXISTS prompts_queue ON prompts (session_id, status, created_at)`,
  // The shared claim prevents control-plane replicas from issuing duplicate cloud keep-alives.
  `CREATE TABLE IF NOT EXISTS session_keepalives (
    owner_user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, last_keep_alive BIGINT NOT NULL,
    PRIMARY KEY (owner_user_id, sandbox_id))`,
  `CREATE TABLE IF NOT EXISTS events (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL,
    item_id TEXT, prompt_id TEXT, actor TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, seq))`,
  `CREATE TABLE IF NOT EXISTS items (
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL, prompt_id TEXT,
    first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (session_id, item_id))`,
  `CREATE INDEX IF NOT EXISTS items_order ON items (session_id, first_seq)`,
  `CREATE TABLE IF NOT EXISTS requests (
    session_id TEXT NOT NULL, id TEXT NOT NULL, prompt_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL,
    status TEXT NOT NULL, resolved_by TEXT, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT, delivered_at TEXT,
    PRIMARY KEY (session_id, id))`,
  `CREATE TABLE IF NOT EXISTS command_receipts (
    session_id TEXT NOT NULL, client_request_id TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, client_request_id))`,
  // The model that the person selected (0.9.3). A separate table, thus an old database needs no ALTER TABLE.
  // `status`: pending (not sent or no answer yet), applied (the harness accepted it), rejected (the harness refused it).
  `CREATE TABLE IF NOT EXISTS session_model_choice (
    session_id TEXT PRIMARY KEY, model TEXT NOT NULL, status TEXT NOT NULL, error TEXT, command_id TEXT,
    updated_at TEXT NOT NULL)`,
  // The tool-approval mode selected for a session. A separate table keeps it across adapter config updates.
  `CREATE TABLE IF NOT EXISTS session_approval_mode (
    session_id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, error TEXT, command_id TEXT,
    updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS import_parts (
    session_id TEXT NOT NULL, offset_start INTEGER NOT NULL, offset_end INTEGER NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, offset_start))`,
  // Service-facing status events and their global monotonic cursor. The cursor row also records retention pruning.
  `CREATE TABLE IF NOT EXISTS service_event_state (
    id INTEGER PRIMARY KEY, cursor BIGINT NOT NULL, pruned_through BIGINT NOT NULL)`,
  `INSERT INTO service_event_state (id, cursor, pruned_through) VALUES (1, 0, 0) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS service_events (
    cursor BIGINT PRIMARY KEY, via TEXT NOT NULL, session_id TEXT NOT NULL, type TEXT NOT NULL,
    prompt_id TEXT, status TEXT, error_code TEXT, labels TEXT NOT NULL, at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS service_events_via_cursor ON service_events (via, cursor)`,
  `CREATE INDEX IF NOT EXISTS service_events_at ON service_events (at, cursor)`,
  // The checkpoints of a session (docs/session-state.md, section 3). The manifest names the files in the session
  // file store. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_checkpoints (
    session_id TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, bridge_seq INTEGER NOT NULL, sandbox_id TEXT,
    manifest TEXT NOT NULL, PRIMARY KEY (session_id, id))`,
  `CREATE INDEX IF NOT EXISTS session_checkpoints_at ON session_checkpoints (session_id, at)`,
  // The sandboxes that their owner archived (the archive of a session of the sandbox). The list then shows no session
  // of the sandbox: syncTerminals makes no terminal session for it. A restore, "sand start", or a delete removes the
  // row. Scoped by user: a sandbox ID alone is no key. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS archived_sandboxes (
    user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, sandbox_id))`,
  // S5 (docs/control-plane.md, "Session deadline and turn limit"): the limits of a session that the control plane
  // enforces. `deadline_at`: the absolute end (ISO 8601), kept so that a restart of the control plane still ends the
  // session. `turns`: the model requests of the agent so far. `ended_reason` and `ended_at`: the end at a limit. Only a
  // session made with `limits` has a row. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_limits (
    session_id TEXT PRIMARY KEY, deadline_at TEXT, max_turns INTEGER, turns INTEGER NOT NULL DEFAULT 0,
    ended_reason TEXT, ended_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS session_limits_deadline ON session_limits (ended_at, deadline_at)`,
  // R-15 (docs/git.md, "The policy of a session"): the Git and pull-request policy of a sandbox, from the create call of
  // the session that made it. The Git proxy and the relay read it by the sandbox; the session shows it. Written with
  // the session; a later update (S7, PATCH of the session) can only narrow it. Scoped by user: a sandbox ID alone is
  // no key. A new table: no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS sandbox_policies (
    user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, git TEXT, branch_prefix TEXT, pull_request TEXT,
    session_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, sandbox_id))`,
  // E6 (docs/elicitation.md, section 3.4): who learns of a question of the agent first, and who may answer it. `route`:
  // `parent`, `human` or `off`. `escalate_after_seconds`: the open request escalates to the owner after it (route
  // `parent` only); null: no timer. `parent`: the principal that made the session (`user:<oid>` or `service:<app ID>`).
  // A session with no row is from before E6 (`questionsOf`). A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_questions (
    session_id TEXT PRIMARY KEY, route TEXT NOT NULL, escalate_after_seconds INTEGER, parent TEXT, updated_at TEXT NOT NULL)`,
  // E8a (docs/elicitation.md, section 3.5): a parked session. The prompt `prompt_id` waits for the answers of
  // `request_ids` (JSON); `checkpoint_id` is the checkpoint of the park, `process` the harness process that stopped, and
  // `resume_command_id` the command ID of the continuation (the bridge runs it one time). The row goes when the
  // continuation starts or the prompt ends. A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_parks (
    session_id TEXT PRIMARY KEY, prompt_id TEXT NOT NULL, request_ids TEXT NOT NULL, checkpoint_id TEXT, process INTEGER,
    resume_command_id TEXT NOT NULL, at TEXT NOT NULL)`,
  // The pull requests of a session (docs/git.md, "The pull requests of a session"): the relay saw the answer of the Git
  // host to a create tool call. One row for each session, repository and number; a later update changes `head`,
  // `base`, `draft` and `updated_at`. `draft`: 1, 0 or null (not known). A new table: an old database needs no ALTER TABLE.
  `CREATE TABLE IF NOT EXISTS session_pull_requests (
    session_id TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, host TEXT NOT NULL, sandbox_id TEXT NOT NULL,
    url TEXT NOT NULL, head TEXT, base TEXT, draft INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, repository, number))`,
];

const SQLITE_TEXT = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS item_text USING fts5(
    session_id UNINDEXED, item_id UNINDEXED, kind UNINDEXED, text, tokenize = 'unicode61')`,
];

/** The columns that a database of an older version lacks: table, column, type. */
const ADDED_COLUMNS: [string, string, string][] = [
  // Service callers (docs/service-callers.md): the app ID of the service that made the session. Null: the owner.
  // The time of the last checkpoint (docs/session-state.md): the "Saved at" of the session.
  // The actor of the current turn (docs/agent-host.md, section 5): the author of the running prompt.
  // The chain of services of a session of an agent host with `x-via` (docs/agent-host.md, section 15): principals,
  // comma-separated, the origin first and the host last. Null: no chain.
  ["sessions", "via", "TEXT"], ["sessions", "last_checkpoint_at", "TEXT"], ["sessions", "turn_actor", "TEXT"], ["sessions", "via_chain", "TEXT"],
  // The Switchboard profile of the session (`switchboardProfile` of the create call), fixed for its life; the relay
  // sends it as `x-sand-profile`. Null: none.
  ["sessions", "switchboard_profile", "TEXT"],
  // The `bridgeSeq` of a bridge event (docs/session-state.md, section 5): a restore gives the tool calls after the
  // checkpoint. Null for the events of the control plane and for the bridge events before this column.
  ["events", "bridge_seq", "INTEGER"],
  // The feeds of the policy of a sandbox (docs/package-feeds.md, section 5.2) and its repositories (S7, docs/git.md):
  // JSON lists. Null: no limit.
  ["sandbox_policies", "feeds", "TEXT"], ["sandbox_policies", "repositories", "TEXT"],
  // E2: the time the bridge got the answer. E6: `escalate_at`, the due time of the escalate timer (a restart keeps it),
  // and `escalated_at`, the time of the escalation (by the parent or by the timer).
  ["requests", "delivered_at", "TEXT"], ["requests", "escalate_at", "TEXT"], ["requests", "escalated_at", "TEXT"],
  // E4 (docs/elicitation.md, section 3.2): the request of a `request.*` row of the service event feed. Null: another row.
  // The pull request of a `pull_request.opened` row (JSON). Null: another row.
  ["service_events", "request_id", "TEXT"], ["service_events", "request_kind", "TEXT"], ["service_events", "pull_request", "TEXT"],
];

/**
 * Make the tables, and add the columns that an older database lacks. Three round trips on a remote database: the
 * tables in one write batch, the columns of the changed tables in one read, the new columns in one write batch.
 * Idempotent: SQLite has no ADD COLUMN IF NOT EXISTS, thus it reads the columns first.
 */
export async function migrate(db: Db): Promise<void> {
  await db.write([...COMMON, ...SQLITE_TEXT].map((sql) => ({ sql })));
  const tables = [...new Set(ADDED_COLUMNS.map(([table]) => table))];
  const have = await db.all<{ tbl: string; name: string }>(
    `SELECT m.name AS tbl, p.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) p ` +
      `WHERE m.type = 'table' AND m.name IN (${tables.map(() => "?").join(", ")})`,
    ...tables,
  );
  const present = new Set(have.map((row) => `${row.tbl}.${row.name}`));
  await db.write([
    ...ADDED_COLUMNS.filter(([table, column]) => !present.has(`${table}.${column}`))
      .map(([table, column, type]) => ({ sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${type}` })),
    { sql: "CREATE INDEX IF NOT EXISTS requests_escalate ON requests (escalate_at) WHERE status = 'open' AND escalated_at IS NULL AND escalate_at IS NOT NULL" },
  ]);
}
