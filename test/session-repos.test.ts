import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverRepos, readOrigin } from "../src/bridge/repos.ts";
import { cleanRepoKey, isRepoKey, reposOfWorkspaces, repoKey } from "../src/contract/repo.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { migrate } from "../src/control/sessions/schema.ts";

/** Every session of a sandbox shows its repositories (0.9.6): keys from Git remotes, never a URL with a credential. */

describe("repoKey", () => {
  const github = [
    "https://github.com/nquandt/adoplus.git",
    "https://github.com/nquandt/adoplus",
    "https://github.com/nquandt/adoplus/",
    "https://GitHub.com/nquandt/adoplus.git",
    "git@github.com:nquandt/adoplus.git",
    "git@github.com:nquandt/adoplus",
    "ssh://git@github.com/nquandt/adoplus.git",
    "ssh://git@ssh.github.com:443/nquandt/adoplus.git",
    "git://github.com/nquandt/adoplus.git",
    "https://x-access-token:ghs_secret123@github.com/nquandt/adoplus.git",
    "https://nquandt:ghp_secret123@github.com/nquandt/adoplus",
    "https://ghp_secret123@github.com/nquandt/adoplus.git",
  ];
  test.each(github)("github.com: %s", (url) => {
    expect(repoKey(url)).toBe("nquandt/adoplus");
  });

  test("Azure DevOps: every URL form gives one key", () => {
    const forms = [
      "https://dev.azure.com/acme/Platform/_git/api",
      "https://acme@dev.azure.com/acme/Platform/_git/api",
      "https://user:pat@dev.azure.com/acme/Platform/_git/api",
      "git@ssh.dev.azure.com:v3/acme/Platform/api",
      "https://acme.visualstudio.com/Platform/_git/api",
      "https://acme.visualstudio.com/DefaultCollection/Platform/_git/api",
      "acme@vs-ssh.visualstudio.com:v3/acme/Platform/api",
    ];
    for (const form of forms) expect(repoKey(form)).toBe("dev.azure.com/acme/Platform/api");
    expect(repoKey("https://dev.azure.com/acme/My%20Project/_git/api")).toBe("dev.azure.com/acme/My Project/api");
    // No project in the URL: the project has the name of the repository.
    expect(repoKey("https://dev.azure.com/acme/_git/api")).toBe("dev.azure.com/acme/api/api");
  });

  test("another host: the host is the first part", () => {
    expect(repoKey("https://gitlab.example.com/group/sub/name.git")).toBe("gitlab.example.com/group/sub/name");
    expect(repoKey("git@git.example.com:team/name.git")).toBe("git.example.com/team/name");
    expect(repoKey("https://ghe.corp.example/org/name.git")).toBe("ghe.corp.example/org/name");
    expect(repoKey("ssh://git@host.example:2222/team/name.git")).toBe("host.example/team/name");
  });

  test("no usable remote: null (nothing is invented)", () => {
    for (const value of [null, undefined, "", "   ", "/home/me/repo", "C:\\work\\repo", "C:/work/repo", "./repo", "../repo", "file:///home/me/repo", "https://github.com/onlyowner", "https://github.com/a/b/tree/main", "not a url", "https://"]) {
      expect(repoKey(value)).toBeNull();
    }
  });

  test("a key never has a credential, a scheme, a port, or .git", () => {
    for (const url of [...github, "https://user:pw@gitlab.example.com:8443/group/name.git", "https://user:pa%40ss@dev.azure.com/o/p/_git/r"]) {
      const key = repoKey(url)!;
      expect(key).not.toMatch(/[@:]|secret|\.git$|pw|pass/);
    }
  });

  test("isRepoKey and cleanRepoKey", () => {
    expect(isRepoKey("nquandt/adoplus")).toBe(true);
    expect(isRepoKey("dev.azure.com/acme/Platform/api")).toBe(true);
    expect(isRepoKey("https://github.com/a/b")).toBe(false);
    expect(isRepoKey("git@github.com:a/b")).toBe(false);
    expect(isRepoKey("a")).toBe(false);
    expect(isRepoKey("a//b")).toBe(false);
    expect(cleanRepoKey("nquandt/adoplus")).toBe("nquandt/adoplus");
    expect(cleanRepoKey("https://tok:en@github.com/nquandt/adoplus.git")).toBe("nquandt/adoplus");
    expect(cleanRepoKey("garbage")).toBeNull();
  });

  test("isRepoKey is strict: a safe ASCII set, and no query, no space, no bidi character, no github.com prefix", () => {
    for (const bad of ["gitlab.com/g/n?private_token=abc", "a/b c", "o/r‮", "o/r‏", "o/r#x", "o/r%41", "o/é", "o/r\n", "github.com/o/r", "www.github.com/o/r", "dev.azure.com/o/p", "dev.azure.com/o/p/r/extra", "dev.azure.com/o/p/r ", "dev.azure.com/o/p//r"]) {
      expect(isRepoKey(bad)).toBe(false);
      expect(cleanRepoKey(bad) === null || isRepoKey(cleanRepoKey(bad)!)).toBe(true);
    }
    expect(cleanRepoKey("gitlab.com/g/n?private_token=abc")).toBeNull();
    expect(cleanRepoKey("a/b c")).toBeNull();
    expect(cleanRepoKey("o/r‮")).toBeNull();
    expect(cleanRepoKey("github.com/o/r")).toBe("o/r");
    expect(cleanRepoKey("GitHub.com/o/r.git")).toBe("o/r");
    expect(isRepoKey("dev.azure.com/acme/My Project/api")).toBe(true);
    expect(isRepoKey("gitlab.example.com/g/sub/n_1.x-y~z")).toBe(true);
    // A remote whose name is not safe gives no key.
    expect(repoKey("https://github.com/o/r%E2%80%AE")).toBeNull();
    expect(repoKey("https://gitlab.example.com/g/n%3Fx")).toBeNull();
  });

  test("reposOfWorkspaces: keys that differ in case are one repository", () => {
    expect(reposOfWorkspaces([{ remoteUrl: "https://github.com/NQuandt/AdoPlus.git", branch: "main" }, { remoteUrl: "https://github.com/nquandt/adoplus.git", branch: "dev" }])).toEqual([{ repo: "NQuandt/AdoPlus", baseBranch: "main" }]);
  });

  test("reposOfWorkspaces: in order, the branch is the base branch, no remote adds nothing, no repeat", () => {
    expect(
      reposOfWorkspaces([
        { remoteUrl: "https://github.com/nquandt/adoplus.git", branch: "main" },
        { remoteUrl: null, branch: "main" },
        { remoteUrl: "git@github.com:nquandt/femur.git", branch: null },
        { remoteUrl: "https://github.com/nquandt/adoplus", branch: "dev" },
        { remoteUrl: "/local/path", branch: "x" },
      ]),
    ).toEqual([{ repo: "nquandt/adoplus", baseBranch: "main" }, { repo: "nquandt/femur" }]);
    expect(reposOfWorkspaces([])).toEqual([]);
  });
});

describe("the session store", () => {
  const A = "user-a";
  const B = "user-b";
  type Store = Awaited<ReturnType<typeof sqliteSessionStore>>;
  const make = (store: Store, extra: object = {}) =>
    store.createSession({ ownerUserId: A, tenantId: "t", title: "s", harness: "omp", backend: "docker", mode: "chat", source: "bridge", ...extra } as any);
  const names = async (store: Store, user: string, sandbox: string) => (await store.sandboxRepos(user, sandbox)).map((r) => r.repo);

  test("a session lists its repositories in order, with the base branch in the table", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { repos: [{ repo: "nquandt/adoplus", baseBranch: "main" }, { repo: "nquandt/femur" }] });
    expect(session.repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect((await store.getSession(A, session.id))!.repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect((await store.sessionById(session.id))!.repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect((await store.listSessions(A))[0]!.repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect(await store.db.all("SELECT repo, base_branch FROM session_repositories ORDER BY position")).toEqual([
      { repo: "nquandt/adoplus", base_branch: "main" },
      { repo: "nquandt/femur", base_branch: null },
    ]);
  });

  test("a session with no repository and no sandbox list has none (nothing is invented)", async () => {
    const store = await sqliteSessionStore();
    expect((await make(store, { currentSandboxId: "sbx-none" })).repos).toEqual([]);
  });

  test("a new session of a sandbox takes the repositories that its owner declared; given repositories win", async () => {
    const store = await sqliteSessionStore();
    await store.setSandboxRepos(A, "sbx-1", [{ repo: "nquandt/adoplus", baseBranch: "main" }, { repo: "nquandt/femur" }]);
    expect((await make(store, { currentSandboxId: "sbx-1" })).repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect((await make(store, { currentSandboxId: "sbx-1", mode: "terminal", nativeKey: "k1" })).repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    expect((await make(store, { currentSandboxId: "sbx-1", mode: "terminal", nativeKey: "k2", repos: [{ repo: "other/one" }] })).repos).toEqual(["other/one"]);
    // Another person's session on the same sandbox ID does not take them.
    expect((await make(store, { ownerUserId: B, currentSandboxId: "sbx-1", mode: "terminal", nativeKey: "k3" })).repos).toEqual([]);
  });

  test("the sandbox list fills the sessions of its owner that have no repository, and not the others", async () => {
    const store = await sqliteSessionStore();
    const empty = await make(store, { currentSandboxId: "sbx-2" });
    const full = await make(store, { currentSandboxId: "sbx-2", mode: "terminal", nativeKey: "k", repos: [{ repo: "keep/me" }] });
    const foreign = await make(store, { ownerUserId: B, currentSandboxId: "sbx-2", mode: "terminal", nativeKey: "kb" });
    expect(empty.repos).toEqual([]);
    expect(await store.setSandboxRepos(A, "sbx-2", [{ repo: "nquandt/adoplus" }])).toEqual([empty.id]);
    expect((await store.sessionById(empty.id))!.repos).toEqual(["nquandt/adoplus"]);
    expect((await store.sessionById(full.id))!.repos).toEqual(["keep/me"]);
    expect((await store.sessionById(foreign.id))!.repos).toEqual([]);
    expect(await store.setSandboxRepos(A, "sbx-2", [{ repo: "nquandt/adoplus" }])).toEqual([]);
  });

  test("the list of one person for a sandbox ID is not changed by another person", async () => {
    const store = await sqliteSessionStore();
    const mine = await make(store, { currentSandboxId: "sbx-own" });
    await store.setSandboxRepos(A, "sbx-own", [{ repo: "nquandt/adoplus" }]);
    await store.setSandboxRepos(B, "sbx-own", [{ repo: "evil/repo" }]);
    expect(await names(store, A, "sbx-own")).toEqual(["nquandt/adoplus"]);
    expect(await names(store, B, "sbx-own")).toEqual(["evil/repo"]);
    expect((await store.sessionById(mine.id))!.repos).toEqual(["nquandt/adoplus"]);
    expect(await store.chatSessionOnSandbox(B, "sbx-own")).toBeNull();
    expect(await store.chatSessionOnSandbox(A, "sbx-own")).toBe(mine.id);
  });

  test("a bridge report is display only: it is not in session_repositories and is not inherited", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-4" });
    expect(await store.reportSessionRepos(session.id, [{ repo: "a/one" }, { repo: "a/two" }])).toBe(true);
    // The session list shows it.
    // `repos` is the owner's list and stays empty; the report is a separate field that tells clients it is agent data.
    expect((await store.sessionById(session.id))!.repos).toEqual([]);
    expect((await store.sessionById(session.id))!.reportedRepos).toEqual(["a/one", "a/two"]);
    expect((await store.getSession(A, session.id))!.reportedRepos).toEqual(["a/one", "a/two"]);
    expect((await store.listSessions(A))[0]!.reportedRepos).toEqual(["a/one", "a/two"]);
    expect((await store.listSessions(A))[0]!.repos).toEqual([]);
    // The trusted tables do not have it (the GitHub authorization reads session_repositories).
    expect(await store.db.all("SELECT * FROM session_repositories")).toEqual([]);
    expect(await store.sandboxRepos(A, "sbx-4")).toEqual([]);
    // A later session on the sandbox does not take it.
    expect((await make(store, { currentSandboxId: "sbx-4", mode: "terminal", nativeKey: "t" })).repos).toEqual([]);
    // A second report replaces the first (R13: the bridge reports again at a turn end); the same list changes nothing.
    expect(await store.reportSessionRepos(session.id, [{ repo: "b/other" }])).toBe(true);
    expect((await store.sessionById(session.id))!.reportedRepos).toEqual(["b/other"]);
    expect(await store.reportSessionRepos(session.id, [{ repo: "b/other" }])).toBe(false);
    // An empty report (a turn end after the folder went away) empties the list.
    expect(await store.reportSessionRepos(session.id, [])).toBe(true);
    expect((await store.sessionById(session.id))!.reportedRepos).toEqual([]);
  });

  test("the repositories of the owner come first; a bridge report shows after them and never repeats them", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-6" });
    expect(await store.reportSessionRepos(session.id, [{ repo: "agent/claim" }])).toBe(true);
    await store.setSandboxRepos(A, "sbx-6", [{ repo: "nquandt/adoplus" }]);
    expect((await store.sessionById(session.id))!.repos).toEqual(["nquandt/adoplus"]);
    expect((await store.sessionById(session.id))!.reportedRepos).toEqual(["agent/claim"]);
    const owned = await make(store, { repos: [{ repo: "mine/repo" }] });
    expect(await store.reportSessionRepos(owned.id, [{ repo: "Mine/Repo" }, { repo: "agent/claim" }])).toBe(true);
    expect((await store.sessionById(owned.id))!.repos).toEqual(["mine/repo"]);
    expect((await store.sessionById(owned.id))!.reportedRepos).toEqual(["agent/claim"]);
    // The report never reaches the trusted table.
    expect((await store.db.all<{ repo: string }>("SELECT repo FROM session_repositories WHERE session_id = ?", owned.id)).map((row) => row.repo)).toEqual(["mine/repo"]);
  });

  test("a URL with a credential is stored as its key; a text that is no repository is dropped", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { repos: [{ repo: "https://x-access-token:ghs_SECRET@github.com/nquandt/adoplus.git" }, { repo: "nonsense" }, { repo: "git@github.com:nquandt/adoplus.git" }] });
    expect(session.repos).toEqual(["nquandt/adoplus"]);
    await store.setSandboxRepos(A, "sbx-5", [{ repo: "https://u:p@dev.azure.com/o/p/_git/r" }]);
    expect(await names(store, A, "sbx-5")).toEqual(["dev.azure.com/o/p/r"]);
    expect(JSON.stringify(await store.db.all("SELECT * FROM session_repositories"))).not.toMatch(/SECRET|@/);
  });

  test("two keys that differ in case are one repository", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { repos: [{ repo: "NQuandt/AdoPlus" }, { repo: "nquandt/adoplus" }, { repo: "nquandt/femur" }] });
    expect(session.repos).toEqual(["NQuandt/AdoPlus", "nquandt/femur"]);
  });

  test("the backfill: a sandbox takes the repositories of its old chat session, then fills the sessions without any; it can run again", async () => {
    const store = await sqliteSessionStore();
    // An old web clone session: it has rows in session_repositories, and the sandbox has no list.
    const chat = await make(store, { currentSandboxId: "sbx-3", repos: [{ repo: "nquandt/adoplus", baseBranch: "main" }] });
    const terminal = await make(store, { currentSandboxId: "sbx-3", mode: "terminal", nativeKey: "k" });
    await store.db.run("DELETE FROM session_repositories WHERE session_id = ?", terminal.id);
    await store.db.run("DELETE FROM sandbox_repositories");
    expect((await store.sessionById(terminal.id))!.repos).toEqual([]);
    const other = await make(store, { ownerUserId: B, currentSandboxId: "sbx-3", mode: "terminal", nativeKey: "kb" });
    expect(await store.backfillRepos()).toEqual([terminal.id]);
    expect(await names(store, A, "sbx-3")).toEqual(["nquandt/adoplus"]);
    expect(await names(store, B, "sbx-3")).toEqual([]);
    expect((await store.sessionById(chat.id))!.repos).toEqual(["nquandt/adoplus"]);
    expect((await store.sessionById(terminal.id))!.repos).toEqual(["nquandt/adoplus"]);
    expect((await store.sessionById(other.id))!.repos).toEqual([]);
    expect(await store.backfillRepos()).toEqual([]);
  });

  test("the backfill does not take a bridge report", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-7" });
    await store.reportSessionRepos(session.id, [{ repo: "agent/claim" }]);
    expect(await store.backfillRepos()).toEqual([]);
    expect(await store.sandboxRepos(A, "sbx-7")).toEqual([]);
  });

  test("fills that run at the same time do not fail or mix their rows", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-8" });
    const results = await Promise.all([
      store.reportSessionRepos(session.id, [{ repo: "a/one" }, { repo: "a/two" }]),
      store.reportSessionRepos(session.id, [{ repo: "b/one" }, { repo: "b/two" }]),
      store.setSandboxRepos(A, "sbx-8", [{ repo: "c/one" }]),
      store.setSandboxRepos(A, "sbx-8", [{ repo: "c/one" }]),
    ]);
    // Each report replaces the list under the lock of the session: the result is one of the two, never a mix.
    expect(results.slice(0, 2).filter(Boolean).length).toBeGreaterThanOrEqual(1);
    const seen = (await store.sessionById(session.id))!;
    expect(seen.repos).toEqual(["c/one"]);
    expect(seen.reportedRepos.length).toBe(2);
    expect(new Set(seen.reportedRepos.map((r) => r.split("/")[0])).size).toBe(1);
    expect(await names(store, A, "sbx-8")).toEqual(["c/one"]);
  });

  test("the backfill fills many sessions, in the order of their IDs", async () => {
    const store = await sqliteSessionStore();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await make(store, { currentSandboxId: "sbx-9", mode: "terminal", nativeKey: `n${i}` })).id);
    await store.db.run("DELETE FROM session_repositories");
    await store.db.run("DELETE FROM sandbox_repositories");
    await store.db.run("INSERT INTO sandbox_repositories (user_id, sandbox_id, position, repo) VALUES (?, ?, 0, ?)", A, "sbx-9", "nquandt/adoplus");
    expect(await store.backfillRepos()).toEqual([...ids].sort());
    for (const id of ids) expect((await store.getSession(A, id))?.repos).toEqual(["nquandt/adoplus"]);
  });

  test("two people can each have a chat session on a sandbox ID; one person cannot have two", async () => {
    const store = await sqliteSessionStore();
    const mine = await make(store, { currentSandboxId: "sbx-10" });
    const theirs = await make(store, { ownerUserId: B, currentSandboxId: "sbx-10" });
    expect(await store.chatSessionOnSandbox(A, "sbx-10")).toBe(mine.id);
    expect(await store.chatSessionOnSandbox(B, "sbx-10")).toBe(theirs.id);
    await expect(make(store, { currentSandboxId: "sbx-10" })).rejects.toThrow();
    // The old index (on the sandbox alone) is gone and the migration can run twice.
    const names = (await store.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'sessions_chat%'")).map((row) => row.name);
    expect(names).toEqual(["sessions_chat_owner_sandbox"]);
    await migrate(store.db as any);
    await migrate(store.db as any);
  });

  test("a capture with a remote URL stores its key", async () => {
    const store = await sqliteSessionStore();
    const made = await store.importPart(A, "t", { harness: "omp", nativeSessionId: "n-1", offset: 0, end: 0, events: [], repo: "https://tok@github.com/nquandt/adoplus.git" } as any);
    expect(made.session.repos).toEqual(["nquandt/adoplus"]);
  });
});

describe("the bridge report", () => {
  const folders = (): { root: string; cleanup: () => void } => {
    const root = mkdtempSync(join(tmpdir(), "sand-repos-"));
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  };

  test("discoverRepos reads the origin of each folder; a folder with no origin adds nothing", async () => {
    const { root, cleanup } = folders();
    try {
      for (const name of ["femur", "adoplus", "scratch", "notgit"]) mkdirSync(join(root, name));
      for (const name of ["femur", "adoplus", "scratch"]) mkdirSync(join(root, name, ".git"));
      const remotes: Record<string, string | null> = {
        adoplus: "https://x-access-token:ghs_SECRET@github.com/nquandt/adoplus.git",
        femur: "git@github.com:nquandt/femur.git",
        scratch: null,
      };
      const keys = await discoverRepos([root], async (folder) => remotes[folder.split(/[\\/]/).pop()!] ?? null);
      expect(keys.sort()).toEqual(["nquandt/adoplus", "nquandt/femur"]);
      expect(JSON.stringify(keys)).not.toContain("SECRET");
    } finally {
      cleanup();
    }
  });

  test("discoverRepos includes the root folder when it is a repository, and a missing folder is no error", async () => {
    const { root, cleanup } = folders();
    try {
      mkdirSync(join(root, ".git"));
      expect(await discoverRepos([root, join(root, "missing")], async () => "https://github.com/o/n.git")).toEqual(["o/n"]);
      expect(await discoverRepos([join(root, "missing")], async () => "https://github.com/o/n.git")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("discoverRepos runs in parallel and stops at its time budget; a slow folder adds nothing", async () => {
    const { root, cleanup } = folders();
    try {
      for (const name of ["fast", "slow"]) mkdirSync(join(root, name, ".git"), { recursive: true });
      // The slow folder never answers: only the time budget of discoverRepos (150 ms) ends the wait.
      const started = Date.now();
      const keys = await discoverRepos([root], async (folder) => (folder.endsWith("slow") ? await new Promise<string>(() => {}) : "https://github.com/o/Fast.git"), 150);
      expect(keys).toEqual(["o/Fast"]);
      expect(Date.now() - started).toBeLessThan(2000);
      // The same repository in two folders, in another case: one key.
      for (const name of ["x", "y"]) mkdirSync(join(root, name, ".git"), { recursive: true });
      expect(await discoverRepos([join(root, "x"), join(root, "y")], async (f) => (f.endsWith("x") ? "https://github.com/O/R.git" : "https://github.com/o/r.git"))).toEqual(["O/R"]);
    } finally {
      cleanup();
    }
  });

  test("readOrigin reads a real Git repository, and the key has no token", async () => {
    const { root, cleanup } = folders();
    try {
      const run = (args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { stdout: "ignore", stderr: "ignore" });
      run(["init", "--quiet"]);
      expect(await readOrigin(root)).toBeNull();
      run(["remote", "add", "origin", "https://x-access-token:ghs_SECRET@github.com/nquandt/adoplus.git"]);
      const url = await readOrigin(root);
      expect(repoKey(url)).toBe("nquandt/adoplus");
      expect(await discoverRepos([root])).toEqual(["nquandt/adoplus"]);
      expect(await readOrigin(join(root, "missing"))).toBeNull();
    } finally {
      cleanup();
    }
  });
});
