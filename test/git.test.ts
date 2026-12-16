import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { gitConfig } from "../src/client/gateway.ts";
import { decodeJwt, importJWK, jwtVerify } from "jose";
import { parseAgentSettings } from "../src/control/agents.ts";
import { advertisedHead, GitHubHost, parseGitPath, protectedUpdates, receivePackCommands, refusedPush } from "../src/control/git.ts";
import { CryptoKeySigner, GitHubApp } from "../src/control/github-app.ts";
import { IdentityError } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// Real `git` and `sand` processes: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

// The Git proxy, with a real `git` program on the two sides:
//   git (the sandbox) -> control plane -> a local copy of GitHub -> git (the repository)
// The local copy of GitHub has the login endpoints of a GitHub App, the App endpoints for
// installation tokens (preview), and the Git smart HTTP protocol.

const dir = mkdtempSync(join(tmpdir(), "sand-git-"));
const bare = join(dir, "upstream", "org", "repo.git");
const HOST = "github.test";
let clock = new Date("2026-01-01T00:00:00Z");
let approved = false;
/** The number of the access token that the copy of GitHub accepts now. */
let generation = 0;
const seenAuthorization = new Set<string>();
/** Set: the fake Git host refuses the POST of git-receive-pack with this answer (the advertisement still works). */
/** True: the token endpoint of the fake Git host answers 503 (a refresh fails). */
let tokenEndpointDown = false;
/** False: the fake Git host refuses the login of the engineer (as a real host does when the access token ended). */
let acceptLogin = true;
let refusePushPost: { status: number; headers: Record<string, string> } | null = null;
let github: ReturnType<typeof Bun.serve>;
let control: ReturnType<typeof Bun.serve>;
let store: SqliteStore;
let sandboxToken = "";

// The GitHub App keys. In Azure, each is a Key Vault key; here they are local keys.
const newKeys = async () =>
  (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

interface LocalInstallation {
  id: number;
  owner: string;
  /** The repositories (lower case), or "all" for all repositories of the owner. */
  repositories: string[] | "all";
  contents: "read" | "write";
}

/**
 * The Apps of the copy of GitHub, by App ID. Each has its own key and its own installations:
 * - "99": the default App of the deployment, on all repositories of "org", "Contents: Read and write".
 * - "101": the App of a team ("team-a"), only on "org/repo", "Contents: Read and write".
 * - "102": a read-only App ("read-all"), on all repositories of "org", "Contents: Read".
 */
const localApps: Record<string, { keys: CryptoKeyPair; installations: LocalInstallation[] }> = {
  "99": { keys: await newKeys(), installations: [{ id: 7, owner: "org", repositories: "all", contents: "write" }] },
  "101": { keys: await newKeys(), installations: [{ id: 11, owner: "org", repositories: ["repo"], contents: "write" }] },
  "102": { keys: await newKeys(), installations: [{ id: 12, owner: "org", repositories: "all", contents: "read" }] },
};
const appKeys = localApps["99"]!.keys;
/** The installation tokens that the copy of GitHub gave, with their repositories (lower case) and permission. */
const installationTokens = new Map<string, { repositories: string[]; contents: string; installation: string }>();
const tokenRequests: { installation: string; body: { repositories: string[]; permissions: { contents: string } } }[] = [];
/** The token requests that the copy of GitHub refused, with the status. */
const refusedTokenRequests: { installation: string; status: number }[] = [];
/** All requests that reached the copy of GitHub. */
let githubRequests = 0;

const BLUEPRINT = "d0000000-0000-0000-0000-00000000000d";
const KEY = (name: string) => `https://vault.example.test/keys/${name}/0123456789abcdef0123456789abcdef`;
const IDENTITIES = JSON.stringify({
  blueprints: { dev: BLUEPRINT },
  gitApps: {
    "team-a": { host: HOST, appId: "101", key: KEY("team-a") },
    "read-all": { host: HOST, appId: "102", key: KEY("read-all") },
  },
  identities: [
    // App "team-a" is installed only on org/repo. The policy also names org/docs, where only the other Apps are installed.
    {
      name: "agent-team-a", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000004", users: ["*"], local: true,
      git: { [HOST]: { app: "team-a", repositories: ["org/repo", "org/docs"], access: "write" } },
    },
    // App "read-all" has only "Contents: Read". The policy says "write".
    {
      name: "agent-read-all", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000005", users: ["*"], local: true,
      git: { [HOST]: { app: "read-all", repositories: ["org/docs"], access: "write" } },
    },
    {
      name: "agent-read-all-read", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000006", users: ["*"], local: true,
      git: { [HOST]: { app: "read-all", repositories: ["org/docs"], access: "read" } },
    },
    // Two policies for one host: write on org/repo through "team-a", read on org/docs through "read-all".
    {
      name: "agent-multi", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000007", users: ["*"], local: true,
      git: {
        [HOST]: [
          { app: "team-a", repositories: ["org/repo"], access: "write" },
          { app: "read-all", repositories: ["org/docs"], access: "read" },
        ],
      },
    },
    {
      name: "agent-reader", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000001", users: ["*"], local: true,
      git: { [HOST]: { repositories: ["org/repo", "org/docs", "nobody/tool"] } },
    },
    {
      name: "agent-writer", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000002", users: ["*"], local: true,
      git: { [HOST]: { repositories: ["ORG/Docs.git"], access: "write" } },
    },
    { name: "agent-plain", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000003", users: ["*"], local: true },
  ],
});

async function run(args: string[], cwd = dir): Promise<{ code: number; out: string; err: string }> {
  // No prompt and no credential helper: a test never opens a password dialog (Git for Windows) or uses a real login.
  const child = Bun.spawn(["git", "-c", "credential.helper=", "-c", "core.askPass=", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      GCM_INTERACTIVE: "never",
      GIT_AUTHOR_NAME: "Engineer",
      GIT_AUTHOR_EMAIL: "engineer@example.com",
      GIT_COMMITTER_NAME: "Engineer",
      GIT_COMMITTER_EMAIL: "engineer@example.com",
    },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

const packet = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

/** The Git smart HTTP protocol, with the `git` program as the engine. */
async function smartHttp(request: Request, url: URL): Promise<Response> {
  const expected = acceptLogin ? `Basic ${Buffer.from(`x-access-token:gh-access-${generation}`).toString("base64")}` : null;
  const authorization = request.headers.get("authorization") ?? "";
  seenAuthorization.add(authorization);
  const path = url.pathname.slice(1);
  const service = path.endsWith("/info/refs") ? url.searchParams.get("service")! : path.split("/").pop()!;
  if (authorization !== expected) {
    // An installation token works only for its repositories, and a push needs "contents: write", as on GitHub.
    const token = Buffer.from(authorization.replace(/^Basic /, ""), "base64").toString().replace(/^x-access-token:/, "");
    const grant = installationTokens.get(token);
    const name = path.split("/")[1]!.replace(/\.git$/, "").toLowerCase();
    if (!grant || !grant.repositories.includes(name)) return new Response("", { status: 401, headers: { "www-authenticate": "Basic" } });
    if (service === "git-receive-pack" && grant.contents !== "write") return new Response("", { status: 403 });
  }
  if (refusePushPost && service === "git-receive-pack" && !path.endsWith("/info/refs")) {
    await request.arrayBuffer();
    return new Response("TF401027: the body of the Git host is never kept", { status: refusePushPost.status, headers: refusePushPost.headers });
  }
  // GitHub compares the owner and the name without case. The file system of a test computer does not always do that.
  const repository = join(dir, "upstream", path.replace(/\/(info\/refs|git-[a-z-]+)$/, "").toLowerCase());
  const advertise = path.endsWith("/info/refs");
  let body = advertise ? undefined : new Uint8Array(await request.arrayBuffer());
  if (body && request.headers.get("content-encoding") === "gzip") body = Bun.gunzipSync(body);
  const child = Bun.spawn(["git", service.slice(4), "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repository], {
    stdin: body ? new Blob([body]) : "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, GIT_PROTOCOL: request.headers.get("git-protocol") ?? "" },
  });
  const output = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  const head = advertise ? new TextEncoder().encode(`${packet(`# service=${service}\n`)}0000`) : new Uint8Array();
  return new Response(Buffer.concat([head, output]), {
    headers: { "content-type": `application/x-${service}-${advertise ? "advertisement" : "result"}`, "cache-control": "no-cache" },
  });
}

beforeAll(async () => {
  writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n");
  expect((await run(["init", "--bare", bare])).code).toBe(0);
  for (const name of ["docs", "secret"]) expect((await run(["init", "--bare", join(dir, "upstream", "org", `${name}.git`)])).code).toBe(0);

  github = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      githubRequests += 1;
      if (url.pathname.startsWith("/repos/") || url.pathname.startsWith("/app/")) {
        // The App endpoints accept only an App JWT that the key of the App in "iss" signed.
        const jwt = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
        const issuer = (() => {
          try {
            return String(decodeJwt(jwt).iss);
          } catch {
            return "";
          }
        })();
        const local = Object.hasOwn(localApps, issuer) ? localApps[issuer] : undefined;
        const publicKey = local && (await importJWK(await crypto.subtle.exportKey("jwk", local.keys.publicKey), "RS256"));
        const checked = publicKey && (await jwtVerify(jwt, publicKey, { currentDate: clock, algorithms: ["RS256"] }).catch(() => null));
        if (!local || !checked) return Response.json({ message: "A JSON web token could not be decoded" }, { status: 401 });
        const lookup = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(url.pathname);
        if (lookup && request.method === "GET") {
          // As GitHub: the installation of this App that has the repository.
          const [owner, name] = [lookup[1]!.toLowerCase(), lookup[2]!.toLowerCase()];
          const found = local.installations.find((item) => item.owner === owner && (item.repositories === "all" || item.repositories.includes(name)));
          return found ? Response.json({ id: found.id }) : Response.json({ message: "Not Found" }, { status: 404 });
        }
        const made = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
        if (made && request.method === "POST") {
          const installation = local.installations.find((item) => String(item.id) === made[1]);
          if (!installation) return Response.json({ message: "Not Found" }, { status: 404 });
          const body = (await request.json()) as (typeof tokenRequests)[number]["body"];
          tokenRequests.push({ installation: made[1]!, body });
          const repositories = body.repositories.map((name) => name.toLowerCase());
          // As GitHub: 422 for a repository that is not in the installation, and for a permission that the App does not have.
          const refuse = (message: string) => {
            refusedTokenRequests.push({ installation: made[1]!, status: 422 });
            return Response.json({ message }, { status: 422 });
          };
          if (installation.repositories !== "all" && !repositories.every((name) => installation.repositories.includes(name))) {
            return refuse("There is at least one repository that does not exist or is not accessible to the parent installation.");
          }
          if (body.permissions.contents === "write" && installation.contents !== "write") {
            return refuse("The permissions requested are not granted to this installation.");
          }
          const token = `ghs_installation${tokenRequests.length}`;
          installationTokens.set(token, { repositories, contents: body.permissions.contents, installation: made[1]! });
          return Response.json({ token, expires_at: new Date(clock.getTime() + 3600 * 1000).toISOString() }, { status: 201 });
        }
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (url.pathname === "/login/device/code") {
        return Response.json({ device_code: "device-1", user_code: "WXYZ-1234", verification_uri: "https://github.test/login/device", interval: 5 });
      }
      if (url.pathname === "/login/oauth/access_token") {
        if (tokenEndpointDown) return new Response("down", { status: 503 });
        const form = new URLSearchParams(await request.text());
        if (form.get("client_id") !== "app") return Response.json({ error: "incorrect_client_credentials" });
        if (form.get("grant_type") === "refresh_token") {
          if (form.get("refresh_token") !== `gh-refresh-${generation}`) return Response.json({ error: "bad_refresh_token" });
        } else if (!approved || form.get("device_code") !== "device-1") {
          return Response.json({ error: "authorization_pending" });
        }
        generation += 1;
        return Response.json({ access_token: `gh-access-${generation}`, refresh_token: `gh-refresh-${generation}`, expires_in: 8 * 3600 });
      }
      return smartHttp(request, url);
    },
  });

  store = new SqliteStore();
  const upstream = `http://localhost:${github.port}`;
  const localApp = (appId: string) =>
    new GitHubApp({ appId, signer: new CryptoKeySigner(localApps[appId]!.keys.privateKey), api: upstream, now: () => clock });
  const app = localApp("99");
  // serve.ts makes these from "gitApps" of the settings, with a Key Vault signer for each key.
  const apps = { "team-a": localApp("101"), "read-all": localApp("102") };
  const service = new ControlPlane({
    store,
    allowedUsers: new Set(["alice", "bob"]),
    verifier: {
      async verify(token) {
        if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
        return { id: token, tenant: "t", login: `${token}@example.com` };
      },
    },
    sealer: await AesSealer.fromBase64(Buffer.alloc(32, 7).toString("base64")),
    providers: [],
    gitHosts: [new GitHubHost({ clientId: "app", host: HOST, upstream, app, apps, now: () => clock })],
    agents: {
      tenantId: "11111111-1111-1111-1111-111111111111",
      settings: parseAgentSettings(IDENTITIES),
      tokens: {
        async token() {
          throw new Error("the Git tests use no Azure token");
        },
      },
    },
    now: () => clock,
  });
  control = Bun.serve({ port: 0, fetch: service.fetch });
});

afterAll(() => {
  github.stop(true);
  control.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const api = (path: string, user: string, method = "GET", body?: unknown) =>
  fetch(`http://localhost:${control.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const remote = (token: string, repository = "org/repo.git") =>
  `http://sand:${token}@localhost:${control.port}/git/${HOST}/${repository}`;

test("the proxy permits only clone, fetch and push paths", () => {
  const query = (text: string) => new URLSearchParams(text);
  expect(parseGitPath("/git/github.com/org/repo.git/info/refs", query("service=git-upload-pack"))).toEqual({
    host: "github.com", repository: "org/repo.git", operation: "info/refs", write: false,
  });
  expect(parseGitPath("/git/github.com/org/repo/git-receive-pack", query(""))?.write).toBe(true);
  expect(parseGitPath("/git/dev.azure.com/org/project/_git/repo/info/refs", query("service=git-receive-pack"))?.write).toBe(true);
  expect(parseGitPath("/git/github.com/org/repo.git/info/refs", query("service=other"))).toBeNull();
  expect(parseGitPath("/git/github.com/org/repo.git/objects/info/packs", query(""))).toBeNull();
  expect(parseGitPath("/git/github.com/org/../login/git-upload-pack", query(""))).toBeNull();
  expect(parseGitPath("/git/github.com/login/oauth/access_token", query(""))).toBeNull();
  expect(parseGitPath("/git/github.com/git-upload-pack", query(""))).toBeNull();
});

test("Git preserves forbidden admission rather than issuing an authentication challenge", async () => {
  const store = new SqliteStore();
  const options = {
    store,
    verifier: {
      async verify(token: string) {
        if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
        return { id: token, tenant: "t", login: `${token}@example.com` };
      },
    },
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    gitHosts: [new GitHubHost({ clientId: "app", host: HOST, upstream: `http://localhost:${github.port}` })],
  };
  const admitted = new ControlPlane({ ...options, allowedUsers: new Set(["alice", "bob"]) });
  const issued = await admitted.fetch(new Request("http://control.test/v1/sandboxes/admission-git/token", {
    method: "POST", headers: { authorization: "Bearer alice" },
  }));
  expect(issued.status).toBe(201);
  const { token } = await issued.json() as { token: string };
  const restricted = new ControlPlane({ ...options, allowedUsers: new Set(["bob"]) });
  const request = (authorization: string) => restricted.fetch(new Request(`http://control.test/git/${HOST}/org/repo.git/info/refs?service=git-upload-pack`, {
    headers: { authorization },
  }));
  for (const authorization of ["Bearer alice", `Bearer ${token}`, `Basic ${Buffer.from(`sand:${token}`).toString("base64")}`]) {
    const response = await request(authorization);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
  }
  const wrong = await request(`Basic ${Buffer.from("sand:sbt_invalid").toString("base64")}`);
  expect(wrong.status).toBe(401);
  expect(wrong.headers.get("www-authenticate")).toBe('Basic realm="sand"');
  store.close();
});

test("the engineer logs in to the Git host through the control plane", async () => {
  const started = (await (await api("/v1/logins/github/start", "alice", "POST")).json()) as { prompt: { url: string; code: string }; ticket: string };
  expect(started.prompt).toMatchObject({ url: "https://github.test/login/device", code: "WXYZ-1234" });
  const poll = async () => ((await (await api("/v1/logins/github/poll", "alice", "POST", { ticket: started.ticket })).json()) as { status: string }).status;
  expect(await poll()).toBe("pending");
  approved = true;
  expect(await poll()).toBe("ok");
  const { logins } = (await (await api("/v1/logins", "alice")).json()) as { logins: object[] };
  expect(logins).toEqual([expect.objectContaining({ provider: "github", kind: "git", host: HOST, flow: "service", status: "ok" })]);
  // The store holds the login only in its sealed form.
  expect((await store.getCredential("alice", "github"))!.sealed).not.toContain("gh-access");

  sandboxToken = ((await (await api("/v1/sandboxes/sb1/token", "alice", "POST")).json()) as { token: string }).token;
  expect(sandboxToken).toStartWith("sbt_");
});

test("git in the sandbox clones and pushes with only the sandbox token", async () => {
  const work = join(dir, "work");
  const clone = await run(["clone", remote(sandboxToken), work]);
  expect(clone.code).toBe(0);
  writeFileSync(join(work, "file.txt"), "from the sandbox\n");
  expect((await run(["add", "file.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Add a file"], work)).code).toBe(0);
  const push = await run(["push", "origin", "HEAD:main"], work);
  expect(push.err).toContain("main");
  expect(push.code).toBe(0);

  // The repository got the commit.
  expect((await run(["log", "--format=%s", "main"], bare)).out.trim()).toBe("Add a file");
  // The Git host saw only the login of the engineer, never the sandbox token.
  expect([...seenAuthorization].filter((header) => header.startsWith("Basic "))).toEqual([`Basic ${Buffer.from("x-access-token:gh-access-1").toString("base64")}`]);
  expect([...seenAuthorization].join()).not.toContain("sbt_");
  const audit = (await store.listAudit(10)).filter((entry) => entry.action === "git.push");
  expect(audit).toEqual([expect.objectContaining({ actor: "sandbox:sb1", detail: { host: HOST, repository: "org/repo.git", requestId: expect.stringMatching(/^git_[0-9a-f]{32}$/) } })]);

  // A second clone gets the commit through the proxy.
  const second = join(dir, "second");
  expect((await run(["clone", remote(sandboxToken), second])).code).toBe(0);
  expect(await Bun.file(join(second, "file.txt")).text()).toBe("from the sandbox\n");
});

test("the proxy refuses a push to main, master, or the default branch of a repository that is not empty", async () => {
  const work = join(dir, "protected");
  expect((await run(["clone", remote(sandboxToken), work])).code).toBe(0);
  writeFileSync(join(work, "guard.txt"), "not on main\n");
  expect((await run(["add", "guard.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Try main"], work)).code).toBe(0);
  const head = (await run(["rev-parse", "main"], bare)).out.trim();

  for (const target of ["HEAD:main", "HEAD:refs/heads/Master", ":main"]) {
    const push = await run(["push", "origin", target], work);
    expect(push.code).not.toBe(0);
    expect(push.err).toContain("protected");
    expect(push.err).toContain("Push another branch and open a pull request");
  }
  // One protected branch refuses all the push: the other branch also does not change.
  const both = await run(["push", "origin", "HEAD:main", "HEAD:feature-both"], work);
  expect(both.code).not.toBe(0);
  expect((await run(["rev-parse", "main"], bare)).out.trim()).toBe(head);
  expect((await run(["branch", "--list", "feature-both"], bare)).out.trim()).toBe("");

  const refused = (await store.listAudit(100)).filter((entry) => entry.action === "git.push.refused");
  expect(refused.at(-1)).toEqual(expect.objectContaining({ actor: "sandbox:sb1", detail: { host: HOST, repository: "org/repo.git", branches: ["main"], requestId: expect.stringMatching(/^git_[0-9a-f]{32}$/) } }));

  // Another branch goes.
  expect((await run(["push", "origin", "HEAD:feature"], work)).code).toBe(0);
  expect((await run(["log", "-1", "--format=%s", "feature"], bare)).out.trim()).toBe("Try main");
});

test("a push larger than http.postBuffer goes: the probe of Git (a body of only 0000) is not refused", async () => {
  // Git sends a pack larger than http.postBuffer (1 MiB) in chunks, and first sends a probe: a POST with only a flush
  // packet. The proxy must answer the probe as the Git host does, and guard the real request.
  const work = join(dir, "large");
  expect((await run(["clone", remote(sandboxToken), work])).code).toBe(0);
  writeFileSync(join(work, "large.bin"), randomBytes(2 * 1024 * 1024));
  expect((await run(["add", "large.bin"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Add a large file"], work)).code).toBe(0);
  const push = await run(["push", "origin", "HEAD:large-push"], work);
  expect(push.err).not.toContain("RPC failed");
  expect(push.code).toBe(0);
  expect((await run(["log", "-1", "--format=%s", "large-push"], bare)).out.trim()).toBe("Add a large file");
  // The large push still has the guard: it cannot change main.
  const main = await run(["push", "origin", "HEAD:main"], work);
  expect(main.code).not.toBe(0);
  expect(main.err).toContain("protected");
});

test("a push that the Git host refuses: Git shows the status and the request ID; the record has the facts and no secret", async () => {
  const work = join(dir, "refused-push");
  expect((await run(["clone", remote(sandboxToken), work])).code).toBe(0);
  writeFileSync(join(work, "refused.txt"), "refused\n");
  expect((await run(["add", "refused.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Refused"], work)).code).toBe(0);
  refusePushPost = {
    status: 403,
    headers: { "x-tfs-serviceerror": "TF401027%3a+You+need+the+Git+%27GenericContribute%27+permission", "activityid": "0f8fad5b-d9cb-469f-a165-70867728950e", "x-github-request-id": "C0DE:1234:5678" },
  };
  let push: Awaited<ReturnType<typeof run>>;
  try {
    push = await run(["push", "origin", "HEAD:refused-push"], work);
  } finally {
    refusePushPost = null;
  }
  expect(push.code).not.toBe(0);
  // Not "RPC failed": Git shows the message of sand and the rejected branch.
  expect(push.err).not.toContain("RPC failed");
  expect(push.err).toContain(`remote: sand: ${HOST} refused the login of the engineer for org/repo.git (HTTP 403, TF401027) (sand request git_`);
  expect(push.err).toContain("[remote rejected] HEAD -> refused-push (sand request git_");
  const requestId = /sand request (git_[0-9a-f]{32})/.exec(push.err)![1]!;

  const failures = (await store.listAudit(100)).filter((entry) => entry.action === "git.failed");
  expect(failures[0]).toEqual({
    at: expect.any(String),
    actor: "sandbox:sb1",
    action: "git.failed",
    detail: {
      requestId, stage: "upstream", reason: "refused", status: 403, userId: expect.any(String), sandboxId: "sb1",
      host: HOST, repository: "org/repo.git", operation: "git-receive-pack", access: "write", refs: ["refs/heads/refused-push"],
      credential: "login", refresh: "not_due", loginExpiresIn: expect.any(Number),
      upstream: { status: 403, code: "TF401027", ids: { activityid: "0f8fad5b-d9cb-469f-a165-70867728950e", "x-github-request-id": "C0DE:1234:5678" } },
    },
  });
  const text = JSON.stringify(failures);
  expect(text).not.toContain("gh-access");
  expect(text).not.toContain("sbt_");
  expect(text).not.toContain("Basic ");
  expect(text).not.toContain("never kept");

  // The engineer finds the record by the request ID; another user does not see it.
  const mine = (await (await api(`/v1/git-failures?request=${requestId}`, "alice")).json()) as { failures: Record<string, unknown>[] };
  expect(mine.failures).toEqual([expect.objectContaining({ requestId, stage: "upstream", sandboxId: "sb1", actor: "sandbox:sb1" })]);
  const bySandbox = (await (await api("/v1/git-failures?sandbox=sb1&limit=1", "alice")).json()) as { failures: { requestId: string }[] };
  expect(bySandbox.failures.map((failure) => failure.requestId)).toEqual([requestId]);
  expect(((await (await api(`/v1/git-failures?request=${requestId}`, "bob")).json()) as { failures: unknown[] }).failures).toEqual([]);
  expect((await api("/v1/git-failures?limit=0", "alice")).status).toBe(400);
  expect((await api("/v1/git-failures?since=yesterday", "alice")).status).toBe(400);
});

test("a push that sand cannot read: 403 with the request ID, and a record of the stage parse", async () => {
  const pkt = (text: string) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
  // A signed push starts with push-cert, not with a ref update.
  const answer = await fetch(`http://localhost:${control.port}/git/${HOST}/org/repo.git/git-receive-pack`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`sand:${sandboxToken}`).toString("base64")}`, "content-type": "application/x-git-receive-pack-request" },
    body: `${pkt("push-cert\0report-status side-band-64k\n")}0000`,
  });
  expect(answer.status).toBe(403);
  const requestId = answer.headers.get("x-sand-request-id")!;
  expect(requestId).toMatch(/^git_[0-9a-f]{32}$/);
  const { error } = (await answer.json()) as { error: { code: string; message: string; requestId: string } };
  expect(error).toEqual({ code: "unreadable_push", message: expect.stringContaining(`(sand request ${requestId})`), requestId });
  const record = (await store.listAudit(100)).filter((entry) => entry.action === "git.failed")[0]!;
  expect(record.detail).toEqual({
    requestId, stage: "parse", reason: "unreadable_push", status: 403, userId: expect.any(String), sandboxId: "sb1",
    host: HOST, repository: "org/repo.git", operation: "git-receive-pack", access: "write", credential: "login", refresh: "not_due", loginExpiresIn: expect.any(Number),
  });

  // Git gets text that it shows ("remote: ..."); each answer has the request ID.
  const viaGit = await fetch(`http://localhost:${control.port}/git/${HOST}/org/repo.git/git-receive-pack`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`sand:${sandboxToken}`).toString("base64")}`, "user-agent": "git/2.50.0" },
    body: `${pkt("push-cert\0report-status\n")}0000`,
  });
  expect(viaGit.headers.get("content-type")).toStartWith("text/plain");
  expect(await viaGit.text()).toContain(`(sand request ${viaGit.headers.get("x-sand-request-id")})`);
  // A request with no sandbox token has no record: it has no owner.
  const before = (await store.listAudit(500)).length;
  const anonymous = await fetch(`http://localhost:${control.port}/git/${HOST}/org/repo.git/info/refs?service=git-upload-pack`);
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get("x-sand-request-id")).toMatch(/^git_/);
  expect((await store.listAudit(500)).length).toBe(before);
});

test("the push guard reads the commands of receive-pack and writes the refusal of the Git host", () => {
  const pkt = (text: string) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const zero = "0".repeat(40);
  const body = new TextEncoder().encode(
    pkt(`${a} ${b} refs/heads/main\0report-status side-band-64k agent=git/2\n`) + pkt(`${zero} ${b} refs/heads/topic\n`) + "0000PACK",
  );
  const commands = receivePackCommands(body)!;
  expect(commands.capabilities).toEqual(["report-status", "side-band-64k", "agent=git/2"]);
  expect(commands.updates).toEqual([
    { old: a, new: b, ref: "refs/heads/main" },
    { old: zero, new: b, ref: "refs/heads/topic" },
  ]);
  expect(receivePackCommands(new TextEncoder().encode(pkt("push-cert\0report-status\n") + "0000"))).toBeNull();
  expect(receivePackCommands(new TextEncoder().encode("0000"))).toBeNull();
  expect(receivePackCommands(new TextEncoder().encode("zz"))).toBeNull();

  const adv = new TextEncoder().encode(pkt("# service=git-upload-pack\n") + "0000" + pkt(`${a} HEAD\0multi_ack symref=HEAD:refs/heads/trunk agent=git/2\n`) + "0000");
  expect(advertisedHead(adv)).toEqual({ head: "trunk", empty: false });
  expect(advertisedHead(new TextEncoder().encode(pkt(`${zero} capabilities^{}\0report-status\n`) + "0000")).empty).toBe(true);

  const updates = [{ old: a, new: b, ref: "refs/heads/trunk" }, { old: a, new: b, ref: "refs/heads/topic" }, { old: a, new: b, ref: "refs/tags/main" }];
  expect(protectedUpdates(updates, { head: "trunk", empty: false }).map((u) => u.ref)).toEqual(["refs/heads/trunk"]);
  expect(protectedUpdates(updates, { head: null, empty: false })).toEqual([]);
  expect(protectedUpdates([{ old: a, new: b, ref: "refs/heads/MAIN" }], { head: null, empty: false })).toHaveLength(1);
  expect(protectedUpdates([{ old: zero, new: b, ref: "refs/heads/main" }], { head: null, empty: true })).toEqual([]);

  const plain = new TextDecoder().decode(refusedPush(updates, [updates[0]!], ["report-status"], "no")!);
  expect(plain).toBe(
    pkt("unpack ok\n") +
      pkt("ng refs/heads/trunk protected branch: push another branch and open a pull request\n") +
      pkt("ng refs/heads/topic another branch of this push is protected\n") +
      pkt("ng refs/tags/main another branch of this push is protected\n") +
      "0000",
  );
  const banded = new TextDecoder().decode(refusedPush(updates, [updates[0]!], ["report-status", "side-band-64k"], "the message")!);
  expect(banded.startsWith(pkt("\x02sand: the message\n"))).toBe(true);
  expect(banded.endsWith("0000")).toBe(true);
  expect(refusedPush(updates, [updates[0]!], ["side-band-64k"], "no")).toBeNull();
});

test("the control plane refreshes the Git login before it is too old", async () => {
  clock = new Date(clock.getTime() + 7.5 * 3600 * 1000);
  const fetched = await run(["fetch", "origin"], join(dir, "work"));
  expect(fetched.code).toBe(0);
  expect(generation).toBe(2);
});

test("a refresh that fails keeps the old token: the record says refresh failed, the token ended, and the Git host answered 401", async () => {
  // The login of generation 2 ends 8 h after its refresh. The token endpoint is down when the next refresh is due.
  clock = new Date(clock.getTime() + 8.5 * 3600 * 1000);
  tokenEndpointDown = true;
  acceptLogin = false;
  let fetched: Awaited<ReturnType<typeof run>>;
  try {
    fetched = await run(["fetch", "origin"], join(dir, "work"));
  } finally {
    tokenEndpointDown = false;
    acceptLogin = true;
  }
  expect(fetched.code).not.toBe(0);
  expect(fetched.err).toContain(`${HOST} refused the login of the engineer for org/repo.git (HTTP 401) (sand request git_`);
  const record = (await store.listAudit(100)).filter((entry) => entry.action === "git.failed")[0]!;
  expect(record.detail).toMatchObject({
    stage: "upstream", reason: "refused", status: 403, operation: "info/refs", access: "read", credential: "login",
    refresh: "failed", upstream: { status: 401, ids: {} },
  });
  expect((record.detail as { loginExpiresIn: number }).loginExpiresIn).toBeLessThan(0);
  // The next try is 5 minutes later; then the refresh works.
  clock = new Date(clock.getTime() + 6 * 60 * 1000);
  expect((await run(["fetch", "origin"], join(dir, "work"))).code).toBe(0);
  expect(generation).toBe(3);
});

test("the proxy refuses a bad token, a user with no login and other paths", async () => {
  const refs = "info/refs?service=git-upload-pack";
  const get = (path: string, authorization?: string) =>
    fetch(`http://localhost:${control.port}${path}`, { headers: authorization ? { authorization } : {} });
  const none = await get(`/git/${HOST}/org/repo.git/${refs}`);
  expect(none.status).toBe(401);
  expect(none.headers.get("www-authenticate")).toBe('Basic realm="sand"');
  expect((await get(`/git/${HOST}/org/repo.git/${refs}`, "Bearer sbt_wrong")).status).toBe(401);
  expect((await run(["ls-remote", remote("sbt_wrong")])).code).not.toBe(0);
  // Bob has no login for the Git host.
  expect((await get(`/git/${HOST}/org/repo.git/${refs}`, "Bearer bob")).status).toBe(403);
  expect((await get(`/git/other.test/org/repo.git/${refs}`, `Bearer ${sandboxToken}`)).status).toBe(404);
  expect((await get(`/git/${HOST}/login/oauth/access_token`, `Bearer ${sandboxToken}`)).status).toBe(404);
  // After the revoke, the sandbox has no Git access.
  expect((await api("/v1/sandboxes/sb1", "alice", "DELETE")).status).toBe(200);
  expect((await run(["ls-remote", remote(sandboxToken)])).code).not.toBe(0);
});

test("the Git settings of a sandbox send the Git host to the proxy", () => {
  const text = gitConfig("https://control.test/", ["github.com", "bad host"]);
  expect(text).toContain('[credential "https://control.test/git"]\n');
  expect(text).toContain('[url "https://control.test/git/github.com/"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:\n');
  expect(text).not.toContain("bad host");
  expect(text).not.toContain("sbt_");
  expect(text).not.toContain("[user]");

  const named = gitConfig("https://control.test/", ["github.com"], { name: 'Al "x" \\ y\nz', email: "42+al@users.noreply.github.com" });
  expect(named).toContain('[user]\n\tname = "Al \\"x\\" \\\\ y z"\n\temail = "42+al@users.noreply.github.com"\n');
  expect(gitConfig("https://control.test/", [], { name: "x", email: "no address" })).not.toContain("[user]");
});

// ---------- Installation tokens for an agent identity with a Git policy (preview) ----------

const LOCAL = { backend: "docker", location: "laptop", state: "running" };
const basic = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/** A sandbox of alice with the identity, and its sandbox token. */
async function identitySandbox(id: string, identity: string): Promise<string> {
  expect((await api(`/v1/sandboxes/${id}`, "alice", "PUT", { ...LOCAL, name: id, identity })).status).toBe(200);
  return ((await (await api(`/v1/sandboxes/${id}/token`, "alice", "POST")).json()) as { token: string }).token;
}

test("a sandbox with a Git policy clones and pushes with an installation token", async () => {
  const token = await identitySandbox("sb-writer", "agent-writer");
  seenAuthorization.clear();
  const work = join(dir, "writer");
  // The case and ".git" of the address do not matter.
  expect((await run(["clone", remote(token, "org/docs.git"), work])).code).toBe(0);
  writeFileSync(join(work, "notes.txt"), "from an unattended job\n");
  expect((await run(["add", "notes.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Add notes"], work)).code).toBe(0);
  const push = await run(["push", "origin", "HEAD:main"], work);
  expect(push.code).toBe(0);
  expect((await run(["log", "--format=%s", "main"], join(dir, "upstream", "org", "docs.git"))).out.trim()).toBe("Add notes");

  // One token for the clone and the push. The request has only the policy repositories and the policy access.
  expect(tokenRequests).toEqual([{ installation: "7", body: { repositories: ["Docs"], permissions: { contents: "write" } } }]);
  // GitHub saw only the installation token: not the login of the engineer, and not the sandbox token.
  expect([...seenAuthorization]).toEqual([basic("ghs_installation1")]);
  const audit = (await store.listAudit(50)).filter((entry) => entry.action === "git.push" && entry.actor === "sandbox:sb-writer");
  expect(audit).toEqual([
    expect.objectContaining({ detail: { host: HOST, repository: "org/docs.git", credential: "installation", identity: "agent-writer", app: "default", requestId: expect.stringMatching(/^git_[0-9a-f]{32}$/) } }),
  ]);
});

test("the policy refuses other repositories and a push with read access, before a request to GitHub", async () => {
  const token = await identitySandbox("sb-reader", "agent-reader");
  const get = (path: string) => fetch(`http://localhost:${control.port}/git/${HOST}/${path}`, { headers: { authorization: `Bearer ${token}` } });
  const post = (path: string) =>
    fetch(`http://localhost:${control.port}/git/${HOST}/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "0000" });
  const before = githubRequests;
  for (const answer of [
    await get("org/secret.git/info/refs?service=git-upload-pack"),
    await post("org/secret/git-upload-pack"),
    await get("org/repo.git/info/refs?service=git-receive-pack"),
    await post("org/repo.git/git-receive-pack"),
  ]) {
    expect(answer.status).toBe(403);
    expect(await answer.text()).not.toContain("ghs_");
  }
  expect(githubRequests).toBe(before);
  expect((await run(["ls-remote", remote(token, "org/secret.git")])).code).not.toBe(0);

  // Clone and fetch of a policy repository work.
  const work = join(dir, "reader");
  const clone = await run(["clone", remote(token, "org/repo.git"), work]);
  expect(clone.code).toBe(0);
  expect(await Bun.file(join(work, "file.txt")).text()).toBe("from the sandbox\n");
  expect(tokenRequests.at(-1)).toEqual({ installation: "7", body: { repositories: ["repo", "docs"], permissions: { contents: "read" } } });
  // git push gets the refusal of the policy.
  writeFileSync(join(work, "x.txt"), "x\n");
  await run(["add", "x.txt"], work);
  await run(["commit", "-m", "x"], work);
  const push = await run(["push", "origin", "HEAD:main"], work);
  expect(push.code).not.toBe(0);
  expect(push.err).not.toContain("ghs_");
});

test("an error of GitHub goes to the sandbox as 403 with no token detail", async () => {
  const token = await identitySandbox("sb-reader-2", "agent-reader");
  const answer = await fetch(`http://localhost:${control.port}/git/${HOST}/nobody/tool.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(answer.status).toBe(403);
  const { error } = (await answer.json()) as { error: { code: string; message: string } };
  expect(error.code).toBe("refused");
  expect(error.message).toContain("not installed on nobody/tool");
});

test("an identity with no Git policy, and a sandbox with no identity, use the login of the engineer", async () => {
  const token = await identitySandbox("sb-plain", "agent-plain");
  seenAuthorization.clear();
  const requests = tokenRequests.length;
  expect((await run(["ls-remote", remote(token)])).code).toBe(0);
  const none = ((await (await api("/v1/sandboxes/sb-none/token", "alice", "POST")).json()) as { token: string }).token;
  expect((await run(["ls-remote", remote(none)])).code).toBe(0);
  expect([...seenAuthorization]).toEqual([basic(`gh-access-${generation}`)]);
  expect(tokenRequests).toHaveLength(requests);
});

test("the installation token is never in a log or an audit record", async () => {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))),
  );
  try {
    const token = await identitySandbox("sb-writer-2", "agent-writer");
    const work = join(dir, "writer-2");
    const clone = await run(["clone", remote(token, "ORG/Docs"), work]);
    expect(clone.code).toBe(0);
    expect(clone.out + clone.err).not.toContain("ghs_");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect(lines.join("\n")).not.toContain("ghs_");
  expect(JSON.stringify(await store.listAudit(200))).not.toContain("ghs_");
});

// ---------- More than one App (preview) ----------

const gitGet = (token: string, path: string) =>
  fetch(`http://localhost:${control.port}/git/${HOST}/${path}`, { headers: { authorization: `Bearer ${token}` } });

test("an identity with a named App uses only that App; one repository that is not installed does not stop the others", async () => {
  const token = await identitySandbox("sb-team-a", "agent-team-a");
  const requests = tokenRequests.length;
  const refused = refusedTokenRequests.length;
  seenAuthorization.clear();
  const work = join(dir, "team-a");
  expect((await run(["clone", remote(token, "org/repo.git"), work])).code).toBe(0);
  // The App "team-a" (installation 11): first the two policy repositories (422: "docs" is not in the installation), then only "repo".
  expect(tokenRequests.slice(requests)).toEqual([
    { installation: "11", body: { repositories: ["repo", "docs"], permissions: { contents: "write" } } },
    { installation: "11", body: { repositories: ["repo"], permissions: { contents: "write" } } },
  ]);
  expect(refusedTokenRequests.slice(refused)).toEqual([{ installation: "11", status: 422 }]);
  writeFileSync(join(work, "team.txt"), "from team a\n");
  expect((await run(["add", "team.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Add team file"], work)).code).toBe(0);
  expect((await run(["push", "origin", "HEAD:team-a"], work)).code).toBe(0);
  expect((await run(["log", "-1", "--format=%s", "team-a"], bare)).out.trim()).toBe("Add team file");
  // One token for the clone and the push, from the App of the team.
  expect(tokenRequests).toHaveLength(requests + 2);
  expect([...seenAuthorization]).toEqual([basic(`ghs_installation${requests + 2}`)]);
  const audit = (await store.listAudit(50)).filter((entry) => entry.action === "git.push" && entry.actor === "sandbox:sb-team-a");
  expect(audit).toEqual([
    expect.objectContaining({ detail: { host: HOST, repository: "org/repo.git", credential: "installation", identity: "agent-team-a", app: "team-a", requestId: expect.stringMatching(/^git_[0-9a-f]{32}$/) } }),
  ]);

  // org/docs is in the policy, but only the other Apps are installed on it. The control plane never uses a different App for it.
  const docs = await gitGet(token, "org/docs.git/info/refs?service=git-upload-pack");
  expect(docs.status).toBe(403);
  expect(((await docs.json()) as { error: { message: string } }).error.message).toContain("not installed on org/docs");
  expect(tokenRequests).toHaveLength(requests + 2);
  expect((await run(["ls-remote", remote(token, "org/docs.git")])).code).not.toBe(0);
});

test("a read-only App refuses a push at GitHub, also when the policy has the access write", async () => {
  const token = await identitySandbox("sb-read-all", "agent-read-all");
  const refused = refusedTokenRequests.length;
  // The policy permits the push. GitHub refuses the token request for "contents: write" (422), thus the proxy answers 403.
  const answer = await gitGet(token, "org/docs.git/info/refs?service=git-receive-pack");
  expect(answer.status).toBe(403);
  const { error } = (await answer.json()) as { error: { code: string; message: string } };
  expect(error.code).toBe("refused");
  expect(error.message).toContain("GitHub refused the installation token for org/docs (HTTP 422)");
  expect(refusedTokenRequests.slice(refused)).toEqual([{ installation: "12", status: 422 }]);
  // The token request always has the access of the policy, thus a clone also fails.
  expect((await run(["clone", remote(token, "org/docs.git"), join(dir, "read-all")])).code).not.toBe(0);

  // With the access read, the same App gives a token for clone and fetch. That token cannot push, also at GitHub.
  const reader = await identitySandbox("sb-read-all-read", "agent-read-all-read");
  const requests = tokenRequests.length;
  expect((await run(["clone", remote(reader, "org/docs.git"), join(dir, "read-all-read")])).code).toBe(0);
  expect(tokenRequests.slice(requests)).toEqual([{ installation: "12", body: { repositories: ["docs"], permissions: { contents: "read" } } }]);
  const minted = `ghs_installation${requests + 1}`;
  const push = await fetch(`http://localhost:${github.port}/org/docs.git/info/refs?service=git-receive-pack`, {
    headers: { authorization: basic(minted) },
  });
  expect(push.status).toBe(403);
});

test("the tokens of two Apps for the same repository are separate", async () => {
  // agent-reader uses the default App (installation 7), agent-team-a uses the App "team-a" (installation 11).
  const reader = await identitySandbox("sb-reader-3", "agent-reader");
  const team = await identitySandbox("sb-team-a-2", "agent-team-a");
  seenAuthorization.clear();
  const requests = tokenRequests.length;
  expect((await run(["ls-remote", remote(reader, "org/repo.git")])).code).toBe(0);
  expect((await run(["ls-remote", remote(team, "org/repo.git")])).code).toBe(0);
  expect(seenAuthorization.size).toBe(2);
  const installations = [...seenAuthorization].map(
    (header) => installationTokens.get(Buffer.from(header.slice(6), "base64").toString().slice("x-access-token:".length))!.installation,
  );
  expect(installations.sort()).toEqual(["11", "7"]);
  // Both tokens were in the memory: no new token request.
  expect(tokenRequests).toHaveLength(requests);
});

test("a token that GitHub refuses (401) goes out of the memory, and the next request gets a new token", async () => {
  const token = await identitySandbox("sb-team-a-3", "agent-team-a");
  expect((await run(["ls-remote", remote(token, "org/repo.git")])).code).toBe(0);
  // GitHub stops the tokens of the App "team-a", for example after an administrator changed the installation.
  for (const [name, grant] of installationTokens) if (grant.installation === "11") installationTokens.delete(name);
  const requests = tokenRequests.length;
  const answer = await gitGet(token, "org/repo.git/info/refs?service=git-upload-pack");
  expect(answer.status).toBe(403);
  expect(await answer.text()).not.toContain("ghs_");
  // No new token in the same request.
  expect(tokenRequests).toHaveLength(requests);
  // The next request makes a new token, and works.
  expect((await run(["ls-remote", remote(token, "org/repo.git")])).code).toBe(0);
  expect(tokenRequests.slice(requests)).toEqual([{ installation: "11", body: { repositories: ["repo"], permissions: { contents: "write" } } }]);
});

// ---------- More than one policy for a host (preview) ----------

test("an identity with two policies for a host: write through its team App, read through a reader App", async () => {
  const token = await identitySandbox("sb-multi", "agent-multi");
  const requests = tokenRequests.length;
  seenAuthorization.clear();

  // Repository A: the policy with the App "team-a" and the access write.
  const work = join(dir, "multi-a");
  expect((await run(["clone", remote(token, "org/repo.git"), work])).code).toBe(0);
  writeFileSync(join(work, "multi.txt"), "from two policies\n");
  expect((await run(["add", "multi.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Add multi file"], work)).code).toBe(0);
  expect((await run(["push", "origin", "HEAD:multi"], work)).code).toBe(0);
  expect((await run(["log", "-1", "--format=%s", "multi"], bare)).out.trim()).toBe("Add multi file");
  expect(tokenRequests.slice(requests)).toEqual([{ installation: "11", body: { repositories: ["repo"], permissions: { contents: "write" } } }]);

  // Repository B: the policy with the App "read-all" and the access read. Another App, another token.
  const docs = join(dir, "multi-b");
  expect((await run(["clone", remote(token, "org/docs.git"), docs])).code).toBe(0);
  expect(tokenRequests.slice(requests)).toEqual([
    { installation: "11", body: { repositories: ["repo"], permissions: { contents: "write" } } },
    { installation: "12", body: { repositories: ["docs"], permissions: { contents: "read" } } },
  ]);
  // The token of the policy A never served the repository B, and the token of B never served A.
  const installations = [...seenAuthorization].map(
    (header) => installationTokens.get(Buffer.from(header.slice(6), "base64").toString().slice("x-access-token:".length))!.installation,
  );
  expect(installations.sort()).toEqual(["11", "12"]);

  // A push to B: the policy of B has the access read. The answer is before any call to GitHub.
  const before = githubRequests;
  const push = await gitGet(token, "org/docs.git/info/refs?service=git-receive-pack");
  expect(push.status).toBe(403);
  expect(((await push.json()) as { error: { message: string } }).error.message).toContain("permits only clone and fetch");
  expect(githubRequests).toBe(before);
  writeFileSync(join(docs, "x.txt"), "x\n");
  expect((await run(["add", "x.txt"], docs)).code).toBe(0);
  expect((await run(["commit", "-m", "Try"], docs)).code).toBe(0);
  expect((await run(["push", "origin", "HEAD:main"], docs)).code).not.toBe(0);

  // A repository in no policy: 403, and no call to GitHub.
  const none = await gitGet(token, "org/secret.git/info/refs?service=git-upload-pack");
  expect(none.status).toBe(403);
  expect(((await none.json()) as { error: { message: string } }).error.message).toContain("does not permit");
  expect(githubRequests).toBe(before);

  // The audit record has the shape as before, with the App of the policy of the repository.
  const audit = (await store.listAudit(100)).filter((entry) => entry.action === "git.push" && entry.actor === "sandbox:sb-multi");
  expect(audit).toEqual([
    expect.objectContaining({ detail: { host: HOST, repository: "org/repo.git", credential: "installation", identity: "agent-multi", app: "team-a", requestId: expect.stringMatching(/^git_[0-9a-f]{32}$/) } }),
  ]);
});
