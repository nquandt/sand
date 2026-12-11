import { displayKey, listAccess, type GitRepositories } from "@sand/repo-key/pattern";

/**
 * The repository list of the deployment in the Git proxy (docs/repository-approvals.md, sections 3, 5 and 6.2). The
 * proxy asks `decideGitAccess` before it adds a credential. A refusal is a `403` with a `text/plain` body: Git shows
 * each line of it with the prefix `remote: ` (tested with a real `git` in test/git-list.test.ts).
 */

export type GitAccess = "read" | "write";

/** Why the proxy refused a request (the field `reason` of `git.refused`). */
export type RefusalReason =
  /** `outside: "deny"`. */
  | "deny"
  /** `outside: "ask"`: not on the list (the approvals of slice A2 then look for a grant or make a request). */
  | "not_listed"
  /** An agent owner: nobody can approve (D8). */
  | "agent_owner"
  /** No repository key for the path. */
  | "no_key"
  /** S7: the key is not in `policy.repositories` of the session of the sandbox (no approval request). */
  | "not_in_run_policy"
  /**
   * `outside: "ask"`, but the sandbox has a run policy (`policy.repositories`; always for a session that a service or an
   * agent host makes for a person): refused, no approval request, as no person is there to approve (ADR 0015, decision 4).
   */
  | "not_in_deployment_list";

export type GitDecision =
  | { allow: true }
  | { allow: false; code: "not_allowed"; reason: RefusalReason; lines: string[] };

/**
 * The decision of the list for one Git request. `access`: `write` for receive-pack (a push), else `read`. A `write`
 * pattern also permits a read. No list: all requests pass (as before the list, docs/repository-approvals.md, D11).
 */
export function decideGitAccess(input: { list: GitRepositories | null; key: string | null; access: GitAccess; agentOwner: boolean }): GitDecision {
  const { list, key, access } = input;
  if (!list) return { allow: true };
  if (!key) {
    return { allow: false, code: "not_allowed", reason: "no_key", lines: ["sand: this Git address is not a repository that the repository list of this deployment can permit.", NOT_POSSIBLE] };
  }
  const listed = listAccess(list, key);
  if (access === "read" ? listed.read : listed.write) return { allow: true };
  const shown = displayKey(key);
  const first = access === "write" && listed.read
    ? `sand: ${shown} is on the repository list of this deployment for read only: a push is not permitted.`
    : `sand: ${shown} is not on the repository list of this deployment.`;
  const reason: RefusalReason = input.agentOwner ? "agent_owner" : list.outside === "deny" ? "deny" : "not_listed";
  return { allow: false, code: "not_allowed", reason, lines: [first, NOT_POSSIBLE, DO_NOT_GO_AROUND] };
}

const NOT_POSSIBLE = "sand: Access is not possible from this sandbox. Tell the user.";
const DO_NOT_GO_AROUND = "sand: Do not try another way to get this repository. Do other work.";

/** The answer of the proxy to a refused request: Git prints each line as `remote: <line>`, then its own 403 line. */
export function refusalResponse(decision: Extract<GitDecision, { allow: false }>): Response {
  return new Response(`${decision.lines.join("\n")}\n`, {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-sand-code": decision.code },
  });
}

/** One `git.refused` record for each sandbox (or person), key and access in this time. */
export const REFUSAL_AUDIT_MS = 3_600_000;
const MAX_REFUSALS = 5000;

/**
 * The dedupe of `git.refused` (docs/repository-approvals.md, section 8): true when the refusal must get an audit
 * record. In memory of this copy of the control plane: after a restart, the first refusal of a key gets a record again.
 */
export class RefusalLog {
  private readonly last = new Map<string, number>();
  constructor(private readonly now: () => Date) {}

  shouldRecord(owner: string, key: string, access: GitAccess | string): boolean {
    const at = this.now().getTime();
    const id = `${owner}\u0000${key.toLowerCase()}\u0000${access}`;
    const before = this.last.get(id);
    if (before !== undefined && at - before < REFUSAL_AUDIT_MS) return false;
    this.last.delete(id);
    this.last.set(id, at);
    if (this.last.size > MAX_REFUSALS) {
      for (const [old, time] of this.last) {
        if (this.last.size <= MAX_REFUSALS / 2 && at - time < REFUSAL_AUDIT_MS) break;
        this.last.delete(old);
      }
    }
    return true;
  }
}

/**
 * The warnings at the start for the Git policies of the agent identities: each repository of a policy that the list
 * does not permit (with the access of the policy). The proxy refuses it: the list also applies to an identity, and an
 * identity gets no approval (docs/repository-approvals.md, section 3, rule 1).
 */
export function policyWarnings(
  list: GitRepositories | null,
  identities: { name: string; git?: Record<string, { repositories: string[]; access?: string }[]> }[],
  keyOf: (host: string, repository: string) => string | null,
): string[] {
  if (!list) return [];
  const out: string[] = [];
  for (const identity of identities) {
    for (const [host, policies] of Object.entries(identity.git ?? {})) {
      for (const policy of policies) {
        for (const repository of policy.repositories) {
          const key = keyOf(host, repository);
          const access = key ? listAccess(list, key) : { read: false, write: false };
          const write = policy.access === "write";
          if (access.read && (!write || access.write)) continue;
          out.push(
            `the identity "${identity.name}" has a Git policy for ${host}/${repository}${write ? " (write)" : ""}, but the repository list ` +
            `(SAND_GIT_REPOSITORIES) does not permit ${access.read ? "a push to it" : "it"}: the Git proxy refuses it`,
          );
        }
      }
    }
  }
  return out;
}
