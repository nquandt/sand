/**
 * The session store (docs/ui-architecture.md, section 6). Preview.
 *
 * The log (`events`) is append only. In the same transaction, `append` updates the projections:
 * `items`, `requests`, the prompt of a turn, the session status and attention, and the text index.
 * The control plane gives the sequence numbers. A client or a bridge does not.
 */
import type {
  ApprovalMode,
  AgentRequest,
  Attention,
  CheckpointManifest,
  CheckpointSummary,
  ImportBody,
  Item,
  NativeHandle,
  OpenRequest,
  Prompt,
  PromptIntent,
  QuestionRoute,
  RequestDecision,
  Session,
  SessionConfigState,
  SessionEndReason,
  SessionLimits,
  SessionEvent,
  SessionMode,
  SessionPolicy,
  SessionPullRequest,
  SessionQuestions,
  SessionSource,
  SessionStatus,
} from "../../contract/session.ts";
import { MAX_SESSION_PULL_REQUESTS, policyWidening } from "../../contract/session.ts";
import {
  SERVICE_EVENT_PAGE_SIZE,
  SERVICE_EVENT_RETENTION_DAYS,
  SERVICE_PULL_REQUEST_EVENT_TYPES,
  SERVICE_REQUEST_EVENT_TYPES,
  type ServiceEvent,
  type ServiceEventPullRequest,
  type ServiceEventType,
} from "../../contract/service.ts";
import { cleanRepoKey, MAX_REPOS, type RepoRef } from "../../contract/repo.ts";
import { sumUsageEvents, type UsageEventData, type UsageTotals } from "@sand/client-core/usage.ts";
import type { Db, Tx } from "./db.ts";
import { attentionOf, failureNotice, failureNotices, itemText, recoveryOf, redact, statusAfter, TURN_END, type NoticeItem } from "./reducer.ts";
import type { NotificationKind } from "../store.ts";

/** S7: a policy update that would widen the policy of the sandbox (the API answers 403 `policy_widening`). */
export class PolicyWideningError extends Error {}

/** Limit the process-local skip cache; rerunning the idempotent backfill for an evicted session is safe. */
const MAX_BACKFILLED_SESSIONS = 256;

/** The model that the person selected for a session (`session_model_choice`). */
export interface ModelChoice {
  model: string;
  status: "pending" | "applied" | "rejected";
  error?: string;
  /** The configure command that went to the bridge and has no result yet. */
  commandId?: string;
}

/** The owner-selected session approval policy and its bridge acknowledgement. */
export interface ApprovalModeChoice {
  approvalMode: ApprovalMode;
  status: "pending" | "applied" | "rejected";
  error?: string;
  commandId?: string;
}

export interface NewEvent {
  type: string;
  data: unknown;
  actor: string;
  promptId?: string | null;
  itemId?: string | null;
  /** The `bridgeSeq` of a bridge event. */
  bridgeSeq?: number;
}

export interface CreateSession {
  ownerUserId: string;
  tenantId: string;
  title: string;
  harness: string;
  backend: string;
  mode: SessionMode;
  source: SessionSource;
  approvalMode?: ApprovalMode;
  projectId?: string;
  status?: SessionStatus;
  currentSandboxId?: string | null;
  nativeKey?: string | null;
  repos?: { repo: string; baseBranch?: string }[];
  capabilities?: string[];
  /** The app ID of the service that makes the session for its owner (docs/service-callers.md). */
  via?: string | null;
  /** The chain of services of an agent host call with `x-via` (docs/agent-host.md, section 15). Null: none. */
  viaChain?: string[] | null;
  /** Opaque labels (validated by the caller: contract `LabelMap`). Sand sets `sand.*` keys only. */
  labels?: Record<string, string>;
  /** S5: the limits that the control plane enforces (validated by the caller). Not there: none. */
  limits?: { deadlineAt: string | null; maxTurns: number | null };
  /** E6: the question route (resolved by the caller: defaults and checks). Not there: no row (the route of `toQuestions`). */
  questions?: SessionQuestions;
  /** R-15: the policy of the new sandbox `currentSandboxId` (validated by the caller). Not there: none. */
  policy?: SessionPolicy;
  /** The Switchboard profile of the session (validated by the caller), fixed for its life. Not there: none. */
  switchboardProfile?: string | null;
}

/** R-15: the policy of a sandbox (`sandbox_policies`). */
interface PolicyRow {
  user_id: string;
  sandbox_id: string;
  git: string | null;
  branch_prefix: string | null;
  pull_request: string | null;
  /** The feed names as JSON. Null: no limit. */
  feeds?: string | null;
  /** S7: the repository keys as JSON. Null: no limit. */
  repositories?: string | null;
  /** The session that made the policy. */
  session_id: string;
}

const toPolicy = (row: PolicyRow | undefined): SessionPolicy | null =>
  row
    ? {
        ...(row.git ? { git: row.git as SessionPolicy["git"] } : {}),
        ...(row.branch_prefix ? { branchPrefix: row.branch_prefix } : {}),
        ...(row.pull_request ? { pullRequest: row.pull_request as SessionPolicy["pullRequest"] } : {}),
        ...(row.feeds ? { feeds: JSON.parse(row.feeds) as string[] } : {}),
        ...(row.repositories ? { repositories: JSON.parse(row.repositories) as string[] } : {}),
      }
    : null;

/** S5: the limits of a session and its end (`session_limits`). */
interface LimitsRow {
  session_id: string;
  deadline_at: string | null;
  max_turns: number | null;
  turns: number;
  ended_reason: string | null;
  ended_at: string | null;
}

/** E6: the question route of a session (`session_questions`). */
interface QuestionsRow {
  session_id: string;
  route: string;
  escalate_after_seconds: number | null;
  parent: string | null;
}

/**
 * E6: the setting of a session. No row (a session from before E6, or a terminal session): `parent` when a service or
 * an agent host made it (`via`), else `human`, with no timer; thus a service keeps the answers that it gave before E6.
 */
const toQuestions = (row: QuestionsRow | undefined, session: Pick<SessionRow, "via">): SessionQuestions =>
  row
    ? { route: row.route as QuestionRoute, escalateAfterSeconds: row.escalate_after_seconds === null ? null : num(row.escalate_after_seconds), parent: row.parent }
    : { route: session.via ? "parent" : "human", escalateAfterSeconds: null, parent: session.via ? `service:${session.via}` : null };

/** E6: the due time of the escalate timer of a request opened at `openedAt`, or null (no timer, or not `parent`). */
const escalateAtOf = (row: QuestionsRow | undefined, openedAt: string): string | null =>
  row?.route === "parent" && row.escalate_after_seconds !== null
    ? new Date(Date.parse(openedAt) + num(row.escalate_after_seconds) * 1000).toISOString()
    : null;

/** E8a: a parked session (`session_parks`, docs/elicitation.md, section 3.5). */
interface ParkRow {
  session_id: string;
  prompt_id: string;
  request_ids: string;
  checkpoint_id: string | null;
  process: number | null;
  resume_command_id: string;
  at: string;
}

/** E8a: the park of a session as the control plane uses it. */
export interface SessionPark {
  promptId: string;
  requestIds: string[];
  checkpointId: string | null;
  process: number | null;
  /** The command ID of the continuation (`prompt.resume`): the bridge runs it one time. */
  resumeCommandId: string;
  at: string;
}

const toPark = (row: ParkRow): SessionPark => ({
  promptId: row.prompt_id, requestIds: JSON.parse(row.request_ids) as string[], checkpointId: row.checkpoint_id,
  process: row.process === null ? null : num(row.process), resumeCommandId: row.resume_command_id, at: row.at,
});

/** E8a: the reason of the end of a parked prompt by an interrupt (the feed has no error code for it). */
export const PARKED_INTERRUPT = "parked";

/** E8a: the text of the tool call of a parked request after the park ends. */
const PARKED_TOOL_ERROR = "The sandbox was parked while this call waited for an answer. The answer went to the agent in a new message.";

/** E8a: the events that start or end a park, or that a parked session ignores (`runtime.exited`). */
const PARK_EVENTS: Record<string, true> = {
  "turn.parked": true, "turn.started": true, "turn.completed": true, "turn.failed": true, "turn.canceled": true, "runtime.exited": true,
};

/** S5: the answer of the count of one model request of a session (`countModelTurn`). */
export type ModelTurn =
  /** The request may go: the session has no limits, or it is under them (and the request is counted). */
  | { state: "ok" }
  /** The session ended before: `reason` is its end reason. */
  | { state: "ended"; reason: SessionEndReason }
  /** The request would pass a limit now: the caller ends the session with this reason. Not counted. */
  | { state: "limit"; reason: SessionEndReason };

/** S5: the reasons of a turn that the control plane canceled, and that a reconnecting harness must still interrupt. */
const CONTROL_INTERRUPTS: Record<string, true> = { bridge_lost: true, deadline: true, turn_limit: true };

export interface ListFilter {
  /** Only the sessions that have all of these labels (key and value). */
  labels?: Record<string, string>;
  backend?: string;
  projectId?: string;
  sandboxId?: string;
  includeArchived?: boolean;
  limit?: number;
  /** Only the sessions that this service made (docs/service-callers.md). Not there: all sessions of the person. */
  via?: string;
}

/** A due notification trigger with only the session/request fields needed to render its card. */
export interface NotificationCandidate {
  ownerUserId: string;
  sessionId: string;
  sandboxId: string | null;
  sessionTitle: string;
  requestId: string | null;
  promptId: string | null;
  kind: NotificationKind;
  at: string;
  dueAt: string;
  request?: AgentRequest;
  note?: string;
}

/** What a `terminal` session needs to know about a sandbox. */
export interface TerminalSandbox {
  sandboxId: string;
  name: string;
  backend: string;
  /** The state of the sandbox record, for example "running", "stopped", or "lost". */
  state: string;
  harness: string | null;
  /** The app ID of the service that made the sandbox. Null or not there: the person. */
  via?: string | null;
  /** False: a cloud sandbox with no compute (retired, or its placement was removed). Not there: unknown. */
  compute?: boolean;
  /** The computer of the local agent that has the sandbox (docs/host-agent.md). Not there: no computer. */
  computer?: string;
}

/** The status of the terminal session of a sandbox. A state that sand does not know gives `paused`. */
export function terminalStatus(state: string): SessionStatus {
  if (state === "running") return "idle";
  if (state === "lost" || state === "failed" || state === "error") return "failed";
  return "paused";
}

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  itemId: string;
  kind: string;
  snippet: string;
  seq: number;
  updatedAt: string;
}

export interface StoredItem {
  item: Item;
  firstSeq: number;
  lastSeq: number;
  promptId: string | null;
}

interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  owner_user_id: string;
  visibility: string;
  mode: string;
  source: string;
  harness: string;
  status: string;
  status_version: number;
  attention: string;
  current_sandbox_id: string | null;
  backend: string;
  capabilities: string;
  native: string | null;
  native_key: string | null;
  config: string | null;
  last_seq: number;
  last_turn_end_seq: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  via?: string | null;
  via_chain?: string | null;
  switchboard_profile?: string | null;
  last_read_seq?: number | null;
  last_checkpoint_at?: string | null;
}

interface EventRow {
  session_id: string;
  seq: number;
  id: string;
  type: string;
  item_id: string | null;
  prompt_id: string | null;
  actor: string;
  data: string;
  created_at: string;
}

interface PromptRow {
  id: string;
  session_id: string;
  author: string;
  source: string;
  content: string;
  intent: string;
  client_request_id: string;
  status: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

interface ServiceEventRow {
  cursor: number;
  session_id: string;
  type: ServiceEventType;
  prompt_id: string | null;
  status: string | null;
  error_code: string | null;
  labels: string;
  at: string;
  request_id?: string | null;
  request_kind?: string | null;
  pull_request?: string | null;
}

/**
 * E4: what the feed may give besides the status rows. `requests`: the `request.*` and `session.parked` rows.
 * `pullRequests`: the `pull_request.opened` rows (docs/git.md, "The pull requests of a session").
 */
export interface ServiceEventInclude {
  requests?: boolean;
  pullRequests?: boolean;
}

/** A pull request that the relay saw the Git host create or update (src/control/pull-requests.ts). */
export interface PullRequestRecord {
  host: string;
  repository: string;
  number: number;
  url: string;
  head: string | null;
  base: string | null;
  draft: boolean | null;
}

/** A row of `session_pull_requests`. */
interface PullRequestRow {
  session_id: string;
  repository: string;
  number: number;
  host: string;
  sandbox_id: string;
  url: string;
  head: string | null;
  base: string | null;
  draft: number | null;
  created_at: string;
  updated_at: string;
}

const toPullRequest = (row: PullRequestRow): SessionPullRequest => ({
  host: row.host,
  repository: row.repository,
  number: num(row.number),
  url: row.url,
  head: row.head,
  base: row.base,
  draft: row.draft === null || row.draft === undefined ? null : num(row.draft) === 1,
  sandboxId: row.sandbox_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** E4: a request that a projection opened, answered, canceled or escalated: one feed row. */
interface RequestChange {
  type: "request.opened" | "request.answered" | "request.canceled" | "request.escalated";
  requestId: string;
  kind: string;
  promptId: string | null;
}

export interface ServiceEventPage {
  events: ServiceEvent[];
  cursor: number;
  more: boolean;
  latestCursor: number;
  expired: boolean;
  invalid: boolean;
}

const num = (value: unknown): number => Number(value ?? 0);
const SERVICE_ERROR_CODES: Record<string, true> = {
  session_timeout: true, turn_timeout: true, finish_timeout: true, sandbox_lost: true, boot_timeout: true, start_timeout: true,
  harness_error: true, bad_env: true, protocol_mismatch: true, cancelled: true, bridge_lost: true,
};

const toLimits = (row: LimitsRow | undefined): Pick<Session, "limits" | "ended"> => ({
  limits: row ? { deadlineAt: row.deadline_at, maxTurns: row.max_turns === null ? null : num(row.max_turns), turns: num(row.turns) } : null,
  ended: row?.ended_reason && row.ended_at ? { reason: row.ended_reason as SessionEndReason, at: row.ended_at } : null,
});

const toSession = (
  row: SessionRow,
  repos: SessionRepos = { owned: [], used: [], reported: [] },
  labels: Record<string, string> = {},
  limits?: LimitsRow,
  policy?: PolicyRow,
  questions?: QuestionsRow,
  park?: ParkRow,
  pullRequests: PullRequestRow[] = [],
): Session => ({
  id: row.id,
  projectId: row.project_id,
  title: row.title,
  ownerUserId: row.owner_user_id,
  visibility: row.visibility as Session["visibility"],
  mode: row.mode as SessionMode,
  source: row.source as SessionSource,
  harness: row.harness,
  status: row.status as SessionStatus,
  statusVersion: num(row.status_version),
  attention: row.attention as Attention,
  currentSandboxId: row.current_sandbox_id,
  backend: row.backend,
  capabilities: JSON.parse(row.capabilities) as string[],
  native: row.native ? (JSON.parse(row.native) as NativeHandle) : null,
  repos: repos.owned,
  usedRepos: repos.used,
  reportedRepos: repos.reported,
  via: row.via ?? null,
  viaChain: row.via_chain ? row.via_chain.split(",") : null,
  labels,
  lastSeq: num(row.last_seq),
  lastReadSeq: num(row.last_read_seq),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  archivedAt: row.archived_at,
  savedAt: row.last_checkpoint_at ?? null,
  ...toLimits(limits),
  policy: toPolicy(policy),
  switchboardProfile: row.switchboard_profile ?? null,
  questions: toQuestions(questions, row),
  parked: park ? { at: park.at, promptId: park.prompt_id } : null,
  pullRequests: pullRequests.map(toPullRequest),
});

const toEvent = (row: EventRow): SessionEvent => ({
  sessionId: row.session_id,
  seq: num(row.seq),
  id: row.id,
  type: row.type,
  itemId: row.item_id,
  promptId: row.prompt_id,
  actor: row.actor,
  data: JSON.parse(row.data),
  createdAt: row.created_at,
});

const toPrompt = (row: PromptRow): Prompt => ({
  id: row.id,
  sessionId: row.session_id,
  author: row.author,
  source: row.source,
  content: row.content,
  intent: row.intent as PromptIntent,
  clientRequestId: row.client_request_id,
  status: row.status as Prompt["status"],
  error: row.error,
  createdAt: row.created_at,
  startedAt: row.started_at,
  completedAt: row.completed_at,
});

/** The repository keys of a session, by source: the owner (trusted), the Git proxy (used), the bridge (reported). */
interface SessionRepos { owned: string[]; used: string[]; reported: string[] }

/** Keys only, no repeat, at most MAX_REPOS, in order. A text that is no key and no remote URL is dropped. */
export function normalizeRepos(repos: RepoRef[]): RepoRef[] {
  const seen = new Set<string>();
  const out: RepoRef[] = [];
  for (const entry of repos) {
    const repo = cleanRepoKey(entry.repo);
    // The GitHub authorization compares in lower case, thus two keys that differ in case are one repository.
    if (!repo || seen.has(repo.toLowerCase())) continue;
    seen.add(repo.toLowerCase());
    out.push({ repo, ...(entry.baseBranch && entry.baseBranch.length <= 255 ? { baseBranch: entry.baseBranch } : {}) });
    if (out.length >= MAX_REPOS) break;
  }
  return out;
}

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

/** Make a query for FTS5 from the text of a person: each word is a quoted term, and all terms must match. */
export function ftsQuery(text: string): string {
  return text
    .split(/\s+/)
    .map((word) => word.replace(/"/g, ""))
    .filter(Boolean)
    .map((word) => `"${word}"`)
    .join(" ");
}

/** One EXISTS clause for each label: a session matches only when it has all of them (AND). */
function labelClauses(labels: Record<string, string>, where: string[], params: unknown[]): void {
  for (const [key, value] of Object.entries(labels)) {
    where.push("EXISTS (SELECT 1 FROM session_labels l WHERE l.session_id = s.id AND l.key = ? AND l.value = ?)");
    params.push(key, value);
  }
}

export class SessionStore {
  /** The clock. Tests can replace it. */
  now: () => string = () => new Date().toISOString();

  constructor(readonly db: Db) {}

  // ------------------------------------------------------------------ projects and sessions

  /** The personal project of a user. Sand makes it the first time. */
  async personalProject(userId: string, tenantId: string): Promise<string> {
    const found = await this.db.get<{ id: string }>("SELECT id FROM projects WHERE owner_user_id = ? AND kind = 'personal'", userId);
    if (found) return found.id;
    const id = newId("prj");
    await this.db.run(
      "INSERT INTO projects (id, tenant_id, name, kind, owner_user_id, created_at) VALUES (?, ?, 'Personal', 'personal', ?, ?) ON CONFLICT DO NOTHING",
      id, tenantId, userId, this.now(),
    );
    return (await this.db.get<{ id: string }>("SELECT id FROM projects WHERE owner_user_id = ? AND kind = 'personal'", userId))!.id;
  }

  async createSession(input: CreateSession): Promise<Session> {
    const projectId = input.projectId ?? (await this.personalProject(input.ownerUserId, input.tenantId));
    const id = newId("ses");
    const at = this.now();
    const status = input.status ?? "starting";
    await this.db.tx(async (tx) => {
      await tx.run(
        `INSERT INTO sessions (id, project_id, title, owner_user_id, visibility, mode, source, harness, status, status_version,
          attention, current_sandbox_id, backend, capabilities, native_key, last_seq, last_turn_end_seq, created_at, updated_at, via, via_chain,
          switchboard_profile)
         VALUES (?, ?, ?, ?, 'private', ?, ?, ?, ?, 1, 'none', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
        id, projectId, input.title, input.ownerUserId, input.mode, input.source, input.harness, status,
        input.currentSandboxId ?? null, input.backend, JSON.stringify(input.capabilities ?? []), input.nativeKey ?? null, at, at,
        input.via ?? null, input.viaChain?.length ? input.viaChain.join(",") : null, input.switchboardProfile ?? null,
      );
      const approvalMode = input.approvalMode ?? "auto";
      const approvalStatus = input.mode === "chat" && input.source === "bridge" ? "pending" : "applied";
      await tx.run(
        "INSERT INTO session_approval_mode (session_id, mode, status, updated_at) VALUES (?, ?, ?, ?)",
        id, approvalMode, approvalStatus, at,
      );
      await tx.run(
        "INSERT INTO session_participants (session_id, principal, role, joined_at, last_read_seq) VALUES (?, ?, 'owner', ?, 0)",
        id, input.ownerUserId, at,
      );
      // No repository given: take those of the sandbox (the CLI or the bridge reported them). Never invent one.
      let repos = normalizeRepos(input.repos ?? []);
      if (repos.length === 0 && input.currentSandboxId) repos = await this.sandboxReposIn(tx, input.ownerUserId, input.currentSandboxId);
      await this.insertRepos(tx, id, repos);
      // The repositories that the Git proxy saw the sandbox read before this session (R13).
      if (input.currentSandboxId) await this.copyGitReads(tx, id, input.ownerUserId, input.currentSandboxId);
      for (const [key, value] of Object.entries(input.labels ?? {})) {
        await tx.run("INSERT INTO session_labels (session_id, key, value) VALUES (?, ?, ?)", id, key, value);
      }
      // R-15: the policy of the new sandbox. Written once; a second session of the sandbox does not change it.
      if (input.policy && input.currentSandboxId) await this.putPolicyIn(tx, input.ownerUserId, input.currentSandboxId, input.policy, id, at, false);
      if (input.limits) {
        await tx.run(
          "INSERT INTO session_limits (session_id, deadline_at, max_turns, turns) VALUES (?, ?, ?, 0)",
          id, input.limits.deadlineAt, input.limits.maxTurns,
        );
      }
      if (input.questions) await this.putQuestionsIn(tx, id, input.questions, at);
      await this.appendIn(tx, id, [{ type: "session.created", actor: input.ownerUserId, data: { title: input.title, harness: input.harness, backend: input.backend, mode: input.mode, source: input.source, approvalMode, approvalStatus, ...(input.questions ? { questions: input.questions } : {}) } }]);
      await this.writeServiceEvent(tx, id, "session.created", at, { status });
    });
    return (await this.getSession(input.ownerUserId, id))!;
  }

  /**
   * The ID of the chat session of this user that uses this sandbox, if there is one. A sandbox has one chat session
   * at a time. The owner is part of the key: a sandbox ID alone does not give another person's session.
   */
  async chatSessionOnSandbox(userId: string, sandboxId: string): Promise<string | null> {
    const row = await this.db.get<{ id: string }>("SELECT id FROM sessions WHERE current_sandbox_id = ? AND mode = 'chat' AND owner_user_id = ?", sandboxId, userId);
    return row?.id ?? null;
  }

  /** The session, if this user can read it. The first release: only the owner. */
  async getSession(userId: string, id: string): Promise<Session | null> {
    const row = await this.db.get<SessionRow>(
      `SELECT s.*, p.last_read_seq FROM sessions s
         JOIN session_participants p ON p.session_id = s.id AND p.principal = ? AND p.role <> 'actor'
       WHERE s.id = ?`,
      userId, id,
    );
    return row ? toSession(row, (await this.reposOf([id])).get(id), (await this.labelsOf([id])).get(id), (await this.limitsOf([id])).get(id), (await this.policiesOf([row])).get(id), (await this.questionsOf([id])).get(id), (await this.parksOf([id])).get(id), (await this.pullRequestsOf([id])).get(id)) : null;
  }

  /** The session with no access check. Only for the bridge path, which has its own token check. */
  async sessionById(id: string): Promise<Session | null> {
    const row = await this.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
    return row ? toSession(row, (await this.reposOf([id])).get(id), (await this.labelsOf([id])).get(id), (await this.limitsOf([id])).get(id), (await this.policiesOf([row])).get(id), (await this.questionsOf([id])).get(id), (await this.parksOf([id])).get(id), (await this.pullRequestsOf([id])).get(id)) : null;
  }

  /**
   * R-15: the policy rows of the sandboxes of sessions, by session ID. A session whose sandbox has no policy is not in
   * the map. The key is the owner and the sandbox, thus a session on a sandbox made by an earlier session shows it too.
   */
  private async policiesOf(rows: Pick<SessionRow, "id" | "owner_user_id" | "current_sandbox_id">[]): Promise<Map<string, PolicyRow>> {
    const out = new Map<string, PolicyRow>();
    const wanted = rows.filter((row) => row.current_sandbox_id);
    for (let start = 0; start < wanted.length; start += 200) {
      const chunk = wanted.slice(start, start + 200);
      const found = await this.db.all<PolicyRow>(
        `SELECT * FROM sandbox_policies WHERE ${chunk.map(() => "(user_id = ? AND sandbox_id = ?)").join(" OR ")}`,
        ...chunk.flatMap((row) => [row.owner_user_id, row.current_sandbox_id]),
      );
      const byKey = new Map(found.map((item) => [`${item.user_id} ${item.sandbox_id}`, item]));
      for (const row of chunk) {
        const policy = byKey.get(`${row.owner_user_id} ${row.current_sandbox_id}`);
        if (policy) out.set(row.id, policy);
      }
    }
    return out;
  }

  /**
   * R-15: the policy of a sandbox of an owner, for the Git proxy and the relay. Null: the sandbox has none (the
   * deployment and the identity or login alone decide).
   */
  async sandboxPolicy(userId: string, sandboxId: string): Promise<SessionPolicy | null> {
    return toPolicy((await this.db.get<PolicyRow>("SELECT * FROM sandbox_policies WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId)) ?? undefined);
  }

  /** S7: the session that made the policy of a sandbox (for the audit of a refusal). Null: no policy. */
  async policySession(userId: string, sandboxId: string): Promise<string | null> {
    return (await this.db.get<{ session_id: string }>("SELECT session_id FROM sandbox_policies WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId))?.session_id ?? null;
  }

  /** S5: the limits rows of sessions. A session with no limits is not in the map. */
  private limitsOf(ids: string[]): Promise<Map<string, LimitsRow>> {
    return this.rowsBySession<LimitsRow>("session_limits", ids);
  }

  /** E6: the question rows of sessions. A session from before E6 is not in the map. */
  private questionsOf(ids: string[]): Promise<Map<string, QuestionsRow>> {
    return this.rowsBySession<QuestionsRow>("session_questions", ids);
  }

  /** E8a: the park rows of sessions. A session that is not parked is not in the map. */
  private parksOf(ids: string[]): Promise<Map<string, ParkRow>> {
    return this.rowsBySession<ParkRow>("session_parks", ids);
  }

  /**
   * The pull-request rows of sessions, the oldest first (docs/git.md, "The pull requests of a session"). At most
   * MAX_SESSION_PULL_REQUESTS for each session (the store writes no more). A session with none is not in the map.
   */
  private async pullRequestsOf(ids: string[]): Promise<Map<string, PullRequestRow[]>> {
    const out = new Map<string, PullRequestRow[]>();
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const rows = await this.db.all<PullRequestRow>(
        `SELECT * FROM session_pull_requests WHERE session_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY created_at, repository, number`,
        ...chunk,
      );
      for (const row of rows) {
        const list = out.get(row.session_id) ?? [];
        list.push(row);
        out.set(row.session_id, list);
      }
    }
    return out;
  }

  /**
   * Record a pull request that the relay saw the Git host create (`kind: "create"`) or update for the session on this
   * sandbox (docs/git.md, "The pull requests of a session"). A new row of a create writes the feed row
   * `pull_request.opened`. A create of a row that exists, or an update of a row that exists, changes the fields that the
   * answer gives (null keeps the old value). An update of a pull request that this session did not open: nothing.
   * Returns `opened`, `updated`, or null (nothing written: no such session, no row, or the session has
   * MAX_SESSION_PULL_REQUESTS).
   */
  async recordPullRequest(sessionId: string, sandboxId: string, kind: "create" | "update", pr: PullRequestRecord): Promise<"opened" | "updated" | null> {
    return this.db.tx(async (tx) => {
      if (!(await tx.get("SELECT 1 FROM sessions WHERE id = ?", sessionId))) return null;
      const at = this.now();
      const draft = pr.draft === null ? null : pr.draft ? 1 : 0;
      const existing = await tx.get("SELECT 1 FROM session_pull_requests WHERE session_id = ? AND repository = ? AND number = ?", sessionId, pr.repository, pr.number);
      if (existing) {
        await tx.run(
          `UPDATE session_pull_requests SET url = ?, head = COALESCE(?, head), base = COALESCE(?, base), draft = COALESCE(?, draft), updated_at = ?
           WHERE session_id = ? AND repository = ? AND number = ?`,
          pr.url, pr.head, pr.base, draft, at, sessionId, pr.repository, pr.number,
        );
        return "updated";
      }
      if (kind !== "create") return null;
      const count = await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM session_pull_requests WHERE session_id = ?", sessionId);
      if (num(count?.n) >= MAX_SESSION_PULL_REQUESTS) return null;
      await tx.run(
        `INSERT INTO session_pull_requests (session_id, repository, number, host, sandbox_id, url, head, base, draft, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId, pr.repository, pr.number, pr.host, sandboxId, pr.url, pr.head, pr.base, draft, at, at,
      );
      const pullRequest: ServiceEventPullRequest = {
        host: pr.host, repository: pr.repository, number: pr.number, url: pr.url, head: pr.head, base: pr.base, draft: pr.draft, sandboxId,
      };
      await this.writeServiceEvent(tx, sessionId, "pull_request.opened", at, { pullRequest });
      return "opened";
    });
  }

  /** The rows of a table keyed by `session_id`, for many sessions, in chunks of 200. */
  private async rowsBySession<T extends { session_id: string }>(table: "session_limits" | "session_questions" | "session_parks", ids: string[]): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const rows = await this.db.all<T>(`SELECT * FROM ${table} WHERE session_id IN (${chunk.map(() => "?").join(", ")})`, ...chunk);
      for (const row of rows) out.set(row.session_id, row);
    }
    return out;
  }

  /** E6: the question row of one session, in a transaction. */
  private async questionsIn(tx: Pick<Tx, "get">, sessionId: string): Promise<QuestionsRow | undefined> {
    return (await tx.get<QuestionsRow>("SELECT * FROM session_questions WHERE session_id = ?", sessionId)) ?? undefined;
  }

  /**
   * E6: write the question setting of a session, and set the escalate timer of its open requests that did not escalate
   * again (from the time each opened): the setting applies at once to the requests that wait.
   */
  private async putQuestionsIn(tx: Tx, sessionId: string, questions: SessionQuestions, at: string): Promise<void> {
    await tx.run(
      `INSERT INTO session_questions (session_id, route, escalate_after_seconds, parent, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE SET route = excluded.route, escalate_after_seconds = excluded.escalate_after_seconds,
         parent = excluded.parent, updated_at = excluded.updated_at`,
      sessionId, questions.route, questions.escalateAfterSeconds, questions.parent, at,
    );
    const row = await this.questionsIn(tx, sessionId);
    const open = await tx.all<{ id: string; created_at: string }>(
      "SELECT id, created_at FROM requests WHERE session_id = ? AND status = 'open' AND escalated_at IS NULL", sessionId,
    );
    for (const request of open) {
      await tx.run("UPDATE requests SET escalate_at = ? WHERE session_id = ? AND id = ?", escalateAtOf(row, request.created_at), sessionId, request.id);
    }
  }

  /** The labels of sessions. A session with no label is not in the map. */
  private async labelsOf(ids: string[]): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>();
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const rows = await this.db.all<{ session_id: string; key: string; value: string }>(
        `SELECT session_id, key, value FROM session_labels WHERE session_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY session_id, key`,
        ...chunk,
      );
      for (const row of rows) {
        const entry = out.get(row.session_id) ?? {};
        entry[row.key] = row.value;
        out.set(row.session_id, entry);
      }
    }
    return out;
  }

  /**
   * The IDs of the sessions of one person that have all of these labels (and, for a service, that the service made).
   * For the usage read: the labels live here, the usage rows in the main store, thus the service joins them.
   */
  async sessionIdsWithLabels(userId: string, labels: Record<string, string>, via?: string): Promise<Set<string>> {
    const where = ["s.owner_user_id = ?"];
    const params: unknown[] = [userId];
    if (via) (where.push("s.via = ?"), params.push(via));
    labelClauses(labels, where, params);
    const rows = await this.db.all<{ id: string }>(`SELECT s.id FROM sessions s WHERE ${where.join(" AND ")}`, ...params);
    return new Set(rows.map((row) => row.id));
  }

  /** The value of one label key for each session of one person (for a service: its sessions) that has the key. */
  async labelValues(userId: string, key: string, via?: string): Promise<Map<string, string>> {
    const rows = await this.db.all<{ session_id: string; value: string }>(
      `SELECT l.session_id, l.value FROM session_labels l JOIN sessions s ON s.id = l.session_id
       WHERE l.key = ? AND s.owner_user_id = ?${via ? " AND s.via = ?" : ""}`,
      ...(via ? [key, userId, via] : [key, userId]),
    );
    return new Map(rows.map((row) => [row.session_id, row.value]));
  }

  async listSessions(userId: string, filter: ListFilter = {}): Promise<Session[]> {
    // An actor of an agent host (docs/agent-host.md) is a participant, not a reader: only the owner lists the session.
    const where = ["p.principal = ?", "p.role <> 'actor'"];
    const params: unknown[] = [userId];
    if (!filter.includeArchived) where.push("s.archived_at IS NULL");
    if (filter.backend) (where.push("s.backend = ?"), params.push(filter.backend));
    if (filter.projectId) (where.push("s.project_id = ?"), params.push(filter.projectId));
    if (filter.sandboxId) (where.push("s.current_sandbox_id = ?"), params.push(filter.sandboxId));
    if (filter.via) (where.push("s.via = ?"), params.push(filter.via));
    labelClauses(filter.labels ?? {}, where, params);
    params.push(Math.min(filter.limit ?? 200, 1000));
    const rows = await this.db.all<SessionRow>(
      `SELECT s.*, p.last_read_seq FROM sessions s
         JOIN session_participants p ON p.session_id = s.id
       WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC LIMIT ?`,
      ...params,
    );
    const repos = await this.reposOf(rows.map((row) => row.id));
    const labels = await this.labelsOf(rows.map((row) => row.id));
    const limits = await this.limitsOf(rows.map((row) => row.id));
    const policies = await this.policiesOf(rows);
    const questions = await this.questionsOf(rows.map((row) => row.id));
    const parks = await this.parksOf(rows.map((row) => row.id));
    const pullRequests = await this.pullRequestsOf(rows.map((row) => row.id));
    return rows.map((row) => toSession(row, repos.get(row.id), labels.get(row.id), limits.get(row.id), policies.get(row.id), questions.get(row.id), parks.get(row.id), pullRequests.get(row.id)));
  }

  /**
   * The repository keys of sessions, in order, for display (docs/repositories-design.md, section 4). `owned`: the
   * repositories of the owner (session_repositories), the only trusted list. `used`: what the Git proxy saw the
   * sandbox read (session_used_repositories). `reported`: what the bridge reported (agent data, untrusted). A key
   * shows once, in the first list that has it. A session with none is not in the map.
   */
  private async reposOf(ids: string[]): Promise<Map<string, SessionRepos>> {
    const out = new Map<string, SessionRepos>();
    // Chunks: a limit of the number of parameters of one query.
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const marks = chunk.map(() => "?").join(", ");
      for (const [table, field] of [["session_repositories", "owned"], ["session_used_repositories", "used"], ["session_reported_repositories", "reported"]] as const) {
        const rows = await this.db.all<{ session_id: string; repo: string }>(
          `SELECT session_id, repo FROM ${table} WHERE session_id IN (${marks}) ORDER BY session_id, position`,
          ...chunk,
        );
        for (const row of rows) {
          const entry = out.get(row.session_id) ?? { owned: [], used: [], reported: [] };
          // Read as the key of today: a key that an older version stored in the proxy form
          // (`sand-proxy/git/github.com/owner/name`) reads as `owner/name`. No repeat (lower case), also across the lists.
          const repo = cleanRepoKey(row.repo) ?? row.repo;
          const same = (other: string) => other.toLowerCase() === repo.toLowerCase();
          if (!entry.owned.some(same) && !entry.used.some(same) && !entry.reported.some(same)) entry[field].push(repo);
          out.set(row.session_id, entry);
        }
      }
    }
    return out;
  }

  /**
   * R-15, S7: write the policy of a sandbox. `replace` false: a sandbox that has a policy keeps it (create). `replace`
   * true: a checked narrower policy replaces it (`patchSession`); the row keeps its session and time.
   */
  private async putPolicyIn(tx: Tx, userId: string, sandboxId: string, policy: SessionPolicy, sessionId: string, at: string, replace: boolean): Promise<void> {
    await tx.run(
      `INSERT INTO sandbox_policies (user_id, sandbox_id, git, branch_prefix, pull_request, session_id, created_at, feeds, repositories)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO ${replace
         ? "UPDATE SET git = excluded.git, branch_prefix = excluded.branch_prefix, pull_request = excluded.pull_request, feeds = excluded.feeds, repositories = excluded.repositories"
         : "NOTHING"}`,
      userId, sandboxId, policy.git ?? null, policy.branchPrefix ?? null, policy.pullRequest ?? null, sessionId, at,
      policy.feeds ? JSON.stringify(policy.feeds) : null, policy.repositories ? JSON.stringify(policy.repositories) : null,
    );
  }

  private async insertRepos(tx: Tx, sessionId: string, repos: RepoRef[]): Promise<void> {
    let position = 0;
    for (const repo of repos) {
      await tx.run(
        "INSERT INTO session_repositories (session_id, position, repo, base_branch) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
        sessionId, position++, repo.repo, repo.baseBranch ?? null,
      );
    }
  }

  private async sandboxReposIn(tx: Tx, userId: string, sandboxId: string): Promise<RepoRef[]> {
    const rows = await tx.all<{ repo: string; base_branch: string | null }>(
      "SELECT repo, base_branch FROM sandbox_repositories WHERE user_id = ? AND sandbox_id = ? ORDER BY position", userId, sandboxId,
    );
    // normalizeRepos: a key in the old proxy form reads as the key of today (see reposOf).
    return normalizeRepos(rows.map((row) => ({ repo: row.repo, ...(row.base_branch ? { baseBranch: row.base_branch } : {}) })));
  }

  /** The repositories that a person declared for a sandbox, in order. */
  async sandboxRepos(userId: string, sandboxId: string): Promise<RepoRef[]> {
    return this.sandboxReposIn(this.db, userId, sandboxId);
  }

  /**
   * Record the repositories that a person declared for a sandbox (the CLI knows them from its `--from` checkouts; the
   * web clone path knows the chosen ones). The new list is the list of the sandbox (the person is the authority).
   * Then each session of the same person on the sandbox that has no repository gets the list. Keys only; a text
   * that is not a key or a remote URL is dropped. Returns the IDs of the sessions that got repositories.
   */
  async setSandboxRepos(userId: string, sandboxId: string, repos: RepoRef[]): Promise<string[]> {
    const list = normalizeRepos(repos);
    if (list.length === 0) return [];
    return this.db.tx(async (tx) => {
      await tx.run("DELETE FROM sandbox_repositories WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
      let position = 0;
      for (const repo of list) {
        await tx.run(
          "INSERT INTO sandbox_repositories (user_id, sandbox_id, position, repo, base_branch) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          userId, sandboxId, position++, repo.repo, repo.baseBranch ?? null,
        );
      }
      return this.fillSandboxSessions(tx, userId, sandboxId);
    });
  }

  /** Give the sessions of a person on a sandbox that have no repository the repositories of the sandbox. Idempotent. */
  private async fillSandboxSessions(tx: Tx, userId: string, sandboxId: string): Promise<string[]> {
    const repos = await this.sandboxReposIn(tx, userId, sandboxId);
    if (repos.length === 0) return [];
    const rows = await tx.all<{ id: string }>(
      `SELECT s.id FROM sessions s WHERE s.current_sandbox_id = ? AND s.owner_user_id = ?
         AND NOT EXISTS (SELECT 1 FROM session_repositories r WHERE r.session_id = s.id)
        ORDER BY s.id`,
      sandboxId, userId,
    );
    const filled: string[] = [];
    for (const row of rows) {
      // Check again in the transaction: another write can have filled the session.
      if (await tx.get("SELECT 1 AS found FROM session_repositories WHERE session_id = ?", row.id)) continue;
      await this.insertRepos(tx, row.id, repos);
      filled.push(row.id);
    }
    return filled;
  }

  /**
   * The bridge reports the repositories in its workspace: in its `hello`, and again at the end of a turn when the
   * list changed (R13). DISPLAY ONLY: the rows go to session_reported_repositories, which no authorization reads and
   * no new session inherits. The new list replaces the old one (a folder that went away goes from the list). The
   * session list shows the keys after those of the owner and of the Git proxy. Returns true if the list changed.
   */
  async reportSessionRepos(sessionId: string, repos: RepoRef[]): Promise<boolean> {
    const list = normalizeRepos(repos).map((repo) => repo.repo);
    return this.db.tx(async (tx) => {
      const old = (await tx.all<{ repo: string }>("SELECT repo FROM session_reported_repositories WHERE session_id = ? ORDER BY position", sessionId))
        .map((row) => row.repo);
      if (old.length === list.length && old.every((repo, index) => repo === list[index])) return false;
      await tx.run("DELETE FROM session_reported_repositories WHERE session_id = ?", sessionId);
      let position = 0;
      for (const repo of list) {
        await tx.run("INSERT INTO session_reported_repositories (session_id, position, repo) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", sessionId, position++, repo);
      }
      return true;
    });
  }

  /**
   * The Git proxy saw the sandbox read a repository (R13, docs/repositories-design.md, section 4): a
   * `git-upload-pack` that worked. One row for each sandbox of the person, host and key (no repeat in lower case);
   * a later read changes only its last time. A new row goes, as a "used" key, to each session of the same person on
   * the sandbox that is not archived. NOT a grant: no authorization reads these rows. `first`: the row is new (the
   * caller writes the audit record once). `sessions`: the IDs of the sessions that got the key.
   */
  async recordGitRead(userId: string, sandboxId: string, host: string, repo: string): Promise<{ first: boolean; sessions: string[] }> {
    const key = cleanRepoKey(repo);
    if (!key) return { first: false, sessions: [] };
    return this.db.tx(async (tx) => {
      const at = this.now();
      const old = await tx.get<{ repo: string }>(
        "SELECT repo FROM sandbox_git_reads WHERE user_id = ? AND sandbox_id = ? AND host = ? AND LOWER(repo) = LOWER(?)", userId, sandboxId, host, key,
      );
      if (old) {
        await tx.run("UPDATE sandbox_git_reads SET last_at = ? WHERE user_id = ? AND sandbox_id = ? AND host = ? AND repo = ?", at, userId, sandboxId, host, old.repo);
        return { first: false, sessions: [] };
      }
      await tx.run(
        "INSERT INTO sandbox_git_reads (user_id, sandbox_id, host, repo, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)", userId, sandboxId, host, key, at, at,
      );
      const rows = await tx.all<{ id: string }>(
        "SELECT id FROM sessions WHERE owner_user_id = ? AND current_sandbox_id = ? AND archived_at IS NULL ORDER BY id", userId, sandboxId,
      );
      const sessions: string[] = [];
      for (const row of rows) {
        if (await this.addUsedRepo(tx, row.id, key)) sessions.push(row.id);
      }
      return { first: true, sessions };
    });
  }

  /** The reads of the Git proxy for a sandbox of a person, the first read first. For tests and diagnostics. */
  async gitReads(userId: string, sandboxId: string): Promise<{ host: string; repo: string; firstAt: string; lastAt: string }[]> {
    const rows = await this.db.all<{ host: string; repo: string; first_at: string; last_at: string }>(
      "SELECT host, repo, first_at, last_at FROM sandbox_git_reads WHERE user_id = ? AND sandbox_id = ? ORDER BY first_at, host, repo", userId, sandboxId,
    );
    return rows.map((row) => ({ host: row.host, repo: row.repo, firstAt: row.first_at, lastAt: row.last_at }));
  }

  /** Add a used key to a session: not a key that it has (lower case), and at most MAX_REPOS. True if added. */
  private async addUsedRepo(tx: Tx, sessionId: string, repo: string): Promise<boolean> {
    const rows = await tx.all<{ position: number; repo: string }>("SELECT position, repo FROM session_used_repositories WHERE session_id = ?", sessionId);
    if (rows.length >= MAX_REPOS || rows.some((row) => row.repo.toLowerCase() === repo.toLowerCase())) return false;
    const position = rows.reduce((max, row) => Math.max(max, num(row.position) + 1), 0);
    await tx.run("INSERT INTO session_used_repositories (session_id, position, repo) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", sessionId, position, repo);
    return true;
  }

  /** A session that comes to a sandbox gets the keys that the Git proxy saw the sandbox read, in order (R13). */
  private async copyGitReads(tx: Tx, sessionId: string, userId: string, sandboxId: string): Promise<boolean> {
    const reads = await tx.all<{ repo: string }>(
      "SELECT repo FROM sandbox_git_reads WHERE user_id = ? AND sandbox_id = ? ORDER BY first_at, host, repo", userId, sandboxId,
    );
    let added = false;
    for (const read of reads) added = (await this.addUsedRepo(tx, sessionId, read.repo)) || added;
    return added;
  }

  /**
   * The owner adds repositories to a session by hand (`PATCH /v1/sessions/{id}`, `repos`). They become repositories
   * of the owner, after those that the session has; a key that it has already adds nothing. Keys only.
   */
  private async addOwnedRepos(tx: Tx, sessionId: string, repos: RepoRef[]): Promise<void> {
    const rows = await tx.all<{ position: number; repo: string }>("SELECT position, repo FROM session_repositories WHERE session_id = ?", sessionId);
    const have = new Set(rows.map((row) => (cleanRepoKey(row.repo) ?? row.repo).toLowerCase()));
    let position = rows.reduce((max, row) => Math.max(max, num(row.position) + 1), 0);
    for (const repo of repos) {
      if (have.has(repo.repo.toLowerCase())) continue;
      have.add(repo.repo.toLowerCase());
      await tx.run("INSERT INTO session_repositories (session_id, position, repo, base_branch) VALUES (?, ?, ?, NULL)", sessionId, position++, repo.repo);
    }
  }

  /**
   * The start task (0.9.6). Idempotent; returns the IDs of the sessions that changed.
   * 1. A sandbox with no declared list takes the repositories of its chat session (an old web clone session has
   *    them in session_repositories: they are the repositories that its owner chose).
   * 2. A session with no repository gets those of its sandbox, if the same person declared a list.
   */
  async backfillRepos(): Promise<string[]> {
    // Each sandbox of a person in its own transaction.
    const seeds = await this.db.all<{ user_id: string; sandbox_id: string }>(
      `SELECT DISTINCT s.owner_user_id AS user_id, s.current_sandbox_id AS sandbox_id
         FROM sessions s JOIN session_repositories r ON r.session_id = s.id
        WHERE s.mode = 'chat' AND s.current_sandbox_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sandbox_repositories x WHERE x.user_id = s.owner_user_id AND x.sandbox_id = s.current_sandbox_id)`,
    );
    for (const row of seeds) {
      await this.db.tx(async (tx) => {
        await tx.run(
          `INSERT INTO sandbox_repositories (user_id, sandbox_id, position, repo, base_branch)
           SELECT s.owner_user_id, s.current_sandbox_id, r.position, r.repo, r.base_branch
             FROM sessions s JOIN session_repositories r ON r.session_id = s.id
            WHERE s.mode = 'chat' AND s.current_sandbox_id = ? AND s.owner_user_id = ?
              AND NOT EXISTS (SELECT 1 FROM sandbox_repositories x WHERE x.user_id = s.owner_user_id AND x.sandbox_id = s.current_sandbox_id)
           ON CONFLICT DO NOTHING`,
          row.sandbox_id, row.user_id,
        );
      });
    }
    const pairs = await this.db.all<{ user_id: string; sandbox_id: string }>(
      `SELECT DISTINCT r.user_id, r.sandbox_id FROM sandbox_repositories r
         JOIN sessions s ON s.current_sandbox_id = r.sandbox_id AND s.owner_user_id = r.user_id
        WHERE NOT EXISTS (SELECT 1 FROM session_repositories x WHERE x.session_id = s.id)
        ORDER BY r.user_id, r.sandbox_id`,
    );
    const changed: string[] = [];
    for (const row of pairs) {
      changed.push(...(await this.db.tx((tx) => this.fillSandboxSessions(tx, row.user_id, row.sandbox_id))));
    }
    return changed;
  }

  /**
   * The archive of a session with a sandbox archives the sandbox (archived_sandboxes): its other sessions too, and
   * the list then shows no terminal session for it (syncTerminals). A restore removes the mark. `changed` gets the
   * IDs of the other sessions that the archive changed.
   */
  async patchSession(
    userId: string,
    id: string,
    patch: { title?: string; archived?: boolean; repos?: RepoRef[]; policy?: SessionPolicy; questions?: SessionQuestions },
    changed: string[] = [],
  ): Promise<Session | null> {
    const session = await this.getSession(userId, id);
    if (!session) return null;
    const sandboxId = session.currentSandboxId;
    // Keys only, also in the event: a URL can hold a credential.
    const repos = patch.repos ? normalizeRepos(patch.repos).map((repo) => ({ repo: repo.repo })) : undefined;
    await this.db.tx(async (tx) => {
      // S7: a new policy only narrows the one of the sandbox; read and write it in this transaction, thus two updates
      // at the same time cannot widen each other.
      if (patch.policy && sandboxId) {
        const current = toPolicy((await tx.get<PolicyRow>("SELECT * FROM sandbox_policies WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId)) ?? undefined);
        const wider = policyWidening(current, patch.policy);
        if (wider) throw new PolicyWideningError(wider);
        await this.putPolicyIn(tx, userId, sandboxId, patch.policy, id, this.now(), true);
      }
      if (patch.title !== undefined) await tx.run("UPDATE sessions SET title = ? WHERE id = ?", patch.title, id);
      if (patch.questions) await this.putQuestionsIn(tx, id, patch.questions, this.now());
      if (repos?.length) await this.addOwnedRepos(tx, id, repos);
      if (patch.archived === true) {
        await tx.run("UPDATE sessions SET archived_at = ? WHERE id = ?", this.now(), id);
        await this.settle(tx, id, "archived");
        if (sandboxId) {
          await tx.run(
            "INSERT INTO archived_sandboxes (user_id, sandbox_id, at) VALUES (?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO NOTHING",
            userId, sandboxId, this.now(),
          );
          const others = await tx.all<{ id: string }>(
            "SELECT id FROM sessions WHERE owner_user_id = ? AND current_sandbox_id = ? AND id <> ? AND archived_at IS NULL", userId, sandboxId, id,
          );
          for (const other of others) {
            await tx.run("UPDATE sessions SET archived_at = ? WHERE id = ?", this.now(), other.id);
            await this.settle(tx, other.id, "archived");
            await this.appendIn(tx, other.id, [{ type: "session.updated", actor: userId, data: { archived: true, reason: "the sandbox was archived" } }]);
            changed.push(other.id);
          }
        }
      }
      if (patch.archived === false) {
        await tx.run("UPDATE sessions SET archived_at = NULL WHERE id = ? AND status = 'archived'", id);
        await this.settle(tx, id, "paused");
        if (sandboxId) await tx.run("DELETE FROM archived_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
      }
      const data = { ...patch, ...(repos ? { repos: repos.map((repo) => repo.repo) } : {}) };
      await this.appendIn(tx, id, [{ type: "session.updated", actor: userId, data }]);
    });
    return this.getSession(userId, id);
  }

  /** True if the owner archived this sandbox (archived_sandboxes). */
  async sandboxArchived(userId: string, sandboxId: string): Promise<boolean> {
    return (await this.db.get<{ x: number }>("SELECT 1 AS x FROM archived_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId)) != null;
  }

  /** Remove the archive mark of a sandbox. Its sessions stay as they are. */
  async unarchiveSandbox(userId: string, sandboxId: string): Promise<void> {
    await this.db.run("DELETE FROM archived_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
  }

  /**
   * Make a `terminal` session for each sandbox of a user, and keep its status equal to the state of the sandbox
   * (docs/ui-plan.md, phase 1, step 7). The key is `native_key = sandbox:<id>`. The session of a sandbox that went
   * away is archived: its record stays. Returns the IDs of the sessions that changed.
   */
  async syncTerminals(userId: string, tenantId: string, sandboxes: TerminalSandbox[]): Promise<string[]> {
    const rows = await this.db.all<SessionRow>("SELECT * FROM sessions WHERE owner_user_id = ? AND mode = 'terminal' AND native_key LIKE 'sandbox:%'", userId);
    const byKey = new Map(rows.map((row) => [row.native_key!, row]));
    // One agent for each sandbox: a sandbox with a chat session gets no terminal session in the list.
    const chats = new Set(
      (await this.db.all<{ current_sandbox_id: string }>(
        "SELECT current_sandbox_id FROM sessions WHERE owner_user_id = ? AND mode = 'chat' AND archived_at IS NULL AND current_sandbox_id IS NOT NULL", userId,
      )).map((row) => row.current_sandbox_id),
    );
    // An archived sandbox gets no terminal session in the list: its sessions stay archived.
    const archived = new Set(
      (await this.db.all<{ sandbox_id: string }>("SELECT sandbox_id FROM archived_sandboxes WHERE user_id = ?", userId)).map((row) => row.sandbox_id),
    );
    const changed: string[] = [];
    for (const sandbox of sandboxes) {
      const key = `sandbox:${sandbox.sandboxId}`;
      if (archived.has(sandbox.sandboxId)) {
        byKey.delete(key);
        continue;
      }
      if (chats.has(sandbox.sandboxId)) continue;
      const status = terminalStatus(sandbox.state);
      const row = byKey.get(key);
      byKey.delete(key);
      if (!row) {
        const session = await this.createSession({
          ownerUserId: userId, tenantId, title: sandbox.name, harness: sandbox.harness ?? "shell", backend: sandbox.backend,
          mode: "terminal", source: "bridge", status, currentSandboxId: sandbox.sandboxId, nativeKey: key,
        });
        changed.push(session.id);
        continue;
      }
      if (row.status === status && row.title === sandbox.name && row.archived_at === null && row.current_sandbox_id === sandbox.sandboxId) continue;
      await this.db.tx(async (tx) => {
        await tx.run("UPDATE sessions SET title = ?, archived_at = NULL, current_sandbox_id = ?, updated_at = ? WHERE id = ?", sandbox.name, sandbox.sandboxId, this.now(), row.id);
        if (row.status !== status) await this.settle(tx, row.id, status);
      });
      changed.push(row.id);
    }
    // The sandbox went away: archive its session. The history stays.
    for (const row of byKey.values()) {
      if (row.archived_at !== null) continue;
      await this.db.tx(async (tx) => {
        await tx.run("UPDATE sessions SET archived_at = ?, current_sandbox_id = NULL WHERE id = ?", this.now(), row.id);
        await this.settle(tx, row.id, "archived");
        const reason = chats.has(row.current_sandbox_id ?? "") ? "the chat session of the sandbox is its agent" : "the sandbox went away";
        await this.appendIn(tx, row.id, [{ type: "session.updated", actor: "control", data: { archived: true, reason } }]);
      });
      changed.push(row.id);
    }
    return changed;
  }

  /**
   * The sandbox was deleted: its sessions lose it and are archived (the history stays). Thus a later sandbox with the
   * same ID is not theirs (docs/service-callers.md). Returns the IDs of the sessions that changed.
   */
  async detachSandbox(userId: string, sandboxId: string, options: { via?: string; reason?: string } = {}): Promise<string[]> {
    const reason = options.reason ?? "the sandbox was deleted";
    const rows = options.via
      ? await this.db.all<{ id: string; archived_at: string | null }>(
          "SELECT id, archived_at FROM sessions WHERE owner_user_id = ? AND current_sandbox_id = ? AND via = ?", userId, sandboxId, options.via,
        )
      : await this.db.all<{ id: string; archived_at: string | null }>(
          "SELECT id, archived_at FROM sessions WHERE owner_user_id = ? AND current_sandbox_id = ?", userId, sandboxId,
        );
    for (const row of rows) {
      await this.db.tx(async (tx) => {
        await tx.run("UPDATE sessions SET current_sandbox_id = NULL, archived_at = COALESCE(archived_at, ?) WHERE id = ?", this.now(), row.id);
        if (row.archived_at === null) {
          await this.settle(tx, row.id, "archived");
          await this.appendIn(tx, row.id, [{ type: "session.updated", actor: "control", data: { archived: true, reason } }]);
        }
      });
    }
    // The sandbox is gone: its archive mark goes too, so that a later sandbox with the same ID is not archived. The
    // reads of the Git proxy go with the sandbox (the sessions keep their used keys; the audit records stay).
    if (!options.via) {
      await this.db.run("DELETE FROM archived_sandboxes WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
      await this.db.run("DELETE FROM sandbox_git_reads WHERE user_id = ? AND sandbox_id = ?", userId, sandboxId);
    }
    return rows.map((row) => row.id);
  }

  /**
   * The IDs of the sessions of a person that act on the grant of this app: those that the service made (`via`, no
   * chain), and those that an agent host made with this app first in the chain (R-7, docs/agent-host.md section 15).
   */
  async sessionIdsOfOrigin(userId: string, appId: string): Promise<string[]> {
    const origin = `service:${appId}`;
    const rows = await this.db.all<{ id: string }>(
      "SELECT id FROM sessions WHERE owner_user_id = ? AND ((via = ? AND via_chain IS NULL) OR via_chain = ? OR via_chain LIKE ?)",
      userId, appId, origin, `${origin},%`,
    );
    return rows.map((row) => row.id);
  }

  /** The service sets `starting`, `paused`, `moving`, and the sandbox. */
  async setRuntime(id: string, change: { status?: SessionStatus; currentSandboxId?: string | null; capabilities?: string[]; native?: NativeHandle | null }): Promise<void> {
    await this.db.tx(async (tx) => {
      const row = await tx.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
      if (!row) return;
      if (change.currentSandboxId !== undefined) await tx.run("UPDATE sessions SET current_sandbox_id = ? WHERE id = ?", change.currentSandboxId, id);
      // A session that moves to another sandbox gets the keys that the Git proxy saw that sandbox read (R13).
      if (change.currentSandboxId && change.currentSandboxId !== row.current_sandbox_id) {
        await this.copyGitReads(tx, id, row.owner_user_id, change.currentSandboxId);
      }
      if (change.capabilities) await tx.run("UPDATE sessions SET capabilities = ? WHERE id = ?", JSON.stringify(change.capabilities), id);
      if (change.native !== undefined) await tx.run("UPDATE sessions SET native = ? WHERE id = ?", change.native ? JSON.stringify(change.native) : null, id);
      if (change.status && change.status !== row.status) await this.settle(tx, id, change.status);
    });
  }

  async markRead(userId: string, id: string, seq: number): Promise<boolean> {
    return this.db.tx(async (tx) => {
      const row = await tx.get<{ last_read_seq: number }>("SELECT last_read_seq FROM session_participants WHERE session_id = ? AND principal = ?", id, userId);
      if (!row) return false;
      if (seq > num(row.last_read_seq)) {
        await tx.run("UPDATE session_participants SET last_read_seq = ? WHERE session_id = ? AND principal = ?", seq, id, userId);
        await this.settle(tx, id);
      }
      return true;
    });
  }

  // ------------------------------------------------------------------ the log

  /** Append events and update the projections in one transaction. Returns the stored events with their `seq`. */
  append(sessionId: string, events: NewEvent[]): Promise<SessionEvent[]> {
    return this.db.tx((tx) => this.appendIn(tx, sessionId, events));
  }

  private async appendIn(tx: Tx, sessionId: string, events: NewEvent[]): Promise<SessionEvent[]> {
    const row = await tx.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId);
    if (!row) throw new Error(`no session ${sessionId}`);
    let seq = num(row.last_seq);
    let status = row.status as SessionStatus;
    let lastTurnEnd = num(row.last_turn_end_seq);
    const stored: SessionEvent[] = [];
    // 0.9.3: an adapter notice or a failed turn adds an `item.upsert` of a transcript notice after it. Thus the
    // snapshot, the stream, and `Transcript` show the failure with no special rule.
    const queue = [...events];
    for (let index = 0; index < queue.length; index++) {
      const input = queue[index]!;
      seq += 1;
      const at = this.now();
      let data = (input.data ?? {}) as Record<string, unknown>;
      // 0.9.3: an error text of a provider can hold a credential or a request dump. It goes to the log and to the
      // page only without the credential.
      if ((input.type === "notice" || input.type === "turn.failed") && typeof data.message === "string") {
        data = { ...data, message: redact(data.message) };
      }
      const item = input.type === "item.upsert" ? (data.item as Item) : null;
      const event: SessionEvent = {
        sessionId, seq, id: newId("evt"), type: input.type,
        itemId: input.itemId ?? item?.id ?? null, promptId: input.promptId ?? null,
        actor: input.actor, data, createdAt: at,
      };
      await tx.run(
        "INSERT INTO events (session_id, seq, id, type, item_id, prompt_id, actor, data, created_at, bridge_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        sessionId, seq, event.id, event.type, event.itemId, event.promptId, event.actor, JSON.stringify(data), at, input.bridgeSeq ?? null,
      );
      stored.push(event);
      // E8a: a parked session keeps its prompt and requests while the harness is away; the park ends with the
      // continuation (`turn.started`) or with the end of the prompt.
      const park = Object.hasOwn(PARK_EVENTS, event.type) ? await tx.get<ParkRow>("SELECT * FROM session_parks WHERE session_id = ?", sessionId) : undefined;
      if (park && event.type === "runtime.exited") continue;
      const needsActivePrompt = event.type === "runtime.exited" || event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.canceled";
      const eventPromptId = event.promptId ?? (needsActivePrompt
        ? (await tx.get<{ id: string }>("SELECT id FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId))?.id ?? null
        : null);
      for (const change of await this.project(tx, event, data, item)) {
        await this.writeServiceEvent(tx, sessionId, change.type, event.createdAt, {
          ...(change.promptId ? { promptId: change.promptId } : {}), requestId: change.requestId, requestKind: change.kind,
        });
      }
      await this.writePromptServiceEvent(tx, event, data, eventPromptId);
      if (event.type === "turn.parked" && !park) queue.splice(index + 1, 0, ...(await this.parkIn(tx, event, data)));
      else if (park && event.type !== "turn.parked") queue.splice(index + 1, 0, ...(await this.endParkIn(tx, park)));
      const derived = await this.derivedNotice(tx, event, lastTurnEnd);
      if (derived) queue.splice(index + 1, 0, derived);
      if (TURN_END.has(event.type)) lastTurnEnd = seq;
      status = statusAfter(status, event.type);
    }
    await tx.run("UPDATE sessions SET last_seq = ?, last_turn_end_seq = ?, updated_at = ? WHERE id = ?", seq, lastTurnEnd, this.now(), sessionId);
    await this.settle(tx, sessionId, status);
    return stored;
  }

  /**
   * E8a: `turn.parked` of the bridge (docs/elicitation.md, section 3.5): record the park of the processing prompt (the
   * last checkpoint is the checkpoint of the park: the bridge stores it before it stops the harness), write the feed
   * row `session.parked`, and return the control event `session.parked`. No processing prompt: no park.
   */
  private async parkIn(tx: Tx, event: SessionEvent, data: Record<string, unknown>): Promise<NewEvent[]> {
    const { sessionId } = event;
    const prompt = await tx.get<{ id: string }>("SELECT id FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId);
    if (!prompt) return [];
    const requestIds = Array.isArray(data.requestIds) ? data.requestIds.map(String) : [];
    const checkpoint = await tx.get<{ id: string }>("SELECT id FROM session_checkpoints WHERE session_id = ? ORDER BY at DESC, rowid DESC LIMIT 1", sessionId);
    const hello = await tx.get<{ data: string }>("SELECT data FROM events WHERE session_id = ? AND type = 'bridge.connected' ORDER BY seq DESC LIMIT 1", sessionId);
    const process = hello ? (JSON.parse(hello.data) as { process?: unknown }).process : undefined;
    const parked = {
      promptId: prompt.id, requestIds, checkpointId: checkpoint?.id ?? null, process: typeof process === "number" ? process : null,
    };
    await tx.run(
      "INSERT INTO session_parks (session_id, prompt_id, request_ids, checkpoint_id, process, resume_command_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      sessionId, prompt.id, JSON.stringify(requestIds), parked.checkpointId, parked.process, newId("cmd_resume"), event.createdAt,
    );
    await this.writeServiceEvent(tx, sessionId, "session.parked", event.createdAt, { promptId: prompt.id, status: "paused" });
    return [{ type: "session.parked", actor: "control", promptId: prompt.id, data: parked }];
  }

  /**
   * E8a: the park ends (the continuation started, or the prompt ended). The tool calls of the parked requests still
   * show `running` in the log (the harness that ran them stopped): they end as `canceled`, with the reason.
   */
  private async endParkIn(tx: Tx, park: ParkRow): Promise<NewEvent[]> {
    const sessionId = park.session_id;
    await tx.run("DELETE FROM session_parks WHERE session_id = ?", sessionId);
    const requestIds = JSON.parse(park.request_ids) as string[];
    if (!requestIds.length) return [];
    const requests = await tx.all<{ payload: string }>(
      `SELECT payload FROM requests WHERE session_id = ? AND id IN (${requestIds.map(() => "?").join(", ")})`, sessionId, ...requestIds,
    );
    const tools = [...new Set(requests.map((row) => (JSON.parse(row.payload) as AgentRequest).toolCallItemId).filter((id): id is string => !!id))];
    if (!tools.length) return [];
    const items = await tx.all<{ data: string }>(
      `SELECT data FROM items WHERE session_id = ? AND item_id IN (${tools.map(() => "?").join(", ")})`, sessionId, ...tools,
    );
    return items
      .map((row) => JSON.parse(row.data) as Item)
      .filter((item) => item.kind === "tool_call" && item.status === "running")
      .map((item) => ({ type: "item.upsert", actor: "control", promptId: park.prompt_id, data: { type: "item.upsert", item: { ...item, status: "canceled", error: PARKED_TOOL_ERROR } } }));
  }

  /**
   * The transcript notice of an adapter notice or a failed turn, as an `item.upsert` event. A failed turn with the
   * same error as a notice of the same turn updates that notice: one error, one notice.
   */
  private async derivedNotice(tx: Tx, event: SessionEvent, lastTurnEnd: number): Promise<NewEvent | null> {
    if (event.type !== "notice" && event.type !== "turn.failed") return null;
    let previous: NoticeItem | null = null;
    let model: string | null = null;
    if (event.type === "turn.failed") {
      const start = await tx.get<{ seq: number | null }>(
        "SELECT MAX(seq) AS seq FROM events WHERE session_id = ? AND type = 'turn.started'", event.sessionId,
      );
      const row = await tx.get<{ data: string }>(
        `SELECT data FROM items WHERE session_id = ? AND kind = 'notice' AND item_id LIKE 'notice_e%' AND first_seq > ?
         ORDER BY first_seq DESC LIMIT 1`,
        event.sessionId, Math.max(num(start?.seq), lastTurnEnd),
      );
      previous = row ? (JSON.parse(row.data) as NoticeItem) : null;
      model = await this.modelIn(tx, event.sessionId);
    }
    const item = failureNotice(event, previous, model);
    if (!item) return null;
    return { type: "item.upsert", actor: "control", ...(event.promptId ? { promptId: event.promptId } : {}), data: { type: "item.upsert", item } };
  }

  /** The model of the session: the one that the adapter reported, else the choice of the person. */
  private async modelIn(tx: Pick<Tx, "get">, sessionId: string): Promise<string | null> {
    const row = await tx.get<{ config: string | null }>("SELECT config FROM sessions WHERE id = ?", sessionId);
    const config = row?.config ? (JSON.parse(row.config) as { model?: string }) : null;
    if (config?.model) return config.model;
    const choice = await tx.get<{ model: string }>("SELECT model FROM session_model_choice WHERE session_id = ?", sessionId);
    return choice?.model ?? null;
  }


  /** LRU guard for the legacy notice backfill; evicted sessions can safely re-run the idempotent query. */
  private readonly backfilled = new Set<string>();


  /**
   * 0.9.3: the transcript notices of the failures in a log of 0.9.2 or before, which has no such items. One time for
   * each session and process; the item IDs are the same as the IDs that `append` makes, thus a second run adds nothing.
   */
  async backfillNotices(sessionId: string): Promise<void> {
    if (this.backfilled.delete(sessionId)) {
      this.backfilled.add(sessionId);
      return;
    }

    await this.db.tx(async (tx) => {
      const rows = await tx.all<{ seq: number; type: string; data: string }>(
        `SELECT seq, type, data FROM events WHERE session_id = ?
         AND type IN ('notice', 'turn.started', 'turn.completed', 'turn.failed', 'turn.canceled') ORDER BY seq`,
        sessionId,
      );
      if (!rows.some((row) => row.type === "notice" || row.type === "turn.failed")) return;
      const events = rows.map((row) => ({ seq: num(row.seq), type: row.type, data: JSON.parse(row.data) as unknown }));
      for (const { item, seq } of failureNotices(events, await this.modelIn(tx, sessionId))) {
        await tx.run(
          `INSERT INTO items (session_id, item_id, kind, prompt_id, first_seq, last_seq, data) VALUES (?, ?, 'notice', NULL, ?, ?, ?)
           ON CONFLICT (session_id, item_id) DO NOTHING`,
          sessionId, item.id, seq, seq, JSON.stringify(item),
        );
      }
    });
    this.backfilled.add(sessionId);
    if (this.backfilled.size > MAX_BACKFILLED_SESSIONS) {
      const oldest = this.backfilled.values().next().value as string | undefined;
      if (oldest !== undefined) this.backfilled.delete(oldest);
    }
  }

  /**
   * The projection of one event: items, the text index, requests, prompts, config. The answer: the requests whose state
   * the event changed (E4: one row each on the service event feed).
   */
  private async project(tx: Tx, event: SessionEvent, data: Record<string, unknown>, item: Item | null): Promise<RequestChange[]> {
    const { sessionId, seq } = event;
    if (item) {
      await tx.run(
        `INSERT INTO items (session_id, item_id, kind, prompt_id, first_seq, last_seq, data) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, item_id) DO UPDATE SET kind = excluded.kind, last_seq = excluded.last_seq, data = excluded.data`,
        sessionId, item.id, item.kind, event.promptId, seq, seq, JSON.stringify(item),
      );
      await tx.run("DELETE FROM item_text WHERE session_id = ? AND item_id = ?", sessionId, item.id);
      const text = itemText(item);
      if (text) await tx.run("INSERT INTO item_text (session_id, item_id, kind, text) VALUES (?, ?, ?, ?)", sessionId, item.id, item.kind, text);
      return [];
    }
    const changes = (type: RequestChange["type"], rows: { id: string; kind: string; prompt_id: string | null }[]): RequestChange[] =>
      rows.map((row) => ({ type, requestId: row.id, kind: row.kind, promptId: row.prompt_id }));
    switch (event.type) {
      case "request.opened": {
        const request = data.request as AgentRequest;
        // E6: the due time of the escalate timer of a `parent` session (docs/elicitation.md, section 3.4).
        const escalateAt = escalateAtOf(await this.questionsIn(tx, sessionId), event.createdAt);
        return changes("request.opened", await tx.all(
          `INSERT INTO requests (session_id, id, prompt_id, kind, payload, status, created_at, escalate_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)
           ON CONFLICT (session_id, id) DO NOTHING RETURNING id, kind, prompt_id`,
          sessionId, request.id, event.promptId, request.kind, JSON.stringify(request), event.createdAt, escalateAt,
        ));
      }
      case "request.closed": {
        const status = data.outcome === "canceled" ? "canceled" : "resolved";
        return changes(status === "canceled" ? "request.canceled" : "request.answered", await tx.all(
          "UPDATE requests SET status = ?, resolved_at = ? WHERE session_id = ? AND id = ? AND status = 'open' RETURNING id, kind, prompt_id",
          status, event.createdAt, sessionId, data.requestId,
        ));
      }
      case "request.resolved":
        return changes("request.answered", await tx.all(
          `UPDATE requests SET status = 'resolved', resolved_by = ?, resolution = ?, resolved_at = ? WHERE session_id = ? AND id = ? AND status = 'open'
           RETURNING id, kind, prompt_id`,
          event.actor, JSON.stringify(data.resolution), event.createdAt, sessionId, data.requestId,
        ));
      case "request.escalated":
        return changes("request.escalated", await tx.all(
          "UPDATE requests SET escalated_at = ? WHERE session_id = ? AND id = ? AND status = 'open' AND escalated_at IS NULL RETURNING id, kind, prompt_id",
          event.createdAt, sessionId, data.requestId,
        ));
      case "turn.completed":
      case "turn.failed":
      case "turn.canceled":
      case "runtime.exited": {
        if (event.type === "runtime.exited") {
          const open = await tx.get("SELECT id FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId);
          if (!open) return [];
        }
        const canceled = await tx.all<{ id: string; kind: string; prompt_id: string | null }>(
          "UPDATE requests SET status = 'canceled', resolved_at = ? WHERE session_id = ? AND status = 'open' RETURNING id, kind, prompt_id",
          event.createdAt, sessionId,
        );
        const promptStatus = event.type === "turn.completed" ? "completed" : event.type === "turn.canceled" ? "canceled" : "failed";
        const error = event.type === "turn.failed" ? String(data.message ?? "") : event.type === "runtime.exited" ? "the harness stopped" : event.type === "turn.canceled" && typeof data.reason === "string" ? data.reason : null;
        await tx.run(
          "UPDATE prompts SET status = ?, error = ?, completed_at = ? WHERE session_id = ? AND status = 'processing'",
          promptStatus, error, event.createdAt, sessionId,
        );
        return changes("request.canceled", canceled);
      }
      case "config.changed":
        await tx.run("UPDATE sessions SET config = ? WHERE id = ?", JSON.stringify(data.config), sessionId);
        return [];
      case "native.changed":
        await tx.run("UPDATE sessions SET native = ? WHERE id = ?", JSON.stringify(data.native), sessionId);
        return [];
    }
    return [];
  }

  /** Write the status, calculate the attention, and increase `status_version` if one of the two changed. */
  private async settle(tx: Tx, sessionId: string, status?: SessionStatus, serviceEvent = true): Promise<void> {
    const row = (await tx.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId))!;
    const next = status ?? (row.status as SessionStatus);
    const kinds = await tx.all<{ kind: AgentRequest["kind"] }>("SELECT kind FROM requests WHERE session_id = ? AND status = 'open'", sessionId);
    const owner = await tx.get<{ last_read_seq: number }>(
      "SELECT last_read_seq FROM session_participants WHERE session_id = ? AND principal = ?", sessionId, row.owner_user_id,
    );
    const attention = attentionOf({
      status: next,
      openRequestKinds: kinds.map((entry) => entry.kind),
      lastTurnEndSeq: num(row.last_turn_end_seq),
      lastReadSeq: num(owner?.last_read_seq),
    });
    if (next !== row.status || attention !== row.attention) {
      await tx.run("UPDATE sessions SET status = ?, attention = ?, status_version = status_version + 1 WHERE id = ?", next, attention, sessionId);
      if (!serviceEvent) return;
      if (next === "archived") {
        await this.writeServiceEvent(tx, sessionId, "session.deleted", this.now(), { status: next });
      } else if (next === "failed" || (next === "paused" && !(await tx.get("SELECT 1 FROM session_parks WHERE session_id = ?", sessionId)))) {
        // E8a: a park writes `session.parked` (parkIn), not `session.stopped`.
        await this.writeServiceEvent(tx, sessionId, "session.stopped", this.now(), { status: next });
      }
    }
  }

  private async writeServiceEvent(
    tx: Tx,
    sessionId: string,
    type: ServiceEventType,
    at: string,
    fields: { promptId?: string; status?: string; errorCode?: string; requestId?: string; requestKind?: string; pullRequest?: ServiceEventPullRequest } = {},
  ): Promise<void> {
    const session = await tx.get<{ via: string | null }>("SELECT via FROM sessions WHERE id = ?", sessionId);
    if (!session?.via) return;
    const labelRows = await tx.all<{ key: string; value: string }>("SELECT key, value FROM session_labels WHERE session_id = ? ORDER BY key", sessionId);
    const labels = Object.fromEntries(labelRows.map(({ key, value }) => [key, value]));
    const allocated = await tx.get<{ cursor: number }>("UPDATE service_event_state SET cursor = cursor + 1 WHERE id = 1 RETURNING cursor");
    if (!allocated) throw new Error("the service event cursor is not initialized");
    await tx.run(
      `INSERT INTO service_events (cursor, via, session_id, type, prompt_id, status, error_code, labels, at, request_id, request_kind, pull_request)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      num(allocated.cursor), session.via, sessionId, type, fields.promptId ?? null, fields.status ?? null,
      fields.errorCode ?? null, JSON.stringify(labels), at, fields.requestId ?? null, fields.requestKind ?? null,
      fields.pullRequest ? JSON.stringify(fields.pullRequest) : null,
    );
    await this.pruneServiceEvents(tx, at);
  }

  private async writePromptServiceEvent(tx: Tx, event: SessionEvent, data: Record<string, unknown>, promptId: string | null): Promise<void> {
    if (event.type === "runtime.exited") {
      if (promptId) {
        const prompt = await tx.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND id = ?", event.sessionId, promptId);
        if (prompt) {
          await this.writeServiceEvent(tx, event.sessionId, "prompt.failed", event.createdAt, {
            promptId,
            status: "failed",
            errorCode: "sandbox_lost",
          });
        }
      }
      await this.writeServiceEvent(tx, event.sessionId, "sandbox.lost", event.createdAt, { status: "failed", errorCode: "sandbox_lost" });
      return;
    }
    if (!promptId) return;
    const prompt = await tx.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND id = ?", event.sessionId, promptId);
    if (!prompt) return;
    const errorCode = typeof data.code === "string" && Object.hasOwn(SERVICE_ERROR_CODES, data.code.toLowerCase())
      ? data.code.toLowerCase()
      : undefined;
    const emit = (type: ServiceEventType, status: string, code?: string) =>
      this.writeServiceEvent(tx, event.sessionId, type, event.createdAt, { promptId, status, ...(code ? { errorCode: code } : {}) });
    switch (event.type) {
      case "prompt.queued":
        await emit("prompt.queued", "queued");
        return;
      case "prompt.started":
        await emit("prompt.started", "processing");
        if (prompt.status === "completed") await emit("prompt.done", "completed");
        return;
      case "prompt.canceled":
        await emit("prompt.canceled", "canceled");
        return;
      case "turn.completed":
        await emit("prompt.done", "completed");
        return;
      case "turn.failed":
        await emit("prompt.failed", "failed", errorCode);
        return;
      case "turn.canceled":
        await emit("prompt.interrupted", "interrupted", typeof data.reason === "string" && Object.hasOwn(CONTROL_INTERRUPTS, data.reason) ? data.reason : undefined);
        return;
    }
  }

  private async pruneServiceEvents(tx: Tx, now: string): Promise<void> {
    const cutoff = new Date(Date.parse(now) - SERVICE_EVENT_RETENTION_DAYS * 86_400_000).toISOString();
    const removed = await tx.get<{ cursor: number | null }>("SELECT MAX(cursor) AS cursor FROM service_events WHERE at < ?", cutoff);
    if (removed?.cursor === null || removed?.cursor === undefined) return;
    await tx.run("DELETE FROM service_events WHERE at < ?", cutoff);
    await tx.run(
      "UPDATE service_event_state SET pruned_through = CASE WHEN pruned_through < ? THEN ? ELSE pruned_through END WHERE id = 1",
      num(removed.cursor), num(removed.cursor),
    );
  }

  /**
   * A page of the feed of a service. E4: the `request.*` and `session.parked` rows only with `include.requests`; without
   * it the page is as before E4 (a skipped row only leaves a gap in the cursors, as the rows of other services do).
   */
  async serviceEventsAfter(via: string, after: number, labels: Record<string, string>, limit = SERVICE_EVENT_PAGE_SIZE, include: ServiceEventInclude = {}): Promise<ServiceEventPage> {
    let state = await this.db.get<{ cursor: number; pruned_through: number }>("SELECT cursor, pruned_through FROM service_event_state WHERE id = 1");
    if (!state) throw new Error("the service event cursor is not initialized");
    const now = this.now();
    const cutoff = new Date(Date.parse(now) - SERVICE_EVENT_RETENTION_DAYS * 86_400_000).toISOString();
    const stale = await this.db.get<{ cursor: number | null }>("SELECT MAX(cursor) AS cursor FROM service_events WHERE at < ?", cutoff);
    if (stale?.cursor !== null && stale?.cursor !== undefined && num(stale.cursor) > num(state.pruned_through)) {
      await this.db.tx((tx) => this.pruneServiceEvents(tx, now));
      state = await this.db.get<{ cursor: number; pruned_through: number }>("SELECT cursor, pruned_through FROM service_event_state WHERE id = 1");
      if (!state) throw new Error("the service event cursor is not initialized");
    }
    const latestCursor = num(state.cursor);
    const expired = after < num(state.pruned_through);
    const invalid = after > latestCursor;
    if (expired || invalid) return { events: [], cursor: after, more: false, latestCursor, expired, invalid };
    const where = ["e.via = ?", "e.cursor > ?", "e.at >= ?"];
    const params: unknown[] = [via, after, cutoff];
    const hidden = [...(include.requests ? [] : SERVICE_REQUEST_EVENT_TYPES), ...(include.pullRequests ? [] : SERVICE_PULL_REQUEST_EVENT_TYPES)];
    if (hidden.length) {
      where.push(`e.type NOT IN (${hidden.map(() => "?").join(", ")})`);
      params.push(...hidden);
    }
    for (const [key, value] of Object.entries(labels)) {
      where.push("EXISTS (SELECT 1 FROM session_labels l WHERE l.session_id = e.session_id AND l.key = ? AND l.value = ?)");
      params.push(key, value);
    }
    const rows = await this.db.all<ServiceEventRow>(
      `SELECT e.* FROM service_events e WHERE ${where.join(" AND ")} ORDER BY e.cursor LIMIT ?`,
      ...params, limit + 1,
    );
    const more = rows.length > limit;
    const events = rows.slice(0, limit).map((row): ServiceEvent => ({
      cursor: num(row.cursor),
      sessionId: row.session_id,
      type: row.type,
      labels: JSON.parse(row.labels) as Record<string, string>,
      at: row.at,
      ...(row.prompt_id ? { promptId: row.prompt_id } : {}),
      ...(row.status ? { status: row.status } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.request_id ? { requestId: row.request_id } : {}),
      ...(row.request_kind ? { requestKind: row.request_kind as ServiceEvent["requestKind"] } : {}),
      ...(row.pull_request ? { pullRequest: JSON.parse(row.pull_request) as ServiceEventPullRequest } : {}),
    }));
    return { events, cursor: events.at(-1)?.cursor ?? after, more, latestCursor, expired: false, invalid: false };
  }

  async eventsAfter(sessionId: string, afterSeq: number, limit = 1000): Promise<SessionEvent[]> {
    const rows = await this.db.all<EventRow>("SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?", sessionId, afterSeq, limit);
    return rows.map(toEvent);
  }

  /** The items, the newest last. `before` is a `first_seq`: give the items before it. */
  async items(sessionId: string, options: { before?: number; after?: number; limit?: number } = {}): Promise<StoredItem[]> {
    if (options.after !== undefined) {
      // The items that changed after a sequence number, oldest first (docs/agent-host.md, section 11).
      const rows = await this.db.all<{ data: string; first_seq: number; last_seq: number; prompt_id: string | null }>(
        "SELECT data, first_seq, last_seq, prompt_id FROM items WHERE session_id = ? AND last_seq > ? AND first_seq < ? ORDER BY first_seq LIMIT ?",
        sessionId, options.after, options.before ?? Number.MAX_SAFE_INTEGER, Math.min(options.limit ?? 200, 2000),
      );
      return rows.map((row) => ({ item: JSON.parse(row.data) as Item, firstSeq: num(row.first_seq), lastSeq: num(row.last_seq), promptId: row.prompt_id }));
    }
    const rows = await this.db.all<{ data: string; first_seq: number; last_seq: number; prompt_id: string | null }>(
      "SELECT data, first_seq, last_seq, prompt_id FROM items WHERE session_id = ? AND first_seq < ? ORDER BY first_seq DESC LIMIT ?",
      sessionId, options.before ?? Number.MAX_SAFE_INTEGER, Math.min(options.limit ?? 200, 2000),
    );
    return rows.reverse().map((row) => ({ item: JSON.parse(row.data) as Item, firstSeq: num(row.first_seq), lastSeq: num(row.last_seq), promptId: row.prompt_id }));
  }

  async item(sessionId: string, itemId: string): Promise<StoredItem | null> {
    const row = await this.db.get<{ data: string; first_seq: number; last_seq: number; prompt_id: string | null }>(
      "SELECT data, first_seq, last_seq, prompt_id FROM items WHERE session_id = ? AND item_id = ?", sessionId, itemId,
    );
    return row ? { item: JSON.parse(row.data) as Item, firstSeq: num(row.first_seq), lastSeq: num(row.last_seq), promptId: row.prompt_id } : null;
  }

  async openRequests(sessionId: string): Promise<{ request: AgentRequest; promptId: string | null; createdAt: string }[]> {
    const rows = await this.db.all<{ payload: string; prompt_id: string | null; created_at: string }>(
      "SELECT payload, prompt_id, created_at FROM requests WHERE session_id = ? AND status = 'open' ORDER BY created_at", sessionId,
    );
    return rows.map((row) => ({ request: JSON.parse(row.payload) as AgentRequest, promptId: row.prompt_id, createdAt: row.created_at }));
  }

  /** Requests for the client API; an omitted status lists all history. */
  async listRequests(sessionId: string, options: { status?: OpenRequest["status"]; promptId?: string } = {}): Promise<OpenRequest[]> {
    const clauses = ["session_id = ?"];
    const params: unknown[] = [sessionId];
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.promptId !== undefined) {
      clauses.push("prompt_id = ?");
      params.push(options.promptId);
    }
    const rows = await this.db.all<{
      id: string; session_id: string; prompt_id: string | null; payload: string; status: OpenRequest["status"];
      resolved_by: string | null; resolution: string | null; created_at: string; resolved_at: string | null; escalated_at: string | null;
    }>(`SELECT id, session_id, prompt_id, payload, status, resolved_by, resolution, created_at, resolved_at, escalated_at
       FROM requests WHERE ${clauses.join(" AND ")} ORDER BY created_at, rowid`, ...params);
    return rows.map((row) => ({
      id: row.id, sessionId: row.session_id, promptId: row.prompt_id,
      request: JSON.parse(row.payload) as AgentRequest, status: row.status, resolvedBy: row.resolved_by,
      resolution: row.resolution ? JSON.parse(row.resolution) as RequestDecision : null,
      createdAt: row.created_at, resolvedAt: row.resolved_at, escalatedAt: row.escalated_at ?? null,
    }));
  }

  /** E7: durable trigger candidates. The outbox deduplicates these across sweeps and process restarts. */
  async notificationCandidates(now: string, delaySeconds: number): Promise<NotificationCandidate[]> {
    const delayMs = Math.max(0, delaySeconds) * 1000;
    const cutoff = new Date(Date.parse(now) - delayMs).toISOString();
    const candidates: NotificationCandidate[] = [];
    const dueRequests = await this.db.all<{
      owner_user_id: string; session_id: string; current_sandbox_id: string | null; title: string;
      id: string; prompt_id: string | null; kind: string; payload: string; created_at: string;
    }>(
      `SELECT s.owner_user_id, s.id AS session_id, s.current_sandbox_id, s.title, r.id, r.prompt_id, r.kind, r.payload, r.created_at
         FROM requests r JOIN sessions s ON s.id = r.session_id
         LEFT JOIN session_questions q ON q.session_id = s.id
        WHERE r.status = 'open' AND r.created_at <= ? AND s.owner_user_id NOT LIKE 'agent:%'
          AND COALESCE(q.route, CASE WHEN s.via IS NULL THEN 'human' ELSE 'parent' END) = 'human'
          AND r.kind IN ('question', 'choice', 'permission', 'plan')
        ORDER BY r.created_at, r.rowid LIMIT 500`,
      cutoff,
    );
    for (const row of dueRequests) {
      const request = JSON.parse(row.payload) as AgentRequest;
      const kind: NotificationKind = row.kind === "permission" || row.kind === "plan" ? "permission" : "needs_input";
      candidates.push({
        ownerUserId: row.owner_user_id, sessionId: row.session_id, sandboxId: row.current_sandbox_id,
        sessionTitle: row.title, requestId: row.id, promptId: row.prompt_id, kind, at: row.created_at,
        dueAt: new Date(Date.parse(row.created_at) + delayMs).toISOString(), request,
      });
    }

    const escalated = await this.db.all<{
      owner_user_id: string; session_id: string; current_sandbox_id: string | null; title: string;
      request_id: string; prompt_id: string | null; payload: string; created_at: string; data: string;
    }>(
      `SELECT s.owner_user_id, s.id AS session_id, s.current_sandbox_id, s.title, r.id AS request_id,
              e.prompt_id, r.payload, e.created_at, e.data
         FROM events e JOIN sessions s ON s.id = e.session_id
         JOIN requests r ON r.session_id = s.id AND r.id = json_extract(e.data, '$.requestId')
        WHERE e.type = 'request.escalated' AND s.owner_user_id NOT LIKE 'agent:%'
        ORDER BY e.created_at, e.seq LIMIT 500`,
    );
    for (const row of escalated) {
      const data = JSON.parse(row.data) as { note?: string };
      candidates.push({
        ownerUserId: row.owner_user_id, sessionId: row.session_id, sandboxId: row.current_sandbox_id,
        sessionTitle: row.title, requestId: row.request_id, promptId: row.prompt_id, kind: "escalated",
        at: row.created_at, dueAt: row.created_at, request: JSON.parse(row.payload) as AgentRequest,
        ...(data.note ? { note: data.note } : {}),
      });
    }

    const turns = await this.db.all<{
      owner_user_id: string; session_id: string; current_sandbox_id: string | null; title: string;
      prompt_id: string; type: string; created_at: string;
    }>(
      `SELECT s.owner_user_id, s.id AS session_id, s.current_sandbox_id, s.title,
              e.prompt_id, e.type, e.created_at
         FROM events e JOIN sessions s ON s.id = e.session_id
         JOIN session_participants p ON p.session_id = s.id AND p.role = 'owner'
        WHERE e.type IN ('turn.failed', 'turn.completed') AND e.prompt_id IS NOT NULL
          AND e.created_at <= ? AND p.last_read_seq < e.seq AND s.owner_user_id NOT LIKE 'agent:%'
          AND ((e.type = 'turn.failed' AND s.attention = 'error') OR (e.type = 'turn.completed' AND s.attention = 'review'))
          AND NOT EXISTS (
            SELECT 1 FROM events newer WHERE newer.session_id = e.session_id AND newer.prompt_id = e.prompt_id
              AND newer.seq > e.seq AND newer.type IN ('turn.failed', 'turn.completed', 'turn.canceled')
          )
        ORDER BY e.created_at, e.seq LIMIT 500`,
      cutoff,
    );
    for (const row of turns) {
      const kind: NotificationKind = row.type === "turn.failed" ? "turn_failed" : "turn_done";
      candidates.push({
        ownerUserId: row.owner_user_id, sessionId: row.session_id, sandboxId: row.current_sandbox_id,
        sessionTitle: row.title, requestId: null, promptId: row.prompt_id, kind, at: row.created_at,
        dueAt: new Date(Date.parse(row.created_at) + delayMs).toISOString(),
      });
    }
    return candidates;
  }

  /**
   * E6: give an open request to the owner (docs/elicitation.md, section 3.4): the event `request.escalated` (it sets
   * `escalated_at` and writes the feed row). Null: the request is not open, or it escalated before.
   */
  escalateRequest(
    sessionId: string,
    requestId: string,
    input: { actor: string; by: "parent" | "timer"; note?: string; via?: string | null },
  ): Promise<{ events: SessionEvent[]; kind: AgentRequest["kind"] } | null> {
    return this.db.tx(async (tx) => {
      const row = await tx.get<{ kind: AgentRequest["kind"]; prompt_id: string | null }>(
        "SELECT kind, prompt_id FROM requests WHERE session_id = ? AND id = ? AND status = 'open' AND escalated_at IS NULL", sessionId, requestId,
      );
      if (!row) return null;
      const data = { requestId, kind: row.kind, by: input.by, ...(input.note ? { note: redact(input.note) } : {}), ...(input.via ? { via: input.via } : {}) };
      const events = await this.appendIn(tx, sessionId, [{ type: "request.escalated", actor: input.actor, promptId: row.prompt_id, data }]);
      return { events, kind: row.kind };
    });
  }

  /** E6: the earliest due time of the escalate timer (ISO 8601), or null. The control plane sets its timer to it. */
  async nextEscalation(): Promise<string | null> {
    const row = await this.db.get<{ at: string | null }>(
      `SELECT MIN(r.escalate_at) AS at FROM requests r JOIN session_questions q ON q.session_id = r.session_id
       WHERE r.status = 'open' AND r.escalated_at IS NULL AND r.escalate_at IS NOT NULL AND q.route = 'parent'`,
    );
    return row?.at ?? null;
  }

  /** E6: the open requests of `parent` sessions whose escalate time is at or before `now`, the oldest first. */
  async dueEscalations(now: string): Promise<{ sessionId: string; requestId: string; ownerUserId: string; via: string | null }[]> {
    const rows = await this.db.all<{ session_id: string; id: string; owner_user_id: string; via: string | null }>(
      `SELECT r.session_id, r.id, s.owner_user_id, s.via FROM requests r
         JOIN session_questions q ON q.session_id = r.session_id JOIN sessions s ON s.id = r.session_id
       WHERE r.status = 'open' AND r.escalated_at IS NULL AND r.escalate_at IS NOT NULL AND r.escalate_at <= ? AND q.route = 'parent'
       ORDER BY r.escalate_at, r.rowid`,
      now,
    );
    return rows.map((row) => ({ sessionId: row.session_id, requestId: row.id, ownerUserId: row.owner_user_id, via: row.via ?? null }));
  }

  /** Stored answers for the still-processing prompt; a new harness process must not receive them. */
  async undeliveredRequestAnswers(sessionId: string, promptId: string): Promise<{ requestId: string; resolution: RequestDecision }[]> {
    const rows = await this.db.all<{ id: string; resolution: string }>(
      "SELECT id, resolution FROM requests WHERE session_id = ? AND prompt_id = ? AND status = 'resolved' AND resolution IS NOT NULL AND delivered_at IS NULL ORDER BY created_at, rowid",
      sessionId, promptId,
    );
    return rows.map((row) => ({ requestId: row.id, resolution: JSON.parse(row.resolution) as RequestDecision }));
  }

  async markRequestDelivered(sessionId: string, requestId: string): Promise<void> {
    await this.db.run(
      "UPDATE requests SET delivered_at = ? WHERE session_id = ? AND id = ? AND status = 'resolved' AND delivered_at IS NULL",
      this.now(), sessionId, requestId,
    );
  }

  // ------------------------------------------------------------------ prompts and commands

  /** Put a prompt in the queue. The same `clientRequestId` gives the same prompt and adds nothing. */
  async queuePrompt(
    sessionId: string,
    input: { clientRequestId: string; content: string; intent: PromptIntent; author: string; source?: string; via?: string | null; actorName?: string },
  ): Promise<{ prompt: Prompt; created: boolean }> {
    return this.db.tx(async (tx) => {
      const found = await tx.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND client_request_id = ?", sessionId, input.clientRequestId);
      if (found) return { prompt: toPrompt(found), created: false };
      const id = newId("prm");
      const at = this.now();
      await tx.run(
        `INSERT INTO prompts (id, session_id, author, source, content, intent, client_request_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        id, sessionId, input.author, input.source ?? (input.via ? `service:${input.via}` : "user"), input.content, input.intent, input.clientRequestId, at,
      );
      // A prompt of a service (docs/service-callers.md): the transcript shows the service next to the person.
      const data = {
        promptId: id, intent: input.intent, content: input.content, ...(input.via ? { via: input.via } : {}),
        ...(input.actorName ? { actorName: input.actorName } : {}),
      };
      await this.appendIn(tx, sessionId, [{ type: "prompt.queued", actor: input.author, promptId: id, data }]);
      return { prompt: toPrompt((await tx.get<PromptRow>("SELECT * FROM prompts WHERE id = ?", id))!), created: true };
    });
  }

  async prompt(sessionId: string, promptId: string): Promise<Prompt | null> {
    const row = await this.db.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND id = ?", sessionId, promptId);
    return row ? toPrompt(row) : null;
  }

  /** The final answer, model, usage, and error for one prompt's turn. */
  async promptResult(sessionId: string, promptId: string): Promise<{
    text: string | null;
    model: string | null;
    usage: { input: number; output: number; cost: number | null } | null;
    error: string | null;
  }> {
    const items = await this.db.all<{ data: string; last_seq: number }>(
      "SELECT data, last_seq FROM items WHERE session_id = ? AND prompt_id = ? AND kind = 'assistant_message' ORDER BY last_seq",
      sessionId, promptId,
    );
    const events = await this.db.all<{ data: string }>(
      "SELECT data FROM events WHERE session_id = ? AND prompt_id = ? AND type = 'usage' ORDER BY seq",
      sessionId, promptId,
    );
    let turnUsage: { input: number; output: number; cost: number | null } | null = null;
    let callUsage: { input: number; output: number; cost: number | null } | null = null;
    let model: string | null = null;
    for (const row of events) {
      const event = JSON.parse(row.data) as { scope?: string; model?: string; inputTokens?: number; outputTokens?: number; costUsd?: number };
      if (event.model) model = event.model;
      if (event.scope === "turn") {
        turnUsage = { input: event.inputTokens ?? 0, output: event.outputTokens ?? 0, cost: event.costUsd ?? null };
      } else if (event.scope === "call") {
        callUsage ??= { input: 0, output: 0, cost: 0 };
        callUsage.input += event.inputTokens ?? 0;
        callUsage.output += event.outputTokens ?? 0;
        if (callUsage.cost !== null) callUsage.cost = event.costUsd === undefined ? null : callUsage.cost + event.costUsd;
      }
    }
    const usage = turnUsage ?? callUsage;
    const config = await this.modelIn(this.db, sessionId);
    const prompt = await this.prompt(sessionId, promptId);
    return {
      text: items.length ? ((JSON.parse(items.at(-1)!.data) as Extract<Item, { kind: "assistant_message" }>).text) : null,
      model: model ?? config,
      usage,
      error: prompt?.error || null,
    };
  }

  /**
   * The usage totals of the session: the fold of all its usage events up to `upToSeq` (the snapshot's `lastSeq`),
   * thus the client adds only the stream events after the snapshot.
   */
  async usageTotals(sessionId: string, upToSeq: number): Promise<UsageTotals> {
    const rows = await this.db.all<{ data: string }>(
      "SELECT data FROM events WHERE session_id = ? AND type = 'usage' AND seq <= ? ORDER BY seq",
      sessionId, upToSeq,
    );
    return sumUsageEvents(rows.map((row) => JSON.parse(row.data) as UsageEventData));
  }

  /**
   * The queue in arrival order. Two prompts can have the same `created_at` (one millisecond); the `rowid` (the order of
   * the inserts, one write at a time) breaks the tie, never the random `id`.
   */
  async queue(sessionId: string): Promise<Prompt[]> {
    const rows = await this.db.all<PromptRow>(
      "SELECT * FROM prompts WHERE session_id = ? AND status IN ('queued', 'processing') ORDER BY created_at, rowid", sessionId,
    );
    return rows.map(toPrompt);
  }

  /**
   * Start the next prompt in the queue if no prompt is in progress. It writes the user message item.
   * The unique index on the prompts in progress makes a second start fail.
   */
  async startNextPrompt(sessionId: string): Promise<{ prompt: Prompt; events: SessionEvent[] } | null> {
    return this.db.tx(async (tx) => {
      const busy = await tx.get("SELECT id FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId);
      if (busy) return null;
      const next = await tx.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT 1", sessionId);
      if (!next) return null;
      return this.startIn(tx, sessionId, next);
    });
  }

  /** Mark a steer prompt as sent into the turn that runs now. It does not change the prompt in progress. */
  async steerPrompt(sessionId: string, promptId: string): Promise<SessionEvent[]> {
    return this.db.tx(async (tx) => {
      const row = await tx.get<PromptRow>("SELECT * FROM prompts WHERE id = ? AND session_id = ? AND status = 'queued'", promptId, sessionId);
      if (!row) return [];
      const at = this.now();
      await tx.run("UPDATE prompts SET status = 'completed', started_at = ?, completed_at = ? WHERE id = ?", at, at, promptId);
      return this.appendIn(tx, sessionId, [
        { type: "prompt.started", actor: row.author, promptId, data: { promptId, intent: "steer" } },
        { type: "item.upsert", actor: row.author, promptId, data: { item: { kind: "user_message", id: `u_${promptId}`, text: row.content, author: row.author, promptId } } },
      ]);
    });
  }

  private async startIn(tx: Tx, sessionId: string, row: PromptRow): Promise<{ prompt: Prompt; events: SessionEvent[] }> {
    const at = this.now();
    await tx.run("UPDATE prompts SET status = 'processing', started_at = ? WHERE id = ?", at, row.id);
    // The actor of the current turn (docs/agent-host.md, section 5): the relay sends it as x-sand-user.
    await tx.run("UPDATE sessions SET turn_actor = ? WHERE id = ?", row.author, sessionId);
    const events = await this.appendIn(tx, sessionId, [
      { type: "prompt.started", actor: row.author, promptId: row.id, data: { promptId: row.id, intent: row.intent } },
      { type: "item.upsert", actor: row.author, promptId: row.id, data: { item: { kind: "user_message", id: `u_${row.id}`, text: row.content, author: row.author, promptId: row.id } } },
    ]);
    return { prompt: toPrompt({ ...row, status: "processing", started_at: at }), events };
  }

  /**
   * Record an actor of an agent host (docs/agent-host.md): a participant with the role `actor`, the first time it acts.
   * The row gives no read access: the lists and reads skip the role `actor`.
   */
  async addActor(sessionId: string, actor: string): Promise<void> {
    await this.db.run(
      "INSERT INTO session_participants (session_id, principal, role, joined_at, last_read_seq) VALUES (?, ?, 'actor', ?, 0) ON CONFLICT DO NOTHING",
      sessionId, actor, this.now(),
    );
  }

  /** The actors of a session (docs/agent-host.md), in the order of their first act. */
  async actors(sessionId: string): Promise<string[]> {
    const rows = await this.db.all<{ principal: string }>(
      "SELECT principal FROM session_participants WHERE session_id = ? AND role = 'actor' ORDER BY joined_at, principal", sessionId,
    );
    return rows.map((row) => row.principal);
  }

  /** The author of the running prompt of a session, or null when no prompt runs (docs/agent-host.md, section 5). */
  async turnActor(sessionId: string): Promise<string | null> {
    const row = await this.db.get<{ turn_actor: string | null }>(
      "SELECT s.turn_actor FROM sessions s WHERE s.id = ? AND EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.status = 'processing')",
      sessionId,
    );
    return row?.turn_actor ?? null;
  }

  async cancelPrompt(sessionId: string, promptId: string, actor: string): Promise<boolean> {
    return this.db.tx(async (tx) => {
      const row = await tx.get<PromptRow>("SELECT * FROM prompts WHERE id = ? AND session_id = ? AND status = 'queued'", promptId, sessionId);
      if (!row) return false;
      await tx.run("UPDATE prompts SET status = 'canceled', completed_at = ? WHERE id = ?", this.now(), promptId);
      await this.appendIn(tx, sessionId, [{ type: "prompt.canceled", actor, promptId, data: { promptId } }]);
      return true;
    });
  }

  /** Record the answer of a person. False: the request is not open. */
  async resolveRequest(sessionId: string, requestId: string, by: string, resolution: RequestDecision, via?: string | null): Promise<SessionEvent[] | null> {
    return this.db.tx(async (tx) => {
      const open = await tx.get("SELECT id FROM requests WHERE session_id = ? AND id = ? AND status = 'open'", sessionId, requestId);
      if (!open) return null;
      return this.appendIn(tx, sessionId, [{ type: "request.resolved", actor: by, data: { requestId, resolution, ...(via ? { via } : {}) } }]);
    });
  }

  async receipt(sessionId: string, clientRequestId: string): Promise<unknown | null> {
    const row = await this.db.get<{ result: string }>("SELECT result FROM command_receipts WHERE session_id = ? AND client_request_id = ?", sessionId, clientRequestId);
    return row ? JSON.parse(row.result) : null;
  }

  async putReceipt(sessionId: string, clientRequestId: string, result: unknown): Promise<void> {
    await this.db.run(
      "INSERT INTO command_receipts (session_id, client_request_id, result, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      sessionId, clientRequestId, JSON.stringify(result), this.now(),
    );
  }

  // ------------------------------------------------------------------ the bridge

  // ------------------------------------------------------------------ checkpoints

  /**
   * Store a checkpoint in one transaction: the manifest, the "Saved at" time of the session, and a `session.saved`
   * event. The caller checked that the store has all the files of the manifest. Only the last `keep` checkpoints stay.
   */
  saveCheckpoint(sessionId: string, input: { manifest: CheckpointManifest; sandboxId: string | null; keep?: number }): Promise<{ id: string; at: string; events: SessionEvent[] }> {
    return this.db.tx(async (tx) => {
      const id = newId("ckp");
      const at = this.now();
      await tx.run(
        "INSERT INTO session_checkpoints (session_id, id, at, bridge_seq, sandbox_id, manifest) VALUES (?, ?, ?, ?, ?, ?)",
        sessionId, id, at, input.manifest.bridgeSeq, input.sandboxId, JSON.stringify(input.manifest),
      );
      await tx.run("UPDATE sessions SET last_checkpoint_at = ? WHERE id = ?", at, sessionId);
      const keep = input.keep ?? 20;
      const all = await tx.all<{ id: string }>("SELECT id FROM session_checkpoints WHERE session_id = ? ORDER BY at DESC, rowid DESC", sessionId);
      for (const row of all.slice(keep)) await tx.run("DELETE FROM session_checkpoints WHERE session_id = ? AND id = ?", sessionId, row.id);
      const events = await this.appendIn(tx, sessionId, [{ type: "session.saved", actor: "control", data: { checkpointId: id, at, bridgeSeq: input.manifest.bridgeSeq } }]);
      return { id, at, events };
    });
  }

  /** The last checkpoint of a session, or null. */
  async latestCheckpoint(sessionId: string): Promise<{ id: string; at: string; sandboxId: string | null; manifest: CheckpointManifest } | null> {
    const row = await this.db.get<{ id: string; at: string; sandbox_id: string | null; manifest: string }>(
      "SELECT id, at, sandbox_id, manifest FROM session_checkpoints WHERE session_id = ? ORDER BY at DESC, rowid DESC LIMIT 1", sessionId,
    );
    return row ? { id: row.id, at: row.at, sandboxId: row.sandbox_id, manifest: JSON.parse(row.manifest) as CheckpointManifest } : null;
  }

  /**
   * The items of the bridge after `bridgeSeq` (docs/session-state.md, section 5): the number of items, and the last
   * state of each tool call. A restore tells the agent that the outcome of these tool calls is unknown.
   */
  async itemsAfter(sessionId: string, bridgeSeq: number): Promise<{ items: number; tools: { itemId: string; name: string; status: string }[] }> {
    const rows = await this.db.all<{ item_id: string; data: string }>(
      "SELECT item_id, data FROM events WHERE session_id = ? AND type = 'item.upsert' AND bridge_seq > ? ORDER BY seq",
      sessionId, bridgeSeq,
    );
    const items = new Set<string>();
    const tools = new Map<string, { itemId: string; name: string; status: string }>();
    for (const row of rows) {
      const item = (JSON.parse(row.data) as { item?: { kind?: string; id?: string; name?: string; status?: string } }).item;
      if (!item?.id) continue;
      items.add(item.id);
      if (item.kind === "tool_call") tools.set(item.id, { itemId: item.id, name: item.name ?? "", status: item.status ?? "" });
    }
    return { items: items.size, tools: [...tools.values()] };
  }

  /** The checkpoints of a session, the newest first. */
  async checkpoints(sessionId: string): Promise<CheckpointSummary[]> {
    const rows = await this.db.all<{ id: string; at: string; bridge_seq: number; sandbox_id: string | null; manifest: string }>(
      "SELECT id, at, bridge_seq, sandbox_id, manifest FROM session_checkpoints WHERE session_id = ? ORDER BY at DESC, rowid DESC", sessionId,
    );
    return rows.map((row) => {
      const manifest = JSON.parse(row.manifest) as CheckpointManifest;
      return {
        id: row.id, at: row.at, bridgeSeq: num(row.bridge_seq), sandboxId: row.sandbox_id,
        repos: manifest.repos.length, files: manifest.files.length, excluded: manifest.excluded.length + (manifest.excludedMore ?? 0),
      };
    });
  }

  /** The last `bridgeSeq` that the control plane stored for this session. */
  async bridgeSeq(sessionId: string): Promise<number> {
    const row = await this.db.get<{ bridge_seq: number }>("SELECT bridge_seq FROM sessions WHERE id = ?", sessionId);
    return num(row?.bridge_seq);
  }
  /**
   * The highest harness process number that the session used: the latest bridge hello, or an item ID
   * (`proc<n>/...`). A bridge starts the harness again after a crash without a new hello, thus only the items show
   * that process. A restored bridge must count after this number, or its item IDs replace older items.
   */
  async highestProcess(sessionId: string): Promise<number | null> {
    const row = await this.db.get<{ n: number | null }>(
      `SELECT MAX(CAST(substr(item_id, 5, instr(item_id, '/') - 5) AS INTEGER)) AS n FROM items
       WHERE session_id = ? AND item_id LIKE 'proc%/%'`,
      sessionId,
    );
    const fromItems = row?.n == null ? null : Number(row.n);
    const fromHello = await this.bridgeProcess(sessionId);
    if (fromItems === null || !Number.isFinite(fromItems)) return fromHello;
    return fromHello === null ? fromItems : Math.max(fromItems, fromHello);
  }

  /** The process number of the latest bridge hello, when that bridge reports it. */
  async bridgeProcess(sessionId: string): Promise<number | null> {
    const row = await this.db.get<{ data: string }>("SELECT data FROM events WHERE session_id = ? AND type = 'bridge.connected' ORDER BY seq DESC LIMIT 1", sessionId);
    if (!row) return null;
    const data = JSON.parse(row.data) as { process?: unknown };
    return typeof data.process === "number" ? data.process : null;
  }

  /**
   * Store the durable events of a bridge. An event with a `bridgeSeq` that the store has already is not applied again
   * (the bridge sends its spool again after a new connection). The log does not get `item.text.delta`.
   */
  bridgeEvents(sessionId: string, entries: { bridgeSeq: number; promptId?: string; event: { type: string } }[]): Promise<{ events: SessionEvent[]; ackedBridgeSeq: number }> {
    return this.db.tx(async (tx) => {
      const row = await tx.get<{ bridge_seq: number }>("SELECT bridge_seq FROM sessions WHERE id = ?", sessionId);
      if (!row) throw new Error(`no session ${sessionId}`);
      let acked = num(row.bridge_seq);
      const fresh: NewEvent[] = [];
      for (const entry of [...entries].sort((a, b) => a.bridgeSeq - b.bridgeSeq)) {
        if (entry.bridgeSeq <= acked) continue;
        acked = entry.bridgeSeq;
        if (entry.event.type === "item.text.delta") continue;
        // The control plane wrote the message of a prompt of this session when the prompt started (`u_<promptId>`).
        // The copy of the adapter would show the prompt two times. A message with no known prompt stays.
        const item = (entry.event as { item?: { kind?: string; promptId?: string } }).item;
        if (entry.event.type === "item.upsert" && item?.kind === "user_message" && item.promptId) {
          const known = await tx.get("SELECT id FROM prompts WHERE id = ? AND session_id = ?", item.promptId, sessionId);
          if (known) continue;
        }
        fresh.push({ type: entry.event.type, data: entry.event, actor: "bridge", promptId: entry.promptId ?? null, bridgeSeq: entry.bridgeSeq });
      }
      const events = fresh.length ? await this.appendIn(tx, sessionId, fresh) : [];
      await tx.run("UPDATE sessions SET bridge_seq = ? WHERE id = ?", acked, sessionId);
      return { events, ackedBridgeSeq: acked };
    });
  }

  /** The prompt in progress, if there is one. */
  /** True if a prompt of the session waits in the queue. */
  async hasQueuedPrompt(sessionId: string): Promise<boolean> {
    return (await this.db.get<{ id: string }>("SELECT id FROM prompts WHERE session_id = ? AND status = 'queued' LIMIT 1", sessionId)) != null;
  }

  async processingPrompt(sessionId: string): Promise<Prompt | null> {
    const row = await this.db.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId);
    return row ? toPrompt(row) : null;
  }
  /** Record the first time recovery starts for a processing prompt, reusing it across control-plane restarts. */
  async beginBridgeRecovery(sessionId: string, promptId: string): Promise<{ startedAt: number; events: SessionEvent[] }> {
    return this.db.tx(async (tx) => {
      const previous = await tx.get<{ seq: number; created_at: string }>(
        "SELECT seq, created_at FROM events WHERE session_id = ? AND prompt_id = ? AND type = 'bridge.recovery.started' ORDER BY seq DESC LIMIT 1",
        sessionId,
        promptId,
      );
      const connected = await tx.get<{ seq: number }>(
        "SELECT seq FROM events WHERE session_id = ? AND type = 'bridge.connected' ORDER BY seq DESC LIMIT 1",
        sessionId,
      );
      if (previous && (!connected || previous.seq > connected.seq)) return { startedAt: Date.parse(previous.created_at), events: [] };
      const events = await this.appendIn(tx, sessionId, [{ type: "bridge.recovery.started", actor: "control", promptId, data: { promptId } }]);
      return { startedAt: Date.parse(events[0]!.createdAt), events };
    });
  }

  /** The session IDs with a prompt that is still processing. E8a: not a parked session (no harness runs, by design). */
  async processingSessionIds(): Promise<string[]> {
    const rows = await this.db.all<{ session_id: string }>(
      "SELECT session_id FROM prompts p WHERE status = 'processing' AND NOT EXISTS (SELECT 1 FROM session_parks k WHERE k.session_id = p.session_id)",
    );
    return rows.map((row) => row.session_id);
  }

  /** E8a: the park of a session, or null. */
  async parkOf(sessionId: string): Promise<SessionPark | null> {
    const row = await this.db.get<ParkRow>("SELECT * FROM session_parks WHERE session_id = ?", sessionId);
    return row ? toPark(row) : null;
  }

  /**
   * E8a: the requests of a park, in their order, with `via`: the service that answered (from `request.resolved`), or
   * null for the owner or no answer.
   */
  async parkRequests(sessionId: string, requestIds: string[]): Promise<(OpenRequest & { via: string | null })[]> {
    const requests = (await this.listRequests(sessionId)).filter((request) => requestIds.includes(request.id));
    const resolved = await this.db.all<{ data: string }>("SELECT data FROM events WHERE session_id = ? AND type = 'request.resolved' ORDER BY seq", sessionId);
    const via = new Map<string, string | null>();
    for (const row of resolved) {
      const data = JSON.parse(row.data) as { requestId?: unknown; via?: unknown };
      if (typeof data.requestId === "string") via.set(data.requestId, typeof data.via === "string" ? data.via : null);
    }
    return requests.map((request) => ({ ...request, via: via.get(request.id) ?? null }));
  }

  /** E8a: the items that still run (`running` tool calls, subagents and background jobs), for the conditions of a park. */
  async runningItems(sessionId: string): Promise<{ id: string; kind: string }[]> {
    return this.db.all<{ id: string; kind: string }>(
      `SELECT item_id AS id, kind FROM items WHERE session_id = ? AND kind IN ('tool_call', 'subagent', 'background_job')
         AND json_extract(data, '$.status') = 'running' ORDER BY first_seq`,
      sessionId,
    );
  }

  /** The owner/sandbox pairs with an active cloud session, even when the prompt is queued but not started. E8a: not parked. */
  async activeCloudSandboxes(backend: string): Promise<{ userId: string; sandboxId: string }[]> {
    const rows = await this.db.all<{ owner_user_id: string; current_sandbox_id: string }>(
      `SELECT DISTINCT s.owner_user_id, s.current_sandbox_id FROM sessions s
       WHERE s.backend = ? AND s.mode = 'chat' AND s.current_sandbox_id IS NOT NULL
         AND (s.status = 'running' OR EXISTS (
           SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.status IN ('queued', 'processing')
         ))
         AND NOT EXISTS (SELECT 1 FROM session_parks k WHERE k.session_id = s.id)`,
      backend,
    );
    return rows.map(({ owner_user_id, current_sandbox_id }) => ({ userId: owner_user_id, sandboxId: current_sandbox_id }));
  }

  /**
   * The chat sessions on a cloud sandbox that had no activity since `before` (ISO time), for the automatic
   * retirement (docs/session-state.md, section 5): no change of the session, no prompt in the queue or in progress,
   * no keep-alive (a turn or an open terminal) since `beforeMs`, and a checkpoint (retirement needs one). The chat
   * session of an archived sandbox (archived_sandboxes) counts too: it keeps its sandbox, and the time of the archive
   * is its last change. A session that lost its sandbox has no `current_sandbox_id`.
   */
  async idleCloudSandboxes(backend: string, before: string, beforeMs: number): Promise<{ userId: string; sandboxId: string; sessionId: string; lastActivity: string }[]> {
    const rows = await this.db.all<{ id: string; owner_user_id: string; current_sandbox_id: string; updated_at: string; last_keep_alive: number | string | null }>(
      `SELECT s.id, s.owner_user_id, s.current_sandbox_id, s.updated_at, k.last_keep_alive FROM sessions s
       LEFT JOIN session_keepalives k ON k.owner_user_id = s.owner_user_id AND k.sandbox_id = s.current_sandbox_id
       WHERE s.backend = ? AND s.mode = 'chat' AND s.current_sandbox_id IS NOT NULL
         AND ((s.archived_at IS NULL AND s.status IN ('idle', 'failed', 'paused', 'starting')) OR (s.archived_at IS NOT NULL AND s.status = 'archived'
           AND EXISTS (SELECT 1 FROM archived_sandboxes a WHERE a.user_id = s.owner_user_id AND a.sandbox_id = s.current_sandbox_id)))
         AND s.last_checkpoint_at IS NOT NULL AND s.updated_at < ?
         AND (k.last_keep_alive IS NULL OR k.last_keep_alive < ?)
         AND NOT EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.status IN ('queued', 'processing'))`,
      backend, before, beforeMs,
    );
    return rows.map((row) => {
      const kept = row.last_keep_alive === null ? null : new Date(Number(row.last_keep_alive)).toISOString();
      return { userId: row.owner_user_id, sandboxId: row.current_sandbox_id, sessionId: row.id, lastActivity: kept && kept > row.updated_at ? kept : row.updated_at };
    });
  }

  /** Record a use of a sandbox that makes no session event (an open terminal), at `now` (ms). The time only moves forward. */
  async touchSandbox(userId: string, sandboxId: string, now: number): Promise<void> {
    await this.db.run(
      `INSERT INTO session_keepalives (owner_user_id, sandbox_id, last_keep_alive) VALUES (?, ?, ?)
       ON CONFLICT (owner_user_id, sandbox_id) DO UPDATE SET last_keep_alive = excluded.last_keep_alive
       WHERE session_keepalives.last_keep_alive < excluded.last_keep_alive`,
      userId, sandboxId, now,
    );
  }

  /** Atomically reserve a keep-alive only while this sandbox still has an active prompt or turn. */
  async claimCloudSandboxKeepAlive(userId: string, sandboxId: string, backend: string, now: number, intervalMs: number): Promise<boolean> {
    const row = await this.db.tx((tx) => tx.get<{ sandbox_id: string }>(
      `INSERT INTO session_keepalives (owner_user_id, sandbox_id, last_keep_alive)
       SELECT s.owner_user_id, s.current_sandbox_id, ? FROM sessions s
       WHERE s.owner_user_id = ? AND s.current_sandbox_id = ? AND s.backend = ? AND s.mode = 'chat'
         AND (s.status = 'running' OR EXISTS (
           SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.status IN ('queued', 'processing')
         ))
         AND NOT EXISTS (SELECT 1 FROM session_parks k WHERE k.session_id = s.id)
       ON CONFLICT (owner_user_id, sandbox_id) DO UPDATE SET last_keep_alive = excluded.last_keep_alive
       WHERE session_keepalives.last_keep_alive <= excluded.last_keep_alive - ?
       RETURNING sandbox_id`,
      now, userId, sandboxId, backend, intervalMs,
    ));
    return row !== null;
  }

  /** Interrupt a lost prompt, optionally asking the same harness process to receive an abort on reconnect. */
  async interruptProcessingPrompt(
    sessionId: string,
    promptId: string,
    reason: string,
    message: string,
    interruptHarnessProcess?: number,
  ): Promise<SessionEvent[]> {
    return this.db.tx(async (tx) => {
      const current = await tx.get("SELECT id FROM prompts WHERE session_id = ? AND id = ? AND status = 'processing'", sessionId, promptId);
      if (!current) return [];
      return this.appendIn(tx, sessionId, [
        { type: "notice", actor: "control", promptId, data: { type: "notice", level: "error", message } },
        {
          type: "turn.canceled",
          actor: "control",
          promptId,
          data: {
            type: "turn.canceled",
            turnId: `control_${promptId}`,
            reason,
            ...(interruptHarnessProcess === undefined ? {} : { interruptHarnessProcess }),
          },
        },
      ]);
    });
  }

  /** The latest bridge-less interrupt that this exact harness process has not acknowledged yet. */
  async pendingBridgeInterrupt(sessionId: string, process: number): Promise<string | null> {
    const rows = await this.db.all<{ type: string; prompt_id: string | null; data: string }>(
      "SELECT type, prompt_id, data FROM events WHERE session_id = ? AND type IN ('turn.started', 'turn.completed', 'turn.failed', 'turn.canceled', 'bridge.interrupt.sent') ORDER BY seq DESC",
      sessionId,
    );
    const sent = new Set<string>();
    const laterStarts = new Set<string | null>();
    const laterEnds = new Set<string>();
    for (const row of rows) {
      if (row.type === "turn.started") {
        laterStarts.add(row.prompt_id);
        continue;
      }
      if (row.type === "turn.completed" || row.type === "turn.failed") {
        if (row.prompt_id) laterEnds.add(row.prompt_id);
        continue;
      }
      if (row.type === "bridge.interrupt.sent") {
        if (row.prompt_id) sent.add(row.prompt_id);
        continue;
      }
      if (!row.prompt_id) continue;
      const data = JSON.parse(row.data) as { reason?: unknown; interruptHarnessProcess?: unknown };
      if (typeof data.reason === "string" && Object.hasOwn(CONTROL_INTERRUPTS, data.reason) && data.interruptHarnessProcess === process) {
        if (laterEnds.has(row.prompt_id) || [...laterStarts].some((started) => started !== row.prompt_id)) return null;
        return sent.has(row.prompt_id) ? null : row.prompt_id;
      }
      laterEnds.add(row.prompt_id);
    }
    return null;
  }

  /** Mark that an interrupt command was acknowledged, so later hellos do not interrupt a new turn. */
  async markBridgeInterruptSent(sessionId: string, promptId: string, process: number): Promise<SessionEvent[]> {
    return this.db.tx(async (tx) => {
      const existing = await tx.get(
        "SELECT seq FROM events WHERE session_id = ? AND prompt_id = ? AND type = 'bridge.interrupt.sent' LIMIT 1",
        sessionId,
        promptId,
      );
      if (existing) return [];
      return this.appendIn(tx, sessionId, [{
        type: "bridge.interrupt.sent",
        actor: "control",
        promptId,
        data: { promptId, process },
      }]);
    });
  }

  // ------------------------------------------------------------------ S5: the deadline and the turn limit

  /**
   * The chat session of a sandbox whose limits a model request of the sandbox counts against: the one that is not
   * archived, else the newest (a session that ended at a limit is archived, and must still refuse its sandbox). The
   * index `sessions_chat_owner_sandbox` allows one such session today; a tie of `created_at` would go to the later
   * insert (`rowid`), never the random ID.
   */
  async limitedSessionOnSandbox(userId: string, sandboxId: string): Promise<string | null> {
    const row = await this.db.get<{ id: string }>(
      `SELECT id FROM sessions WHERE current_sandbox_id = ? AND mode = 'chat' AND owner_user_id = ?
       ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT 1`,
      sandboxId, userId,
    );
    return row?.id ?? null;
  }

  /** The earliest deadline of a session that did not end (ISO 8601), or null. The control plane sets its timer to it. */
  async nextDeadline(): Promise<string | null> {
    const row = await this.db.get<{ at: string | null }>(
      "SELECT MIN(deadline_at) AS at FROM session_limits WHERE ended_at IS NULL AND deadline_at IS NOT NULL",
    );
    return row?.at ?? null;
  }

  /** The sessions whose deadline is at or before `now` (ISO 8601) and that did not end. */
  async dueDeadlines(now: string): Promise<string[]> {
    const rows = await this.db.all<{ session_id: string }>(
      "SELECT session_id FROM session_limits WHERE ended_at IS NULL AND deadline_at IS NOT NULL AND deadline_at <= ? ORDER BY deadline_at",
      now,
    );
    return rows.map((row) => row.session_id);
  }

  /**
   * Count one model request of the agent of a session, at `now` (ISO 8601), in one transaction. A request after the
   * end, after the deadline, or past `max_turns` is not counted: the answer says why.
   */
  async countModelTurn(sessionId: string, now: string): Promise<ModelTurn> {
    // Most sessions have no limits: a read, and no write transaction on each model request.
    if (!(await this.db.get("SELECT 1 AS x FROM session_limits WHERE session_id = ?", sessionId))) return { state: "ok" };
    return this.db.tx(async (tx) => {
      const row = await tx.get<LimitsRow>("SELECT * FROM session_limits WHERE session_id = ?", sessionId);
      if (!row) return { state: "ok" };
      if (row.ended_reason) return { state: "ended", reason: row.ended_reason as SessionEndReason };
      if (row.deadline_at !== null && row.deadline_at <= now) return { state: "limit", reason: "deadline" };
      if (row.max_turns !== null && num(row.turns) >= num(row.max_turns)) return { state: "limit", reason: "turn_limit" };
      await tx.run("UPDATE session_limits SET turns = turns + 1 WHERE session_id = ?", sessionId);
      return { state: "ok" };
    });
  }

  /**
   * End a session at a limit, in one transaction (docs/control-plane.md, "Session deadline and turn limit"):
   *
   * - the end reason and time in `session_limits` (a second end does nothing: the answer is null);
   * - the session is archived, as an archive of its owner (its sandbox is marked archived, thus the idle retirement
   *   releases the compute), and it takes no more prompts;
   * - the processing prompt is canceled with the reason (`turn.canceled`, the wait status `interrupted`); with no
   *   bridge, `interruptHarnessProcess` lets the same harness get the interrupt when it reconnects;
   * - the queued prompts are canceled;
   * - a transcript notice and a `session.ended` event; the service event `session.ended` (error code: the reason).
   */
  async endSession(
    sessionId: string,
    reason: SessionEndReason,
    message: string,
    interruptHarnessProcess?: number,
  ): Promise<{
    events: SessionEvent[];
    promptId: string | null;
    ownerUserId: string;
    via: string | null;
    limits: SessionLimits;
    at: string;
    /** The other sessions of the sandbox that the archive archived. */
    others: string[];
  } | null> {
    return this.db.tx(async (tx) => {
      const limits = await tx.get<LimitsRow>("SELECT * FROM session_limits WHERE session_id = ?", sessionId);
      const session = await tx.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId);
      if (!limits || limits.ended_reason || !session) return null;
      const at = this.now();
      const otherIds: string[] = [];
      await tx.run("UPDATE session_limits SET ended_reason = ?, ended_at = ? WHERE session_id = ?", reason, at, sessionId);
      if (session.archived_at === null) {
        await tx.run("UPDATE sessions SET archived_at = ? WHERE id = ?", at, sessionId);
        // The service event of this end is `session.ended`, not `session.deleted`.
        await this.settle(tx, sessionId, "archived", false);
        if (session.current_sandbox_id) {
          // As an archive of the owner (patchSession): the sandbox is archived, and its other sessions with it.
          await tx.run(
            "INSERT INTO archived_sandboxes (user_id, sandbox_id, at) VALUES (?, ?, ?) ON CONFLICT (user_id, sandbox_id) DO NOTHING",
            session.owner_user_id, session.current_sandbox_id, at,
          );
          const others = await tx.all<{ id: string }>(
            "SELECT id FROM sessions WHERE owner_user_id = ? AND current_sandbox_id = ? AND id <> ? AND archived_at IS NULL",
            session.owner_user_id, session.current_sandbox_id, sessionId,
          );
          for (const other of others) {
            await tx.run("UPDATE sessions SET archived_at = ? WHERE id = ?", at, other.id);
            await this.settle(tx, other.id, "archived");
            await this.appendIn(tx, other.id, [{ type: "session.updated", actor: "control", data: { archived: true, reason: "the sandbox was archived" } }]);
            otherIds.push(other.id);
          }
        }
      }
      const events: NewEvent[] = [{ type: "notice", actor: "control", data: { type: "notice", level: "error", message } }];
      const processing = await tx.get<{ id: string }>("SELECT id FROM prompts WHERE session_id = ? AND status = 'processing'", sessionId);
      if (processing) {
        events.push({
          type: "turn.canceled",
          actor: "control",
          promptId: processing.id,
          data: {
            type: "turn.canceled",
            turnId: `control_${processing.id}`,
            reason,
            ...(interruptHarnessProcess === undefined ? {} : { interruptHarnessProcess }),
          },
        });
      }
      const queued = await tx.all<{ id: string }>("SELECT id FROM prompts WHERE session_id = ? AND status = 'queued' ORDER BY created_at, rowid", sessionId);
      for (const prompt of queued) {
        await tx.run("UPDATE prompts SET status = 'canceled', error = ?, completed_at = ? WHERE id = ?", reason, at, prompt.id);
        events.push({ type: "prompt.canceled", actor: "control", promptId: prompt.id, data: { promptId: prompt.id, reason } });
      }
      const current: SessionLimits = {
        deadlineAt: limits.deadline_at,
        maxTurns: limits.max_turns === null ? null : num(limits.max_turns),
        turns: num(limits.turns),
      };
      events.push({ type: "session.ended", actor: "control", data: { reason, at, ...current } });
      const stored = await this.appendIn(tx, sessionId, events);
      await this.writeServiceEvent(tx, sessionId, "session.ended", at, { status: "archived", errorCode: reason });
      return { events: stored, promptId: processing?.id ?? null, ownerUserId: session.owner_user_id, via: session.via ?? null, limits: current, at, others: otherIds };
    });
  }

  // ------------------------------------------------------------------ search and import

  async search(userId: string, query: string, options: { limit?: number; projectId?: string; harness?: string } = {}): Promise<SearchHit[]> {
    const limit = Math.min(options.limit ?? 20, 100);
    const filters: string[] = [];
    const extra: unknown[] = [];
    if (options.projectId) (filters.push("s.project_id = ?"), extra.push(options.projectId));
    if (options.harness) (filters.push("s.harness = ?"), extra.push(options.harness));
    const and = filters.map((filter) => ` AND ${filter}`).join("");
    type HitRow = { session_id: string; title: string; item_id: string; kind: string; snippet: string; first_seq: number; updated_at: string };
    const match = ftsQuery(query);
    if (!match) return [];
    const rows = await this.db.all<HitRow>(
      `SELECT t.session_id, s.title, t.item_id, t.kind, snippet(item_text, 3, '[[', ']]', '…', 16) AS snippet, i.first_seq, s.updated_at
         FROM item_text t
         JOIN sessions s ON s.id = t.session_id
         JOIN session_participants p ON p.session_id = s.id AND p.principal = ? AND p.role <> 'actor'
         JOIN items i ON i.session_id = t.session_id AND i.item_id = t.item_id
       WHERE item_text MATCH ?${and}
       ORDER BY bm25(item_text) LIMIT ?`,
      userId, match, ...extra, limit,
    );
    return rows.map((row) => ({
      sessionId: row.session_id, sessionTitle: row.title, itemId: row.item_id, kind: row.kind,
      snippet: row.snippet, seq: num(row.first_seq), updatedAt: row.updated_at,
    }));
  }

  /**
   * Import one part of a session that ran with no bridge (`sand capture`). The key is the owner, the harness,
   * and the native session ID. A part with an offset that the store has already is not applied again.
   */
  async importPart(userId: string, tenantId: string, body: ImportBody): Promise<{ session: Session; applied: boolean; events: number }> {
    const nativeKey = `${body.harness}:${body.nativeSessionId}`;
    let found = await this.db.get<{ id: string }>("SELECT id FROM sessions WHERE owner_user_id = ? AND native_key = ?", userId, nativeKey);
    if (!found) {
      try {
        const made = await this.createSession({
          ownerUserId: userId, tenantId, title: body.title ?? `${body.harness} ${body.nativeSessionId.slice(0, 8)}`,
          harness: body.harness, backend: "local", mode: "chat", source: "capture", status: "paused", nativeKey,
          // A capture can send a remote URL: only the key (no credential) goes in.
          repos: cleanRepoKey(body.repo) ? [{ repo: cleanRepoKey(body.repo)! }] : [],
        });
        found = { id: made.id };
      } catch {
        // Two parts at the same time: the unique index refused the second session. Use the first.
        found = (await this.db.get<{ id: string }>("SELECT id FROM sessions WHERE owner_user_id = ? AND native_key = ?", userId, nativeKey))!;
      }
    }
    const id = found.id;
    const result = await this.db.tx(async (tx) => {
      const part = await tx.get("SELECT offset_start FROM import_parts WHERE session_id = ? AND offset_start = ?", id, body.offset);
      if (part) return { applied: false, events: 0 };
      await tx.run("INSERT INTO import_parts (session_id, offset_start, offset_end, created_at) VALUES (?, ?, ?, ?)", id, body.offset, body.end, this.now());
      const events = body.events.filter((event) => event.type !== "item.text.delta");
      if (events.length) await this.appendIn(tx, id, events.map((event) => ({ type: event.type, actor: `capture:${body.harness}`, data: event })));
      // A captured session does not run here. It stays paused after the import.
      await this.settle(tx, id, "paused");
      return { applied: true, events: events.length };
    });
    return { session: (await this.getSession(userId, id))!, ...result };
  }

  /** The model that the person selected, and the answer of the harness. Null: no selection (the harness default). */
  async modelChoice(sessionId: string): Promise<ModelChoice | null> {
    const row = await this.db.get<{ model: string; status: string; error: string | null; command_id: string | null }>(
      "SELECT model, status, error, command_id FROM session_model_choice WHERE session_id = ?", sessionId,
    );
    if (!row) return null;
    return { model: row.model, status: row.status as ModelChoice["status"], ...(row.error ? { error: row.error } : {}), ...(row.command_id ? { commandId: row.command_id } : {}) };
  }

  /** Write the model choice and append a `config.choice` event, thus the streams see the change. */
  async setModelChoice(sessionId: string, choice: ModelChoice): Promise<SessionEvent[]> {
    return this.db.tx(async (tx) => {
      const at = this.now();
      const exists = await tx.get("SELECT session_id FROM session_model_choice WHERE session_id = ?", sessionId);
      if (exists) {
        await tx.run("UPDATE session_model_choice SET model = ?, status = ?, error = ?, command_id = ?, updated_at = ? WHERE session_id = ?",
          choice.model, choice.status, choice.error ?? null, choice.commandId ?? null, at, sessionId);
      } else {
        await tx.run("INSERT INTO session_model_choice (session_id, model, status, error, command_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          sessionId, choice.model, choice.status, choice.error ?? null, choice.commandId ?? null, at);
      }
      const data = { desiredModel: choice.model, configStatus: choice.status, ...(choice.error ? { configError: choice.error } : {}) };
      return this.appendIn(tx, sessionId, [{ type: "config.choice", actor: "control", data }]);
    });
  }
  /** The session's tool approval mode. Old sessions without a row use auto. */
  async approvalModeChoice(sessionId: string): Promise<ApprovalModeChoice> {
    const row = await this.db.get<{ mode: string; status: string; error: string | null; command_id: string | null }>(
      "SELECT mode, status, error, command_id FROM session_approval_mode WHERE session_id = ?", sessionId,
    );
    return row
      ? { approvalMode: row.mode as ApprovalMode, status: row.status as ApprovalModeChoice["status"], ...(row.error ? { error: row.error } : {}), ...(row.command_id ? { commandId: row.command_id } : {}) }
      : { approvalMode: "auto", status: "applied" };
  }

  /** Persist an approval mode and append `config.choice` so live clients see pending/applied/rejected state. */
  async setApprovalModeChoice(sessionId: string, choice: ApprovalModeChoice): Promise<SessionEvent[]> {
    return this.db.tx(async (tx) => {
      const at = this.now();
      const exists = await tx.get("SELECT session_id FROM session_approval_mode WHERE session_id = ?", sessionId);
      if (exists) {
        await tx.run("UPDATE session_approval_mode SET mode = ?, status = ?, error = ?, command_id = ?, updated_at = ? WHERE session_id = ?",
          choice.approvalMode, choice.status, choice.error ?? null, choice.commandId ?? null, at, sessionId);
      } else {
        await tx.run("INSERT INTO session_approval_mode (session_id, mode, status, error, command_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          sessionId, choice.approvalMode, choice.status, choice.error ?? null, choice.commandId ?? null, at);
      }
      const data = { approvalMode: choice.approvalMode, approvalStatus: choice.status, ...(choice.error ? { approvalError: choice.error } : {}) };
      return this.appendIn(tx, sessionId, [{ type: "config.choice", actor: "control", data }]);
    });
  }

  /** The last prompt if it failed: the person can retry it. Null if a later prompt exists or the last one did not fail. */
  async lastFailure(sessionId: string): Promise<{ promptId: string; content: string; error: string; recovery: string; model?: string } | null> {
    const row = await this.db.get<PromptRow>("SELECT * FROM prompts WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", sessionId);
    if (!row || row.status !== "failed") return null;
    const error = redact(row.error ?? "") || "no reason";
    const model = await this.modelIn(this.db, sessionId);
    return { promptId: row.id, content: row.content, error, recovery: recoveryOf(error), ...(model ? { model } : {}) };
  }

  /** The configuration state that the adapter reported last. */
  async config(sessionId: string): Promise<SessionConfigState | null> {
    const row = await this.db.get<{ config: string | null }>("SELECT config FROM sessions WHERE id = ?", sessionId);
    return row?.config ? (JSON.parse(row.config) as SessionConfigState) : null;
  }
}
