import type { FeedSelection } from "../contract/feeds.ts";
import type { McpLayerEntry } from "../client/mcp-servers.ts";
import { Database } from "bun:sqlite";
import type { EgressPolicy, ResourceLimits } from "../contract/types.ts";

/**
 * The data of the control plane.
 *
 * The service uses only this interface. The store is SQLite: one local file,
 * or one writer and many readers with the handoff library (`src/handoff`),
 * which Litestream keeps in Blob Storage.
 */

export interface User {
  /** The Entra object ID. */
  id: string;
  tenant: string;
  /** Sign-in name, for people to read. It is not an identifier. */
  login: string;
}

/** Durable admission override. A disabled entry is retained, not deleted. */
export interface UserAdmission {
  objectId: string;
  /** A display label only; authentication uses objectId. */
  email: string;
  enabled: boolean;
  updatedAt: string;
}

export type CredentialStatus = "ok" | "needs_login";

/** One provider login of one user. The secret part is sealed. */
export interface Credential {
  userId: string;
  provider: string;
  /** The provider login, encrypted. Only the provider adapter knows its shape. */
  sealed: string;
  status: CredentialStatus;
  /** Time after which the refresh job must refresh this login. ISO 8601. */
  refreshAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** A token of one sandbox. The store holds only its hash (requirement ID-3). */
export interface SandboxToken {
  hash: string;
  userId: string;
  sandboxId: string;
  /** The hash of the token that made this one. Null for a root sandbox. */
  parentHash: string | null;
  createdAt: string;
  revokedAt: string | null;
}

/** What the control plane knows about one sandbox of an engineer. The web app shows these records. */
export interface SandboxEntry {
  userId: string;
  sandboxId: string;
  name: string;
  /** For example "docker" or "azure". */
  backend: string;
  /** Where the sandbox runs: the name of a computer, or an Azure region. */
  location: string;
  /** The endpoint ID of the connection program (sand-link) in the sandbox. Null: no connection is possible. */
  endpoint: string | null;
  state: string;
  /** The command that opens the agent session. Null: the sandbox has no agent session. */
  command: string[] | null;
  /** The placement that the control plane made for this sandbox. Null: the service has no placement of it. */
  cloud: CloudPlacement | null;
  /** The name of the agent identity that the sandbox can use (see docs/agent-identity.md). Null: the sandbox has no Azure identity. */
  identity: string | null;
  /**
   * True: the sandbox holds no sandbox token and no Azure token. An egress proxy adds the
   * token to the requests (see docs/agent-identity.md): the proxy of the cloud backend for a
   * placement of the control plane, or a proxy on the computer of the engineer for a local
   * placement (the CLI declares it when the placement starts).
   */
  credentialsOutside: boolean;
  /**
   * The sandbox token in the request rules of the placement. Only for a sandbox with the
   * credentials outside. `putSandbox` does not change it: only `setSandboxRules` does.
   * Not there: no token is in the rules.
   */
  rules?: RulesRecord | null;
  /**
   * The app ID of the service that made the sandbox for its owner (docs/service-callers.md). Not there or null: the
   * owner made it. Set only when the record is made: `putSandbox` does not change it.
   */
  via?: string | null;
  /**
   * Opaque labels of the sandbox (docs/control-plane.md, "Sandbox labels"). Sand stores, shows and filters them, and
   * never interprets them. A record from before 0.20.0 has none in its row: `toSandbox` takes the labels of its kept
   * spec, and its old `project` as the label `project`.
   */
  labels?: Record<string, string>;
  /**
   * The feed selection of the sandbox (docs/package-feeds.md, section 5.2). Not there: the defaults of the catalog.
   * `putSandbox` keeps the selection of the row when the entry has none.
   */
  feeds?: FeedSelection;
  /** When the record was made. A record from before 0.20.0 has the time of its last change before the upgrade. */
  createdAt?: string;
  updatedAt: string;
}

/**
 * Which token the service put into the request rules, and for which placement and rules.
 * The service knows only the hash of the token.
 */
export interface RulesRecord {
  /** The hash of the sandbox token in the rules. */
  hash: string;
  /** The placement that has the rules. */
  ref: string;
  generation: number;
  /** A hash of the rules with no token. A different value means that the rules must change. */
  shape: string;
  /**
   * The end of the egress ticket in the rules (ISO time; src/control/egress-ticket.ts). Not there: rules of 0.31 or
   * before, which hold the sandbox token itself, or the rules of a local proxy.
   */
  expiresAt?: string;
  /**
   * The egress tickets of the rules before these on the same placement and generation, which a change of the rules
   * (not a fresh token) replaced; the newest first, at most EGRESS_REPLACED_MAX (src/control/egress-ticket.ts, "The
   * swap"). Each holds until `until` (ISO time) as the caller of `hash` above. Not there: none.
   */
  replaced?: { hash: string; shape: string; until: string }[];
  /**
   * The ticket of the rules that the control plane sets now (`hash`: its token record). The backend can put the rules
   * into effect before `setRules` returns, thus the egress can send this ticket before the record above names it. It
   * holds as the caller of its own record until `until`, or until the change ends and writes the record again. Not
   * there: no change runs.
   */
  pending?: { hash: string; shape: string; until: string };
}

/** A placement on the cloud backend of the control plane. */
export interface CloudPlacement {
  /** The reference of the backend (the Azure sandbox ID). */
  ref: string;
  generation: number;
  image: string;
  harness: string | null;
  /**
   * The parts of the spec that the person chose when the sandbox was made. New compute after a retirement gets them
   * again. Not there: a record from before 0.9.14; new compute gets the defaults.
   */
  spec?: KeptSpec;
  /** True: the automatic retirement skips the sandbox (`sand keep`). */
  keep?: boolean;
  /** True: the control plane does not move the sandbox to a new image recipe by itself (`sand roll --hold`). */
  holdRoll?: boolean;
  /**
   * The state that the person (or a service for the person) asked for: a create and a start set "running", a stop
   * sets "stopped". Azure can stop a sandbox after a time with no activity: a sandbox that is stopped but has
   * "running" here is idle, and the next exec, file request or terminal resumes it. Not there: a record from before
   * this field; the control plane does not resume it until the next start.
   */
  desired?: "running" | "stopped";
  /**
   * The Docker host sandbox of this sandbox (docs/docker-design.md, section 4): the first Docker request makes it. Not
   * there: the sandbox has no Docker host. A removal or a retirement of the compute removes it. `image`: the disk image
   * it was made with (dockerHostImage); not there on a Docker host made before this field.
   */
  dockerHost?: { ref: string; createdAt: string; network?: string; image?: string };
  /**
   * The VNet connection of the compute (Placement.network). Not there: the compute was made with no VNet connection; it
   * cannot reach the relay of the VNet, thus its Docker tunnel uses exec (docs/docker-design.md, "Slice 3 of the relay").
   */
  network?: string;
}

/** The spec of a cloud sandbox in its record (see `CloudPlacement.spec`). */
export interface KeptSpec {
  /** Deprecated (0.20.0): a record from before 0.20.0. It shows as the label `project`; Sand gives it no meaning. */
  project?: string;
  limits?: ResourceLimits;
  egress?: EgressPolicy;
  labels?: Record<string, string>;
  /** The image that the person gave. Not there: the default image of the control plane at the time of the new compute. */
  image?: string;
  /** The environment, sealed with the seal key (it can hold secrets). */
  env?: string;
  /** The MCP entries of the create call (docs/mcp.md). No secrets. */
  mcp?: KeptMcp;
  /** The extra instructions of the harness (`instructions` of `POST /v1/sessions`, docs/agent-host.md). No secrets. */
  instructions?: string;
}

/** The `mcp` of a create call. */
export interface KeptMcp {
  servers: Record<string, McpLayerEntry>;
  repository?: false;
}

/** A filter of `findAudit`. Each detail filter compares one top-level field of the detail as text. */
export interface AuditFilter {
  action: string;
  /** Field name to value, for example { requestId: "git_..." } or { sandboxId: "sbx_..." }. */
  detail?: Record<string, string>;
  /** ISO time: only records at or after it. */
  since?: string;
  limit: number;
}

/** The SQL of `findAudit`, the same for the two stores. Field names are checked: they go into the JSON path. */
export function auditFilterSql(filter: AuditFilter): { sql: string; args: (string | number)[] } {
  const where = ["action = ?"];
  const args: (string | number)[] = [filter.action];
  for (const [field, value] of Object.entries(filter.detail ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field)) throw new Error(`not a detail field: ${field}`);
    where.push(`json_extract(detail, '$.${field}') = ?`);
    args.push(value);
  }
  if (filter.since) {
    where.push("at >= ?");
    args.push(filter.since);
  }
  args.push(filter.limit);
  return { sql: `SELECT at, actor, action, detail, via FROM audit WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`, args };
}

export interface AuditEntry {
  at: string;
  /** "user:<id>" or "sandbox:<id>". */
  actor: string;
  action: string;
  detail: Record<string, unknown>;
  /** The app ID of the service that acted for the user of `actor` (docs/service-callers.md). Not there: no service. */
  via?: string | null;
}

/** A computer with the local agent of sand (docs/host-agent.md, section 4.1). */
export interface ComputerRecord {
  id: string;
  userId: string;
  name: string;
  /** The iroh endpoint ID of the agent. */
  endpoint: string;
  /** The SHA-256 (hex) of the computer token. */
  tokenHash: string;
  platform: string;
  version: string;
  createdAt: string;
  lastSeenAt: string | null;
  /** Null: the computer is not revoked. */
  revokedAt: string | null;
}

/** The consent of a person that a service may act for them with an app-only token (docs/service-callers.md). */
export interface ServiceGrantRecord {
  userId: string;
  appId: string;
  createdAt: string;
  /** Null: the grant holds. */
  revokedAt: string | null;
}

/**
 * A connection grant (platform ADR 0012, "a connection is a grant"; docs/docker-design.md, "Slice 2 of the relay:
 * built"). The control plane owns it: a source, an audience, an expiry, a revocation, and an audit row at its create
 * and at its end. Identities are sandbox IDs and their iroh endpoint IDs, never IP addresses.
 *
 * - "docker": the Docker host of a sandbox (the source: the sandbox and the ref of its Docker host) for that sandbox
 *   (the audience). It lives as long as the Docker host.
 * - "expose" and "connect" (later, ADR 0012): a port of a sandbox (`source.port`) for another sandbox, or a person.
 */
export interface ConnectionGrant {
  /** "grt_" and 24 hexadecimal characters. */
  id: string;
  /** The owner of both sides. */
  userId: string;
  kind: "docker" | "expose" | "connect";
  /** What the audience may reach. `dockerHost`: the ref of the Docker host ("docker"). `port`: a port ("expose"). */
  source: { sandboxId: string; dockerHost?: string; port?: number };
  /** Who may connect. Only a sandbox today; a person is a later kind of audience. */
  audience: { kind: "sandbox"; id: string };
  /** The iroh endpoint ID of the side that listens (the source). Null: not known yet. */
  sourceEndpoint: string | null;
  /** The iroh endpoint ID of the side that connects (the audience). */
  audienceEndpoint: string | null;
  createdAt: string;
  /** Null: the grant lives as long as its source (a Docker host: until it stops or goes). */
  expiresAt: string | null;
  /** Null: the grant holds (if it has not expired). */
  revokedAt: string | null;
  /** Why the grant ended: "docker host stopped", "sandbox removed", "expired", "replaced", ... */
  endReason: string | null;
}

/** A connection grant that holds at the time `now` (ISO 8601). */
export function grantLive(grant: ConnectionGrant, now: string): boolean {
  return grant.revokedAt === null && (grant.expiresAt === null || grant.expiresAt > now);
}

/** The tokens of one model request (requirement INF-4). */
export interface UsageEntry {
  at: string;
  userId: string;
  /** Null: the engineer sent the request, not a sandbox. */
  sandboxId: string | null;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The price at the list price of the provider, in USD. A subscription does not pay this amount. */
  costUsd: number;
  /** The app ID of the service that made the sandbox of the request. Not there or null: no service. */
  via?: string | null;
  /**
   * The chat session of the sandbox at the time of the request (one agent per sandbox). Not there or null: the
   * request has no sandbox, or the sandbox had no session. Opaque labels of the session are not copied here.
   */
  sessionId?: string | null;
}

/** The sum of the requests of one day, one sandbox and one model. */
export interface UsageSum extends Omit<UsageEntry, "at" | "userId" | "via" | "sessionId"> {
  /** The UTC day, "2026-01-31". */
  day: string;
  requests: number;
  /** Only in a sum with `bySession`: the session of the requests (null: none). */
  sessionId?: string | null;
}

/** What `sumUsage` can narrow or split. */
export interface UsageQuery {
  /** Only the rows of this service (the `via` of the sandbox of the request). */
  via?: string;
  /** Split each sum by the session (a `sessionId` on each row). */
  bySession?: boolean;
}

/**
 * One row of the activity timeline of a sandbox (docs/research/notes-sandbox-activity-timeline.md, section 6). `type`
 * is "sandbox.lifecycle" or "startup.step" now; a later version can add types. `data` is small JSON with no secret.
 */
export interface ActivityInput {
  userId: string;
  sandboxId: string;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

/** A stored row of the activity timeline. `seq` grows by one for each row of the sandbox, from 1. */
export interface ActivityEntry {
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

/** The store keeps at most this many rows for each sandbox; an add removes the oldest rows. */
export const MAX_ACTIVITY_ROWS = 2000;

export type NotificationKind = "needs_input" | "permission" | "escalated" | "turn_failed" | "turn_done";

/** Durable Teams delivery work. The webhook and rendered message are deliberately absent. */
export interface NotificationOutboxEntry {
  id: string;
  owner: string;
  sessionId: string;
  requestId: string | null;
  promptId: string | null;
  kind: NotificationKind;
  dueAt: string;
  attempts: number;
  sentAt: string | null;
  lastAttemptAt: string | null;
  lastStatus: string | null;
  finishedAt: string | null;
  dedupeKey: string;
  createdAt: string;
  updatedAt: string;
}

export type NewNotification = Pick<NotificationOutboxEntry, "id" | "owner" | "sessionId" | "requestId" | "promptId" | "kind" | "dueAt" | "dedupeKey" | "createdAt" | "updatedAt">;
export type NotificationAttempt = Pick<NotificationOutboxEntry, "id" | "attempts" | "dueAt" | "sentAt" | "lastAttemptAt" | "lastStatus" | "finishedAt" | "updatedAt">;

export interface Store {
  /** Write all data to the disk and release the store. The service calls this before it stops. */
  close?(): Promise<void> | void;
  upsertUser(user: User): Promise<void>;
  getUser(id: string): Promise<User | null>;
  putAdmission(entry: UserAdmission): Promise<void>;
  getAdmission(objectId: string): Promise<UserAdmission | null>;
  listAdmissions(): Promise<UserAdmission[]>;

  putCredential(credential: Credential): Promise<void>;
  getCredential(userId: string, provider: string): Promise<Credential | null>;
  listCredentials(userId: string): Promise<Credential[]>;
  deleteCredential(userId: string, provider: string): Promise<boolean>;
  /** The logins whose refresh time is not later than `now`. */
  dueCredentials(now: string, limit: number): Promise<Credential[]>;

  putSandboxToken(token: SandboxToken): Promise<void>;
  getSandboxToken(hash: string): Promise<SandboxToken | null>;
  /** Revoke the tokens of a sandbox and of all its children. Return the count. */
  revokeSandbox(userId: string, sandboxId: string, at: string): Promise<number>;
  /**
   * Revoke one token, but not its children. With `next`, the children of the old token
   * become the children of the token `next`. Thus a revoke of the sandbox still finds them.
   * Return the count of revoked tokens (0 or 1).
   */
  replaceSandboxToken(hash: string, next: string | null, at: string): Promise<number>;

  putSandbox(entry: SandboxEntry): Promise<void>;
  getSandbox(userId: string, sandboxId: string): Promise<SandboxEntry | null>;
  listSandboxes(userId: string): Promise<SandboxEntry[]>;
  deleteSandbox(userId: string, sandboxId: string): Promise<boolean>;
  /** The person took the sandbox from the service (a move): it has no service now (docs/service-callers.md). */
  clearSandboxVia(userId: string, sandboxId: string): Promise<void>;
  /** Replace the labels of a sandbox. False: no such record. */
  setSandboxLabels(userId: string, sandboxId: string, labels: Record<string, string>): Promise<boolean>;
  /** Record the token in the request rules of a sandbox (see RulesRecord). Null: no token is in the rules. */
  setSandboxRules(userId: string, sandboxId: string, rules: RulesRecord | null): Promise<void>;
  /**
   * The running sandboxes of the backend `backend` whose rules of the cloud backend need a new egress ticket: the ticket
   * ends at `before` or earlier, or the rules have none (rules of 0.31 or before). The earliest end first, at most `limit`.
   */
  dueSandboxRules(backend: string, before: string, limit: number): Promise<{ userId: string; sandboxId: string }[]>;

  /**
   * Add a row to the activity timeline of a sandbox, and remove the rows older than the last MAX_ACTIVITY_ROWS.
   * Return the sequence number of the row. A row needs no sandbox record: a create writes rows before the record is there.
   * `deleteSandbox` removes the rows of the sandbox.
   */
  addActivity(entry: ActivityInput): Promise<number>;
  /** The rows of a sandbox with a sequence number above `after`, the oldest first, at most `limit`. */
  listActivity(userId: string, sandboxId: string, after: number, limit: number): Promise<ActivityEntry[]>;
  /** Append a service audit record and return entries newest first for operator views. */
  audit(entry: AuditEntry): Promise<void>;
  listAudit(limit: number): Promise<AuditEntry[]>;
  /** The records of one audit action, the newest first, with optional filters on fields of the detail (docs/git.md, "Failed Git requests"). */
  findAudit(filter: AuditFilter): Promise<AuditEntry[]>;

  enqueueNotification(entry: NewNotification): Promise<boolean>;
  dueNotifications(now: string, limit: number): Promise<NotificationOutboxEntry[]>;
  updateNotificationAttempt(entry: NotificationAttempt): Promise<void>;
  notificationAttempts(owner: string, since: string): Promise<{ count: number; oldestAt: string | null }>;
  lastNotificationError(owner: string): Promise<string | null>;

  addUsage(entry: UsageEntry): Promise<void>;
  /** The usage of one user from the time `since`, the newest day first. */
  sumUsage(userId: string, since: string, query?: UsageQuery): Promise<UsageSum[]>;

  /** Make or renew the grant of a person for a service. A renew clears the revoke and sets the time. */
  putServiceGrant(userId: string, appId: string, at: string): Promise<ServiceGrantRecord>;
  getServiceGrant(userId: string, appId: string): Promise<ServiceGrantRecord | null>;
  listServiceGrants(userId: string): Promise<ServiceGrantRecord[]>;
  /** Revoke a grant. The row stays. False: there was no grant that held. */
  revokeServiceGrant(userId: string, appId: string, at: string): Promise<boolean>;

  /** Make or change a connection grant (by its ID). */
  putConnectionGrant(grant: ConnectionGrant): Promise<void>;
  getConnectionGrant(id: string): Promise<ConnectionGrant | null>;
  /**
   * The grants with no revocation (an expired grant is in the list until the sweep ends it: check `grantLive`). With a
   * sandbox: the grants with that sandbox as the source or as the audience. No user: the grants of all users.
   */
  openConnectionGrants(userId?: string, sandboxId?: string): Promise<ConnectionGrant[]>;
  /** End a grant. The row stays. False: it had ended before. */
  revokeConnectionGrant(id: string, at: string, reason: string): Promise<boolean>;

  /** The computers of the local agent (docs/host-agent.md, section 4.1). */
  putComputer(computer: ComputerRecord): Promise<void>;
  getComputer(id: string): Promise<ComputerRecord | null>;
  computerByToken(tokenHash: string): Promise<ComputerRecord | null>;
  /** The computers of a person, the oldest first. With `revoked`: also the revoked ones. */
  listComputers(userId: string, options?: { revoked?: boolean }): Promise<ComputerRecord[]>;
  /** Set the time of the last heartbeat, and the version and platform of the agent. */
  touchComputer(id: string, at: string, version: string, platform: string): Promise<void>;
  /** Revoke a computer. The row stays. False: it was revoked before. */
  revokeComputer(id: string, at: string): Promise<boolean>;
  /** Note that a sandbox is on a computer (the control plane asked the agent to make it). */
  addComputerSandbox(computerId: string, userId: string, sandboxId: string): Promise<void>;
  /** The computer of a sandbox of a person. Null: the sandbox is on no computer of the agent. */
  computerOfSandbox(userId: string, sandboxId: string): Promise<string | null>;
  /** The sandboxes of a person that are on a computer: sandbox ID to computer ID. */
  computerSandboxes(userId: string): Promise<Record<string, string>>;
  /** The sandbox IDs of one computer. */
  sandboxesOfComputer(computerId: string): Promise<string[]>;
  /** Forget that a sandbox is on a computer (its record is deleted). */
  removeComputerSandbox(userId: string, sandboxId: string): Promise<void>;
  /** The computer that is not revoked with this endpoint ID, of any person. */
  liveComputerOfEndpoint(endpoint: string): Promise<ComputerRecord | null>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, login TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_admissions (
  object_id TEXT PRIMARY KEY, email TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS credentials (
  user_id TEXT NOT NULL, provider TEXT NOT NULL, sealed TEXT NOT NULL,
  status TEXT NOT NULL, refresh_at TEXT, last_error TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, provider)
);
CREATE INDEX IF NOT EXISTS credentials_due ON credentials (status, refresh_at);
CREATE TABLE IF NOT EXISTS sandbox_tokens (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL,
  parent_hash TEXT, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS sandbox_tokens_sandbox ON sandbox_tokens (user_id, sandbox_id);
CREATE INDEX IF NOT EXISTS sandbox_tokens_parent ON sandbox_tokens (parent_hash);
CREATE TABLE IF NOT EXISTS sandboxes (
  user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL,
  location TEXT NOT NULL, endpoint TEXT, state TEXT NOT NULL, command TEXT, updated_at TEXT NOT NULL,
  cloud TEXT, identity TEXT, credentials TEXT, rules TEXT,
  PRIMARY KEY (user_id, sandbox_id)
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT NOT NULL, sandbox_id TEXT,
  provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL, session_id TEXT
);
CREATE INDEX IF NOT EXISTS usage_user ON usage (user_id, at);
CREATE TABLE IF NOT EXISTS service_grants (
  user_id TEXT NOT NULL, app_id TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT,
  PRIMARY KEY (user_id, app_id)
);
CREATE TABLE IF NOT EXISTS sandbox_activity (
  user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL,
  type TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (user_id, sandbox_id, seq)
);
CREATE TABLE IF NOT EXISTS connection_grants (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  source_sandbox_id TEXT NOT NULL, source_docker_host TEXT, source_port INTEGER,
  audience_kind TEXT NOT NULL, audience_id TEXT NOT NULL,
  source_endpoint TEXT, audience_endpoint TEXT,
  created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, end_reason TEXT
);
CREATE INDEX IF NOT EXISTS connection_grants_source ON connection_grants (user_id, source_sandbox_id);
CREATE INDEX IF NOT EXISTS connection_grants_audience ON connection_grants (user_id, audience_id);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT, prompt_id TEXT,
  kind TEXT NOT NULL, due_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at TEXT,
  last_attempt_at TEXT, last_status TEXT, finished_at TEXT, dedupe_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_due ON notifications (finished_at, due_at, created_at);
CREATE INDEX IF NOT EXISTS notifications_owner_attempt ON notifications (owner, last_attempt_at);
CREATE TABLE IF NOT EXISTS computers (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, endpoint TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, platform TEXT NOT NULL, version TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS computers_user ON computers (user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS computers_endpoint_live ON computers (endpoint) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS computer_sandboxes (
  user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, computer_id TEXT NOT NULL,
  PRIMARY KEY (user_id, sandbox_id)
);
`;

/** The statements of SCHEMA, one at a time (a remote database takes them in one batch: store-db.ts). */
export const SCHEMA_STATEMENTS = SCHEMA.split(";").map((statement) => statement.trim()).filter(Boolean);

export interface ComputerRow {
  id: string;
  user_id: string;
  name: string;
  endpoint: string;
  token_hash: string;
  platform: string;
  version: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export const toComputer = (row: ComputerRow): ComputerRecord => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  endpoint: row.endpoint,
  tokenHash: row.token_hash,
  platform: row.platform,
  version: row.version,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  revokedAt: row.revoked_at,
});

/** A row of `connection_grants`. */
export interface ConnectionGrantRow {
  id: string;
  user_id: string;
  kind: string;
  source_sandbox_id: string;
  source_docker_host: string | null;
  source_port: number | string | null;
  audience_kind: string;
  audience_id: string;
  source_endpoint: string | null;
  audience_endpoint: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  end_reason: string | null;
}

export const toConnectionGrant = (row: ConnectionGrantRow): ConnectionGrant => ({
  id: row.id,
  userId: row.user_id,
  kind: row.kind as ConnectionGrant["kind"],
  source: {
    sandboxId: row.source_sandbox_id,
    ...(row.source_docker_host ? { dockerHost: row.source_docker_host } : {}),
    ...(row.source_port !== null && row.source_port !== undefined ? { port: Number(row.source_port) } : {}),
  },
  audience: { kind: row.audience_kind as "sandbox", id: row.audience_id },
  sourceEndpoint: row.source_endpoint,
  audienceEndpoint: row.audience_endpoint,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  endReason: row.end_reason,
});

/** The values of a grant in the column order of `connection_grants`. */
export function connectionGrantValues(grant: ConnectionGrant): (string | number | null)[] {
  return [
    grant.id, grant.userId, grant.kind, grant.source.sandboxId, grant.source.dockerHost ?? null, grant.source.port ?? null,
    grant.audience.kind, grant.audience.id, grant.sourceEndpoint, grant.audienceEndpoint,
    grant.createdAt, grant.expiresAt, grant.revokedAt, grant.endReason,
  ];
}

export interface ServiceGrantRow {
  user_id: string;
  app_id: string;
  created_at: string;
  revoked_at: string | null;
}

export const toServiceGrant = (row: ServiceGrantRow): ServiceGrantRecord => ({
  userId: row.user_id,
  appId: row.app_id,
  createdAt: row.created_at,
  revokedAt: row.revoked_at,
});

/** An activity row of the database. */
export const toActivity = (row: { seq: number | string; at: string; type: string; data: string }): ActivityEntry => ({
  seq: Number(row.seq),
  at: row.at,
  type: row.type,
  data: JSON.parse(row.data) as Record<string, unknown>,
});

/** An audit row of the database. `via` only when a service acted. */
export const toAudit = (row: { at: string; actor: string; action: string; detail: string; via?: string | null }): AuditEntry => ({
  at: row.at,
  actor: row.actor,
  action: row.action,
  detail: JSON.parse(row.detail) as Record<string, unknown>,
  ...(row.via ? { via: row.via } : {}),
});

/**
 * The SQL of a usage sum, with `?` for each parameter. The parameters come in the order of the returned `params`.
 */
export function usageSumSql(userId: string, since: string, query: UsageQuery = {}): { sql: string; params: string[] } {
  const params = [userId, since];
  let where = "user_id = ? AND at >= ?";
  if (query.via) (where += " AND via = ?", params.push(query.via));
  const split = query.bySession ? ", session_id" : "";
  return {
    sql:
      `SELECT substr(at, 1, 10) AS day, sandbox_id${split}, provider, model, COUNT(*) AS requests, ` +
      "SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, " +
      `SUM(cache_write) AS cache_write, SUM(cost_usd) AS cost_usd FROM usage WHERE ${where} ` +
      `GROUP BY substr(at, 1, 10), sandbox_id${split}, provider, model ` +
      `ORDER BY day DESC, sandbox_id${split}, provider, model`,
    params,
  };
}

export interface UsageSumRow {
  session_id?: string | null;
  day: string;
  sandbox_id: string | null;
  provider: string;
  model: string;
  requests: number | string;
  input: number | string;
  output: number | string;
  cache_read: number | string;
  cache_write: number | string;
  cost_usd: number | string;
}

export const toUsageSum = (row: UsageSumRow): UsageSum => ({
  day: row.day,
  sandboxId: row.sandbox_id,
  ...("session_id" in row ? { sessionId: row.session_id ?? null } : {}),
  provider: row.provider,
  model: row.model,
  requests: Number(row.requests),
  input: Number(row.input),
  output: Number(row.output),
  cacheRead: Number(row.cache_read),
  cacheWrite: Number(row.cache_write),
  costUsd: Number(row.cost_usd),
});

export interface CredentialRow {
  user_id: string;
  provider: string;
  sealed: string;
  status: CredentialStatus;
  refresh_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface TokenRow {
  hash: string;
  user_id: string;
  sandbox_id: string;
  parent_hash: string | null;
  created_at: string;
  revoked_at: string | null;
}

export const toCredential = (row: CredentialRow): Credential => ({
  userId: row.user_id,
  provider: row.provider,
  sealed: row.sealed,
  status: row.status,
  refreshAt: row.refresh_at,
  lastError: row.last_error,
  updatedAt: row.updated_at,
});

export const toToken = (row: TokenRow): SandboxToken => ({
  hash: row.hash,
  userId: row.user_id,
  sandboxId: row.sandbox_id,
  parentHash: row.parent_hash,
  createdAt: row.created_at,
  revokedAt: row.revoked_at,
});

export interface SandboxRow {
  user_id: string;
  sandbox_id: string;
  name: string;
  backend: string;
  location: string;
  endpoint: string | null;
  state: string;
  command: string | null;
  cloud: string | null;
  identity: string | null;
  /** "outside", or null. */
  credentials: string | null;
  /** A RulesRecord as JSON, or null. A database of version 0.4.0 has no such column. */
  rules?: string | null;
  via?: string | null;
  /** The labels as JSON. Null: a record from before 0.20.0 (see `labelsOfRow`). */
  labels?: string | null;
  /** The feed selection as JSON. Null: the defaults. */
  feeds?: string | null;
  created_at?: string | null;
  updated_at: string;
}

/**
 * The labels of a row. A row from before 0.20.0 has none: the labels of its kept spec (without `sand.*`), and its
 * deprecated `project` as the plain label `project`.
 */
export function labelsOfRow(labels: string | null | undefined, cloud: CloudPlacement | null): Record<string, string> {
  if (labels) return JSON.parse(labels) as Record<string, string>;
  const kept = cloud?.spec;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(kept?.labels ?? {})) if (!key.startsWith("sand.")) out[key] = value;
  if (kept?.project && out.project === undefined) out.project = kept.project;
  return out;
}

export const toSandbox = (row: SandboxRow): SandboxEntry => ({
  userId: row.user_id,
  sandboxId: row.sandbox_id,
  name: row.name,
  backend: row.backend,
  location: row.location,
  endpoint: row.endpoint,
  state: row.state,
  command: row.command ? (JSON.parse(row.command) as string[]) : null,
  cloud: row.cloud ? (JSON.parse(row.cloud) as CloudPlacement) : null,
  identity: row.identity ?? null,
  credentialsOutside: row.credentials === "outside",
  ...(row.rules ? { rules: JSON.parse(row.rules) as RulesRecord } : {}),
  ...(row.via ? { via: row.via } : {}),
  labels: labelsOfRow(row.labels, row.cloud ? (JSON.parse(row.cloud) as CloudPlacement) : null),
  ...(row.feeds ? { feeds: JSON.parse(row.feeds) as FeedSelection } : {}),
  createdAt: row.created_at ?? row.updated_at,
  updatedAt: row.updated_at,
});

/** Where the store gets its database. With the handoff library, reads and writes can use different databases. */
export interface DatabaseSource {
  /** The database for a read. */
  read(): Database;
  /** The database for a write. It can wait a short time, and it can refuse. */
  write(): Promise<Database>;
  close?(): Promise<void> | void;
}

/** Open a database file to write: set the pragmas that Litestream recommends, and make the tables. */
export function openDatabase(path = ":memory:"): Database {
  const db = new Database(path);
  // Litestream locks the file for a short time at a checkpoint. A write must wait, not fail.
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  // Safe in WAL mode, and it decreases the disk syncs.
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // A database of an older version has the table with no "cloud", "identity", "credentials" or "rules" column.
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(sandboxes)").all();
  for (const name of ["cloud", "identity", "credentials", "rules", "via", "labels", "created_at", "feeds"]) {
    if (!columns.some((column) => column.name === name)) db.exec(`ALTER TABLE sandboxes ADD COLUMN ${name} TEXT;`);
  }
  // 0.20.0 (names are not unique): the newest sandbox of a name needs the time of the create. An older record gets
  // the time of its last change.
  db.exec("UPDATE sandboxes SET created_at = updated_at WHERE created_at IS NULL;");
  // Service callers (docs/service-callers.md): the app ID of the service next to the user.
  for (const table of ["audit", "usage"]) {
    const have = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!have.some((column) => column.name === "via")) db.exec(`ALTER TABLE ${table} ADD COLUMN via TEXT;`);
  }
  // Usage per session (docs/control-plane.md, "Session labels"): the chat session of the sandbox of the request.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(usage)").all().some((column) => column.name === "session_id")) {
    db.exec("ALTER TABLE usage ADD COLUMN session_id TEXT;");
  }
  return db;
}

export class SqliteStore implements Store {
  private readonly source: DatabaseSource;

  constructor(source: string | DatabaseSource = ":memory:") {
    if (typeof source !== "string") {
      this.source = source;
      return;
    }
    const db = openDatabase(source);
    this.source = { read: () => db, write: async () => db, close: () => db.close() };
  }

  async close(): Promise<void> {
    await this.source.close?.();
  }

  async upsertUser(user: User): Promise<void> {
    // This runs for each request of an engineer. Thus it writes only if a value is different,
    // and an instance that is not the writer can do it.
    const current = await this.getUser(user.id);
    if (current && current.tenant === user.tenant && current.login === user.login) return;
    (await this.source.write())
      .query(
        "INSERT INTO users (id, tenant, login) VALUES (?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET tenant = excluded.tenant, login = excluded.login",
      )
      .run(user.id, user.tenant, user.login);
  }

  async getUser(id: string): Promise<User | null> {
    return this.source.read().query<User, [string]>("SELECT id, tenant, login FROM users WHERE id = ?").get(id);
  }

  async putAdmission(entry: UserAdmission): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO user_admissions (object_id, email, enabled, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (object_id) DO UPDATE SET email = excluded.email, enabled = excluded.enabled, " +
          "updated_at = excluded.updated_at",
      )
      .run(entry.objectId.toLowerCase(), entry.email, Number(entry.enabled), entry.updatedAt);
  }

  async getAdmission(objectId: string): Promise<UserAdmission | null> {
    const row = this.source.read()
      .query<{ objectId: string; email: string; enabled: number; updatedAt: string }, [string]>(
        "SELECT object_id AS objectId, email, enabled, updated_at AS updatedAt FROM user_admissions WHERE object_id = ?",
      )
      .get(objectId.toLowerCase());
    return row ? { ...row, enabled: row.enabled === 1 } : null;
  }

  async listAdmissions(): Promise<UserAdmission[]> {
    return this.source.read()
      .query<{ objectId: string; email: string; enabled: number; updatedAt: string }, []>(
        "SELECT object_id AS objectId, email, enabled, updated_at AS updatedAt FROM user_admissions ORDER BY object_id",
      )
      .all()
      .map((row) => ({ ...row, enabled: row.enabled === 1 }));
  }

  async putCredential(c: Credential): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO credentials (user_id, provider, sealed, status, refresh_at, last_error, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, provider) DO UPDATE SET " +
          "sealed = excluded.sealed, status = excluded.status, refresh_at = excluded.refresh_at, " +
          "last_error = excluded.last_error, updated_at = excluded.updated_at",
      )
      .run(c.userId, c.provider, c.sealed, c.status, c.refreshAt, c.lastError, c.updatedAt);
  }

  async getCredential(userId: string, provider: string): Promise<Credential | null> {
    const row = this.source
      .read()
      .query<CredentialRow, [string, string]>("SELECT * FROM credentials WHERE user_id = ? AND provider = ?")
      .get(userId, provider);
    return row ? toCredential(row) : null;
  }

  async listCredentials(userId: string): Promise<Credential[]> {
    return this.source
      .read()
      .query<CredentialRow, [string]>("SELECT * FROM credentials WHERE user_id = ? ORDER BY provider")
      .all(userId)
      .map(toCredential);
  }

  async deleteCredential(userId: string, provider: string): Promise<boolean> {
    const result = (await this.source.write())
      .query("DELETE FROM credentials WHERE user_id = ? AND provider = ?")
      .run(userId, provider);
    return result.changes > 0;
  }

  async dueCredentials(now: string, limit: number): Promise<Credential[]> {
    return this.source
      .read()
      .query<CredentialRow, [string, number]>(
        "SELECT * FROM credentials WHERE status = 'ok' AND refresh_at IS NOT NULL AND refresh_at <= ? " +
          "ORDER BY refresh_at LIMIT ?",
      )
      .all(now, limit)
      .map(toCredential);
  }
  async enqueueNotification(entry: NewNotification): Promise<boolean> {
    const result = (await this.source.write()).query(
      "INSERT OR IGNORE INTO notifications (id, owner, session_id, request_id, prompt_id, kind, due_at, attempts, " +
        "sent_at, last_attempt_at, last_status, finished_at, dedupe_key, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?)",
    ).run(entry.id, entry.owner, entry.sessionId, entry.requestId, entry.promptId, entry.kind, entry.dueAt, entry.dedupeKey, entry.createdAt, entry.updatedAt);
    return result.changes > 0;
  }

  async dueNotifications(now: string, limit: number): Promise<NotificationOutboxEntry[]> {
    const rows = this.source.read().query<{
      id: string; owner: string; session_id: string; request_id: string | null; prompt_id: string | null; kind: string;
      due_at: string; attempts: number; sent_at: string | null; last_attempt_at: string | null; last_status: string | null;
      finished_at: string | null; dedupe_key: string; created_at: string; updated_at: string;
    }, [string, number]>(
      "SELECT * FROM notifications WHERE finished_at IS NULL AND due_at <= ? ORDER BY due_at, created_at LIMIT ?",
    ).all(now, limit);
    return rows.map((row) => ({
      id: row.id, owner: row.owner, sessionId: row.session_id, requestId: row.request_id, promptId: row.prompt_id,
      kind: row.kind as NotificationKind, dueAt: row.due_at, attempts: Number(row.attempts), sentAt: row.sent_at,
      lastAttemptAt: row.last_attempt_at, lastStatus: row.last_status, finishedAt: row.finished_at,
      dedupeKey: row.dedupe_key, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  async updateNotificationAttempt(entry: NotificationAttempt): Promise<void> {
    (await this.source.write()).query(
      "UPDATE notifications SET attempts = ?, due_at = ?, sent_at = ?, last_attempt_at = ?, last_status = ?, " +
        "finished_at = ?, updated_at = ? WHERE id = ?",
    ).run(entry.attempts, entry.dueAt, entry.sentAt, entry.lastAttemptAt, entry.lastStatus, entry.finishedAt, entry.updatedAt, entry.id);
  }

  async notificationAttempts(owner: string, since: string): Promise<{ count: number; oldestAt: string | null }> {
    const row = this.source.read().query<{ count: number; oldest_at: string | null }, [string, string]>(
      "SELECT COUNT(*) AS count, MIN(last_attempt_at) AS oldest_at FROM notifications WHERE owner = ? AND last_attempt_at >= ?",
    ).get(owner, since)!;
    return { count: Number(row.count), oldestAt: row.oldest_at };
  }

  async lastNotificationError(owner: string): Promise<string | null> {
    const row = this.source.read().query<{ last_status: string }, [string]>(
      "SELECT last_status FROM notifications WHERE owner = ? AND last_status IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
    ).get(owner);
    return row && !row.last_status.startsWith("2") ? row.last_status : null;
  }
  async putSandboxToken(t: SandboxToken): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO sandbox_tokens (hash, user_id, sandbox_id, parent_hash, created_at, revoked_at) " +
          "VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(t.hash, t.userId, t.sandboxId, t.parentHash, t.createdAt, t.revokedAt);
  }

  async getSandboxToken(hash: string): Promise<SandboxToken | null> {
    const row = this.source
      .read()
      .query<TokenRow, [string]>("SELECT * FROM sandbox_tokens WHERE hash = ?")
      .get(hash);
    return row ? toToken(row) : null;
  }

  async revokeSandbox(userId: string, sandboxId: string, at: string): Promise<number> {
    // The recursive query follows the parent links, thus it finds each child.
    const result = (await this.source.write())
      .query(
        "WITH RECURSIVE tree (hash) AS (" +
          "SELECT hash FROM sandbox_tokens WHERE user_id = ?1 AND sandbox_id = ?2 " +
          "UNION SELECT t.hash FROM sandbox_tokens t JOIN tree ON t.parent_hash = tree.hash) " +
          "UPDATE sandbox_tokens SET revoked_at = ?3 WHERE revoked_at IS NULL AND hash IN (SELECT hash FROM tree)",
      )
      .run(userId, sandboxId, at);
    return result.changes;
  }

  async replaceSandboxToken(hash: string, next: string | null, at: string): Promise<number> {
    const db = await this.source.write();
    return db.transaction(() => {
      if (next !== null) db.query("UPDATE sandbox_tokens SET parent_hash = ? WHERE parent_hash = ?").run(next, hash);
      return db.query("UPDATE sandbox_tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL").run(at, hash).changes;
    })();
  }

  async putSandbox(e: SandboxEntry): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO sandboxes (user_id, sandbox_id, name, backend, location, endpoint, state, command, updated_at, cloud, identity, credentials, via, labels, created_at, feeds) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO UPDATE SET " +
          "name = excluded.name, backend = excluded.backend, location = excluded.location, endpoint = excluded.endpoint, " +
          "state = excluded.state, command = excluded.command, updated_at = excluded.updated_at, cloud = excluded.cloud, " +
          "identity = excluded.identity, credentials = excluded.credentials, " +
          // An entry with no labels keeps the labels of the row; the time of the create never changes.
          "labels = COALESCE(excluded.labels, sandboxes.labels), created_at = COALESCE(sandboxes.created_at, excluded.created_at), " +
          // An entry with no feed selection keeps the selection of the row.
          "feeds = COALESCE(excluded.feeds, sandboxes.feeds)",
      )
      .run(
        e.userId, e.sandboxId, e.name, e.backend, e.location, e.endpoint, e.state,
        e.command ? JSON.stringify(e.command) : null, e.updatedAt, e.cloud ? JSON.stringify(e.cloud) : null, e.identity,
        e.credentialsOutside ? "outside" : null, e.via ?? null, e.labels ? JSON.stringify(e.labels) : null, e.createdAt ?? e.updatedAt,
        e.feeds ? JSON.stringify(e.feeds) : null,
      );
  }

  async getSandbox(userId: string, sandboxId: string): Promise<SandboxEntry | null> {
    const row = this.source
      .read()
      .query<SandboxRow, [string, string]>("SELECT * FROM sandboxes WHERE user_id = ? AND sandbox_id = ?")
      .get(userId, sandboxId);
    return row ? toSandbox(row) : null;
  }

  async listSandboxes(userId: string): Promise<SandboxEntry[]> {
    return this.source
      .read()
      .query<SandboxRow, [string]>("SELECT * FROM sandboxes WHERE user_id = ? ORDER BY name, created_at DESC, sandbox_id")
      .all(userId)
      .map(toSandbox);
  }

  async deleteSandbox(userId: string, sandboxId: string): Promise<boolean> {
    const db = await this.source.write();
    return db.transaction(() => {
      // The activity rows live as long as the record (docs/research/notes-sandbox-activity-timeline.md, section 6).
      db.query("DELETE FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ?").run(userId, sandboxId);
      return db.query("DELETE FROM sandboxes WHERE user_id = ? AND sandbox_id = ?").run(userId, sandboxId).changes > 0;
    })();
  }

  async clearSandboxVia(userId: string, sandboxId: string): Promise<void> {
    (await this.source.write()).query("UPDATE sandboxes SET via = NULL WHERE user_id = ? AND sandbox_id = ?").run(userId, sandboxId);
  }

  async setSandboxLabels(userId: string, sandboxId: string, labels: Record<string, string>): Promise<boolean> {
    return (await this.source.write())
      .query("UPDATE sandboxes SET labels = ? WHERE user_id = ? AND sandbox_id = ?")
      .run(JSON.stringify(labels), userId, sandboxId).changes > 0;
  }

  async setSandboxRules(userId: string, sandboxId: string, rules: RulesRecord | null): Promise<void> {
    (await this.source.write())
      .query("UPDATE sandboxes SET rules = ? WHERE user_id = ? AND sandbox_id = ?")
      .run(rules ? JSON.stringify(rules) : null, userId, sandboxId);
  }

  async dueSandboxRules(backend: string, before: string, limit: number): Promise<{ userId: string; sandboxId: string }[]> {
    // Rules with no end time come first (COALESCE ''): the move away from the sandbox token in a policy.
    return this.source.read()
      .query<{ user_id: string; sandbox_id: string }, [string, string, number]>(
        "SELECT user_id, sandbox_id FROM sandboxes WHERE backend = ? AND state = 'running' AND rules IS NOT NULL " +
          "AND json_extract(rules, '$.ref') <> 'local' " +
          "AND COALESCE(json_extract(rules, '$.expiresAt'), '') <= ? " +
          "ORDER BY COALESCE(json_extract(rules, '$.expiresAt'), ''), user_id, sandbox_id LIMIT ?",
      )
      .all(backend, before, limit)
      .map((row) => ({ userId: row.user_id, sandboxId: row.sandbox_id }));
  }

  async addActivity(entry: ActivityInput): Promise<number> {
    const db = await this.source.write();
    return db.transaction(() => {
      // One writer: the next number cannot be taken between the read and the insert.
      const { seq } = db
        .query<{ seq: number }, [string, string, string, string, string, string, string]>(
          "INSERT INTO sandbox_activity (user_id, sandbox_id, seq, at, type, data) " +
            "SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? RETURNING seq",
        )
        .get(entry.userId, entry.sandboxId, entry.at, entry.type, JSON.stringify(entry.data), entry.userId, entry.sandboxId)!;
      db.query("DELETE FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? AND seq <= ?")
        .run(entry.userId, entry.sandboxId, seq - MAX_ACTIVITY_ROWS);
      return seq;
    })();
  }

  async listActivity(userId: string, sandboxId: string, after: number, limit: number): Promise<ActivityEntry[]> {
    return this.source
      .read()
      .query<{ seq: number; at: string; type: string; data: string }, [string, string, number, number]>(
        "SELECT seq, at, type, data FROM sandbox_activity WHERE user_id = ? AND sandbox_id = ? AND seq > ? ORDER BY seq LIMIT ?",
      )
      .all(userId, sandboxId, after, limit)
      .map(toActivity);
  }

  async audit(entry: AuditEntry): Promise<void> {
    (await this.source.write())
      .query("INSERT INTO audit (at, actor, action, detail, via) VALUES (?, ?, ?, ?, ?)")
      .run(entry.at, entry.actor, entry.action, JSON.stringify(entry.detail), entry.via ?? null);
  }

  async findAudit(filter: AuditFilter): Promise<AuditEntry[]> {
    const { sql, args } = auditFilterSql(filter);
    return this.source
      .read()
      .query<{ at: string; actor: string; action: string; detail: string; via: string | null }, (string | number)[]>(sql)
      .all(...args)
      .map(toAudit);
  }

  async listAudit(limit: number): Promise<AuditEntry[]> {
    return this.source
      .read()
      .query<{ at: string; actor: string; action: string; detail: string; via: string | null }, [number]>(
        "SELECT at, actor, action, detail, via FROM audit ORDER BY seq DESC LIMIT ?",
      )
      .all(limit)
      .map(toAudit);
  }

  async addUsage(u: UsageEntry): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO usage (at, user_id, sandbox_id, provider, model, input, output, cache_read, cache_write, cost_usd, via, session_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(u.at, u.userId, u.sandboxId, u.provider, u.model, u.input, u.output, u.cacheRead, u.cacheWrite, u.costUsd, u.via ?? null, u.sessionId ?? null);
  }

  async sumUsage(userId: string, since: string, query: UsageQuery = {}): Promise<UsageSum[]> {
    const { sql, params } = usageSumSql(userId, since, query);
    return this.source
      .read()
      .query<UsageSumRow, string[]>(sql)
      .all(...params)
      .map(toUsageSum);
  }

  async putServiceGrant(userId: string, appId: string, at: string): Promise<ServiceGrantRecord> {
    (await this.source.write())
      .query(
        "INSERT INTO service_grants (user_id, app_id, created_at, revoked_at) VALUES (?, ?, ?, NULL) " +
          "ON CONFLICT (user_id, app_id) DO UPDATE SET created_at = excluded.created_at, revoked_at = NULL",
      )
      .run(userId, appId, at);
    return { userId, appId, createdAt: at, revokedAt: null };
  }

  async getServiceGrant(userId: string, appId: string): Promise<ServiceGrantRecord | null> {
    const row = this.source
      .read()
      .query<ServiceGrantRow, [string, string]>("SELECT * FROM service_grants WHERE user_id = ? AND app_id = ?")
      .get(userId, appId);
    return row ? toServiceGrant(row) : null;
  }

  async listServiceGrants(userId: string): Promise<ServiceGrantRecord[]> {
    return this.source
      .read()
      .query<ServiceGrantRow, [string]>("SELECT * FROM service_grants WHERE user_id = ? ORDER BY app_id")
      .all(userId)
      .map(toServiceGrant);
  }

  async revokeServiceGrant(userId: string, appId: string, at: string): Promise<boolean> {
    const result = (await this.source.write())
      .query("UPDATE service_grants SET revoked_at = ? WHERE user_id = ? AND app_id = ? AND revoked_at IS NULL")
      .run(at, userId, appId);
    return result.changes > 0;
  }

  async putComputer(computer: ComputerRecord): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO computers (id, user_id, name, endpoint, token_hash, platform, version, created_at, last_seen_at, revoked_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, endpoint = excluded.endpoint, " +
          "token_hash = excluded.token_hash, platform = excluded.platform, version = excluded.version, " +
          "last_seen_at = excluded.last_seen_at, revoked_at = excluded.revoked_at",
      )
      .run(
        computer.id, computer.userId, computer.name, computer.endpoint, computer.tokenHash, computer.platform, computer.version,
        computer.createdAt, computer.lastSeenAt, computer.revokedAt,
      );
  }

  async getComputer(id: string): Promise<ComputerRecord | null> {
    const row = this.source.read().query<ComputerRow, [string]>("SELECT * FROM computers WHERE id = ?").get(id);
    return row ? toComputer(row) : null;
  }

  async computerByToken(tokenHash: string): Promise<ComputerRecord | null> {
    const row = this.source.read().query<ComputerRow, [string]>("SELECT * FROM computers WHERE token_hash = ?").get(tokenHash);
    return row ? toComputer(row) : null;
  }

  async listComputers(userId: string, options: { revoked?: boolean } = {}): Promise<ComputerRecord[]> {
    const where = options.revoked ? "" : " AND revoked_at IS NULL";
    return this.source
      .read()
      .query<ComputerRow, [string]>(`SELECT * FROM computers WHERE user_id = ?${where} ORDER BY created_at, rowid`)
      .all(userId)
      .map(toComputer);
  }

  async touchComputer(id: string, at: string, version: string, platform: string): Promise<void> {
    (await this.source.write())
      .query("UPDATE computers SET last_seen_at = ?, version = ?, platform = ? WHERE id = ?")
      .run(at, version, platform, id);
  }

  async revokeComputer(id: string, at: string): Promise<boolean> {
    const result = (await this.source.write()).query("UPDATE computers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, id);
    return result.changes > 0;
  }

  async addComputerSandbox(computerId: string, userId: string, sandboxId: string): Promise<void> {
    (await this.source.write())
      .query("INSERT INTO computer_sandboxes (user_id, sandbox_id, computer_id) VALUES (?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO NOTHING")
      .run(userId, sandboxId, computerId);
  }

  async computerOfSandbox(userId: string, sandboxId: string): Promise<string | null> {
    const row = this.source
      .read()
      .query<{ computer_id: string }, [string, string]>("SELECT computer_id FROM computer_sandboxes WHERE user_id = ? AND sandbox_id = ?")
      .get(userId, sandboxId);
    return row?.computer_id ?? null;
  }

  async sandboxesOfComputer(computerId: string): Promise<string[]> {
    return this.source
      .read()
      .query<{ sandbox_id: string }, [string]>("SELECT sandbox_id FROM computer_sandboxes WHERE computer_id = ?")
      .all(computerId)
      .map((row) => row.sandbox_id);
  }

  async removeComputerSandbox(userId: string, sandboxId: string): Promise<void> {
    (await this.source.write()).query("DELETE FROM computer_sandboxes WHERE user_id = ? AND sandbox_id = ?").run(userId, sandboxId);
  }

  async liveComputerOfEndpoint(endpoint: string): Promise<ComputerRecord | null> {
    const row = this.source.read().query<ComputerRow, [string]>("SELECT * FROM computers WHERE endpoint = ? AND revoked_at IS NULL").get(endpoint);
    return row ? toComputer(row) : null;
  }

  async computerSandboxes(userId: string): Promise<Record<string, string>> {
    const rows = this.source
      .read()
      .query<{ sandbox_id: string; computer_id: string }, [string]>("SELECT sandbox_id, computer_id FROM computer_sandboxes WHERE user_id = ?")
      .all(userId);
    return Object.fromEntries(rows.map((row) => [row.sandbox_id, row.computer_id]));
  }

  async putConnectionGrant(grant: ConnectionGrant): Promise<void> {
    (await this.source.write())
      .query(
        "INSERT INTO connection_grants (id, user_id, kind, source_sandbox_id, source_docker_host, source_port, audience_kind, " +
          "audience_id, source_endpoint, audience_endpoint, created_at, expires_at, revoked_at, end_reason) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET " +
          "source_docker_host = excluded.source_docker_host, source_port = excluded.source_port, " +
          "source_endpoint = excluded.source_endpoint, audience_endpoint = excluded.audience_endpoint, " +
          "expires_at = excluded.expires_at, revoked_at = excluded.revoked_at, end_reason = excluded.end_reason",
      )
      .run(...connectionGrantValues(grant));
  }

  async getConnectionGrant(id: string): Promise<ConnectionGrant | null> {
    const row = this.source.read().query<ConnectionGrantRow, [string]>("SELECT * FROM connection_grants WHERE id = ?").get(id);
    return row ? toConnectionGrant(row) : null;
  }

  async openConnectionGrants(userId?: string, sandboxId?: string): Promise<ConnectionGrant[]> {
    const db = this.source.read();
    // Oldest first; a tie of `created_at` (one millisecond) goes to the insert order, never the random ID.
    const order = " ORDER BY created_at, rowid";
    if (userId === undefined) {
      return db.query<ConnectionGrantRow, []>(`SELECT * FROM connection_grants WHERE revoked_at IS NULL${order}`).all().map(toConnectionGrant);
    }
    if (sandboxId === undefined) {
      return db
        .query<ConnectionGrantRow, [string]>(`SELECT * FROM connection_grants WHERE revoked_at IS NULL AND user_id = ?${order}`)
        .all(userId)
        .map(toConnectionGrant);
    }
    return db
      .query<ConnectionGrantRow, [string, string, string]>(
        "SELECT * FROM connection_grants WHERE revoked_at IS NULL AND user_id = ? " +
          `AND (source_sandbox_id = ? OR (audience_kind = 'sandbox' AND audience_id = ?))${order}`,
      )
      .all(userId, sandboxId, sandboxId)
      .map(toConnectionGrant);
  }

  async revokeConnectionGrant(id: string, at: string, reason: string): Promise<boolean> {
    const result = (await this.source.write())
      .query("UPDATE connection_grants SET revoked_at = ?, end_reason = ? WHERE id = ? AND revoked_at IS NULL")
      .run(at, reason, id);
    return result.changes > 0;
  }
}
