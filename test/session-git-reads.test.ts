import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sessionRepos, toSummary, type WireSession } from "@sand/client-core/wire.ts";
import { groupSessions, NO_REPO } from "@sand/ui-session/lib/grouping.ts";
import { AzureDevOpsHost } from "../src/control/azure-devops.ts";
import { gitReadKey, GitHubHost } from "../src/control/git.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { openStores, sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";

/**
 * R13 (docs/repositories-design.md, section 4): the repositories that the agent clones later. The Git proxy records
 * each `git-upload-pack` that worked as (person, sandbox, host, key); the open sessions of the person on the sandbox
 * get the key as "used"; the list order is owned, used, reported. Used keys are not grants.
 */

const A = "id-alice";
const B = "id-bob";

type Store = SessionStore;
const make = (store: Store, extra: object = {}) =>
  store.createSession({ ownerUserId: A, tenantId: "t", title: "s", harness: "omp", backend: "docker", mode: "chat", source: "bridge", ...extra } as any);

describe("the store of the Git reads", () => {
  test("the first read of a key is new and goes to the open sessions of the person on the sandbox; a later read only updates the time", async () => {
    let clock = "2026-12-08T10:00:00.000Z";
    const store = await sqliteSessionStore();
    (store as any).now = () => clock;
    const mine = await make(store, { currentSandboxId: "sbx-1" });
    const terminal = await make(store, { currentSandboxId: "sbx-1", mode: "terminal", nativeKey: "sandbox:sbx-1" });
    const archived = await make(store, { currentSandboxId: "sbx-1", mode: "terminal", nativeKey: "old" });
    await store.db.run("UPDATE sessions SET archived_at = ? WHERE id = ?", clock, archived.id);
    // Bob on another sandbox, Bob on the same sandbox ID, and Alice on another sandbox.
    const bobOther = await make(store, { ownerUserId: B, currentSandboxId: "sbx-2" });
    const bobSame = await make(store, { ownerUserId: B, currentSandboxId: "sbx-1" });
    const aliceOther = await make(store, { currentSandboxId: "sbx-3" });

    const first = await store.recordGitRead(A, "sbx-1", "github.com", "nquandt/sand");
    expect(first.first).toBe(true);
    expect([...first.sessions].sort()).toEqual([mine.id, terminal.id].sort());
    clock = "2026-12-08T11:00:00.000Z";
    // Again, and in another case: the same row.
    expect(await store.recordGitRead(A, "sbx-1", "github.com", "NQuandt/Sand")).toEqual({ first: false, sessions: [] });
    expect(await store.gitReads(A, "sbx-1")).toEqual([
      { host: "github.com", repo: "nquandt/sand", firstAt: "2026-12-08T10:00:00.000Z", lastAt: "2026-12-08T11:00:00.000Z" },
    ]);

    expect((await store.sessionById(mine.id))!.usedRepos).toEqual(["nquandt/sand"]);
    expect((await store.sessionById(terminal.id))!.usedRepos).toEqual(["nquandt/sand"]);
    expect((await store.listSessions(A)).find((s) => s.id === mine.id)!.usedRepos).toEqual(["nquandt/sand"]);
    // Not an archived session, never another person, never another sandbox.
    for (const id of [archived.id, bobOther.id, bobSame.id, aliceOther.id]) expect((await store.sessionById(id))!.usedRepos).toEqual([]);
    expect(await store.gitReads(B, "sbx-1")).toEqual([]);
    // Bob's read on his sandbox is his alone.
    expect((await store.recordGitRead(B, "sbx-2", "github.com", "bob/private")).sessions).toEqual([bobOther.id]);
    expect((await store.sessionById(mine.id))!.usedRepos).toEqual(["nquandt/sand"]);
    expect((await store.getSession(A, bobOther.id))).toBeNull();
  });

  test("used keys are not grants: not in the tables of the owner, and a new sandbox session does not inherit them as owned", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-4" });
    await store.recordGitRead(A, "sbx-4", "github.com", "nquandt/sand");
    expect((await store.sessionById(session.id))!.repos).toEqual([]);
    expect(await store.db.all("SELECT * FROM session_repositories")).toEqual([]);
    expect(await store.sandboxRepos(A, "sbx-4")).toEqual([]);
    // A session that starts later on the sandbox gets the key, as used.
    const later = await make(store, { currentSandboxId: "sbx-4", mode: "terminal", nativeKey: "later" });
    expect(later.repos).toEqual([]);
    expect(later.usedRepos).toEqual(["nquandt/sand"]);
    // A session that moves to the sandbox gets it too.
    const moved = await make(store, { currentSandboxId: "sbx-5", mode: "terminal", nativeKey: "moved" });
    await store.setRuntime(moved.id, { currentSandboxId: "sbx-4" });
    expect((await store.sessionById(moved.id))!.usedRepos).toEqual(["nquandt/sand"]);
  });

  test("keys only: a URL becomes its key, a text that is no key adds nothing", async () => {
    const store = await sqliteSessionStore();
    await make(store, { currentSandboxId: "sbx-6" });
    expect((await store.recordGitRead(A, "sbx-6", "github.com", "https://x-access-token:ghs_SECRET@github.com/nquandt/sand.git")).first).toBe(true);
    expect(await store.recordGitRead(A, "sbx-6", "github.com", "nonsense")).toEqual({ first: false, sessions: [] });
    expect((await store.gitReads(A, "sbx-6")).map((read) => read.repo)).toEqual(["nquandt/sand"]);
    expect(JSON.stringify(await store.db.all("SELECT * FROM sandbox_git_reads"))).not.toMatch(/SECRET|https|@/);
  });

  test("the order is owned, used, reported, each key once", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-7", repos: [{ repo: "mine/owned" }] });
    await store.reportSessionRepos(session.id, [{ repo: "agent/reported" }, { repo: "acme/used" }, { repo: "Mine/Owned" }]);
    await store.recordGitRead(A, "sbx-7", "github.com", "acme/used");
    await store.recordGitRead(A, "sbx-7", "github.com", "mine/owned");
    await store.recordGitRead(A, "sbx-7", "dev.azure.com", "dev.azure.com/acme/Platform/api");
    const seen = (await store.sessionById(session.id))!;
    expect(seen.repos).toEqual(["mine/owned"]);
    expect(seen.usedRepos).toEqual(["acme/used", "dev.azure.com/acme/Platform/api"]);
    expect(seen.reportedRepos).toEqual(["agent/reported"]);
  });

  test("a session keeps at most 20 used keys", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-8" });
    for (let i = 0; i < 25; i++) await store.recordGitRead(A, "sbx-8", "github.com", `o/r${i}`);
    expect((await store.sessionById(session.id))!.usedRepos.length).toBe(20);
    expect((await store.gitReads(A, "sbx-8")).length).toBe(25);
  });

  test("the delete of the sandbox removes its reads; its sessions keep their keys", async () => {
    const store = await sqliteSessionStore();
    const session = await make(store, { currentSandboxId: "sbx-9" });
    await store.recordGitRead(A, "sbx-9", "github.com", "nquandt/sand");
    await store.recordGitRead(B, "sbx-9", "github.com", "bob/tool");
    await store.detachSandbox(A, "sbx-9");
    expect(await store.gitReads(A, "sbx-9")).toEqual([]);
    expect((await store.gitReads(B, "sbx-9")).length).toBe(1);
    expect((await store.sessionById(session.id))!.usedRepos).toEqual(["nquandt/sand"]);
    // A new sandbox with the same ID starts with no reads: a new read is new again.
    expect((await store.recordGitRead(A, "sbx-9", "github.com", "nquandt/sand")).first).toBe(true);
  });

  test("the migration adds the tables to an existing database and keeps its data; it can run again", async () => {
    const db = openDatabase(":memory:");
    try {
      const old = await openStores({ read: () => db, write: async () => db });
      const session = await old.sessions.createSession({ ownerUserId: A, tenantId: "t", title: "old", harness: "omp", backend: "docker", mode: "chat", source: "bridge", currentSandboxId: "sbx-m", repos: [{ repo: "mine/owned" }] } as any);
      // The database of the version before: no table of R13.
      db.exec("DROP TABLE sandbox_git_reads");
      db.exec("DROP TABLE session_used_repositories");
      expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('sandbox_git_reads', 'session_used_repositories')").all()).toEqual([]);

      // The start of the new version on that database.
      const { sessions } = await openStores({ read: () => db, write: async () => db });
      expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('sandbox_git_reads', 'session_used_repositories') ORDER BY name").all())
        .toEqual([{ name: "sandbox_git_reads" }, { name: "session_used_repositories" }]);
      const kept = (await sessions.sessionById(session.id))!;
      expect(kept.title).toBe("old");
      expect(kept.repos).toEqual(["mine/owned"]);
      // No backfill: an existing session has no used key until a new read.
      expect(kept.usedRepos).toEqual([]);
      expect((await sessions.recordGitRead(A, "sbx-m", "github.com", "acme/new")).sessions).toEqual([session.id]);
      expect((await sessions.sessionById(session.id))!.usedRepos).toEqual(["acme/new"]);
      const again = await openStores({ read: () => db, write: async () => db });
      expect((await again.sessions.sessionById(session.id))!.usedRepos).toEqual(["acme/new"]);
    } finally {
      db.close();
    }
  });

  test("the key of a read of the proxy, for GitHub and Azure DevOps", () => {
    expect(gitReadKey("github.com", "nquandt/sand.git")).toBe("nquandt/sand");
    expect(gitReadKey("github.com", "nquandt/sand")).toBe("nquandt/sand");
    expect(gitReadKey("ghe.example.com", "org/repo.git")).toBe("ghe.example.com/org/repo");
    expect(gitReadKey("dev.azure.com", "acme/Platform/_git/api")).toBe("dev.azure.com/acme/Platform/api");
    expect(gitReadKey("dev.azure.com", "acme/_git/api")).toBe("dev.azure.com/acme/api/api");
    expect(gitReadKey("dev.azure.com", "acme/My%20Project/_git/api")).toBe("dev.azure.com/acme/My Project/api");
  });
});

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

describe("the Git proxy records the reads that worked", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  const seen: string[] = [];
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  const tokens: Record<string, string> = {};

  beforeAll(() => {
    // A copy of the Git host: the path says the answer. No `git` program and no network: the proxy only passes bytes.
    upstream = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push(`${request.method} ${path}`);
        if (path.includes("/missing")) return new Response("Not Found", { status: 404 });
        if (path.includes("/denied")) return new Response("", { status: 403 });
        if (path.includes("/unauthorized")) return new Response("", { status: 401, headers: { "www-authenticate": "Basic" } });
        if (path.includes("/broken")) return new Response("", { status: 500 });
        const service = path.endsWith("/info/refs") ? "git-upload-pack-advertisement" : `${path.split("/").pop()}-result`;
        return new Response("0000", { headers: { "content-type": `application/x-${service}` } });
      },
    });
  });
  afterAll(() => upstream.stop(true));

  beforeEach(async () => {
    seen.length = 0;
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    const sealer = await AesSealer.fromBase64(AesSealer.newKey());
    const origin = `http://localhost:${upstream.port}`;
    service = new ControlPlane({
      store,
      sessions,
      verifier,
      allowedUsers: new Set([A, B]),
      sealer,
      providers: [],
      gitHosts: [
        new GitHubHost({ clientId: "app", host: "github.com", upstream: origin }),
        new AzureDevOpsHost({ tenantId: "t", clientId: "c", assertion: async () => "x", organizations: ["acme"], upstream: origin }),
      ],
    });
    for (const [user, sandbox] of [[A, "sbx-a"], [B, "sbx-b"]] as const) {
      await store.upsertUser({ id: user, tenant: "t", login: `${user}@example.test` });
      for (const [provider, login] of [["github", { access: "gh" }], ["azure-devops", { access: "ado", refresh: "r", expires: Date.now() + 3_600_000, via: "obo" }]] as const) {
        await store.putCredential({
          userId: user, provider, sealed: await sealer.seal(JSON.stringify(login), `${user}/${provider}`), status: "ok", refreshAt: null, lastError: null,
          updatedAt: new Date().toISOString(),
        });
      }
      const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
      await store.putSandboxToken({ hash: await hashToken(token), userId: user, sandboxId: sandbox, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
      tokens[sandbox] = token;
    }
  });

  const git = (sandbox: string, path: string, operation = "git-upload-pack") =>
    service.fetch(new Request(`http://control.test/git/${path}/${operation}${operation === "info/refs" ? "?service=git-upload-pack" : ""}`, {
      method: operation === "info/refs" ? "GET" : "POST",
      headers: { authorization: `Basic ${Buffer.from(`sand:${tokens[sandbox] ?? "sbt_wrong"}`).toString("base64")}`, "content-type": "application/x-git-upload-pack-request" },
      body: operation === "info/refs" ? undefined : "0000",
    }));
  const fetches = async () => (await store.listAudit(100)).filter((entry) => entry.action === "git.fetch");
  const chat = (owner: string, sandbox: string) =>
    sessions.createSession({ ownerUserId: owner, tenantId: "t", title: "s", harness: "omp", backend: "docker", mode: "chat", source: "bridge", currentSandboxId: sandbox } as any);

  test("a session with no repository: a clone through the proxy moves it to the group of the repository", async () => {
    const session = await chat(A, "sbx-a");
    const bob = await chat(B, "sbx-b");
    const group = async (owner: string, id: string) => {
      const list = await sessions.listSessions(owner);
      const { groups } = groupSessions(list.map((s) => toSummary(s as unknown as WireSession)), "repo");
      return groups.find((g) => g.sessions.some((s) => s.id === id))!.key;
    };
    expect(await group(A, session.id)).toBe(NO_REPO);

    expect((await git("sbx-a", "github.com/nquandt/sand.git", "info/refs")).status).toBe(200);
    // `info/refs` alone (ls-remote) is not a read.
    expect(await sessions.gitReads(A, "sbx-a")).toEqual([]);
    const answer = await git("sbx-a", "github.com/nquandt/sand.git");
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("0000");
    expect(await group(A, session.id)).toBe("nquandt/sand");
    expect((await sessions.sessionById(session.id))!.usedRepos).toEqual(["nquandt/sand"]);
    // The session of another person on another sandbox never sees it.
    expect((await sessions.sessionById(bob.id))!.usedRepos).toEqual([]);
    expect(await group(B, bob.id)).toBe(NO_REPO);
  });

  test("Azure DevOps: every URL form of a repository is one key", async () => {
    const session = await chat(A, "sbx-a");
    expect((await git("sbx-a", "dev.azure.com/acme/Platform/_git/api")).status).toBe(200);
    expect((await git("sbx-a", "dev.azure.com/acme/ssh/Platform/api")).status).toBe(200);
    expect((await git("sbx-a", "dev.azure.com/acme/_git/tools")).status).toBe(200);
    expect(seen).toContain("POST /acme/Platform/_git/api/git-upload-pack");
    expect((await sessions.sessionById(session.id))!.usedRepos).toEqual(["dev.azure.com/acme/Platform/api", "dev.azure.com/acme/tools/tools"]);
    expect((await fetches()).map((entry) => entry.detail.repository).sort()).toEqual(["dev.azure.com/acme/Platform/api", "dev.azure.com/acme/tools/tools"]);
  });

  test("only a read that worked: 401, 403, 404, 500, a bad sandbox token and a push record nothing", async () => {
    const session = await chat(A, "sbx-a");
    expect((await git("sbx-a", "github.com/org/missing.git")).status).toBe(404);
    expect((await git("sbx-a", "github.com/org/denied.git")).status).toBe(403);
    expect((await git("sbx-a", "github.com/org/unauthorized.git")).status).toBe(403);
    expect((await git("sbx-a", "github.com/org/broken.git")).status).toBe(500);
    expect((await git("sbx-wrong", "github.com/org/ok.git")).status).toBe(401);
    // A Git host that the proxy does not have.
    expect((await git("sbx-a", "gitlab.com/org/ok.git")).status).toBe(404);
    expect(await sessions.gitReads(A, "sbx-a")).toEqual([]);
    expect((await sessions.sessionById(session.id))!.usedRepos).toEqual([]);
    expect(await fetches()).toEqual([]);
  });

  test("the first read writes one audit record git.fetch, with the key and never the token", async () => {
    await chat(A, "sbx-a");
    for (let i = 0; i < 3; i++) expect((await git("sbx-a", "github.com/nquandt/sand.git")).status).toBe(200);
    expect((await git("sbx-a", "github.com/NQuandt/Sand")).status).toBe(200);
    expect(await fetches()).toEqual([
      expect.objectContaining({ actor: "sandbox:sbx-a", detail: { host: "github.com", repository: "nquandt/sand", sandboxId: "sbx-a", credential: "login" } }),
    ]);
    expect((await sessions.gitReads(A, "sbx-a")).length).toBe(1);
    const text = JSON.stringify([await store.listAudit(100), await sessions.db.all("SELECT * FROM sandbox_git_reads")]);
    expect(text).not.toContain(tokens["sbx-a"]!);
    expect(text).not.toContain("Basic");
    // Another sandbox of another person: its own row and its own audit record.
    expect((await git("sbx-b", "github.com/nquandt/sand.git")).status).toBe(200);
    expect((await fetches()).length).toBe(2);
    expect(await sessions.gitReads(B, "sbx-b")).toEqual([expect.objectContaining({ repo: "nquandt/sand" })]);
  });

  test("a used key is not a grant: the session API keeps it apart from the repositories of the owner", async () => {
    const session = await chat(A, "sbx-a");
    await git("sbx-a", "github.com/nquandt/sand.git");
    const answer = await service.fetch(new Request(`http://control.test/v1/sessions/${session.id}`, { headers: { authorization: "Bearer alice" } }));
    const body = (await answer.json()) as any;
    expect(body.session.repos).toEqual([]);
    expect(body.session.usedRepos).toEqual(["nquandt/sand"]);
    expect(await sessions.sandboxRepos(A, "sbx-a")).toEqual([]);
    expect(await sessions.db.all("SELECT * FROM session_repositories")).toEqual([]);
  });
});

describe("PATCH /v1/sessions/{id} with repos", () => {
  let service: ControlPlane;
  let sessions: SessionStore;

  beforeEach(async () => {
    sessions = await sqliteSessionStore();
    service = new ControlPlane({ store: new SqliteStore(), sessions, verifier, allowedUsers: new Set([A, B]), sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [] });
  });

  const patch = async (id: string, body: unknown, token = "alice") => {
    const answer = await service.fetch(new Request(`http://control.test/v1/sessions/${id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };

  test("the owner adds keys by hand: they become repositories of the owner, after the ones the session has", async () => {
    const session = await make(sessions, { repos: [{ repo: "mine/first" }] });
    const answer = await patch(session.id, { repos: ["acme/api", "https://u:SECRETTOKEN@github.com/acme/web.git", "Mine/First", "acme/api"] });
    expect(answer.status).toBe(200);
    expect(answer.body.session.repos).toEqual(["mine/first", "acme/api", "acme/web"]);
    // Again: nothing new.
    expect((await patch(session.id, { repos: ["acme/web"] })).body.session.repos).toEqual(["mine/first", "acme/api", "acme/web"]);
    // Keys only, also in the events.
    expect(JSON.stringify(await sessions.eventsAfter(session.id, 0, 1000))).not.toContain("SECRETTOKEN");
    expect(JSON.stringify(await sessions.db.all("SELECT * FROM session_repositories"))).not.toContain("SECRETTOKEN");
    // A used key that the owner adds moves to the owned list.
    await sessions.setRuntime(session.id, { currentSandboxId: "sbx-p" });
    await sessions.recordGitRead(A, "sbx-p", "github.com", "acme/used");
    expect((await sessions.sessionById(session.id))!.usedRepos).toEqual(["acme/used"]);
    const moved = (await patch(session.id, { repos: ["acme/used"] })).body.session;
    expect(moved.repos).toEqual(["mine/first", "acme/api", "acme/web", "acme/used"]);
    expect(moved.usedRepos).toEqual([]);
  });

  test("validation: no key, too many, an empty list, another person's session", async () => {
    const session = await make(sessions);
    expect((await patch(session.id, { repos: ["nonsense"] })).status).toBe(400);
    expect((await patch(session.id, { repos: [] })).status).toBe(400);
    expect((await patch(session.id, { repos: "acme/api" })).status).toBe(400);
    expect((await patch(session.id, { repos: Array.from({ length: 21 }, (_, i) => `o/r${i}`) })).status).toBe(400);
    expect((await patch(session.id, { repos: Array.from({ length: 20 }, (_, i) => `o/r${i}`) })).status).toBe(200);
    expect((await patch(session.id, { repos: ["o/one-more"] })).status).toBe(400);
    expect((await patch(session.id, { repos: ["o/r0"] })).status).toBe(200);
    expect((await patch(session.id, { repos: ["acme/api"] }, "bob")).status).toBe(404);
    // A title change alone still works, and keeps the repositories.
    const titled = await patch(session.id, { title: "new" });
    expect(titled.status).toBe(200);
    expect(titled.body.session.repos.length).toBe(20);
  });
});

describe("the web list", () => {
  test("the repositories of a session in order: owned, used, reported, each once", () => {
    expect(sessionRepos({ repos: ["mine/a"], usedRepos: ["acme/b", "MINE/A"], reportedRepos: ["acme/b", "agent/c"] })).toEqual(["mine/a", "acme/b", "agent/c"]);
    // An older control plane has no usedRepos.
    expect(sessionRepos({ repos: [], reportedRepos: ["agent/c"] })).toEqual(["agent/c"]);
    const wire = (over: Partial<WireSession>): WireSession => ({
      id: "s1", projectId: "p", title: "t", ownerUserId: A, visibility: "private", mode: "chat", source: "bridge", harness: "omp", status: "idle",
      statusVersion: 1, attention: "none", currentSandboxId: "sbx", backend: "docker", capabilities: [], lastSeq: 0, lastReadSeq: 0,
      createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:00:00Z", archivedAt: null, ...over,
    } as WireSession);
    // A used key groups the session; the owner's key comes first. The same time: the groups sort by the repository name.
    const { groups } = groupSessions([
      toSummary(wire({ id: "used", usedRepos: ["acme/b"], reportedRepos: ["agent/c"] })),
      toSummary(wire({ id: "owned", repos: ["mine/a"], usedRepos: ["acme/b"] })),
      toSummary(wire({ id: "none" })),
    ], "repo");
    expect(groups.map((g) => [g.key, g.sessions.map((s) => s.id)])).toEqual([["mine/a", ["owned"]], ["acme/b", ["used"]], [NO_REPO, ["none"]]]);
  });
});
