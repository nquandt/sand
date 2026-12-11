import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGitRepositories } from "@sand/repo-key/pattern";
import { MAX_POLICY_REPOSITORIES, policyWidening, SessionPolicy, sessionPolicyProblem } from "../src/contract/session.ts";
import { GitHubHost } from "../src/control/git.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { bareToolName, gitRefusal, mcpRefusal, outsidePrefix, toolRefusal } from "../src/control/session-policy.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

/** R-15: the Git and pull-request policy of a session (docs/git.md, "The policy of a session"). */

// Real `git` processes: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const A = "id-alice";
const PREFIX = "agent/footing/";
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const call = (name: string, args: Record<string, unknown> = {}, id: unknown = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("the policy: the contract", () => {
  test("a valid policy: git or pullRequest; push-branch needs a prefix that ends with /; a prefix only with push-branch", () => {
    for (const good of [{ git: "read" }, { pullRequest: "none" }, { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" }, { git: "none" }]) {
      expect(sessionPolicyProblem(SessionPolicy.parse(good))).toBeNull();
    }
    for (const bad of [
      {},
      { git: "push-branch" },
      { git: "push-branch", branchPrefix: "agent" },
      { git: "push-branch", branchPrefix: "agent/x.lock/" },
      { git: "push-branch", branchPrefix: "agent/../" },
      { git: "push-branch", branchPrefix: "/agent/" },
      { git: "read", branchPrefix: PREFIX },
    ]) {
      expect([JSON.stringify(bad), sessionPolicyProblem(SessionPolicy.parse(bad))]).not.toEqual([JSON.stringify(bad), null]);
    }
    expect(SessionPolicy.safeParse({ git: "write" }).success).toBe(false);
    expect(SessionPolicy.safeParse({ git: "read", other: 1 }).success).toBe(false);
  });

  test("S7 repositories: one repository key each; no empty entry, wildcard, prefix, URL or repeat; at most the limit", () => {
    const problem = (repositories: string[]) => sessionPolicyProblem(SessionPolicy.parse({ git: "read", repositories }));
    expect(problem(["nquandt/sand", "github.com/NQuandt/Other", "dev.azure.com/fabrikam/p/r", "gitlab.example.com/group/name"])).toBeNull();
    expect(problem([])).toBeNull();
    expect(sessionPolicyProblem(SessionPolicy.parse({ repositories: ["nquandt/sand"] }))).toBeNull();
    expect(problem([""])).toContain("empty entry");
    expect(problem([" "])).toContain("empty entry");
    for (const bad of ["*", "nquandt/*", "github.com/nquandt", "nquandt", "dev.azure.com/fabrikam/p", "https://github.com/nquandt/sand", "x:y@github.com/a/b", " nquandt/sand"]) {
      expect([bad, problem([bad])]).toEqual([bad, expect.stringContaining("is not a repository key")]);
    }
    expect(problem(["nquandt/sand", "github.com/NQuandt/Sand"])).toContain("two times");
    const many = Array.from({ length: MAX_POLICY_REPOSITORIES + 1 }, (_, index) => `o/r${index}`);
    expect(SessionPolicy.safeParse({ git: "read", repositories: many }).success).toBe(false);
    expect(SessionPolicy.safeParse({ git: "read", repositories: many.slice(1) }).success).toBe(true);
  });

  test("S7 the narrowing rule: an update can drop, never add; git and pullRequest only go down; the prefix only gets longer", () => {
    const current: SessionPolicy = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft", repositories: ["nquandt/sand", "nquandt/other"] };
    const same: SessionPolicy = { ...current };
    expect(policyWidening(current, same)).toBeNull();
    expect(policyWidening(current, { git: "read", pullRequest: "none", repositories: ["github.com/NQuandt/Sand"] })).toBeNull();
    expect(policyWidening(current, { ...same, branchPrefix: `${PREFIX}one/` })).toBeNull();
    expect(policyWidening(current, { ...same, repositories: [] })).toBeNull();
    expect(policyWidening(current, { ...same, repositories: ["nquandt/sand", "contoso/tool"] })).toContain("cannot add contoso/tool");
    expect(policyWidening(current, { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" })).toContain("every repository");
    expect(policyWidening(current, { ...same, branchPrefix: "agent/" })).toContain("must stay under");
    expect(policyWidening(current, { ...same, pullRequest: "open" })).toContain('"policy.pullRequest" cannot go');
    const read: SessionPolicy = { git: "read", repositories: ["nquandt/sand"] };
    expect(policyWidening(read, { git: "push-branch", branchPrefix: PREFIX, repositories: ["nquandt/sand"] })).toContain('from "read" to "push-branch"');
    expect(policyWidening(read, { repositories: ["nquandt/sand"] })).toContain("no limit");
    expect(policyWidening(read, { git: "none", repositories: ["nquandt/sand"] })).toBeNull();
    // A sandbox with no policy: each policy narrows it.
    expect(policyWidening(null, { git: "push-branch", branchPrefix: PREFIX })).toBeNull();
  });

  test("the Git proxy: none refuses every request, read refuses a push, push-branch refuses refs outside the prefix", () => {
    expect(gitRefusal({ git: "none" }, false)!.lines[0]).toContain('git "none"');
    expect(gitRefusal({ git: "read" }, false)).toBeNull();
    expect(gitRefusal({ git: "read" }, true)!.lines[0]).toContain('git "read"');
    expect(gitRefusal({ git: "push-branch", branchPrefix: PREFIX }, true)).toBeNull();
    expect(gitRefusal({ pullRequest: "draft" }, true)).toBeNull();
    const update = (ref: string) => ({ old: "0".repeat(40), new: "1".repeat(40), ref });
    const refused = outsidePrefix(
      [update(`refs/heads/${PREFIX}fix`), update("refs/heads/main"), update(`refs/tags/${PREFIX}v1`), update(`refs/heads/${PREFIX}`), update("refs/heads/agent/footing-x/a")],
      PREFIX,
    );
    expect(refused.map((item) => item.ref)).toEqual(["refs/heads/main", `refs/tags/${PREFIX}v1`, `refs/heads/${PREFIX}`, "refs/heads/agent/footing-x/a"]);
  });

  test("the MCP tools: pull requests by the policy, merges never, content writes by git", () => {
    expect(bareToolName("github__create_pull_request")).toBe("create_pull_request");
    const none = { git: "read", pullRequest: "none" } as const;
    const draft = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" } as const;
    const open = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "open" } as const;
    expect(toolRefusal(none, "github__create_pull_request", { draft: true })).toContain('pullRequest "none"');
    expect(toolRefusal(none, "ado__repo_create_pull_request", { isDraft: true })).toContain('pullRequest "none"');
    expect(toolRefusal(none, "github__get_pull_request", {})).toBeNull();
    expect(toolRefusal(none, "github__list_pull_requests", {})).toBeNull();
    expect(toolRefusal(draft, "github__create_pull_request", {})).toContain('"draft": true');
    expect(toolRefusal(draft, "github__create_pull_request", { draft: true })).toBeNull();
    expect(toolRefusal(draft, "ado__repo_create_pull_request", { isDraft: true })).toBeNull();
    expect(toolRefusal(draft, "github__update_pull_request", { title: "x" })).toBeNull();
    expect(toolRefusal(draft, "github__update_pull_request", { draft: false })).toContain("stays a draft");
    expect(toolRefusal(draft, "ado__repo_update_pull_request", { isDraft: false })).toContain("stays a draft");
    expect(toolRefusal(open, "github__create_pull_request", {})).toBeNull();
    for (const policy of [none, draft, open]) expect(toolRefusal(policy, "github__merge_pull_request", {})).toContain("cannot merge");
    expect(toolRefusal({ git: "read" }, "github__merge_pull_request", {})).toBeNull();
    // Content writes through an API go around the Git proxy: the git level applies to them.
    expect(toolRefusal(none, "github__push_files", { branch: `${PREFIX}x` })).toContain('git "read"');
    expect(toolRefusal(draft, "github__push_files", { branch: `${PREFIX}x` })).toBeNull();
    expect(toolRefusal(draft, "github__create_or_update_file", { branch: "main" })).toContain(PREFIX);
    expect(toolRefusal(draft, "github__create_branch", { branch: `${PREFIX}y` })).toBeNull();
    expect(toolRefusal(draft, "github__delete_file", {})).toContain(PREFIX);
    expect(toolRefusal({ pullRequest: "open" }, "github__push_files", { branch: "main" })).toBeNull();
  });

  test("an MCP body: a refused call gets a tool error with sand: lines; a batch answers each call; other bodies pass", () => {
    const policy = { git: "read", pullRequest: "none" } as const;
    const one = mcpRefusal(policy, encode(call("github__create_pull_request", {}, 7)))!;
    expect(one.refused.map((item) => item.tool)).toEqual(["github__create_pull_request"]);
    expect(one.answer).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true } });
    expect((one.answer as any).result.content[0].text).toStartWith("sand: github__create_pull_request is refused");
    const batch = mcpRefusal(policy, encode([call("github__get_me", {}, 1), call("github__merge_pull_request", {}, 2)]))!;
    expect((batch.answer as any[]).map((item) => item.id)).toEqual([1, 2]);
    expect((batch.answer as any[])[0].result.content[0].text).toContain("another call of this batch");
    expect(mcpRefusal(policy, encode(call("github__get_me")))).toBeNull();
    expect(mcpRefusal(policy, encode({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).toBeNull();
    expect(mcpRefusal(policy, new TextEncoder().encode("not json"))).toBeNull();
  });
});

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: A, tenant: "t", login: "alice@example.test" };
  },
};

describe("the policy in the Git proxy: a real git", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-git-policy-"));
  let upstream: ReturnType<typeof Bun.serve>;
  let control: ReturnType<typeof Bun.serve> | undefined;
  const seen: string[] = [];
  let store: SqliteStore;
  let sessions: SessionStore;
  let token = "";
  const clock = new Date("2026-12-09T10:00:00Z");

  async function git(args: string[], cwd = dir): Promise<{ code: number; err: string }> {
    const child = Bun.spawn(["git", "-c", "credential.helper=", "-c", "core.askPass=", ...args], {
      cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: {
        ...process.env, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
        GCM_INTERACTIVE: "never", GIT_AUTHOR_NAME: "E", GIT_AUTHOR_EMAIL: "e@example.test", GIT_COMMITTER_NAME: "E", GIT_COMMITTER_EMAIL: "e@example.test",
      },
    });
    const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, err };
  }

  beforeAll(async () => {
    writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n");
    for (const name of ["sand", "other"]) expect((await git(["init", "--bare", join(dir, "upstream", `nquandt/${name}.git`)])).code).toBe(0);
    const seed = join(dir, "seed");
    expect((await git(["init", seed])).code).toBe(0);
    writeFileSync(join(seed, "a.txt"), "a\n");
    expect((await git(["-C", seed, "add", "."])).code).toBe(0);
    expect((await git(["-C", seed, "commit", "-m", "one"])).code).toBe(0);
    for (const name of ["sand", "other"]) expect((await git(["-C", seed, "push", join(dir, "upstream", `nquandt/${name}.git`), "HEAD:refs/heads/main"])).code).toBe(0);
    // A copy of GitHub: the smart HTTP protocol with the `git` program.
    upstream = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}`);
        const path = url.pathname.slice(1);
        const service = path.endsWith("/info/refs") ? url.searchParams.get("service")! : path.split("/").pop()!;
        const repository = join(dir, "upstream", path.replace(/\/(info\/refs|git-[a-z-]+)$/, "").replace(/(\.git)?$/, ".git"));
        const advertise = path.endsWith("/info/refs");
        let body = advertise ? undefined : new Uint8Array(await request.arrayBuffer());
        if (body && request.headers.get("content-encoding") === "gzip") body = Bun.gunzipSync(body);
        const child = Bun.spawn(["git", service.slice(4), "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repository], {
          stdin: body ? new Blob([body]) : "ignore", stdout: "pipe", stderr: "ignore",
        });
        const output = new Uint8Array(await new Response(child.stdout).arrayBuffer());
        const line = `# service=${service}\n`;
        const head = advertise ? new TextEncoder().encode(`${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`) : new Uint8Array();
        return new Response(Buffer.concat([head, output]), { headers: { "content-type": `application/x-${service}-${advertise ? "advertisement" : "result"}` } });
      },
    });
  });
  afterAll(() => {
    upstream.stop(true);
    control?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A control plane, a GitHub login, and the sandbox sbx-a with a session that has the policy (or none). Gives the
   * session ID. `outside`: the deployment list permits only nquandt/sand, and asks the owner for others.
   */
  async function setup(policy: SessionPolicy | null, list: "nquandt" | "ask" = "nquandt"): Promise<string> {
    seen.length = 0;
    control?.stop(true);
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    const sealer = await AesSealer.fromBase64(AesSealer.newKey());
    const service = new ControlPlane({
      store, sessions, verifier, allowedUsers: new Set([A]), sealer, providers: [],
      gitHosts: [new GitHubHost({ clientId: "app", host: "github.com", upstream: `http://localhost:${upstream.port}` })],
      gitRepositories: parseGitRepositories(list === "ask"
        ? { read: ["github.com/nquandt/sand"], write: ["github.com/nquandt/sand"], outside: "ask" }
        : { read: ["github.com/nquandt"], write: ["github.com/nquandt"], outside: "deny" })!,
      now: () => clock,
    });
    control = Bun.serve({ port: 0, fetch: service.fetch });
    await store.upsertUser({ id: A, tenant: "t", login: "alice@example.test" });
    await store.putCredential({
      userId: A, provider: "github", sealed: await sealer.seal(JSON.stringify({ access: "gh" }), `${A}/github`), status: "ok", refreshAt: null, lastError: null,
      updatedAt: clock.toISOString(),
    });
    token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: A, sandboxId: "sbx-a", parentHash: null, createdAt: clock.toISOString(), revokedAt: null });
    const session = await sessions.createSession({
      ownerUserId: A, tenantId: "t", title: "run", harness: "omp", backend: "azure", mode: "chat", source: "bridge", currentSandboxId: "sbx-a",
      ...(policy ? { policy } : {}),
    });
    return session.id;
  }

  const remote = (name = "sand") => `http://sand:${token}@localhost:${control!.port}/git/github.com/nquandt/${name}.git`;
  const audit = async (action: string) => (await store.listAudit(100)).filter((entry) => entry.action === action);

  /** A clone (with the proxy) and a new commit in it. */
  async function cloned(name: string): Promise<string> {
    expect((await git(["clone", "--quiet", remote(), name])).code).toBe(0);
    const work = join(dir, name);
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    expect((await git(["-C", work, "add", "."])).code).toBe(0);
    expect((await git(["-C", work, "commit", "-m", name])).code).toBe(0);
    seen.length = 0;
    return work;
  }

  test("git none: a clone prints the remote: sand: lines, never reaches the Git host, and leaves one audit row", async () => {
    await setup({ git: "none" });
    const refused = await git(["clone", remote(), "none"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('remote: sand: This sandbox has no Git access: the policy of its session is git "none".');
    expect(refused.err).toContain("remote: sand: Do not try another way. Tell the user, and do other work.");
    expect(refused.err).not.toContain(token);
    expect(seen).toEqual([]);
    expect((await git(["clone", remote(), "none-2"])).code).not.toBe(0);
    const rows = await audit("git.refused");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toMatchObject({ reason: "session_policy", policy: "none", access: "read", sandboxId: "sbx-a" });
  });

  test("git read: a clone works; a push prints the remote: sand: lines and never reaches the Git host", async () => {
    await setup({ git: "read", pullRequest: "none" });
    const work = await cloned("read");
    const push = await git(["-C", work, "push", "origin", `HEAD:refs/heads/${PREFIX}x`]);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain('remote: sand: This sandbox can clone and fetch, but not push: the policy of its session is git "read".');
    expect(seen).toEqual([]);
    expect((await audit("git.refused"))[0]!.detail).toMatchObject({ reason: "session_policy", policy: "read", access: "write" });
  });

  test("git push-branch: a branch under the prefix is pushed; another branch, main or a tag is refused with an ng line", async () => {
    await setup({ git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" });
    const work = await cloned("push");
    expect((await git(["-C", work, "push", "origin", `HEAD:refs/heads/${PREFIX}fix`])).code).toBe(0);
    expect(seen.some((line) => line.endsWith("/git-receive-pack") && line.startsWith("POST"))).toBe(true);
    for (const ref of ["refs/heads/feature", "refs/heads/main", `refs/tags/${PREFIX}v1`]) {
      seen.length = 0;
      const push = await git(["-C", work, "push", "origin", `HEAD:${ref}`]);
      expect([ref, push.code === 0]).toEqual([ref, false]);
      expect(push.err).toContain(`outside the branch prefix ${PREFIX} of this session`);
      expect(push.err).toContain(`this sandbox pushes only branches under "${PREFIX}"`);
      expect(seen.filter((line) => line.startsWith("POST"))).toEqual([]);
    }
    const rows = await audit("git.push.refused");
    expect(rows.map((row) => (row.detail as { refs: string[] }).refs)).toEqual([[`refs/tags/${PREFIX}v1`], ["refs/heads/main"], ["refs/heads/feature"]]);
    expect(rows.every((row) => (row.detail as { reason: string }).reason === "branch_prefix")).toBe(true);
  });

  test("no policy: the proxy is as before (the sandbox of a person)", async () => {
    await setup(null);
    const work = await cloned("free");
    expect((await git(["-C", work, "push", "origin", "HEAD:refs/heads/feature"])).code).toBe(0);
  });

  test("S7 repositories: a listed repository clones and pushes; another is refused for read and push, with no call to the Git host", async () => {
    const sessionId = await setup({ git: "push-branch", branchPrefix: PREFIX, repositories: ["nquandt/sand"] });
    const work = await cloned("listed");
    expect((await git(["-C", work, "push", "origin", `HEAD:refs/heads/${PREFIX}s7`])).code).toBe(0);
    expect(seen.some((line) => line === "POST /nquandt/sand.git/git-receive-pack")).toBe(true);
    seen.length = 0;
    // The deployment list permits nquandt/other; the policy of the run does not.
    const clone = await git(["clone", remote("other"), "other"]);
    expect(clone.code).not.toBe(0);
    expect(clone.err).toContain("remote: sand: The policy of this run does not include github.com/nquandt/other: this sandbox cannot use it.");
    expect(clone.err).toContain("remote: sand: Do not try another way to get this repository. Tell the user, and do other work.");
    const push = await git(["-C", work, "push", remote("other"), `HEAD:refs/heads/${PREFIX}fix`]);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain("remote: sand: The policy of this run does not include github.com/nquandt/other");
    expect(seen).toEqual([]);
    const rows = (await audit("git.refused")).map((row) => row.detail);
    expect(rows).toHaveLength(2);
    for (const access of ["read", "write"]) {
      expect(rows).toContainEqual(expect.objectContaining({ repository: "nquandt/other", access, reason: "not_in_run_policy", sessionId, sandboxId: "sbx-a" }));
    }
  });

  test("S7 repositories with git read: the listed repository clones, its push is still refused as git \"read\"", async () => {
    await setup({ git: "read", repositories: ["github.com/NQuandt/Sand"] });
    const work = await cloned("read-listed");
    const push = await git(["-C", work, "push", "origin", `HEAD:refs/heads/${PREFIX}x`]);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain('remote: sand: This sandbox can clone and fetch, but not push: the policy of its session is git "read".');
    expect((await git(["clone", remote("other"), "read-other"])).err).toContain("does not include github.com/nquandt/other");
    expect(seen).toEqual([]);
  });

  test("a run policy outside the deployment list (outside \"ask\"): refused with remote: sand: lines and no approval request; with no policy the person is asked", async () => {
    const sessionId = await setup({ git: "read", repositories: ["nquandt/sand", "nquandt/other"] }, "ask");
    const clone = await git(["clone", remote("other"), "run-other"]);
    expect(clone.code).not.toBe(0);
    expect(clone.err).toContain(
      "remote: sand: github.com/nquandt/other is not on the repository list of this deployment, and this run has no person to approve it: this sandbox cannot use it.",
    );
    expect(clone.err).toContain("remote: sand: Do not try another way to get this repository. Tell the user, and do other work.");
    expect(seen).toEqual([]);
    expect((await audit("git.refused")).map((row) => row.detail)).toEqual([
      expect.objectContaining({ repository: "nquandt/other", access: "read", reason: "not_in_deployment_list", sessionId, sandboxId: "sbx-a" }),
    ]);
    expect(await audit("git.access.requested")).toEqual([]);
    // The person's own session (no run policy) keeps the approval flow.
    await setup(null, "ask");
    const own = await git(["clone", remote("other"), "own-other"]);
    expect(own.code).not.toBe(0);
    expect(own.err).toContain("remote: sand: Sand asked the owner of this sandbox to approve read access");
    expect(seen).toEqual([]);
  });
});
