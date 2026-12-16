import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { GitHubHost } from "../src/control/git.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { AzureDevOpsHost } from "../src/control/azure-devops.ts";
import { CLONE_PRELUDE } from "../src/contract/repo-spec.ts";
import { NETWORK_UNREACHABLE_EXIT, NETWORK_UNRESOLVED_EXIT, NETWORK_WAIT_MS, NETWORK_WAIT_SCRIPT, type NetworkWait } from "../src/contract/sandbox-network.ts";
import { bridgeStartArgv, ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";
import { parseGitRepositories, type GitRepositories } from "@sand/repo-key/pattern";

/** Repositories (docs/web.md): the list from the GitHub login of the person, and the clone before the agent starts. */

const HOST = "github.test";
let github: ReturnType<typeof Bun.serve>;
const seen: { auth: string | null; page: string | null }[] = [];
let userCalls = 0;
const gitRequests: { auth: string | null; path: string }[] = [];
/** The checks that reach the fake Azure DevOps (under /ado): the path and the Authorization header. */
const adoRequests: { auth: string | null; path: string }[] = [];

beforeAll(() => {
  github = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const ado = /^\/ado\/(.+)\/info\/refs$/.exec(url.pathname);
      if (ado) {
        adoRequests.push({ auth: request.headers.get("authorization"), path: ado[1]! });
        if (request.headers.get("authorization") !== "Bearer ado-access") return new Response("unauthorized", { status: 401 });
        if (!ado[1]!.includes("/_git/")) return new Response("not found", { status: 404 });
        return new Response("# service=git-upload-pack\n001e# refs/heads/develop symref=HEAD:refs/heads/develop\n0000");
      }
      if (url.pathname === "/api/v3/user") {
        userCalls++;
        if (request.headers.get("authorization") !== "Bearer gh-access") return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json({ id: 42, login: "alice-gh", name: "Alice Example", email: "private@example.test" });
      }
      const gitPath = /^\/(.+)\/info\/refs$/.exec(url.pathname);
      if (gitPath) {
        gitRequests.push({ auth: request.headers.get("authorization"), path: gitPath[1]! });
        if (gitPath[1]!.endsWith("/unavailable")) return new Response("unavailable", { status: 503 });
        if (gitPath[1]!.endsWith("/gone")) return new Response("not found", { status: 404 });
        if (request.headers.get("authorization") !== `Basic ${Buffer.from("x-access-token:gh-access").toString("base64")}`) {
          return new Response("unauthorized", { status: 401 });
        }
        return new Response("# service=git-upload-pack\n001e# refs/heads/trunk symref=HEAD:refs/heads/trunk\n0000");
      }
      if (url.pathname !== "/api/v3/user/repos") return new Response("not found", { status: 404 });
      seen.push({ auth: request.headers.get("authorization"), page: url.searchParams.get("page") });
      if (request.headers.get("authorization") !== "Bearer gh-access") return Response.json({ message: "Bad credentials" }, { status: 401 });
      // Page 1 is full (100 items), page 2 has the rest: the client must read two pages.
      const page = Number(url.searchParams.get("page"));
      const items = page === 1
        ? Array.from({ length: 100 }, (_, i) => ({ full_name: `org/repo-${i}`, private: i === 0, pushed_at: "2026-11-01T00:00:00Z" }))
        : [{ full_name: "org/last", private: false, pushed_at: null }, { full_name: "bad name", private: false }];
      return Response.json(items);
    },
  });
});
afterAll(() => github.stop(true));

class CloningCloud extends FakeBackend {
  clones: string[][] = [];
  failRepo: string | null = null;
  /** The network waits: the arguments after the script, and the exec time-out. */
  networkWaits: { args: string[]; timeoutMs: number | undefined }[] = [];
  /** The exit code of the network wait (0: ready; NETWORK_UNRESOLVED_EXIT: the time-out). */
  networkExit = 0;
  /** Set: the exec of the network wait throws this error (an error of the exec API of the backend). */
  networkThrows: Error | null = null;
  /** The order of the network waits and the clones. */
  order: string[] = [];
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    const empty = new Uint8Array();
    if (request.argv[0] === "sh" && request.argv[2] === NETWORK_WAIT_SCRIPT) {
      this.networkWaits.push({ args: request.argv.slice(4), timeoutMs: request.timeoutMs });
      this.order.push("network");
      if (this.networkThrows) throw this.networkThrows;
      return { exitCode: this.networkExit, stdout: empty, stderr: empty };
    }
    if (request.argv[0] === "sh" && request.argv[2] === CLONE_PRELUDE) this.order.push("clone");
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${"ab".repeat(32)}\n`), stderr: empty };
    }
    if (request.argv[0] === "sh" && request.argv[2] === CLONE_PRELUDE) {
      this.clones.push(request.argv.slice(4));
      if (this.failRepo && request.argv.some((item) => item.includes(this.failRepo!))) {
        return { exitCode: 128, stdout: empty, stderr: new TextEncoder().encode("Cloning into 'x'...\nfatal: repository not found\n") };
      }
      return { exitCode: 0, stdout: empty, stderr: empty };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: empty, stderr: empty };
    return super.exec(placement, request);
  }
}

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

async function setup(options: { login?: boolean; git?: boolean; ado?: boolean; adoLogin?: boolean; gitRepositories?: GitRepositories; networkWait?: NetworkWait } = {}) {
  const link = new FakeLink();
  const cloud = new CloningCloud({ kind: "azure" });
  const store = new SqliteStore();
  const sealer = await AesSealer.fromBase64(AesSealer.newKey());
  const upstream = `http://localhost:${github.port}`;
  const service = new ControlPlane({
    store,
    sessions: await sqliteSessionStore(),
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer,
    providers: [],
    gitHosts: [
      ...(options.git === false ? [] : [new GitHubHost({ clientId: "app", host: HOST, upstream })]),
      ...(options.ado ? [new AzureDevOpsHost({
        tenantId: "t", clientId: "api", assertion: async () => "assertion", organizations: ["Contoso"], upstream: `${upstream}/ado`,
      })] : []),
    ],
    cloud,
    cloudLocation: "testregion",
    ...(options.gitRepositories ? { gitRepositories: options.gitRepositories } : {}),
    ...(options.networkWait ? { sandboxNetworkWait: options.networkWait } : {}),
    linkEndpoint: link.endpoint,
    link,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };
  await call("GET", "/v1/sandboxes"); // Makes the user record.
  if (options.login !== false) {
    await store.putCredential({
      userId: "id-alice",
      provider: "github",
      sealed: await sealer.seal(JSON.stringify({ access: "gh-access" }), "id-alice/github"),
      status: "ok",
      refreshAt: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    });
  }
  if (options.ado && options.adoLogin !== false) {
    await store.putCredential({
      userId: "id-alice",
      provider: "azure-devops",
      sealed: await sealer.seal(JSON.stringify({ access: "ado-access", refresh: "r", expires: Date.parse("2999-01-01"), via: "obo" }), "id-alice/azure-devops"),
      status: "ok",
      refreshAt: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    });
  }
  const notices = async (id: string) =>
    ((await call("GET", `/v1/sessions/${id}`)).body.items as any[])
      .filter((entry) => entry.item.kind === "notice")
      .map((entry) => [entry.item.level, entry.item.text]);
  /** All background work of the control plane is done (the start of a new sandbox). */
  const settled = () => service.sessions!.settled();
  return { link, cloud, call, notices, settled };
}


test("GET /v1/repositories lists the repositories of the GitHub login, two pages", async () => {
  const { call } = await setup();
  seen.length = 0;
  const answer = await call("GET", "/v1/repositories");
  expect(answer.status).toBe(200);
  expect(answer.body.host).toBe(HOST);
  expect(answer.body.login).toBe("ok");
  const names = (answer.body.repositories as any[]).map((r) => r.fullName);
  expect(names.length).toBe(101);
  expect(names[0]).toBe("org/repo-0");
  expect(names.at(-1)).toBe("org/last");
  expect(answer.body.repositories[0]).toEqual({ fullName: "org/repo-0", private: true, pushedAt: "2026-11-01T00:00:00Z" });
  expect(seen).toEqual([{ auth: "Bearer gh-access", page: "1" }, { auth: "Bearer gh-access", page: "2" }]);
  expect(JSON.stringify(answer.body)).not.toContain("gh-access");
});

test("GET /v1/repositories with no login or no Git host gives an empty list", async () => {
  expect((await (await setup({ login: false })).call("GET", "/v1/repositories")).body).toEqual({ host: HOST, login: "missing", repositories: [] });
  expect((await (await setup({ git: false })).call("GET", "/v1/repositories")).body).toEqual({ host: null, login: "missing", repositories: [] });
});

test("repository checks use the person's Git login, normalize the key, return the default branch, and cache briefly", async () => {
  const { call } = await setup();
  gitRequests.length = 0;
  const path = "/v1/repositories/check?repo=" + encodeURIComponent("https://discarded-user@github.test/org/project.git");
  const first = await call("GET", path);
  const second = await call("GET", path);
  expect(first).toMatchObject({
    status: 200,
    body: { repo: `${HOST}/org/project`, host: HOST, login: "ok", reachable: true, defaultBranch: "trunk", cloneUrl: `https://${HOST}/org/project.git` },
  });
  expect(second.body).toEqual(first.body);
  expect(JSON.stringify(first.body)).not.toContain("gh-access");
  expect(gitRequests).toEqual([{
    auth: `Basic ${Buffer.from("x-access-token:gh-access").toString("base64")}`,
    path: "org/project",
  }]);
});

test("repository checks report missing login, unsupported host, inaccessible repository, and host failure distinctly", async () => {
  const noLogin = await setup({ login: false });
  const noLoginResult = await noLogin.call("GET", "/v1/repositories/check?repo=org%2Frepo");
  expect(noLoginResult.body).toEqual({
    repo: "org/repo", host: HOST, login: "missing", reachable: false, defaultBranch: null, cloneUrl: `https://${HOST}/org/repo.git`,
  });
  const noAdapter = await setup({ git: false });
  const noAdapterResult = await noAdapter.call("GET", "/v1/repositories/check?repo=gitlab.example%2Fgroup%2Frepo");
  expect(noAdapterResult.body).toEqual({
    repo: "gitlab.example/group/repo", host: null, login: "missing", reachable: false, defaultBranch: null, cloneUrl: null,
  });

  const { call } = await setup();
  const gone = await call("GET", "/v1/repositories/check?repo=" + encodeURIComponent(`https://${HOST}/org/gone.git`));
  expect(gone).toEqual({ status: 200, body: { repo: `${HOST}/org/gone`, host: HOST, login: "ok", reachable: false, defaultBranch: null, cloneUrl: `https://${HOST}/org/gone.git` } });
  const unavailable = await call("GET", "/v1/repositories/check?repo=" + encodeURIComponent(`https://${HOST}/org/unavailable.git`));
  expect(unavailable.status).toBe(502);
  expect(unavailable.body.error).toEqual({ code: "host_unavailable", message: "the Git host is unavailable" });
  expect(JSON.stringify(unavailable.body)).not.toContain("gh-access");
  expect(JSON.stringify([noLoginResult.body, noAdapterResult.body, gone.body, unavailable.body])).not.toContain("gh-access");
});
 

test("a new sandbox clones the repositories before the agent starts; a failed clone shows, and the agent starts", async () => {
  const { link, cloud, call, notices, settled } = await setup();
  cloud.failRepo = "org/gone";
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "Fix the build", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/gone" }],
  });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  expect(link.runs).toEqual([bridgeStartArgv(id, "omp")]);
  expect(cloud.clones).toEqual([
    ["git", "clone", "--quiet", "--", `https://${HOST}/org/app.git`, "app"],
    ["git", "clone", "--quiet", "--", `https://${HOST}/org/gone.git`, "gone"],
  ]);
  expect(await notices(id)).toEqual([
    ["info", "Making the sandbox fix-the-build."],
    ["info", "Cloning org/app."],
    ["info", "Cloning org/gone."],
    ["error", "The clone of org/gone failed: fatal: repository not found"],
  ]);
});

test("the network wait runs once before the first clone, for the host of the control plane, with the default bound", async () => {
  const { cloud, call, settled } = await setup();
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/lib" }],
  });
  expect(made.status).toBe(201);
  await settled();
  expect(cloud.order).toEqual(["network", "clone", "clone"]);
  // The host and the URL of the origin (the Git proxy of the gitconfig), the bound in seconds, the pause in seconds.
  expect(cloud.networkWaits).toEqual([{ args: ["control.test", "http://control.test", String(NETWORK_WAIT_MS / 1000), "1"], timeoutMs: NETWORK_WAIT_MS + 15_000 }]);
});

test("the bound of the network wait comes from the setting", async () => {
  const { cloud, call, settled } = await setup({ networkWait: { timeoutMs: 3_000, intervalMs: 250 } });
  await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }] });
  await settled();
  expect(cloud.networkWaits).toEqual([{ args: ["control.test", "http://control.test", "3", "0.25"], timeoutMs: 18_000 }]);
  expect(cloud.clones).toEqual([["git", "clone", "--quiet", "--", `https://${HOST}/org/app.git`, "app"]]);
});

test("a network wait that times out: one clear error line, no clone attempt, and the agent starts", async () => {
  const { link, cloud, call, notices, settled } = await setup({ networkWait: { timeoutMs: 2_000, intervalMs: 500 } });
  cloud.networkExit = NETWORK_UNRESOLVED_EXIT;
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "Fix the build", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/lib" }],
  });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect(cloud.order).toEqual(["network"]);
  expect(cloud.clones).toEqual([]);
  expect(await notices(id)).toEqual([
    ["info", "Making the sandbox fix-the-build."],
    ["error", "The sandbox network was not ready: control.test did not resolve within 2 s. Sand skipped the clones."],
  ]);
  expect(link.runs).toEqual([bridgeStartArgv(id, "omp")]);
});

test("a host that resolves but cannot be reached is a time-out too", async () => {
  const { cloud, call, notices, settled } = await setup({ networkWait: { timeoutMs: 2_000, intervalMs: 500 } });
  cloud.networkExit = NETWORK_UNREACHABLE_EXIT;
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }] });
  const id = made.body.session.id;
  await settled();
  expect(cloud.clones).toEqual([]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([
    ["error", "The sandbox network was not ready: control.test resolved, but no connection to it opened within 2 s. Sand skipped the clones."],
  ]);
});

test("a network check that cannot run does not stop the clones", async () => {
  const { cloud, call, notices, settled } = await setup();
  cloud.networkExit = 127;
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }] });
  const id = made.body.session.id;
  await settled();
  expect(cloud.order).toEqual(["network", "clone"]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([]);
});

test("a network check whose exec throws does not stop the clones or the agent", async () => {
  const { link, cloud, call, notices, settled } = await setup();
  cloud.networkThrows = new Error("azure: a command failed: HTTP 502");
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }] });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect(cloud.order).toEqual(["network", "clone"]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([]);
  expect(link.runs).toEqual([bridgeStartArgv(id, "omp")]);
});

test("with no GitHub login, the transcript tells the person to sign in, and the agent starts", async () => {
  const { link, cloud, call, notices, settled } = await setup({ login: false });
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "hi", sandbox: { new: {} }, repos: [{ repo: "org/app" }] });
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  expect(cloud.clones).toEqual([]);
  const last = (await notices(id)).at(-1)!;
  expect(last[0]).toBe("error");
  expect(last[1]).toContain("Sign in to GitHub under Settings");
});

test("the repositories of a new sandbox are validated", async () => {
  const { call } = await setup();
  const post = (repos: unknown) => call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos });
  expect((await post([{ repo: "no-slash" }])).status).toBe(400);
  expect((await post([{ repo: "a/b/c" }])).status).toBe(400);
  expect((await post([{ repo: "a/.." }])).status).toBe(400);
  expect((await post([{ repo: "a/app" }, { repo: "b/App" }])).status).toBe(400);
  // S7: a repository to clone must be in "policy.repositories" (the Git proxy would refuse it).
  const outside = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }], policy: { git: "read", repositories: ["org/other"] },
  });
  expect([outside.status, outside.body.error.message]).toEqual([400, '"repos": org/app is not in "policy.repositories"']);
  expect((await post(Array.from({ length: 21 }, (_, i) => ({ repo: `o/r${i}` })))).status).toBe(400);
  const noGit = await setup({ git: false });
  expect((await noGit.call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "o/r" }] })).status).toBe(400);
});

test("the GitHub login gives the Git identity: the profile name and the noreply address, one call to GitHub", async () => {
  const { call } = await setup();
  userCalls = 0;
  const first = await call("GET", "/v1/logins");
  const github = (first.body.logins as any[]).find((login) => login.provider === "github");
  expect(github.gitUser).toEqual({ name: "Alice Example", email: `42+alice-gh@users.noreply.${HOST}` });
  await call("GET", "/v1/logins");
  expect(userCalls).toBe(1);
  const none = await (await setup({ login: false })).call("GET", "/v1/logins");
  expect((none.body.logins as any[]).find((login) => login.provider === "github").gitUser).toBeNull();
});

test("a new sandbox clones each spec with its ref, depth, filter and folder; the record keeps the key and the branch", async () => {
  const { link, cloud, call, notices, settled } = await setup();
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "Work", sandbox: { new: {} },
    repos: [
      { repo: "org/app", ref: "release/2.4", depth: 1, filter: "blob:none" },
      { repo: `https://someone:secret@${HOST}/org/lib.git`, ref: commit.toUpperCase(), into: "lib-pinned" },
      { repo: "org/docs", baseBranch: "v1.0" },
    ],
  });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  expect(cloud.clones).toEqual([
    ["git", "clone", "--quiet", "--depth=1", "--filter=blob:none", "--branch", "release/2.4", "--", `https://${HOST}/org/app.git`, "app"],
    ["git", "clone", "--quiet", "--no-checkout", "--", `https://${HOST}/org/lib.git`, "lib-pinned"],
    ["git", "-C", "lib-pinned", "fetch", "--quiet", "origin", commit],
    ["git", "-C", "lib-pinned", "checkout", "--quiet", "--detach", commit],
    ["git", "clone", "--quiet", "--branch", "v1.0", "--", `https://${HOST}/org/docs.git`, "docs"],
  ]);
  expect(JSON.stringify(cloud.clones)).not.toContain("secret");
  expect((await notices(id)).filter(([level]) => level === "info").map(([, text]) => text)).toEqual([
    "Making the sandbox work.",
    "Cloning org/app at release/2.4.",
    `Cloning ${HOST}/org/lib at ${commit}.`,
    "Cloning org/docs at v1.0.",
  ]);
  const session = (await call("GET", `/v1/sessions/${id}`)).body.session;
  expect(JSON.stringify(session)).not.toContain("secret");
  expect(session.repos).toEqual(["org/app", `${HOST}/org/lib`, "org/docs"]);
});

test("a failed step stops the clone of that repository only", async () => {
  const { link, cloud, call, notices, settled } = await setup();
  cloud.failRepo = "deadbeef";
  const commit = "deadbeef".repeat(5);
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/a", ref: commit }, { repo: "org/b" }],
  });
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  // The fetch of the commit fails: no checkout; the next repository is cloned.
  expect(cloud.clones.map((argv) => argv.slice(0, 4))).toEqual([
    ["git", "clone", "--quiet", "--no-checkout"],
    ["git", "-C", "a", "fetch"],
    ["git", "clone", "--quiet", "--"],
  ]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([["error", "The clone of org/a failed: fatal: repository not found"]]);
});

test("a bad spec is a 400 with a message that names the item and the field", async () => {
  const { call } = await setup();
  const post = async (repos: unknown) => {
    const answer = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos });
    return [answer.status, answer.body.error?.message];
  };
  expect(await post([{ repo: "o/r", ref: "-x" }])).toEqual([400, expect.stringContaining("repos[0].ref")]);
  expect(await post([{ repo: "o/r", depth: 0 }])).toEqual([400, expect.stringContaining("repos[0].depth")]);
  expect(await post([{ repo: "o/r", filter: "blob:limit=1m" }])).toEqual([400, expect.stringContaining("repos[0].filter")]);
  expect(await post([{ repo: "o/r", into: "../x" }])).toEqual([400, expect.stringContaining("repos[0].into")]);
  expect(await post([{ repo: "o/r", submodules: true }])).toEqual([400, expect.stringContaining('"submodules"')]);
  expect(await post([{ repo: "o/r", ref: "a", baseBranch: "b" }])).toEqual([400, expect.stringContaining("different values")]);
  expect(await post([{ repo: "o/r" }, { repo: "p/x", into: "R" }])).toEqual([400, expect.stringContaining('folder name "r"')]);
  expect(await post([{ repo: "gitlab.example/group/r" }])).toEqual([400, "no Git host of this control plane serves gitlab.example/group/r"]);
  expect(await post([{ repo: "dev.azure.com/contoso/p/r" }])).toEqual([400, expect.stringContaining("no Azure DevOps host")]);
  // 20 is the cap.
  expect((await post(Array.from({ length: 20 }, (_, i) => ({ repo: `o/r${i}` }))))[0]).toBe(201);
});

test("Azure DevOps at creation: a URL or a key of a configured organization clones through the rewrite of that organization", async () => {
  const { link, cloud, call, notices, settled } = await setup({ ado: true });
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} },
    repos: [
      { repo: "https://contoso@dev.azure.com/contoso/My%20Project/_git/My%20Repo", ref: "main", depth: 5 },
      { repo: "dev.azure.com/CONTOSO/Platform/api" },
    ],
  });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  // The organization as SAND_AZURE_DEVOPS_ORGS gives it ("Contoso"): the gitconfig rewrite is a prefix with that case.
  expect(cloud.clones).toEqual([
    ["git", "clone", "--quiet", "--depth=5", "--branch", "main", "--", "https://dev.azure.com/Contoso/My%20Project/_git/My%20Repo", "My Repo"],
    ["git", "clone", "--quiet", "--", "https://dev.azure.com/Contoso/Platform/_git/api", "api"],
  ]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([]);
  expect((await call("GET", `/v1/sessions/${id}`)).body.session.repos).toEqual(["dev.azure.com/contoso/My Project/My Repo", "dev.azure.com/CONTOSO/Platform/api"]);
  const other = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "dev.azure.com/fabrikam/p/r" }] });
  expect(other.status).toBe(400);
  expect(other.body.error.message).toContain('organization "fabrikam"');
});

test("Azure DevOps at creation with no Azure DevOps login: the transcript says so, GitHub repositories still clone", async () => {
  const { link, cloud, call, notices, settled } = await setup({ ado: true, adoLogin: false });
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "dev.azure.com/contoso/p/r" }, { repo: "org/app" }],
  });
  const id = made.body.session.id;
  await settled();
  expect(link.runs.length).toBe(1);
  expect(cloud.clones).toEqual([["git", "clone", "--quiet", "--", `https://${HOST}/org/app.git`, "app"]]);
  expect((await notices(id)).filter(([level]) => level === "error")).toEqual([
    ["error", "No clone: you have no dev.azure.com login. Sign in to Azure DevOps under Settings, then ask the agent to clone dev.azure.com/contoso/p/r."],
  ]);
});

test("the repository check reports Azure DevOps reachability through the _git path of the configured organization", async () => {
  const { call } = await setup({ ado: true });
  adoRequests.length = 0;
  const answer = await call("GET", "/v1/repositories/check?repo=" + encodeURIComponent("https://dev.azure.com/contoso/My%20Project/_git/Repo"));
  expect(answer).toEqual({
    status: 200,
    body: {
      repo: "dev.azure.com/contoso/My Project/Repo", host: "dev.azure.com", login: "ok", reachable: true, defaultBranch: "develop",
      cloneUrl: "https://dev.azure.com/Contoso/My%20Project/_git/Repo",
    },
  });
  expect(adoRequests).toEqual([{ auth: "Bearer ado-access", path: "Contoso/My%20Project/_git/Repo" }]);
  expect(JSON.stringify(answer.body)).not.toContain("ado-access");
  const unknown = await call("GET", "/v1/repositories/check?repo=" + encodeURIComponent("dev.azure.com/fabrikam/p/r"));
  expect(unknown.body).toMatchObject({ host: null, reachable: false, cloneUrl: null });
  const noLogin = await (await setup({ ado: true, adoLogin: false })).call("GET", "/v1/repositories/check?repo=dev.azure.com%2Fcontoso%2Fp%2Fr");
  expect(noLogin.body).toMatchObject({ host: "dev.azure.com", login: "missing", reachable: false });
});

test("the repository list (slice A1): with \"deny\", a key outside it stops the session API before the sandbox is made; the check reports the list", async () => {
  const gitRepositories = parseGitRepositories({ read: [`${HOST}/org/app`], write: [`${HOST}/org/mine`], outside: "deny" })!;
  const { cloud, call } = await setup({ gitRepositories, ado: true });
  const refused = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/other" }],
  });
  expect(refused.status).toBe(403);
  expect(refused.body.error.code).toBe("not_allowed");
  expect(refused.body.error.message).toContain(`${HOST}/org/other is not on the repository list of this deployment`);
  const ado = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "dev.azure.com/contoso/p/r" }] });
  expect(ado.status).toBe(403);
  expect((await call("GET", "/v1/sessions")).body.sessions).toEqual([]);
  expect(cloud.clones).toEqual([]);

  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/mine" }] });
  expect(made.status).toBe(201);

  expect((await call("GET", "/v1/repositories/check?repo=org%2Fapp")).body.list).toEqual({ read: true, write: false, outside: "deny" });
  expect((await call("GET", "/v1/repositories/check?repo=org%2Fmine")).body.list).toEqual({ read: true, write: true, outside: "deny" });
  expect((await call("GET", "/v1/repositories/check?repo=org%2Fother")).body.list).toEqual({ read: false, write: false, outside: "deny" });
  // No list: no field, as before. No grant API without "ask".
  const open = await setup();
  expect((await open.call("GET", "/v1/repositories/check?repo=org%2Fother")).body.list).toBeUndefined();
  expect((await call("GET", "/v1/git-grants")).body).toEqual({ grants: [] });
});

test("the repository list with \"ask\" (slice A2, Q4): the selection of the person is the approval for that sandbox", async () => {
  const gitRepositories = parseGitRepositories({ read: [`${HOST}/org/app`], write: [`${HOST}/org/mine`], outside: "ask" })!;
  const { cloud, call, link, settled } = await setup({ gitRepositories });
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", prompt: "x", sandbox: { new: {} }, repos: [{ repo: "org/app" }, { repo: "org/other" }],
  });
  expect(made.status).toBe(201);
  // The grant is made before the clone.
  await settled();
  expect(link.runs.length).toBe(1);
  expect(cloud.clones.map((argv) => argv.at(-1))).toEqual(["app", "other"]);
  const grants = (await call("GET", "/v1/git-grants")).body.grants;
  // A grant for the key outside the list only, read, via the creation.
  expect(grants.map((grant: any) => [grant.repo, grant.access, grant.via])).toEqual([[`${HOST}/org/other`, "read", "create"]]);
  expect(Date.parse(grants[0].expiresAt) - Date.parse(grants[0].createdAt)).toBe(30 * 24 * 3_600_000);
  expect((await call("GET", "/v1/repositories/check?repo=org%2Fother")).body.list).toEqual({ read: false, write: false, outside: "ask" });
  // The CLI path: POST /v1/git-grants for a sandbox of the person; a key on the list makes no grant.
  const sandboxId = grants[0].sandboxId as string;
  const again = await call("POST", "/v1/git-grants", { sandboxId, repos: ["org/app", "org/third"] });
  expect(again.status).toBe(201);
  expect(again.body.grants).toEqual([{ repo: "org/third", grant: expect.stringMatching(/^grt_[0-9a-f]{24}$/) }]);
  expect((await call("POST", "/v1/git-grants", { sandboxId: "sbx-none", repos: ["org/third"] })).status).toBe(404);
  // The removal of the sandbox ends the grants.
  expect((await call("DELETE", `/v1/sandboxes/${sandboxId}`)).status).toBeLessThan(300);
  expect((await call("GET", "/v1/git-grants")).body.grants).toEqual([]);
});
