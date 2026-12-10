import { describe, expect, test } from "bun:test";
import { cleanRepoKey, isRepoKey, repoKey } from "../src/contract/repo.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";

/**
 * In a sandbox, the gitconfig rewrites a Git host URL to the Git proxy (`<proxy>/git/<host>/...`), so the origin
 * that the bridge and the CLI read is the proxy URL. The key is the key of the repository, not of the proxy.
 */
describe("repoKey: the Git proxy form", () => {
  test("Docker with the credentials outside: http://sand-proxy:3128/git/<host>/...", () => {
    expect(repoKey("http://sand-proxy:3128/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(repoKey("http://sand-proxy:3128/git/github.com/nquandt/platform.git")).toBe("nquandt/platform");
    expect(repoKey("http://sand-proxy:3128/git/github.com/nquandt/platform/")).toBe("nquandt/platform");
    expect(repoKey("http://sand-proxy:3128/git/GitHub.com/NQuandt/Platform")).toBe("NQuandt/Platform");
  });

  test("the control plane (Azure, or credentials inside): https://<control>/git/<host>/..., also under a path", () => {
    expect(repoKey("https://sand.example.com/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(repoKey("https://sand.example.com:8443/git/github.com/nquandt/platform.git")).toBe("nquandt/platform");
    expect(repoKey("https://sand.example.com/sand/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(repoKey("http://localhost:8787/git/github.com/nquandt/platform")).toBe("nquandt/platform");
  });

  test("Azure DevOps through the proxy: every rewrite path gives the key of the repository", () => {
    for (const url of [
      "http://sand-proxy:3128/git/dev.azure.com/acme/Platform/_git/api",
      "https://sand.example.com/git/dev.azure.com/acme/Platform/_git/api.git",
      // The SSH rewrite: dev.azure.com/<org>/ssh/<project>/<repo> (src/control/azure-devops.ts).
      "http://sand-proxy:3128/git/dev.azure.com/acme/ssh/Platform/api",
    ]) {
      expect(repoKey(url)).toBe("dev.azure.com/acme/Platform/api");
    }
    expect(repoKey("http://sand-proxy:3128/git/dev.azure.com/acme/My%20Project/_git/api")).toBe("dev.azure.com/acme/My Project/api");
    expect(repoKey("http://sand-proxy:3128/git/dev.azure.com/acme/_git/api")).toBe("dev.azure.com/acme/api/api");
  });

  test("a credential in a proxy URL is dropped", () => {
    for (const url of [
      "http://sand:tok_SECRET@sand-proxy:3128/git/github.com/nquandt/platform",
      "https://x-access-token:ghs_SECRET@sand.example.com/git/github.com/nquandt/platform.git",
      "https://user:pat_SECRET@sand.example.com/git/dev.azure.com/acme/Platform/_git/api",
    ]) {
      const key = repoKey(url)!;
      expect(key).not.toBeNull();
      expect(key).not.toMatch(/SECRET|@|:|sand/);
    }
  });

  test("a proxy path that is no repository gives no key (not the key of the proxy)", () => {
    for (const url of [
      "http://sand-proxy:3128/git/github.com/onlyowner",
      "http://sand-proxy:3128/git/github.com/a/b/c",
      "http://sand-proxy:3128/git/github.com",
      "http://sand-proxy:3128/git/dev.azure.com/acme/Platform",
    ]) {
      expect(repoKey(url)).toBeNull();
    }
  });

  test("another host keeps its key: a group named git, a git segment before a host that the proxy does not serve", () => {
    expect(repoKey("https://gitlab.example.com/git/tools/name.git")).toBe("gitlab.example.com/git/tools/name");
    expect(repoKey("https://gitlab.example.com/group/git/name")).toBe("gitlab.example.com/group/git/name");
    expect(repoKey("https://gitlab.example.com/git/gitlab.com/name")).toBe("gitlab.example.com/git/gitlab.com/name");
    expect(repoKey("git@git.example.com:git/name.git")).toBe("git.example.com/git/name");
  });

  test("a Git host is never read as a proxy: github.com/git/github.com is the repository github.com of the owner git", () => {
    expect(repoKey("https://github.com/git/github.com")).toBe("git/github.com");
    expect(repoKey("https://github.com/git/github.com.git")).toBe("git/github.com");
  });
});

describe("cleanRepoKey: a key in the old proxy form", () => {
  test("becomes the key of the repository", () => {
    expect(cleanRepoKey("sand-proxy/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(cleanRepoKey("sand.example.com/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(cleanRepoKey("sand.example.com/sand/git/github.com/nquandt/platform")).toBe("nquandt/platform");
    expect(cleanRepoKey("sand-proxy/git/dev.azure.com/acme/Platform/_git/api")).toBe("dev.azure.com/acme/Platform/api");
    expect(cleanRepoKey("sand-proxy/git/dev.azure.com/acme/ssh/Platform/api")).toBe("dev.azure.com/acme/Platform/api");
  });

  test("a proxy URL with a credential becomes the key, with no credential", () => {
    expect(cleanRepoKey("http://sand:tok_SECRET@sand-proxy:3128/git/github.com/nquandt/platform.git")).toBe("nquandt/platform");
  });

  test("other keys stay as they are", () => {
    for (const key of [
      "nquandt/platform",
      "git/github.com",
      "dev.azure.com/acme/Platform/api",
      "gitlab.example.com/git/tools/name",
      "gitlab.example.com/group/git/name",
      "sand-proxy/git/gitlab.com/name",
    ]) {
      expect(isRepoKey(key)).toBe(true);
      expect(cleanRepoKey(key)).toBe(key);
    }
  });

  test("a stored proxy key that is no repository is no key", () => {
    expect(cleanRepoKey("sand-proxy/git/github.com/a/b/c")).toBeNull();
  });
});

describe("the session store: keys stored in the old proxy form", () => {
  const A = "user-a";
  type Store = Awaited<ReturnType<typeof sqliteSessionStore>>;
  const make = (store: Store, extra: object = {}) =>
    store.createSession({ ownerUserId: A, tenantId: "t", title: "s", harness: "omp", backend: "docker", mode: "chat", source: "bridge", ...extra } as any);

  test("a new write stores the key of the repository", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-1" });
    expect(await store.reportSessionRepos(session.id, [{ repo: "http://sand-proxy:3128/git/github.com/nquandt/platform" }])).toBe(true);
    expect(await store.db.all("SELECT repo FROM session_reported_repositories")).toEqual([{ repo: "nquandt/platform" }]);
    expect((await store.sessionById(session.id))!.reportedRepos).toEqual(["nquandt/platform"]);
  });

  test("an old row reads as the key of the repository, with no migration, and with no repeat", async () => {
    const store = await sqliteSessionStore();
    const reported = await make(store, { currentSandboxId: "sbx-2" });
    // Rows as an older version wrote them.
    await store.db.run("INSERT INTO session_reported_repositories (session_id, position, repo) VALUES (?, 0, ?)", reported.id, "sand-proxy/git/github.com/nquandt/platform");
    await store.db.run("INSERT INTO session_reported_repositories (session_id, position, repo) VALUES (?, 1, ?)", reported.id, "nquandt/platform");
    expect((await store.sessionById(reported.id))!.reportedRepos).toEqual(["nquandt/platform"]);
    expect((await store.listSessions(A)).find((s) => s.id === reported.id)!.reportedRepos).toEqual(["nquandt/platform"]);

    const owned = await make(store, { currentSandboxId: "sbx-3", mode: "terminal", nativeKey: "t" });
    await store.db.run("INSERT INTO session_repositories (session_id, position, repo) VALUES (?, 0, ?)", owned.id, "sand-proxy/git/github.com/nquandt/platform");
    expect((await store.getSession(A, owned.id))!.repos).toEqual(["nquandt/platform"]);

    await store.db.run("INSERT INTO sandbox_repositories (user_id, sandbox_id, position, repo) VALUES (?, ?, 0, ?)", A, "sbx-4", "sand.example.com/git/github.com/nquandt/platform");
    expect((await store.sandboxRepos(A, "sbx-4")).map((r) => r.repo)).toEqual(["nquandt/platform"]);
    // A new session on the sandbox inherits the key of the repository.
    expect((await make(store, { currentSandboxId: "sbx-4" })).repos).toEqual(["nquandt/platform"]);
    // The rows themselves are not changed.
    expect(await store.db.all("SELECT repo FROM session_repositories WHERE session_id = ?", owned.id)).toEqual([{ repo: "sand-proxy/git/github.com/nquandt/platform" }]);
  });
});
