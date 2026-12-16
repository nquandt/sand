import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayKey, hostedKey, listAccess, matchesPattern, parseGitRepositories, parseGitRepositoriesText, repoPattern, type GitRepositories } from "@sand/repo-key/pattern";
import { repoKey } from "@sand/repo-key";
import { cloneTargets } from "../src/cli/repo-options.ts";
import { AzureDevOpsHost } from "../src/control/azure-devops.ts";
import { decideGitAccess, policyWarnings, REFUSAL_AUDIT_MS, RefusalLog } from "../src/control/git-list.ts";
import { gitReadKey, GitHubHost } from "../src/control/git.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { gitRepositoriesWarning, parseDeploymentArgs } from "../scripts/deployment-config.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

/** The repository list of a deployment, slice A1 (docs/repository-approvals.md). */

// Real `git` processes (up to 16 in one test): the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const list = (value: object): GitRepositories => parseGitRepositories(value)!;
const POC = list({ read: ["github.com/nquandt", "dev.azure.com/fabrikam", "github.com/microsoft"], write: ["github.com/nquandt", "dev.azure.com/fabrikam"], outside: "ask" });

describe("the pattern", () => {
  test("the canonical form: lower case, the GitHub host, the Azure DevOps forms", () => {
    expect(repoPattern("github.com/NQuandt")).toBe("github.com/nquandt");
    expect(repoPattern("www.github.com/nquandt/")).toBe("github.com/nquandt");
    expect(repoPattern("github.com/microsoft/vscode.git")).toBe("github.com/microsoft/vscode");
    expect(repoPattern("github.com")).toBe("github.com");
    expect(repoPattern("fabrikam.visualstudio.com/Platform")).toBe("dev.azure.com/fabrikam/platform");
    expect(repoPattern("fabrikam.visualstudio.com/DefaultCollection/Platform/_git/sand")).toBe("dev.azure.com/fabrikam/platform/sand");
    expect(repoPattern("dev.azure.com/fabrikam/Platform/_git/sand")).toBe("dev.azure.com/fabrikam/platform/sand");
    expect(repoPattern("dev.azure.com/fabrikam/_git/tools")).toBe("dev.azure.com/fabrikam/tools/tools");
    expect(repoPattern("dev.azure.com/fabrikam/My Project")).toBe("dev.azure.com/fabrikam/my project");
    expect(repoPattern("gitlab.com/group/sub")).toBe("gitlab.com/group/sub");
  });

  test("not a pattern: a wildcard, a regular expression, a scheme, a credential, a port, a path with no host", () => {
    for (const bad of [
      "github.com/*", "github.com/nquandt*", "github.com/n?quandt", "^github.com/nquandt$", "https://github.com/nquandt",
      "x:tok@github.com/nquandt", "git@github.com:nquandt/sand", "github.com:443/nquandt", "nquandt/sand", "nquandt",
      "github.com/a/b/c", "github.com/../x", "github.com//x", "", "  ", "dev.azure.com/a/b/c/d", "ssh.dev.azure.com/v3/a",
      "gitlab.com/a b", 42, null,
    ]) {
      expect(repoPattern(bad)).toBeNull();
    }
  });

  test("a prefix on whole parts, with no difference of case; github.com/nquandt never matches github.com/nquandt-x", () => {
    const p = repoPattern("github.com/nquandt")!;
    expect(matchesPattern("nquandt/sand", p)).toBe(true);
    expect(matchesPattern("NQuandt/Footing", p)).toBe(true);
    expect(matchesPattern("nquandt-x/sand", p)).toBe(false);
    expect(matchesPattern("nquandt-tools/x", p)).toBe(false);
    expect(matchesPattern("gitlab.com/nquandt/x", p)).toBe(false);
    const one = repoPattern("github.com/microsoft/vscode")!;
    expect(matchesPattern("microsoft/vscode", one)).toBe(true);
    expect(matchesPattern("microsoft/vscode-docs", one)).toBe(false);
    expect(matchesPattern("microsoft/other", one)).toBe(false);
  });

  test("Azure DevOps: organization, project and repository patterns; every URL form is one key", () => {
    const org = repoPattern("dev.azure.com/fabrikam")!;
    const project = repoPattern("dev.azure.com/fabrikam/Platform")!;
    const repo = repoPattern("dev.azure.com/fabrikam/Platform/sand")!;
    const key = gitReadKey("dev.azure.com", "fabrikam/Platform/_git/sand")!;
    expect(key).toBe("dev.azure.com/fabrikam/Platform/sand");
    for (const pattern of [org, project, repo]) expect(matchesPattern(key, pattern)).toBe(true);
    expect(matchesPattern("dev.azure.com/fabrikam/Other/sand", project)).toBe(false);
    expect(matchesPattern("dev.azure.com/fabrikam-x/Platform/sand", org)).toBe(false);
    expect(matchesPattern("dev.azure.com/fabrikam/Platform/sand-docs", repo)).toBe(false);
    // A visualstudio.com pattern and a key from an SSH address.
    expect(matchesPattern(repoKey("git@ssh.dev.azure.com:v3/fabrikam/Platform/sand")!, repoPattern("FABRIKAM.visualstudio.com")!)).toBe(true);
    expect(matchesPattern(repoKey("https://fabrikam.visualstudio.com/Platform/_git/sand")!, org)).toBe(true);
  });

  test("a host-only pattern trusts the host, and only that host; GitHub Enterprise keys have their host", () => {
    expect(matchesPattern("anyone/anything", repoPattern("github.com")!)).toBe(true);
    expect(matchesPattern("gitlab.com/group/sub/x", repoPattern("gitlab.com")!)).toBe(true);
    expect(matchesPattern("gitlab.com/group/sub/x", repoPattern("gitlab.com/group")!)).toBe(true);
    expect(matchesPattern("gitlab.com/group2/x", repoPattern("gitlab.com/group")!)).toBe(false);
    expect(matchesPattern("gitlab.example.com/x/y", repoPattern("gitlab.com")!)).toBe(false);
    expect(matchesPattern("ghe.example.com/org/repo", repoPattern("github.com/org")!)).toBe(false);
    expect(matchesPattern("ghe.example.com/org/repo", repoPattern("ghe.example.com/org")!)).toBe(true);
    expect(hostedKey("org/repo")).toBe("github.com/org/repo");
    expect(hostedKey("not a key")).toBeNull();
    expect(displayKey("org/repo")).toBe("github.com/org/repo");
    expect(displayKey("dev.azure.com/a/b/c")).toBe("dev.azure.com/a/b/c");
  });

  test("a write pattern is also a read pattern", () => {
    expect(listAccess(POC, "nquandt/sand")).toEqual({ read: true, write: true });
    expect(listAccess(POC, "microsoft/vscode")).toEqual({ read: true, write: false });
    expect(listAccess(POC, "contoso/tool")).toEqual({ read: false, write: false });
    expect(listAccess(list({ write: ["github.com/a"] }), "a/b")).toEqual({ read: true, write: true });
  });
});

describe("the setting", () => {
  test("defaults, null, and the text of the variable", () => {
    expect(parseGitRepositories(undefined)).toBeNull();
    expect(parseGitRepositories(null)).toBeNull();
    expect(parseGitRepositories({})).toEqual({ read: [], write: [], outside: "ask" });
    expect(parseGitRepositoriesText(undefined)).toBeNull();
    expect(parseGitRepositoriesText("")).toBeNull();
    expect(parseGitRepositoriesText("null")).toBeNull();
    expect(parseGitRepositoriesText('{"read":["GitHub.com/A"],"outside":"deny"}')).toEqual({ read: ["github.com/a"], write: [], outside: "deny" });
  });

  test("not valid: the start stops", () => {
    expect(() => parseGitRepositoriesText("{")).toThrow("SAND_GIT_REPOSITORIES must be JSON");
    expect(() => parseGitRepositories([])).toThrow("must be an object");
    expect(() => parseGitRepositories({ read: "github.com/a" })).toThrow("gitRepositories.read must be a list");
    expect(() => parseGitRepositories({ read: ["github.com/*"] })).toThrow("is not a pattern");
    expect(() => parseGitRepositories({ read: ["github.com/a", "GitHub.com/A/"] })).toThrow("two times");
    expect(() => parseGitRepositories({ outside: "allow" })).toThrow('"ask" or "deny"');
    expect(() => parseGitRepositories({ reads: [] })).toThrow('"reads"');
    expect(() => parseGitRepositories({ read: Array.from({ length: 201 }, (_, i) => `github.com/o${i}`) })).toThrow("more than 200");
    expect(parseGitRepositories({ read: Array.from({ length: 200 }, (_, i) => `github.com/o${i}`) })!.read.length).toBe(200);
  });

  test("the deploy profile key, the flag, and the warning with no list", () => {
    const base = ["--subscription", "s", "--resource-group", "g", "--registry", "r", "--location", "l", "--allowed-users", '["00000000-0000-0000-0000-000000000001"]'];
    const profile = JSON.stringify({ gitRepositories: { read: ["github.com/NQuandt"], write: [], outside: "deny" } });
    const fromProfile = parseDeploymentArgs(base, profile).values;
    expect(JSON.parse(fromProfile["git-repositories"]!)).toEqual({ read: ["github.com/nquandt"], write: [], outside: "deny" });
    const fromFlag = parseDeploymentArgs([...base, "--git-repositories", '{"write":["dev.azure.com/fabrikam"]}'], profile).values;
    expect(JSON.parse(fromFlag["git-repositories"]!)).toEqual({ read: [], write: ["dev.azure.com/fabrikam"], outside: "ask" });
    expect(() => parseDeploymentArgs(base, JSON.stringify({ gitRepositories: { read: ["*"] } }))).toThrow("is not a pattern");
    expect(() => parseDeploymentArgs([...base, "--git-repositories", "nope"])).toThrow("--git-repositories must be JSON");
    expect(parseDeploymentArgs(base, JSON.stringify({ gitRepositories: null })).values["git-repositories"]).toBeUndefined();

    expect(gitRepositoriesWarning({ "github-client-id": "x" })).toContain("Set gitRepositories");
    expect(gitRepositoriesWarning({ "azure-devops-orgs": "nquandt" })).toContain("Set gitRepositories");
    expect(gitRepositoriesWarning({})).toBeNull();
    expect(gitRepositoriesWarning({ "github-client-id": "x", "git-repositories": "{}" })).toBeNull();
  });

  test("the warnings for the Git policies of the agent identities", () => {
    const identities: { name: string; git: Record<string, { repositories: string[]; access: string }[]> }[] = [
      { name: "reader", git: { "github.com": [{ repositories: ["microsoft/vscode"], access: "read" }] } },
      { name: "writer", git: { "github.com": [{ repositories: ["microsoft/vscode", "nquandt/sand"], access: "write" }] } },
      { name: "ado", git: { "dev.azure.com": [{ repositories: ["contoso/Platform/api"], access: "read" }] } },
    ];
    const warnings = policyWarnings(POC, identities, gitReadKey);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"writer" has a Git policy for github.com/microsoft/vscode (write)');
    expect(warnings[0]).toContain("a push to it");
    expect(warnings[1]).toContain('"ado" has a Git policy for dev.azure.com/contoso/Platform/api');
    expect(policyWarnings(null, identities, gitReadKey)).toEqual([]);
  });
});

describe("the decision of the proxy", () => {
  // read/write × listed (read or write pattern)/unlisted × ask/deny/unset; an agent owner.
  const deny = { ...POC, outside: "deny" as const };
  const cases: [string, GitRepositories | null, string, "read" | "write", boolean, string | null][] = [
    ["unset, read, anything", null, "contoso/tool", "read", true, null],
    ["unset, write, anything", null, "contoso/tool", "write", true, null],
    ["ask, read, write pattern", POC, "nquandt/sand", "read", true, null],
    ["ask, write, write pattern", POC, "nquandt/sand", "write", true, null],
    ["ask, read, read pattern", POC, "microsoft/vscode", "read", true, null],
    ["ask, write, read pattern", POC, "microsoft/vscode", "write", false, "not_listed"],
    ["ask, read, unlisted", POC, "contoso/tool", "read", false, "not_listed"],
    ["ask, write, unlisted", POC, "contoso/tool", "write", false, "not_listed"],
    ["deny, read, listed", deny, "microsoft/vscode", "read", true, null],
    ["deny, read, unlisted", deny, "contoso/tool", "read", false, "deny"],
    ["deny, write, read pattern", deny, "microsoft/vscode", "write", false, "deny"],
    ["ask, read, Azure DevOps listed", POC, "dev.azure.com/fabrikam/Platform/sand", "read", true, null],
    ["ask, read, Azure DevOps unlisted", POC, "dev.azure.com/contoso/Platform/sand", "read", false, "not_listed"],
    ["ask, read, nquandt-x", POC, "nquandt-x/sand", "read", false, "not_listed"],
  ];
  for (const [name, setting, key, access, allow, reason] of cases) {
    test(name, () => {
      const decision = decideGitAccess({ list: setting, key, access, agentOwner: false });
      expect(decision.allow).toBe(allow);
      if (!decision.allow) expect(decision.reason).toBe(reason as any);
    });
  }

  test("an agent owner, and a path with no key", () => {
    expect(decideGitAccess({ list: POC, key: "contoso/tool", access: "read", agentOwner: true })).toMatchObject({ allow: false, reason: "agent_owner" });
    expect(decideGitAccess({ list: POC, key: "nquandt/sand", access: "write", agentOwner: true }).allow).toBe(true);
    expect(decideGitAccess({ list: POC, key: null, access: "read", agentOwner: false })).toMatchObject({ allow: false, reason: "no_key" });
    expect(decideGitAccess({ list: null, key: null, access: "read", agentOwner: false }).allow).toBe(true);
  });

  test("the message names the key with its host, never a URL", () => {
    const read = decideGitAccess({ list: POC, key: "contoso/tool", access: "read", agentOwner: false });
    expect(!read.allow && read.lines).toEqual([
      "sand: github.com/contoso/tool is not on the repository list of this deployment.",
      "sand: Access is not possible from this sandbox. Tell the user.",
      "sand: Do not try another way to get this repository. Do other work.",
    ]);
    const push = decideGitAccess({ list: POC, key: "microsoft/vscode", access: "write", agentOwner: false });
    expect(!push.allow && push.lines[0]).toBe("sand: github.com/microsoft/vscode is on the repository list of this deployment for read only: a push is not permitted.");
  });

  test("git.refused at most once an hour for each sandbox, key and access", () => {
    let now = new Date("2026-12-08T10:00:00Z");
    const log = new RefusalLog(() => now);
    expect(log.shouldRecord("a/sbx-1", "contoso/tool", "read")).toBe(true);
    expect(log.shouldRecord("a/sbx-1", "Contoso/Tool", "read")).toBe(false);
    expect(log.shouldRecord("a/sbx-1", "contoso/tool", "write")).toBe(true);
    expect(log.shouldRecord("a/sbx-2", "contoso/tool", "read")).toBe(true);
    now = new Date(now.getTime() + REFUSAL_AUDIT_MS - 1);
    expect(log.shouldRecord("a/sbx-1", "contoso/tool", "read")).toBe(false);
    now = new Date(now.getTime() + 1);
    expect(log.shouldRecord("a/sbx-1", "contoso/tool", "read")).toBe(true);
    // Many keys: the memory stays bounded, and a recent refusal stays.
    for (let i = 0; i < 6000; i++) log.shouldRecord("a/sbx-1", `o/r${i}`, "read");
    expect((log as any).last.size).toBeLessThanOrEqual(5001);
    expect(log.shouldRecord("a/sbx-1", "o/r5999", "read")).toBe(false);
  });
});

const A = "id-alice";
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

describe("the Git proxy with the list", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-git-list-"));
  let upstream: ReturnType<typeof Bun.serve>;
  let control: ReturnType<typeof Bun.serve>;
  const seen: string[] = [];
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  let token = "";
  let clock = new Date("2026-12-08T10:00:00Z");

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
    for (const name of ["nquandt/sand", "microsoft/vscode", "contoso/tool"]) {
      expect((await git(["init", "--bare", join(dir, "upstream", `${name}.git`)])).code).toBe(0);
    }
    // One commit in each repository, through a local clone (no proxy).
    const seed = join(dir, "seed");
    expect((await git(["init", seed])).code).toBe(0);
    writeFileSync(join(seed, "a.txt"), "a\n");
    expect((await git(["-C", seed, "add", "."])).code).toBe(0);
    expect((await git(["-C", seed, "commit", "-m", "one"])).code).toBe(0);
    for (const name of ["nquandt/sand", "microsoft/vscode", "contoso/tool"]) {
      expect((await git(["-C", seed, "push", join(dir, "upstream", `${name}.git`), "HEAD:refs/heads/main"])).code).toBe(0);
    }
    // A copy of GitHub: the smart HTTP protocol with the `git` program.
    upstream = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}`);
        if (url.pathname.includes("/_git/")) return new Response("0000", { headers: { "content-type": "application/x-git-upload-pack-result" } });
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

  /** A new control plane with the list; `outside` "deny" (slice A1) or "ask" (the approvals of slice A2). */
  async function setup(outside: "ask" | "deny"): Promise<void> {
    seen.length = 0;
    control?.stop(true);
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    const sealer = await AesSealer.fromBase64(AesSealer.newKey());
    const origin = `http://localhost:${upstream.port}`;
    service = new ControlPlane({
      store, sessions, verifier, allowedUsers: new Set([A]), sealer, providers: [],
      gitHosts: [
        new GitHubHost({ clientId: "app", host: "github.com", upstream: origin }),
        new AzureDevOpsHost({ tenantId: "t", clientId: "c", assertion: async () => "x", organizations: ["fabrikam", "contoso"], upstream: origin }),
      ],
      gitRepositories: { ...POC, outside },
      now: () => clock,
    });
    control = Bun.serve({ port: 0, fetch: service.fetch });
    await store.upsertUser({ id: A, tenant: "t", login: "alice@example.test" });
    for (const [provider, login] of [["github", { access: "gh" }], ["azure-devops", { access: "ado", refresh: "r", expires: Date.parse("2999-01-01"), via: "obo" }]] as const) {
      await store.putCredential({
        userId: A, provider, sealed: await sealer.seal(JSON.stringify(login), `${A}/${provider}`), status: "ok", refreshAt: null, lastError: null,
        updatedAt: new Date().toISOString(),
      });
    }
    token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: A, sandboxId: "sbx-a", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
  }
  beforeEach(() => setup("deny"));

  const remote = (path: string) => `http://sand:${token}@localhost:${control.port}/git/${path}`;
  // Each refusal names the ID of its Git request; the checks below compare the other fields.
  const refusals = async () =>
    (await store.listAudit(100))
      .filter((entry) => entry.action === "git.refused")
      .map((entry) => {
        const { requestId, ...detail } = entry.detail as Record<string, unknown>;
        expect(requestId).toMatch(/^git_[0-9a-f]{32}$/);
        return { ...entry, detail };
      });

  test("a real git: a listed clone works; a clone outside the list prints the remote: lines and never reaches the Git host", async () => {
    const ok = await git(["clone", "--quiet", remote("github.com/nquandt/sand.git"), "ok"]);
    expect(ok.code).toBe(0);
    expect(seen.some((line) => line.startsWith("POST /nquandt/sand.git/git-upload-pack"))).toBe(true);

    seen.length = 0;
    const refused = await git(["clone", remote("github.com/contoso/tool.git"), "refused"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("remote: sand: github.com/contoso/tool is not on the repository list of this deployment.");
    expect(refused.err).toContain("remote: sand: Access is not possible from this sandbox. Tell the user.");
    expect(refused.err).toContain("remote: sand: Do not try another way to get this repository. Do other work.");
    expect(refused.err).not.toContain("acc_");
    expect(refused.err).toContain("403");
    expect(refused.err).not.toContain(token);
    expect(seen).toEqual([]);
    // A refusal is never a read record (R13).
    expect((await sessions.gitReads(A, "sbx-a")).map((read) => read.repo)).toEqual(["nquandt/sand"]);
  });

  test("a real git: a push to a repository with only a read pattern prints the remote: lines; a push to a write pattern works", async () => {
    expect((await git(["clone", "--quiet", remote("github.com/microsoft/vscode.git"), "vscode"])).code).toBe(0);
    const work = join(dir, "vscode");
    writeFileSync(join(work, "b.txt"), "b\n");
    expect((await git(["-C", work, "add", "."])).code).toBe(0);
    expect((await git(["-C", work, "commit", "-m", "two"])).code).toBe(0);
    seen.length = 0;
    const push = await git(["-C", work, "push", "origin", "HEAD:refs/heads/feature"]);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain("remote: sand: github.com/microsoft/vscode is on the repository list of this deployment for read only: a push is not permitted.");
    expect(seen).toEqual([]);

    expect((await git(["clone", "--quiet", remote("github.com/nquandt/sand.git"), "sand-w"])).code).toBe(0);
    const mine = join(dir, "sand-w");
    writeFileSync(join(mine, "c.txt"), "c\n");
    expect((await git(["-C", mine, "add", "."])).code).toBe(0);
    expect((await git(["-C", mine, "commit", "-m", "three"])).code).toBe(0);
    expect((await git(["-C", mine, "push", "origin", "HEAD:refs/heads/feature"])).code).toBe(0);
  });

  test("git.refused: one record for each sandbox, key and access in an hour, with the key and never the token", async () => {
    const ask = (path: string, service = "git-upload-pack") =>
      fetch(`http://localhost:${control.port}/git/${path}/info/refs?service=${service}`, { headers: { authorization: `Basic ${Buffer.from(`sand:${token}`).toString("base64")}` } });
    for (let i = 0; i < 3; i++) {
      const answer = await ask("github.com/contoso/tool.git");
      expect(answer.status).toBe(403);
      expect(answer.headers.get("content-type")).toContain("text/plain");
    }
    expect((await ask("github.com/contoso/tool.git", "git-receive-pack")).status).toBe(403);
    expect((await ask("dev.azure.com/contoso/Platform/_git/api")).status).toBe(403);
    expect((await ask("dev.azure.com/fabrikam/Platform/_git/api")).status).toBe(200);
    expect((await refusals()).map((entry) => entry.detail).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { host: "dev.azure.com", repository: "dev.azure.com/contoso/Platform/api", access: "read", reason: "deny", credential: "login", sandboxId: "sbx-a" },
      { host: "github.com", repository: "contoso/tool", access: "read", reason: "deny", credential: "login", sandboxId: "sbx-a" },
      { host: "github.com", repository: "contoso/tool", access: "write", reason: "deny", credential: "login", sandboxId: "sbx-a" },
    ]);
    clock = new Date(clock.getTime() + REFUSAL_AUDIT_MS);
    expect((await ask("github.com/contoso/tool.git")).status).toBe(403);
    expect((await refusals()).length).toBe(4);
    expect(JSON.stringify(await store.listAudit(100))).not.toContain(token);
  });

  /** A call of the API as the person (alice), or with another bearer token. */
  const api = async (method: string, path: string, data?: unknown, bearer = "alice") => {
    const answer = await fetch(`http://localhost:${control.port}${path}`, {
      method, headers: { authorization: `Bearer ${bearer}`, ...(data ? { "content-type": "application/json" } : {}) }, body: data ? JSON.stringify(data) : undefined,
    });
    return { status: answer.status, body: (await answer.json()) as any };
  };
  const audits = async (action: string) => (await store.listAudit(500)).filter((entry) => entry.action === action).reverse();
  const requestOf = (err: string) => /request (acc_[0-9a-f]{24})/.exec(err)?.[1] ?? null;

  test("ask (slice A2): a clone outside the list makes one request; the owner approves; the clone works with the grant", async () => {
    await setup("ask");
    const first = await git(["clone", remote("github.com/contoso/tool.git"), "tool-1"]);
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("remote: sand: github.com/contoso/tool is not on the repository list of this deployment.");
    expect(first.err).toContain("remote: sand: Sand asked the owner of this sandbox to approve read access (request acc_");
    expect(first.err).toContain("remote: sand: Do not try another way to get this repository. Tell the user, and do other work.");
    expect(first.err).toContain("remote: sand: When the owner approves it, run the same command again.");
    const id = requestOf(first.err)!;
    expect(id).not.toBeNull();
    expect(seen).toEqual([]);

    // A retry while it is open: the same request, no new one, no git.refused.
    const again = await git(["clone", remote("github.com/contoso/tool.git"), "tool-2"]);
    expect(again.err).toContain(`remote: sand: The request ${id} is open. Wait for the approval.`);
    const open = await api("GET", "/v1/git-access");
    expect(open.body.requests.map((request: any) => [request.id, request.sandboxId, request.repo, request.access, request.status])).toEqual([
      [id, "sbx-a", "github.com/contoso/tool", "read", "open"],
    ]);
    expect((await audits("git.access.requested")).map((entry) => entry.detail)).toEqual([
      { request: id, sandboxId: "sbx-a", repository: "github.com/contoso/tool", access: "read", owner: A },
    ]);
    expect(await refusals()).toEqual([]);

    // The sandbox cannot approve its own request; an unknown ID and another person's request are 404.
    expect((await api("POST", `/v1/git-access/${id}`, { decision: "approve" }, token)).status).toBe(403);
    expect((await api("POST", `/v1/git-access/acc_${"0".repeat(24)}`, { decision: "approve" })).status).toBe(404);
    expect((await api("POST", `/v1/git-access/${id}`, { decision: "approve", scope: "person" })).status).toBe(400);

    const approved = await api("POST", `/v1/git-access/${id}`, { decision: "approve" });
    expect(approved.status).toBe(200);
    const grant = approved.body.grant.id as string;
    expect(approved.body.grant).toMatchObject({ sandboxId: "sbx-a", repo: "github.com/contoso/tool", access: "read", via: "approval", requestId: id });
    expect(Date.parse(approved.body.grant.expiresAt) - clock.getTime()).toBe(30 * 24 * 3_600_000);
    expect((await api("POST", `/v1/git-access/${id}`, { decision: "deny" })).status).toBe(409);

    const ok = await git(["clone", "--quiet", remote("github.com/contoso/tool.git"), "tool-3"]);
    expect(ok.code).toBe(0);
    expect((await audits("git.fetch")).map((entry) => entry.detail)).toEqual([
      { host: "github.com", repository: "contoso/tool", sandboxId: "sbx-a", credential: "login", grant },
    ]);
    expect((await audits("git.access.approved"))[0]!.detail).toMatchObject({ request: id, grant, scope: "sandbox", access: "read", by: A, via: "approval" });

    // A push with the read grant only: a write request; a deny silences it for 24 h.
    const work = join(dir, "tool-3");
    writeFileSync(join(work, "d.txt"), "d\n");
    expect((await git(["-C", work, "add", "."])).code).toBe(0);
    expect((await git(["-C", work, "commit", "-m", "four"])).code).toBe(0);
    seen.length = 0;
    const push = await git(["-C", work, "push", "origin", "HEAD:refs/heads/feature"]);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain("remote: sand: This sandbox has read access only to github.com/contoso/tool.");
    expect(push.err).toContain("remote: sand: Sand asked the owner of this sandbox to approve write access (request acc_");
    const write = requestOf(push.err)!;
    expect((await api("POST", `/v1/git-access/${write}`, { decision: "deny" })).body.grant).toBeNull();
    const denied = await git(["-C", work, "push", "origin", "HEAD:refs/heads/feature"]);
    expect(denied.err).toContain("remote: sand: The owner of this sandbox denied access. Do not try again.");
    expect(seen).toEqual([]);
    expect((await refusals()).map((entry) => entry.detail)).toEqual([
      { host: "github.com", repository: "contoso/tool", access: "write", reason: "denied", credential: "login", sandboxId: "sbx-a", request: write },
    ]);
    expect((await audits("git.access.denied")).map((entry) => entry.detail)).toEqual([
      { request: write, sandboxId: "sbx-a", repository: "github.com/contoso/tool", access: "write", by: A },
    ]);

    // The revoke ends the grant at the next request.
    expect((await api("GET", "/v1/git-grants?sandbox=sbx-a")).body.grants.map((item: any) => item.id)).toEqual([grant]);
    expect((await api("DELETE", `/v1/git-grants/${grant}`)).body.grant).toMatchObject({ id: grant, endReason: "revoked" });
    expect((await audits("grant.end")).map((entry) => entry.detail)).toEqual([
      { grant, kind: "git", source: "sbx-a", audience: "github.com/contoso/tool", access: "read", reason: "revoked", by: A, owner: A },
    ]);
    const after = await git(["clone", remote("github.com/contoso/tool.git"), "tool-4"]);
    expect(after.err).toContain("Sand asked the owner of this sandbox to approve read access");
    expect(JSON.stringify(await store.listAudit(500))).not.toContain(token);
  });
});

test("the CLI: a key outside the list stops sand new --repo before the sandbox exists (deny); with ask it is the selection", async () => {
  const answer = (repo: string, list: { read: boolean; write: boolean; outside?: "ask" | "deny" } | null | undefined) =>
    ({ repo, host: "github.com", login: "ok" as const, reachable: true, defaultBranch: "main", cloneUrl: `https://github.com/${repo}.git`, ...(list === undefined ? {} : { list }) });
  await expect(cloneTargets([{ repo: "contoso/tool" }], async (repo) => answer(repo, { read: false, write: false, outside: "deny" }))).rejects.toThrow(
    "contoso/tool is not on the repository list of this deployment",
  );
  // A control plane of slice A1 (no `outside`): refused, as there.
  await expect(cloneTargets([{ repo: "contoso/tool" }], async (repo) => answer(repo, { read: false, write: false }))).rejects.toThrow("not on the repository list");
  // "ask": the person selected it; the CLI asks the control plane for the grant after the record (Q4).
  expect(await cloneTargets([{ repo: "contoso/tool" }], async (repo) => answer(repo, { read: false, write: false, outside: "ask" }))).toEqual([
    { spec: { repo: "contoso/tool" }, url: "https://github.com/contoso/tool.git", outsideList: true },
  ]);
  expect(await cloneTargets([{ repo: "nquandt/sand" }], async (repo) => answer(repo, { read: true, write: true }))).toHaveLength(1);
  // No list, and a control plane before the list.
  expect(await cloneTargets([{ repo: "contoso/tool" }], async (repo) => answer(repo, null))).toHaveLength(1);
  expect(await cloneTargets([{ repo: "contoso/tool" }], async (repo) => answer(repo, undefined))).toHaveLength(1);
});
