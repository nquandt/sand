import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { parseGitRepositories, type GitRepositories } from "@sand/repo-key/pattern";
import { gitAccessCommand, parseGitAccess, type GitAccessClient } from "../src/cli/git-access.ts";
import type { GitAccessRequestView, GitFailureView, GitGrantView } from "../src/contract/repo-spec.ts";
import {
  DENY_SILENCE_MS,
  GitAccessStore,
  MAX_OPEN_REQUESTS,
  proxyDecision,
  READ_GRANT_MS,
  REQUEST_TTL_MS,
  WRITE_GRANT_MS,
} from "../src/control/git-access.ts";
import { openStores, sqliteSessionStore } from "../src/control/sessions/open.ts";

/** The approvals of the Git proxy, slice A2 of docs/repository-approvals.md. No network, an injected clock. */

const list = (value: object): GitRepositories => parseGitRepositories(value)!;
const ASK = list({ read: ["github.com/nquandt", "github.com/microsoft"], write: ["github.com/nquandt"], outside: "ask" });
const DENY = { ...ASK, outside: "deny" as const };
const A = "id-alice";
const B = "id-bob";

async function fixture() {
  const sessions = await sqliteSessionStore();
  let now = new Date("2026-12-08T10:00:00Z");
  const records: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const approvals = new GitAccessStore(sessions.db, () => now, async (actor, action, detail) => {
    records.push({ actor, action, detail });
  });
  return {
    sessions,
    approvals,
    records,
    actions: (action: string) => records.filter((record) => record.action === action),
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    now: () => now,
  };
}

describe("the decision of the proxy with the approvals", () => {
  // read/write × listed/unlisted/granted/expired/denied × ask/deny/unset.
  type State = "listed" | "unlisted" | "granted" | "expired" | "denied";
  const keys: Record<State, string> = {
    listed: "nquandt/sand", unlisted: "contoso/tool", granted: "contoso/granted", expired: "contoso/expired", denied: "contoso/denied",
  };
  const expected: Record<"ask" | "deny" | "unset", Record<"read" | "write", Record<State, string>>> = {
    unset: {
      read: { listed: "allow", unlisted: "allow", granted: "allow", expired: "allow", denied: "allow" },
      write: { listed: "allow", unlisted: "allow", granted: "allow", expired: "allow", denied: "allow" },
    },
    ask: {
      read: { listed: "allow", unlisted: "requested", granted: "allow+grant", expired: "requested", denied: "denied" },
      write: { listed: "allow", unlisted: "requested", granted: "allow+grant", expired: "requested", denied: "denied" },
    },
    // "deny": the list alone; no grant and no request (the operator's "never").
    deny: {
      read: { listed: "allow", unlisted: "deny", granted: "deny", expired: "deny", denied: "deny" },
      write: { listed: "allow", unlisted: "deny", granted: "deny", expired: "deny", denied: "deny" },
    },
  };
  for (const mode of ["unset", "ask", "deny"] as const) {
    for (const access of ["read", "write"] as const) {
      test(`${mode}, ${access}`, async () => {
        const f = await fixture();
        const setting = mode === "unset" ? null : mode === "ask" ? ASK : DENY;
        const sandbox = { userId: A, sandboxId: "sbx-1" };
        // The states: a live grant, a grant that expired, a recent deny of the same access.
        await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: keys.expired, access, via: "create", by: A, actor: `user:${A}` });
        f.advance((access === "write" ? WRITE_GRANT_MS : READ_GRANT_MS) + 1);
        await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: keys.granted, access, via: "create", by: A, actor: `user:${A}` });
        const asked = await f.approvals.ask(A, "sbx-1", keys.denied, access, "sandbox:sbx-1");
        if (asked.kind !== "requested") throw new Error("no request");
        await f.approvals.decide(A, asked.request.id, "deny", `user:${A}`);
        for (const state of Object.keys(keys) as State[]) {
          const outcome = await proxyDecision({ list: setting, key: keys[state], access, agentOwner: false, sandbox, approvals: mode === "ask" ? f.approvals : null, actor: "sandbox:sbx-1" });
          const got = outcome.allow ? (outcome.grant ? "allow+grant" : "allow") : outcome.reason;
          expect(`${state}: ${got}`).toBe(`${state}: ${expected[mode][access][state]}`);
        }
      });
    }
  }

  test("a write pattern gives read; a read pattern alone makes a write request; a write grant also gives read", async () => {
    const f = await fixture();
    const sandbox = { userId: A, sandboxId: "sbx-1" };
    const decide = (key: string, access: "read" | "write") =>
      proxyDecision({ list: ASK, key, access, agentOwner: false, sandbox, approvals: f.approvals, actor: "sandbox:sbx-1" });
    expect((await decide("microsoft/vscode", "write")).allow).toBe(false);
    expect(f.actions("git.access.requested").map((record) => record.detail.access)).toEqual(["write"]);
    await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "contoso/tool", access: "write", via: "create", by: A, actor: "x" });
    expect(await decide("contoso/tool", "read")).toMatchObject({ allow: true });
    expect(await decide("Contoso/Tool", "write")).toMatchObject({ allow: true });
    // Another sandbox of the same person has no grant.
    const other = await proxyDecision({ list: ASK, key: "contoso/tool", access: "read", agentOwner: false, sandbox: { userId: A, sandboxId: "sbx-2" }, approvals: f.approvals, actor: "x" });
    expect(other).toMatchObject({ allow: false, reason: "requested" });
  });

  test("an agent owner and a caller with no sandbox: refused, no request", async () => {
    const f = await fixture();
    const agent = await proxyDecision({ list: ASK, key: "contoso/tool", access: "read", agentOwner: true, sandbox: null, approvals: f.approvals, actor: "agent:x" });
    expect(agent).toMatchObject({ allow: false, reason: "agent_owner", code: "not_allowed", refusedRecord: true });
    const person = await proxyDecision({ list: ASK, key: "contoso/tool", access: "read", agentOwner: false, sandbox: null, approvals: f.approvals, actor: `user:${A}` });
    expect(person).toMatchObject({ allow: false, reason: "not_listed" });
    expect(f.records).toEqual([]);
  });

  test("S7: a key outside the run policy is refused after the list, for read and write, with no request (a person or an agent owner)", async () => {
    const f = await fixture();
    const repositories = ["nquandt/sand", "contoso/allowed"];
    const sandbox = { userId: A, sandboxId: "sbx-1" };
    const decide = (input: { key: string | null; access?: "read" | "write"; list?: GitRepositories | null; agentOwner?: boolean }) =>
      proxyDecision({
        list: input.list === undefined ? ASK : input.list, key: input.key, access: input.access ?? "read", agentOwner: input.agentOwner ?? false,
        sandbox: input.agentOwner ? null : sandbox, approvals: f.approvals, actor: "sandbox:sbx-1", repositories,
      });
    for (const access of ["read", "write"] as const) {
      // Not on the deployment list (outside "ask") and not in the policy: refused, no request.
      const unlisted = await decide({ key: "contoso/tool", access });
      expect(unlisted).toMatchObject({ allow: false, code: "not_allowed", reason: "not_in_run_policy", refusedRecord: true, request: null });
      if (unlisted.allow) throw new Error("allowed");
      expect(unlisted.lines).toEqual([
        "sand: The policy of this run does not include github.com/contoso/tool: this sandbox cannot use it.",
        "sand: Do not try another way to get this repository. Tell the user, and do other work.",
      ]);
      // On the deployment list but not in the policy: refused.
      expect(await decide({ key: "nquandt/other", access })).toMatchObject({ allow: false, reason: "not_in_run_policy" });
      // In the policy and on the list: allowed (case and the GitHub host do not matter).
      expect(await decide({ key: "NQuandt/Sand", access })).toMatchObject({ allow: true });
      // An agent owner: the same refusal, never a request.
      expect(await decide({ key: "nquandt/other", access, agentOwner: true })).toMatchObject({ allow: false, reason: "not_in_run_policy" });
      expect(await decide({ key: "contoso/tool", access, agentOwner: true })).toMatchObject({ allow: false, reason: "agent_owner" });
      // The deployment list comes first: its refusal stays.
      expect(await decide({ key: "contoso/tool", access, list: DENY })).toMatchObject({ allow: false, reason: "deny" });
      // No deployment list: the policy alone; a path with no key is refused.
      expect(await decide({ key: "contoso/tool", access, list: null })).toMatchObject({ allow: false, reason: "not_in_run_policy" });
      expect(await decide({ key: null, access, list: null })).toMatchObject({ allow: false, reason: "not_in_run_policy" });
      expect(await decide({ key: "nquandt/sand", access, list: null })).toMatchObject({ allow: true });
    }
    expect(f.records).toEqual([]);
    expect(await f.approvals.requests(A)).toEqual([]);
    // A key in the policy that the list does not have: refused too, no request (ADR 0015, decision 4: no person is
    // there to approve a run), for read and write.
    for (const access of ["read", "write"] as const) {
      const outside = await decide({ key: "contoso/allowed", access });
      expect(outside).toMatchObject({ allow: false, code: "not_allowed", reason: "not_in_deployment_list", refusedRecord: true, request: null });
      if (outside.allow) throw new Error("allowed");
      expect(outside.lines).toEqual([
        "sand: github.com/contoso/allowed is not on the repository list of this deployment, and this run has no person to approve it: this sandbox cannot use it.",
        "sand: Do not try another way to get this repository. Tell the user, and do other work.",
      ]);
    }
    expect(await f.approvals.requests(A)).toEqual([]);
    // The same sandbox with no run policy (a person's own session): the approval flow, as before.
    const own = await proxyDecision({ list: ASK, key: "contoso/allowed", access: "read", agentOwner: false, sandbox, approvals: f.approvals, actor: "sandbox:sbx-1" });
    expect(own).toMatchObject({ allow: false, code: "needs_approval", reason: "requested" });
  });

  test("the messages: requested, open, denied, too many", async () => {
    const f = await fixture();
    const decide = (key: string, access: "read" | "write" = "read") =>
      proxyDecision({ list: ASK, key, access, agentOwner: false, sandbox: { userId: A, sandboxId: "sbx-1" }, approvals: f.approvals, actor: "sandbox:sbx-1" });
    const first = await decide("contoso/tool");
    if (first.allow) throw new Error("allowed");
    expect(first.code).toBe("needs_approval");
    expect(first.refusedRecord).toBe(false);
    expect(first.lines).toEqual([
      "sand: github.com/contoso/tool is not on the repository list of this deployment.",
      `sand: Sand asked the owner of this sandbox to approve read access (request ${first.request}).`,
      "sand: Do not try another way to get this repository. Tell the user, and do other work.",
      "sand: When the owner approves it, run the same command again.",
    ]);
    const open = await decide("contoso/tool");
    expect(!open.allow && open.lines[1]).toBe(`sand: The request ${first.request} is open. Wait for the approval.`);
    expect(!open.allow && open.refusedRecord).toBe(false);
    await f.approvals.decide(A, first.request!, "deny", `user:${A}`);
    const denied = await decide("contoso/tool");
    expect(denied).toMatchObject({ allow: false, code: "not_allowed", reason: "denied", refusedRecord: true });
    expect(!denied.allow && denied.lines[1]).toBe("sand: The owner of this sandbox denied access. Do not try again.");
  });
});

describe("the requests and the grants", () => {
  test("at most 10 open requests for each sandbox, one for each key and access", async () => {
    const f = await fixture();
    const ids = new Set<string>();
    for (let i = 0; i < MAX_OPEN_REQUESTS; i++) {
      const outcome = await f.approvals.ask(A, "sbx-1", `contoso/r${i}`, "read", "sandbox:sbx-1");
      expect(outcome.kind).toBe("requested");
      if (outcome.kind === "requested") ids.add(outcome.request.id);
    }
    expect(ids.size).toBe(MAX_OPEN_REQUESTS);
    expect((await f.approvals.ask(A, "sbx-1", "contoso/r0", "read", "x")).kind).toBe("open");
    expect((await f.approvals.ask(A, "sbx-1", "contoso/R0", "read", "x")).kind).toBe("open");
    expect((await f.approvals.ask(A, "sbx-1", "contoso/r0", "write", "x")).kind).toBe("too_many");
    expect((await f.approvals.ask(A, "sbx-1", "contoso/other", "read", "x")).kind).toBe("too_many");
    expect((await f.approvals.ask(A, "sbx-2", "contoso/other", "read", "x")).kind).toBe("requested");
    expect(f.actions("git.access.requested").length).toBe(MAX_OPEN_REQUESTS + 1);
    // A decision frees a place.
    await f.approvals.decide(A, [...ids][0]!, "approve", `user:${A}`);
    expect((await f.approvals.ask(A, "sbx-1", "contoso/other", "read", "x")).kind).toBe("requested");
  });

  test("expiry with the clock: an open request after 24 h, a read grant after 30 days, a write grant after 7 days; each once", async () => {
    const f = await fixture();
    const asked = await f.approvals.ask(A, "sbx-1", "contoso/tool", "read", "sandbox:sbx-1");
    if (asked.kind !== "requested") throw new Error("no request");
    expect(asked.request.expiresAt).toBe(new Date(f.now().getTime() + REQUEST_TTL_MS).toISOString());
    f.advance(REQUEST_TTL_MS - 1);
    expect((await f.approvals.requests(A, "open")).length).toBe(1);
    f.advance(1);
    expect(await f.approvals.requests(A, "open")).toEqual([]);
    expect((await f.approvals.requests(A, "expired")).map((request) => request.id)).toEqual([asked.request.id]);
    await f.approvals.expire();
    expect(f.actions("git.access.expired").map((record) => record.detail.request)).toEqual([asked.request.id]);
    // An expired request cannot be approved; the next request is a new one.
    await expect(f.approvals.decide(A, asked.request.id, "approve", `user:${A}`)).rejects.toThrow("the request is expired");
    expect((await f.approvals.ask(A, "sbx-1", "contoso/tool", "read", "x")).kind).toBe("requested");

    const read = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "contoso/read", access: "read", via: "create", by: A, actor: "x" });
    const write = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "contoso/write", access: "write", via: "create", by: A, actor: "x" });
    f.advance(WRITE_GRANT_MS - 1);
    expect(await f.approvals.liveGrant(A, "sbx-1", "contoso/write", "write")).not.toBeNull();
    f.advance(1);
    expect(await f.approvals.liveGrant(A, "sbx-1", "contoso/write", "write")).toBeNull();
    expect(await f.approvals.liveGrant(A, "sbx-1", "contoso/read", "read")).not.toBeNull();
    f.advance(READ_GRANT_MS - WRITE_GRANT_MS);
    expect(await f.approvals.liveGrant(A, "sbx-1", "contoso/read", "read")).toBeNull();
    await f.approvals.expire();
    expect(f.actions("grant.end").map((record) => [record.detail.grant, record.detail.reason])).toEqual([[write!.id, "expired"], [read!.id, "expired"]]);
  });

  test("a deny silences the same key and access on the sandbox for 24 h", async () => {
    const f = await fixture();
    const asked = await f.approvals.ask(A, "sbx-1", "contoso/tool", "write", "x");
    if (asked.kind !== "requested") throw new Error("no request");
    await f.approvals.decide(A, asked.request.id, "deny", `user:${A}`);
    expect((await f.approvals.ask(A, "sbx-1", "contoso/tool", "write", "x")).kind).toBe("denied");
    expect((await f.approvals.ask(A, "sbx-1", "contoso/tool", "read", "x")).kind).toBe("requested");
    expect((await f.approvals.ask(A, "sbx-2", "contoso/tool", "write", "x")).kind).toBe("requested");
    f.advance(DENY_SILENCE_MS);
    expect((await f.approvals.ask(A, "sbx-1", "contoso/tool", "write", "x")).kind).toBe("requested");
  });

  test("only the owner of the sandbox decides and revokes; another person gets 404", async () => {
    const f = await fixture();
    const asked = await f.approvals.ask(A, "sbx-1", "contoso/tool", "read", "x");
    if (asked.kind !== "requested") throw new Error("no request");
    await expect(f.approvals.decide(B, asked.request.id, "approve", `user:${B}`)).rejects.toMatchObject({ status: 404 });
    expect(await f.approvals.requests(B)).toEqual([]);
    const { grant } = await f.approvals.decide(A, asked.request.id, "approve", `user:${A}`);
    expect(grant).toMatchObject({ userId: A, sandboxId: "sbx-1", repo: "github.com/contoso/tool", access: "read", via: "approval", grantedBy: A });
    await expect(f.approvals.revoke(B, grant!.id, `user:${B}`)).rejects.toMatchObject({ status: 404 });
    expect(await f.approvals.grants(B)).toEqual([]);
    await f.approvals.revoke(A, grant!.id, `user:${A}`);
    await expect(f.approvals.revoke(A, grant!.id, `user:${A}`)).rejects.toMatchObject({ status: 409 });
    expect(f.actions("git.access.approved")[0]!.detail).toMatchObject({ request: asked.request.id, grant: grant!.id, scope: "sandbox", by: A });
  });

  test("the removal of the sandbox ends its grants and its open requests", async () => {
    const f = await fixture();
    const grant = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "contoso/a", access: "read", via: "create", by: A, actor: "x" });
    const kept = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-2", key: "contoso/a", access: "read", via: "create", by: A, actor: "x" });
    const asked = await f.approvals.ask(A, "sbx-1", "contoso/b", "read", "x");
    await f.approvals.sandboxRemoved(A, "sbx-1", `user:${A}`);
    expect(await f.approvals.grants(A)).toEqual([expect.objectContaining({ id: kept!.id })]);
    expect(f.actions("grant.end").map((record) => [record.detail.grant, record.detail.reason])).toEqual([[grant!.id, "sandbox removed"]]);
    expect(f.actions("git.access.expired").map((record) => record.detail.request)).toEqual([asked.kind === "requested" ? asked.request.id : ""]);
  });

  test("a selection grant: one row for a key, a live grant with the same access stays", async () => {
    const f = await fixture();
    const one = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "Contoso/Tool", access: "read", via: "create", by: A, actor: "x" });
    const two = await f.approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: "contoso/tool", access: "read", via: "create", by: A, actor: "x" });
    expect(two!.id).toBe(one!.id);
    expect(one!.repo).toBe("github.com/contoso/tool");
    expect(f.actions("git.access.approved").map((record) => record.detail.via)).toEqual(["create"]);
  });
});

describe("the migration of the owned repositories", () => {
  test("an existing database: one read grant for each owned key outside the list, once", async () => {
    // A database of the version before: sandbox_repositories with rows, no table of the approvals. In memory: the
    // same connection is the "old" database and the store of the new version (no file, thus nothing to remove).
    const file = new Database(":memory:");
    file.exec("CREATE TABLE sandbox_repositories (user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, position INTEGER NOT NULL, repo TEXT NOT NULL, base_branch TEXT, PRIMARY KEY (user_id, sandbox_id, position))");
    const rows: [string, string, number, string][] = [
      [A, "sbx-1", 0, "nquandt/sand"], // listed: no grant
      [A, "sbx-1", 1, "contoso/tool"],
      [A, "sbx-1", 2, "dev.azure.com/contoso/Platform/api"],
      [A, "sbx-2", 0, "contoso/tool"],
      [A, "sbx-gone", 0, "contoso/tool"], // no record: no grant
      ["agent:planner", "sbx-3", 0, "contoso/tool"], // an agent owner: never
    ];
    for (const row of rows) file.run("INSERT INTO sandbox_repositories (user_id, sandbox_id, position, repo) VALUES (?, ?, ?, ?)", row);

    const { sessions } = await openStores({ read: () => file, write: async () => file });
    const records: { action: string; detail: Record<string, unknown> }[] = [];
    const approvals = new GitAccessStore(sessions.db, () => new Date("2026-12-08T10:00:00Z"), async (_actor, action, detail) => {
      records.push({ action, detail });
    });
    const exists = async (_user: string, sandbox: string) => sandbox !== "sbx-gone";
    expect(await approvals.migrateOwned(ASK, (repo) => repo, exists)).toBe(3);
    // One clock time: sorted here (the store orders by time, then by the random ID).
    expect((await approvals.grants(A)).map((grant) => [grant.sandboxId, grant.repo, grant.access, grant.via]).sort()).toEqual([
      ["sbx-1", "dev.azure.com/contoso/platform/api", "read", "migration"],
      ["sbx-1", "github.com/contoso/tool", "read", "migration"],
      ["sbx-2", "github.com/contoso/tool", "read", "migration"],
    ]);
    expect(await approvals.grants("agent:planner")).toEqual([]);
    expect(records.map((record) => record.action)).toEqual(["git.access.approved", "git.access.approved", "git.access.approved"]);
    // Once: a second start (or a second copy) makes nothing.
    expect(await approvals.migrateOwned(ASK, (repo) => repo, exists)).toBe(0);
    file.close();
  });
});

describe("the CLI", () => {
  const ID = `acc_${"a".repeat(24)}`;
  const GRANT = `grt_${"b".repeat(24)}`;

  test("the command lines", () => {
    expect(parseGitAccess("approvals", [])).toEqual({ action: "list", all: false });
    expect(parseGitAccess("approvals", [], { all: true })).toEqual({ action: "list", all: true });
    expect(parseGitAccess("approve", [ID])).toEqual({ action: "approve", id: ID });
    expect(parseGitAccess("deny", [ID])).toEqual({ action: "deny", id: ID });
    expect(parseGitAccess("grants", [])).toEqual({ action: "grants" });
    expect(parseGitAccess("grants", ["my-box"])).toEqual({ action: "grants", sandbox: "my-box" });
    expect(parseGitAccess("revoke", [GRANT])).toEqual({ action: "revoke", id: GRANT });
    expect(() => parseGitAccess("approvals", ["x"])).toThrow('use "sand approvals [--all]"');
    expect(() => parseGitAccess("approve", [])).toThrow("request ID");
    expect(() => parseGitAccess("approve", ["acc_1"])).toThrow("request ID");
    expect(() => parseGitAccess("approve", [ID, ID])).toThrow("request ID");
    expect(() => parseGitAccess("approve", ["--remember"])).toThrow("later version");
    expect(() => parseGitAccess("deny", [GRANT])).toThrow("request ID");
    expect(() => parseGitAccess("grants", ["a", "b"])).toThrow("sand grants");
    expect(() => parseGitAccess("revoke", [ID])).toThrow("grant ID");
  });

  test("the output", async () => {
    const request: GitAccessRequestView = {
      id: ID, sandboxId: "sbx-1", repo: "github.com/contoso/tool", access: "read", status: "open", createdAt: "2026-12-08T09:00:00.000Z",
      expiresAt: "2026-12-09T09:00:00.000Z", decidedAt: null, decidedBy: null, grantId: null,
    };
    const grant: GitGrantView = {
      id: GRANT, sandboxId: "sbx-1", repo: "github.com/contoso/tool", access: "read", via: "approval", grantedBy: A, requestId: ID,
      createdAt: "2026-12-08T10:00:00.000Z", expiresAt: "2027-01-07T10:00:00.000Z", revokedAt: null, endReason: null,
    };
    const failure: GitFailureView = {
      at: "2026-12-16T21:47:12.345Z", requestId: `git_${"a".repeat(32)}`, stage: "upstream", reason: "refused", status: 403, sandboxId: "sbx-1",
      repository: "contoso/p/_git/app", refresh: "not_due", upstream: { status: 403, code: "TF401027", ids: { activityid: "id-1" } },
    };
    const calls: string[] = [];
    const client: GitAccessClient = {
      async gitAccessRequests(status) {
        calls.push(`requests ${status}`);
        return [request];
      },
      async decideGitAccess(id, decision) {
        calls.push(`${decision} ${id}`);
        return decision === "approve" ? { request: { ...request, status: "approved" }, grant } : { request: { ...request, status: "denied" }, grant: null };
      },
      async gitGrants(sandbox) {
        calls.push(`grants ${sandbox ?? "-"}`);
        return [grant];
      },
      async revokeGitGrant(id) {
        calls.push(`revoke ${id}`);
        return { ...grant, revokedAt: "x", endReason: "revoked" };
      },
      async gitFailures(filter) {
        calls.push(`failures ${JSON.stringify(filter)}`);
        return [failure];
      },
    };
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    const now = Date.parse("2026-12-08T10:00:00Z");
    expect(await gitAccessCommand(client, "approvals", [], { now }, out)).toBe(0);
    expect(lines.pop()).toBe(
      "ID                            SANDBOX  REPOSITORY               ACCESS  STATUS  AGE\n" +
      `${ID}  sbx-1    github.com/contoso/tool  read    open    1h`,
    );
    await gitAccessCommand(client, "approve", [ID], { now }, out);
    expect(lines.pop()).toBe(`Approved read access to github.com/contoso/tool for the sandbox sbx-1 until 2027-01-07 (grant ${GRANT}). Tell the agent to run the Git command again.`);
    await gitAccessCommand(client, "deny", [ID], { now }, out);
    expect(lines.pop()).toBe("Denied read access to github.com/contoso/tool for the sandbox sbx-1.");
    await gitAccessCommand(client, "grants", ["sbx-1"], { json: true }, out);
    expect(JSON.parse(lines.pop()!)).toEqual({ grants: [grant] });
    await gitAccessCommand(client, "revoke", [GRANT], {}, out);
    expect(lines.pop()).toBe("Revoked read access to github.com/contoso/tool for the sandbox sbx-1. It applies at the next Git request.");
    await gitAccessCommand(client, "approvals", [], { all: true, json: true }, out);
    await gitAccessCommand(client, "git-failures", [failure.requestId], {}, out);
    expect(lines.pop()).toBe(
      "TIME (UTC)           REQUEST                               SANDBOX  REPOSITORY          STAGE     REASON   REFRESH  GIT HOST\n" +
      `2026-12-16 21:47:12  ${failure.requestId}  sbx-1    contoso/p/_git/app  upstream  refused  not_due  403 TF401027 activityid=id-1`,
    );
    await gitAccessCommand(client, "git-failures", ["sbx-1"], { all: true, json: true }, out);
    expect(JSON.parse(lines.pop()!)).toEqual({ failures: [failure] });
    expect(calls).toEqual([
      "requests open", `approve ${ID}`, `deny ${ID}`, "grants sbx-1", `revoke ${GRANT}`, "requests all",
      `failures {"request":"${failure.requestId}","all":false}`, 'failures {"sandbox":"sbx-1","all":true}',
    ]);
  });
});
