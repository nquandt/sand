import { displayKey, hostedKey, listAccess, type GitRepositories } from "@sand/repo-key/pattern";
import { policyHasRepository } from "../contract/session.ts";
import { isAgentOwner } from "../contract/service.ts";
import { newGrantId } from "./docker-host.ts";
import { decideGitAccess, type GitAccess as Access, type GitDecision, type RefusalReason } from "./git-list.ts";
import { SessionApiError as HttpError } from "./sessions/api.ts";
import type { Db, Tx } from "./sessions/db.ts";

/**
 * The approvals of the Git proxy (slice A2 of docs/repository-approvals.md, sections 6 and 8). A repository outside
 * the repository list of the deployment, with `outside: "ask"`, makes a pending request of the sandbox; the owner of
 * the sandbox approves (a grant) or denies it. The proxy never waits for a decision: it refuses at once with a text
 * that Git shows as `remote:` lines.
 *
 * - A grant is a record of `sandbox_git_grants` (ADR 0012): a source (the sandbox), an audience (the repository
 *   key), an access, an expiry, a revocation, and an audit row at its create (`git.access.approved`) and at its end
 *   (`grant.end`). The reads of R13 (`sandbox_git_reads`) are never a grant.
 * - Only the person who owns the sandbox decides (Q6). An agent owner gets no request: nobody can approve (D8).
 * - The times: an open request 24 h, a read grant 30 days (or the removal of the sandbox), a write grant 7 days (Q3),
 *   a deny silences the same key and access on the sandbox for 24 h.
 * - At most 10 open requests for each sandbox, and one for each sandbox, key and access.
 * - The expiry is lazy: each call that reads the tables ends the requests and grants that are past their time first.
 */

export const REQUEST_TTL_MS = 24 * 3_600_000;
export const DENY_SILENCE_MS = 24 * 3_600_000;
export const READ_GRANT_MS = 30 * 24 * 3_600_000;
export const WRITE_GRANT_MS = 7 * 24 * 3_600_000;
export const MAX_OPEN_REQUESTS = 10;

export const REQUEST_ID = /^acc_[0-9a-f]{24}$/;
export const GIT_GRANT_ID = /^grt_[0-9a-f]{24}$/;

export type RequestStatus = "open" | "approved" | "denied" | "expired";
/** How a grant came: an approval of a request, a selection at creation (Q4), the migration of the owned keys. */
export type GrantVia = "approval" | "create" | "migration";

export interface GitAccessRequest {
  id: string;
  userId: string;
  sandboxId: string;
  /** The key with its host, in lower case (`github.com/owner/name`). */
  repo: string;
  access: Access;
  status: RequestStatus;
  createdAt: string;
  /** The end of an open request. */
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  grantId: string | null;
}

export interface GitGrant {
  id: string;
  userId: string;
  /** The sandbox. Null: each sandbox of the person ("Always approve for me", slice A6; none yet). */
  sandboxId: string | null;
  repo: string;
  access: Access;
  via: GrantVia;
  grantedBy: string;
  requestId: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  endReason: string | null;
}

/** One audit row: the actor and the action (src/control/store.ts, AuditEntry). */
export type AuditWriter = (actor: string, action: string, detail: Record<string, unknown>) => Promise<void>;

interface RequestRow {
  id: string; user_id: string; sandbox_id: string; repo: string; access: string; status: string; created_at: string;
  decided_at: string | null; decided_by: string | null; grant_id: string | null;
}

interface GrantRow {
  id: string; user_id: string; sandbox_id: string | null; repo: string; access: string; via: string; granted_by: string;
  request_id: string | null; created_at: string; expires_at: string; revoked_at: string | null; end_reason: string | null;
}

function newRequestId(): string {
  return `acc_${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex")}`;
}

const at = (time: number) => new Date(time).toISOString();

/** The outcome of `ask`: a new request, the open one, a recent deny, or too many open requests. */
export type AskOutcome =
  | { kind: "requested"; request: GitAccessRequest }
  | { kind: "open"; request: GitAccessRequest }
  | { kind: "denied"; request: GitAccessRequest }
  | { kind: "too_many" };

export class GitAccessStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly audit: AuditWriter,
  ) {}

  private time(): number {
    return this.now().getTime();
  }

  private request(row: RequestRow): GitAccessRequest {
    return {
      id: row.id, userId: row.user_id, sandboxId: row.sandbox_id, repo: row.repo, access: row.access as Access,
      status: row.status as RequestStatus, createdAt: row.created_at, expiresAt: at(Date.parse(row.created_at) + REQUEST_TTL_MS),
      decidedAt: row.decided_at, decidedBy: row.decided_by, grantId: row.grant_id,
    };
  }

  private grant(row: GrantRow): GitGrant {
    return {
      id: row.id, userId: row.user_id, sandboxId: row.sandbox_id, repo: row.repo, access: row.access as Access,
      via: row.via as GrantVia, grantedBy: row.granted_by, requestId: row.request_id, createdAt: row.created_at,
      expiresAt: row.expires_at, revokedAt: row.revoked_at, endReason: row.end_reason,
    };
  }

  /**
   * End the open requests older than 24 h (`git.access.expired`) and the grants past their expiry (`grant.end`,
   * reason "expired"). Each row ends once: the update is conditional, and only the rows that it changed get a record.
   */
  async expire(): Promise<void> {
    const now = this.time();
    const { requests, grants } = await this.db.tx(async (tx) => {
      const requests = await tx.all<RequestRow>(
        "SELECT * FROM git_access_requests WHERE status = 'open' AND created_at <= ?", at(now - REQUEST_TTL_MS),
      );
      for (const row of requests) {
        await tx.run("UPDATE git_access_requests SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'open'", at(now), row.id);
      }
      const grants = await tx.all<GrantRow>("SELECT * FROM sandbox_git_grants WHERE revoked_at IS NULL AND expires_at <= ?", at(now));
      for (const row of grants) {
        await tx.run("UPDATE sandbox_git_grants SET revoked_at = ?, end_reason = 'expired' WHERE id = ? AND revoked_at IS NULL", row.expires_at, row.id);
      }
      return { requests, grants };
    });
    for (const row of requests) {
      await this.audit("control", "git.access.expired", { request: row.id, sandboxId: row.sandbox_id, repository: row.repo, access: row.access, owner: row.user_id });
    }
    for (const row of grants) await this.auditEnd("control", this.grant(row), "expired");
  }

  private async auditEnd(actor: string, grant: GitGrant, reason: string): Promise<void> {
    await this.audit(actor, "grant.end", {
      grant: grant.id, kind: "git", source: grant.sandboxId, audience: grant.repo, access: grant.access, reason, owner: grant.userId,
    });
  }

  /** The live grant of the sandbox for the key that gives this access (a write grant also gives read), or null. */
  async liveGrant(userId: string, sandboxId: string, key: string, access: Access): Promise<GitGrant | null> {
    const repo = hostedKey(key);
    if (!repo) return null;
    await this.expire();
    const rows = await this.db.all<GrantRow>(
      "SELECT * FROM sandbox_git_grants WHERE user_id = ? AND (sandbox_id = ? OR sandbox_id IS NULL) AND repo = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at",
      userId, sandboxId, repo, at(this.time()),
    );
    const row = rows.find((item) => access === "read" || item.access === "write");
    return row ? this.grant(row) : null;
  }

  /**
   * A Git request of the sandbox outside the list and its grants (`outside: "ask"`): a recent deny of the same key
   * and access, the open request, too many open requests, or a new request (`git.access.requested`).
   */
  async ask(userId: string, sandboxId: string, key: string, access: Access, actor: string): Promise<AskOutcome> {
    const repo = hostedKey(key);
    if (!repo) return { kind: "too_many" };
    await this.expire();
    const now = this.time();
    const outcome = await this.db.tx(async (tx): Promise<AskOutcome> => {
      const denied = await tx.get<RequestRow>(
        "SELECT * FROM git_access_requests WHERE user_id = ? AND sandbox_id = ? AND repo = ? AND access = ? AND status = 'denied' AND decided_at > ? ORDER BY decided_at DESC",
        userId, sandboxId, repo, access, at(now - DENY_SILENCE_MS),
      );
      if (denied) return { kind: "denied", request: this.request(denied) };
      const open = await tx.all<RequestRow>("SELECT * FROM git_access_requests WHERE user_id = ? AND sandbox_id = ? AND status = 'open'", userId, sandboxId);
      const same = open.find((row) => row.repo === repo && row.access === access);
      if (same) return { kind: "open", request: this.request(same) };
      if (open.length >= MAX_OPEN_REQUESTS) return { kind: "too_many" };
      const row: RequestRow = {
        id: newRequestId(), user_id: userId, sandbox_id: sandboxId, repo, access, status: "open", created_at: at(now),
        decided_at: null, decided_by: null, grant_id: null,
      };
      await tx.run(
        "INSERT INTO git_access_requests (id, user_id, sandbox_id, repo, access, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
        row.id, userId, sandboxId, repo, access, row.created_at,
      );
      return { kind: "requested", request: this.request(row) };
    });
    if (outcome.kind === "requested") {
      await this.audit(actor, "git.access.requested", { request: outcome.request.id, sandboxId, repository: repo, access, owner: userId });
    }
    return outcome;
  }

  /** The requests of a person, the newest first. `status`: only these. */
  async requests(userId: string, status?: RequestStatus): Promise<GitAccessRequest[]> {
    await this.expire();
    const rows = status
      ? await this.db.all<RequestRow>("SELECT * FROM git_access_requests WHERE user_id = ? AND status = ? ORDER BY created_at DESC, id", userId, status)
      : await this.db.all<RequestRow>("SELECT * FROM git_access_requests WHERE user_id = ? ORDER BY created_at DESC, id LIMIT 200", userId);
    return rows.map((row) => this.request(row));
  }

  /**
   * The decision of the owner on an open request. Only the person who owns the sandbox (the `userId` of the request):
   * another person gets 404, as for a request that does not exist. Approve: a sandbox grant of the access of the
   * request (read 30 days, write 7 days), `git.access.approved`. Deny: `git.access.denied`.
   */
  async decide(userId: string, id: string, decision: "approve" | "deny", actor: string): Promise<{ request: GitAccessRequest; grant: GitGrant | null }> {
    if (!REQUEST_ID.test(id)) throw new HttpError(404, "not_found", "no such request");
    await this.expire();
    const now = this.time();
    const result = await this.db.tx(async (tx) => {
      const row = await tx.get<RequestRow>("SELECT * FROM git_access_requests WHERE id = ? AND user_id = ?", id, userId);
      if (!row) throw new HttpError(404, "not_found", "no such request");
      if (row.status !== "open") throw new HttpError(409, "conflict", `the request is ${row.status}`);
      let grant: GitGrant | null = null;
      if (decision === "approve") {
        grant = await this.insertGrant(tx, {
          userId, sandboxId: row.sandbox_id, repo: row.repo, access: row.access as Access, via: "approval", grantedBy: userId, requestId: row.id, now,
        });
      }
      const status = decision === "approve" ? "approved" : "denied";
      await tx.run(
        "UPDATE git_access_requests SET status = ?, decided_at = ?, decided_by = ?, grant_id = ? WHERE id = ?",
        status, at(now), userId, grant?.id ?? null, row.id,
      );
      return { request: this.request({ ...row, status, decided_at: at(now), decided_by: userId, grant_id: grant?.id ?? null }), grant };
    });
    const { request, grant } = result;
    if (grant) {
      await this.audit(actor, "git.access.approved", {
        request: request.id, grant: grant.id, scope: "sandbox", sandboxId: request.sandboxId, repository: request.repo,
        access: grant.access, expiresAt: grant.expiresAt, by: userId, via: "approval",
      });
    } else {
      await this.audit(actor, "git.access.denied", { request: request.id, sandboxId: request.sandboxId, repository: request.repo, access: request.access, by: userId });
    }
    return result;
  }

  private async insertGrant(
    tx: Tx,
    input: { userId: string; sandboxId: string; repo: string; access: Access; via: GrantVia; grantedBy: string; requestId: string | null; now: number },
  ): Promise<GitGrant> {
    const row: GrantRow = {
      id: newGrantId(), user_id: input.userId, sandbox_id: input.sandboxId, repo: input.repo, access: input.access, via: input.via,
      granted_by: input.grantedBy, request_id: input.requestId, created_at: at(input.now),
      expires_at: at(input.now + (input.access === "write" ? WRITE_GRANT_MS : READ_GRANT_MS)), revoked_at: null, end_reason: null,
    };
    await tx.run(
      "INSERT INTO sandbox_git_grants (id, user_id, sandbox_id, repo, access, via, granted_by, request_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      row.id, row.user_id, row.sandbox_id, row.repo, row.access, row.via, row.granted_by, row.request_id, row.created_at, row.expires_at,
    );
    return this.grant(row);
  }

  /**
   * A grant that the person gave by a selection (Q4: a repository that the person selects at creation, or the
   * remote of a `--from` checkout), or the migration. A live grant with the same or more access stays, with no new
   * row. `git.access.approved` with the `via`.
   */
  async grantFor(
    input: { userId: string; sandboxId: string; key: string; access: Access; via: Exclude<GrantVia, "approval">; by: string; actor: string },
  ): Promise<GitGrant | null> {
    const repo = hostedKey(input.key);
    if (!repo) return null;
    const have = await this.liveGrant(input.userId, input.sandboxId, input.key, input.access);
    if (have) return have;
    const grant = await this.db.tx((tx) => this.insertGrant(tx, {
      userId: input.userId, sandboxId: input.sandboxId, repo, access: input.access, via: input.via, grantedBy: input.by, requestId: null, now: this.time(),
    }));
    await this.audit(input.actor, "git.access.approved", {
      grant: grant.id, scope: "sandbox", sandboxId: input.sandboxId, repository: repo, access: grant.access, expiresAt: grant.expiresAt,
      by: input.by, via: input.via,
    });
    return grant;
  }

  /** The live grants of a person, oldest first (a tie of `created_at` goes to the insert order); `sandboxId`: of that sandbox only. */
  async grants(userId: string, sandboxId?: string): Promise<GitGrant[]> {
    await this.expire();
    const rows = sandboxId
      ? await this.db.all<GrantRow>("SELECT * FROM sandbox_git_grants WHERE user_id = ? AND sandbox_id = ? AND revoked_at IS NULL ORDER BY created_at, rowid", userId, sandboxId)
      : await this.db.all<GrantRow>("SELECT * FROM sandbox_git_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at, rowid", userId);
    return rows.map((row) => this.grant(row));
  }

  /** The person ends a grant of theirs. It takes effect at the next Git request. */
  async revoke(userId: string, id: string, actor: string): Promise<GitGrant> {
    if (!GIT_GRANT_ID.test(id)) throw new HttpError(404, "not_found", "no such grant");
    await this.expire();
    const now = at(this.time());
    const row = await this.db.tx(async (tx) => {
      const row = await tx.get<GrantRow>("SELECT * FROM sandbox_git_grants WHERE id = ? AND user_id = ?", id, userId);
      if (!row) throw new HttpError(404, "not_found", "no such grant");
      if (row.revoked_at) throw new HttpError(409, "conflict", `the grant ended (${row.end_reason ?? "revoked"})`);
      await tx.run("UPDATE sandbox_git_grants SET revoked_at = ?, end_reason = 'revoked' WHERE id = ?", now, id);
      return { ...row, revoked_at: now, end_reason: "revoked" };
    });
    const grant = this.grant(row);
    await this.audit(actor, "grant.end", { grant: grant.id, kind: "git", source: grant.sandboxId, audience: grant.repo, access: grant.access, reason: "revoked", by: userId, owner: userId });
    return grant;
  }

  /** The sandbox is removed: its grants end ("sandbox removed") and its open requests expire. */
  async sandboxRemoved(userId: string, sandboxId: string, actor: string): Promise<void> {
    const now = at(this.time());
    const { grants, requests } = await this.db.tx(async (tx) => {
      const grants = await tx.all<GrantRow>("SELECT * FROM sandbox_git_grants WHERE user_id = ? AND sandbox_id = ? AND revoked_at IS NULL", userId, sandboxId);
      await tx.run("UPDATE sandbox_git_grants SET revoked_at = ?, end_reason = 'sandbox removed' WHERE user_id = ? AND sandbox_id = ? AND revoked_at IS NULL", now, userId, sandboxId);
      const requests = await tx.all<RequestRow>("SELECT * FROM git_access_requests WHERE user_id = ? AND sandbox_id = ? AND status = 'open'", userId, sandboxId);
      await tx.run("UPDATE git_access_requests SET status = 'expired', decided_at = ? WHERE user_id = ? AND sandbox_id = ? AND status = 'open'", now, userId, sandboxId);
      return { grants, requests };
    });
    for (const row of requests) {
      await this.audit(actor, "git.access.expired", { request: row.id, sandboxId, repository: row.repo, access: row.access, owner: userId, reason: "sandbox removed" });
    }
    for (const row of grants) await this.auditEnd(actor, this.grant(row), "sandbox removed");
  }

  /**
   * The one-time migration (docs/repository-approvals.md, section 9): a read grant `via: "migration"` for each
   * repository that a sandbox owns (`sandbox_repositories`, the owner's declarations) and that the list does not
   * permit, thus a fetch in an existing sandbox works after the list is set. Runs once for a database (the mark
   * `store_migrations`), at the first start with a list. `keyOf`: the key as the proxy sees it (a GitHub Enterprise
   * host). `exists`: the sandbox still has a record. Returns the count of new grants.
   */
  async migrateOwned(
    list: GitRepositories,
    keyOf: (repo: string) => string,
    exists: (userId: string, sandboxId: string) => Promise<boolean>,
  ): Promise<number> {
    const name = "git-grants-from-sandbox-repositories";
    const now = this.time();
    const claimed = await this.db.tx(async (tx) => {
      if (await tx.get("SELECT name FROM store_migrations WHERE name = ?", name)) return false;
      await tx.run("INSERT INTO store_migrations (name, at) VALUES (?, ?)", name, at(now));
      return true;
    });
    if (!claimed) return 0;
    const rows = await this.db.all<{ user_id: string; sandbox_id: string; repo: string }>(
      "SELECT DISTINCT user_id, sandbox_id, repo FROM sandbox_repositories ORDER BY user_id, sandbox_id, repo",
    );
    let count = 0;
    for (const row of rows) {
      const key = keyOf(row.repo);
      if (!hostedKey(key) || listAccess(list, key).read) continue;
      if (isAgentOwner(row.user_id) || !(await exists(row.user_id, row.sandbox_id))) continue;
      const have = await this.liveGrant(row.user_id, row.sandbox_id, key, "read");
      if (have) continue;
      await this.grantFor({ userId: row.user_id, sandboxId: row.sandbox_id, key, access: "read", via: "migration", by: row.user_id, actor: "control" });
      count += 1;
    }
    return count;
  }
}

/** The outcome of the proxy for one Git request (the list, then the grants, then a request). */
export type ProxyOutcome =
  | { allow: true; grant: string | null }
  | {
      allow: false;
      code: "not_allowed" | "needs_approval";
      reason: RefusalReason | "denied" | "too_many" | "requested" | "open";
      lines: string[];
      /** `git.refused` (with the dedupe), or nothing: a new request has its own record, an open one had it. */
      refusedRecord: boolean;
      request: string | null;
    };

const GO_AROUND = "sand: Do not try another way to get this repository. Tell the user, and do other work.";

/**
 * The decision of the proxy (docs/repository-approvals.md, sections 5 and 6): no list or a listed key passes; with
 * `outside: "ask"`, a live grant of the sandbox passes, else the sandbox gets a pending request (or the open one, a
 * recent deny, too many). `outside: "deny"`, an agent owner, a caller that is not a sandbox: refused as in slice A1.
 * S7: after the list and before the grants and requests, a key outside `repositories` (the policy of the session of
 * the sandbox) is refused, for read and write, with no request: no person is there to approve it. For the same reason
 * a sandbox with `repositories` gets no request for a key outside the list of the deployment: refused
 * (`not_in_deployment_list`, platform ADR 0015 decision 4).
 */
export async function proxyDecision(input: {
  list: GitRepositories | null;
  key: string | null;
  access: Access;
  agentOwner: boolean;
  /** The sandbox of the caller. Null: a person or a service, not a sandbox. */
  sandbox: { userId: string; sandboxId: string } | null;
  approvals: GitAccessStore | null;
  actor: string;
  /** S7: `policy.repositories` of the sandbox. Null or not there: no limit of the session. */
  repositories?: string[] | null;
}): Promise<ProxyOutcome> {
  const listed: GitDecision = decideGitAccess(input);
  const { key, sandbox, approvals, access, repositories } = input;
  if ((listed.allow || listed.reason === "not_listed") && repositories && !(key && policyHasRepository(repositories, key))) {
    return {
      allow: false, code: "not_allowed", reason: "not_in_run_policy", refusedRecord: true, request: null,
      lines: [`sand: The policy of this run does not include ${key ? displayKey(key) : "this Git address"}: this sandbox cannot use it.`, GO_AROUND],
    };
  }
  if (listed.allow) return { allow: true, grant: null };
  if (listed.reason === "not_listed" && repositories && key) {
    return {
      allow: false, code: "not_allowed", reason: "not_in_deployment_list", refusedRecord: true, request: null,
      lines: [
        `sand: ${displayKey(key)} is not on the repository list of this deployment, and this run has no person to approve it: this sandbox cannot use it.`,
        GO_AROUND,
      ],
    };
  }
  const refused = (decision: Extract<GitDecision, { allow: false }>): ProxyOutcome => ({
    allow: false, code: "not_allowed", reason: decision.reason, lines: decision.lines, refusedRecord: true, request: null,
  });
  if (listed.reason !== "not_listed" || !key || !sandbox || !approvals) return refused(listed);
  const grant = await approvals.liveGrant(sandbox.userId, sandbox.sandboxId, key, access);
  if (grant) return { allow: true, grant: grant.id };
  const shown = displayKey(key);
  const readGrant = access === "write" ? await approvals.liveGrant(sandbox.userId, sandbox.sandboxId, key, "read") : null;
  const first = readGrant
    ? `sand: This sandbox has read access only to ${shown}.`
    : listed.lines[0]!;
  const outcome = await approvals.ask(sandbox.userId, sandbox.sandboxId, key, access, input.actor);
  switch (outcome.kind) {
    case "requested":
      return {
        allow: false, code: "needs_approval", reason: "requested", refusedRecord: false, request: outcome.request.id,
        lines: [
          first,
          `sand: Sand asked the owner of this sandbox to approve ${access} access (request ${outcome.request.id}).`,
          GO_AROUND,
          "sand: When the owner approves it, run the same command again.",
        ],
      };
    case "open":
      return {
        allow: false, code: "needs_approval", reason: "open", refusedRecord: false, request: outcome.request.id,
        lines: [first, `sand: The request ${outcome.request.id} is open. Wait for the approval.`, GO_AROUND],
      };
    case "denied":
      return {
        allow: false, code: "not_allowed", reason: "denied", refusedRecord: true, request: outcome.request.id,
        lines: [first, "sand: The owner of this sandbox denied access. Do not try again.", GO_AROUND],
      };
    case "too_many":
      return {
        allow: false, code: "not_allowed", reason: "too_many", refusedRecord: true, request: null,
        lines: [first, `sand: This sandbox has too many open requests (${MAX_OPEN_REQUESTS}). Tell the user.`, GO_AROUND],
      };
  }
}

/** The answer of the proxy to a refused request: Git prints each line as `remote: <line>`, then its own 403 line. */
export function outcomeResponse(outcome: Extract<ProxyOutcome, { allow: false }>): Response {
  return new Response(`${outcome.lines.join("\n")}\n`, {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-sand-code": outcome.code },
  });
}
