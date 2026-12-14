import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitConfig } from "../src/client/gateway.ts";
import { parseAgentSettings, repositoryName } from "../src/control/agents.ts";
import { AzureDevOpsHost, ManagedIdentityGitCredential, parseOrganizations } from "../src/control/azure-devops.ts";
import { parseGitPath } from "../src/control/git.ts";
import { IdentityError } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// Real `git` and `sand` processes: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

// Azure DevOps through the Git proxy (docs/azure-devops-design.md), with a real `git` program on the two sides:
//   git (the sandbox, ADO URLs) -> gitconfig rewrites -> control plane -> a local copy of ADO -> git (the repository)
// The local copy of Entra gives the on-behalf-of, device code and refresh grants.

const dir = mkdtempSync(join(tmpdir(), "sand-ado-"));
const TENANT = "11111111-1111-1111-1111-111111111111";
const API_CLIENT = "a0000000-0000-0000-0000-00000000000a";
const CLI_CLIENT = "c0000000-0000-0000-0000-00000000000c";
const MI_ASSERTION = "mi-assertion";
let clock = new Date("2026-01-01T00:00:00Z");
/** The people whose tokens Entra refuses for on-behalf-of, with the error (a Conditional Access policy, for example). */
const oboRefused = new Map<string, string>();
let deviceApproved = false;
/** The number of the last ADO access token that the copy of Entra gave. The copy of ADO accepts all tokens it gave. */
let generation = 0;
const issued = new Map<string, { person: string; via: string }>();
const refreshTokens = new Map<string, { person: string; via: string }>();
const entraForms: URLSearchParams[] = [];
const seenAuthorization = new Set<string>();
const adoPaths: string[] = [];
let entra: ReturnType<typeof Bun.serve>;
let ado: ReturnType<typeof Bun.serve>;
let control: ReturnType<typeof Bun.serve>;
/** A proxy that closes each connection at once: Git fails at once, and the call never reaches the real dev.azure.com. */
let proxy: Bun.TCPSocketListener | undefined;
let proxyConnections = 0;
let store: SqliteStore;
let host: AzureDevOpsHost;

// The agent identities (section 6 of the design): the Git credential is a managed identity of the control plane.
const BLUEPRINT = "d0000000-0000-0000-0000-00000000000d";
const MI_DEFAULT = "f0000000-0000-0000-0000-0000000000f1";
const MI_READ = "f0000000-0000-0000-0000-0000000000f2";
/** The token requests of each managed identity. */
const identityTokenRequests: Record<string, number> = {};
/** A token source as ManagedIdentityCredential: each request gives a new token that the copy of ADO accepts. */
const identitySource = (clientId: string) => ({
  async getToken(scope: string) {
    expect(scope).toBe("499b84ac-1321-427f-aa17-267ca6975798/.default");
    identityTokenRequests[clientId] = (identityTokenRequests[clientId] ?? 0) + 1;
    generation += 1;
    const access = jwt({ aud: "499b84ac-1321-427f-aa17-267ca6975798", oid: clientId, n: generation });
    issued.set(access, { person: `mi:${clientId}`, via: "managed-identity" });
    return { token: access, expiresOnTimestamp: clock.getTime() + 3600_000 };
  },
});
const AGENTS = JSON.stringify({
  blueprints: { dev: BLUEPRINT },
  gitApps: { "ado-read": { host: "dev.azure.com", managedIdentity: MI_READ } },
  identities: [
    {
      name: "agent-ado", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000001", users: ["*"], local: true,
      git: { "dev.azure.com": { repositories: ["contoso/tools/tools"], access: "write" } },
    },
    {
      name: "agent-ado-read", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000002", users: ["*"], local: true,
      git: { "dev.azure.com": { app: "ado-read", repositories: ["Contoso/My Project/app"] } },
    },
  ],
});

/**
 * The time limit of a test that runs Git through the proxy: many git programs, each with its helper and a git program of
 * the copy of ADO. Windows starts programs slowly: such a test takes 2 to 3 seconds there, and more than the Bun default
 * of 5 seconds when the computer is busy.
 */
const GIT_TEST_TIMEOUT = 20_000;

const jwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;

async function run(args: string[], cwd = dir): Promise<{ code: number; out: string; err: string }> {
  // No prompt and no credential helper: a test never opens a password dialog (Git for Windows) or uses a real login.
  // No automatic maintenance: a commit or a fetch starts "git maintenance run --auto", a process more.
  const child = Bun.spawn(["git", "-c", "credential.helper=", "-c", "core.askPass=", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      GCM_INTERACTIVE: "never",
      GIT_SSH_COMMAND: "false",
      GIT_AUTHOR_NAME: "Engineer", GIT_AUTHOR_EMAIL: "engineer@example.com",
      GIT_COMMITTER_NAME: "Engineer", GIT_COMMITTER_EMAIL: "engineer@example.com",
    },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

const packet = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

function token(person: string, via: string) {
  generation += 1;
  const access = jwt({ aud: "499b84ac-1321-427f-aa17-267ca6975798", name: `Person ${person}`, upn: `${person}@contoso.test`, n: generation });
  const refresh = `refresh-${generation}`;
  issued.set(access, { person, via });
  refreshTokens.set(refresh, { person, via });
  return Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" });
}

beforeAll(async () => {
  writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n");
  // The repositories of the copy of ADO: <org>/<project>/_git/<repo>. A project name can have a space.
  for (const path of ["contoso/My Project/_git/app", "contoso/tools/_git/tools", "other/p/_git/r"]) {
    const bare = join(dir, "upstream", path);
    mkdirSync(join(bare, ".."), { recursive: true });
    expect((await run(["init", "--bare", bare])).code).toBe(0);
  }

  entra = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const form = new URLSearchParams(await request.text());
      entraForms.push(form);
      if (url.pathname === `/${TENANT}/oauth2/v2.0/devicecode`) {
        if (form.get("client_id") !== CLI_CLIENT) return Response.json({ error: "invalid_client" }, { status: 400 });
        return Response.json({ device_code: "device-1", user_code: "ADO-1234", verification_uri: "https://microsoft.test/devicelogin", interval: 5 });
      }
      if (url.pathname !== `/${TENANT}/oauth2/v2.0/token`) return new Response("", { status: 404 });
      const grant = form.get("grant_type");
      const confidential = form.get("client_id") === API_CLIENT && form.get("client_assertion") === MI_ASSERTION;
      if (grant === "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        if (!confidential) return Response.json({ error: "invalid_client" }, { status: 401 });
        const person = form.get("assertion") ?? "";
        const refused = oboRefused.get(person);
        if (refused) return Response.json({ error: refused, error_description: `AADSTS50076: ${refused}.\r\nTrace ID: 1` }, { status: 400 });
        return token(person, "obo");
      }
      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        if (form.get("client_id") !== CLI_CLIENT) return Response.json({ error: "invalid_client" }, { status: 400 });
        if (!deviceApproved) return Response.json({ error: "authorization_pending" }, { status: 400 });
        return token("bob", "device");
      }
      if (grant === "refresh_token") {
        const found = refreshTokens.get(form.get("refresh_token") ?? "");
        if (!found) return Response.json({ error: "invalid_grant", error_description: "AADSTS70008: expired" }, { status: 400 });
        // A refresh token works only for the client that got it.
        if (found.via === "obo" ? !confidential : form.get("client_id") !== CLI_CLIENT || form.has("client_assertion")) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        refreshTokens.delete(form.get("refresh_token")!);
        return token(found.person, found.via);
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    },
  });

  ado = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      adoPaths.push(url.pathname);
      const authorization = request.headers.get("authorization") ?? "";
      seenAuthorization.add(authorization);
      if (!issued.has(authorization.replace(/^Bearer /, ""))) return new Response("", { status: 401, headers: { "www-authenticate": "Bearer" } });
      const path = decodeURIComponent(url.pathname.slice(1));
      // ADO has no "<repo>.git" and needs "_git".
      if (!/^[^/]+\/[^/]+\/_git\/[^/.]+\/(info\/refs|git-[a-z-]+)$/.test(path)) return new Response("", { status: 404 });
      const service = path.endsWith("/info/refs") ? url.searchParams.get("service")! : path.split("/").pop()!;
      const repository = join(dir, "upstream", path.replace(/\/(info\/refs|git-[a-z-]+)$/, ""));
      const advertise = path.endsWith("/info/refs");
      let body = advertise ? undefined : new Uint8Array(await request.arrayBuffer());
      if (body && request.headers.get("content-encoding") === "gzip") body = Bun.gunzipSync(body);
      const child = Bun.spawn(["git", service.slice(4), "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repository], {
        stdin: body ? new Blob([body]) : "ignore", stdout: "pipe", stderr: "ignore",
        env: { ...process.env, GIT_PROTOCOL: request.headers.get("git-protocol") ?? "" },
      });
      const output = new Uint8Array(await new Response(child.stdout).arrayBuffer());
      // Wait for the end of the git program: on Windows a running program holds its files, and the folder cannot be removed.
      await child.exited;
      const head = advertise ? new TextEncoder().encode(`${packet(`# service=${service}\n`)}0000`) : new Uint8Array();
      return new Response(Buffer.concat([head, output]), {
        headers: { "content-type": `application/x-${service}-${advertise ? "advertisement" : "result"}`, "cache-control": "no-cache" },
      });
    },
  });

  store = new SqliteStore();
  host = new AzureDevOpsHost({
    tenantId: TENANT,
    clientId: API_CLIENT,
    assertion: async () => MI_ASSERTION,
    publicClientId: CLI_CLIENT,
    organizations: ["contoso"],
    authority: `http://localhost:${entra.port}`,
    upstream: `http://localhost:${ado.port}`,
    app: new ManagedIdentityGitCredential({ clientId: MI_DEFAULT, source: () => identitySource(MI_DEFAULT), now: () => clock }),
    apps: { "ado-read": new ManagedIdentityGitCredential({ clientId: MI_READ, source: () => identitySource(MI_READ), now: () => clock }) },
    now: () => clock,
  });
  const service = new ControlPlane({
    store,
    allowedUsers: new Set(["alice", "bob"]),
    verifier: {
      async verify(token) {
        if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
        return { id: token, tenant: "t", login: `${token}@example.com` };
      },
    },
    sealer: await AesSealer.fromBase64(Buffer.alloc(32, 9).toString("base64")),
    providers: [],
    gitHosts: [host],
    agents: {
      tenantId: TENANT,
      settings: parseAgentSettings(AGENTS),
      tokens: {
        async token() {
          throw new Error("the Azure DevOps tests use no Azure token of an agent identity");
        },
      },
    },
    now: () => clock,
  });
  control = Bun.serve({ port: 0, fetch: service.fetch });
});

afterAll(async () => {
  proxy?.stop(true);
  await Promise.all([entra.stop(true), ado.stop(true), control.stop(true)]);
  await removeFolder(dir);
});

/**
 * Removes the folder of the test. On Windows a file can stay locked for a short time after the program that used it ended
 * (an antivirus scan, the search index): EBUSY or EPERM. Then try again, for at most 5 seconds.
 */
async function removeFolder(path: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 25 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
      await Bun.sleep(200);
    }
  }
}

const api = (path: string, user: string, method = "GET", body?: unknown) =>
  fetch(`http://localhost:${control.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** The gitconfig of a sandbox of this person, from the logins of the control plane, with the sandbox token in the proxy address. */
async function sandboxGitconfig(user: string, sandbox: string): Promise<string> {
  const { token } = (await (await api(`/v1/sandboxes/${sandbox}/token`, user, "POST")).json()) as { token: string };
  const { logins } = (await (await api("/v1/logins", user)).json()) as { logins: { host: string; gitRewrites?: { path: string; insteadOf: string[] }[] }[] };
  const text = gitConfig(`http://sand:${token}@localhost:${control.port}`, logins.map((login) => ({ host: login.host, rewrites: login.gitRewrites })));
  writeFileSync(join(dir, "gitconfig"), `[init]\n\tdefaultBranch = main\n${text}`);
  return token;
}

test("the organizations of the deployment", () => {
  expect(parseOrganizations("contoso, fabrikam-2")).toEqual(["contoso", "fabrikam-2"]);
  expect(() => parseOrganizations("")).toThrow();
  expect(() => parseOrganizations("contoso,Contoso")).toThrow("two times");
  expect(() => parseOrganizations("con/toso")).toThrow();
});

test("the proxy maps each ADO URL form to the path at dev.azure.com, only for the listed organizations", () => {
  expect(host.upstreamPath("contoso/My%20Project/_git/app")).toBe("contoso/My%20Project/_git/app");
  expect(host.upstreamPath("Contoso/tools/_git/tools.git")).toBe("contoso/tools/_git/tools");
  expect(host.upstreamPath("contoso/_git/tools")).toBe("contoso/_git/tools");
  expect(host.upstreamPath("contoso/ssh/tools/tools")).toBe("contoso/tools/_git/tools");
  expect(host.upstreamPath("other/p/_git/r")).toBeNull();
  expect(host.upstreamPath("contoso/tools/tools")).toBeNull();
  expect(host.upstreamPath("contoso/tools/_apis/git")).toBeNull();
  expect(host.upstreamPath("contoso/_git/_git/x")).toBeNull();
  const query = new URLSearchParams("service=git-upload-pack");
  expect(parseGitPath("/git/dev.azure.com/contoso/My%20Project/_git/app/info/refs", query)?.repository).toBe("contoso/My%20Project/_git/app");
  expect(parseGitPath("/git/dev.azure.com/contoso/%2e%2e/_git/app/info/refs", query)).toBeNull();
  expect(parseGitPath("/git/dev.azure.com/contoso/a%2Fb/_git/app/info/refs", query)).toBeNull();
});

test("the gitconfig sends each ADO URL form to the proxy and leaves out a value it cannot hold", () => {
  const text = gitConfig("https://control.test", [{ host: "dev.azure.com", rewrites: host.rewrites() }, "github.com"]);
  expect(text).toContain('[url "https://control.test/git/dev.azure.com/contoso/"]\n\tinsteadOf = https://dev.azure.com/contoso/\n\tinsteadOf = https://contoso@dev.azure.com/contoso/\n\tinsteadOf = https://contoso.visualstudio.com/\n');
  expect(text).toContain('[url "https://control.test/git/dev.azure.com/contoso/ssh/"]\n\tinsteadOf = git@ssh.dev.azure.com:v3/contoso/\n');
  expect(text).toContain('[url "https://control.test/git/github.com/"]\n\tinsteadOf = https://github.com/\n');
  const bad = gitConfig("https://control.test", [{
    host: "dev.azure.com",
    rewrites: [
      { path: "github.com/", insteadOf: ["https://github.com/"] },
      { path: "dev.azure.com/x/", insteadOf: ['https://x"]\n[core]\n\tsshCommand = evil'] },
    ],
  }]);
  expect(bad).not.toContain("insteadOf");
});

test("the account of the engineer comes from the claims of the ADO token", async () => {
  const login = { access: jwt({ name: "Ada Lovelace", upn: "ada@contoso.test" }), refresh: "r", expires: 0, via: "obo" as const };
  expect(await host.account(login)).toEqual({ name: "Ada Lovelace", email: "ada@contoso.test" });
  await expect(host.account({ ...login, access: jwt({ name: "No Mail" }) })).rejects.toThrow("e-mail");
});

test("the engineer logs in to ADO from the Entra sign-in, with no browser step", async () => {
  const started = await api("/v1/logins/azure-devops/start", "alice", "POST");
  expect(started.status).toBe(200);
  expect(await started.json()).toEqual({ status: "ok" });
  // The on-behalf-of grant: the token of the person as the assertion, the managed identity as the client credential.
  const obo = entraForms.find((form) => form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer")!;
  expect(obo.get("assertion")).toBe("alice");
  expect(obo.get("client_id")).toBe(API_CLIENT);
  expect(obo.get("requested_token_use")).toBe("on_behalf_of");
  expect(obo.get("scope")).toBe("499b84ac-1321-427f-aa17-267ca6975798/user_impersonation offline_access");
  expect(obo.has("client_secret")).toBe(false);
  const { logins } = (await (await api("/v1/logins", "alice")).json()) as { logins: object[] };
  expect(logins).toEqual([expect.objectContaining({
    provider: "azure-devops", kind: "git", host: "dev.azure.com", flow: "service", status: "ok",
    gitUser: { name: "Person alice", email: "alice@contoso.test" },
    gitRewrites: host.rewrites(),
  })]);
  expect((await store.getCredential("alice", "azure-devops"))!.sealed).not.toContain("refresh-");
});

test("if Entra refuses the on-behalf-of grant, the login falls back to the device code of the CLI client", async () => {
  oboRefused.set("bob", "interaction_required");
  const started = (await (await api("/v1/logins/azure-devops/start", "bob", "POST")).json()) as { prompt: { url: string; code: string }; ticket: string };
  expect(started.prompt).toMatchObject({ url: "https://microsoft.test/devicelogin", code: "ADO-1234" });
  const poll = async () => ((await (await api("/v1/logins/azure-devops/poll", "bob", "POST", { ticket: started.ticket })).json()) as { status: string }).status;
  expect(await poll()).toBe("pending");
  deviceApproved = true;
  expect(await poll()).toBe("ok");
  expect((await store.getCredential("bob", "azure-devops"))!.status).toBe("ok");
});

test("a host with no public client gives the reason of Entra, not a device code", async () => {
  const strict = new AzureDevOpsHost({
    tenantId: TENANT, clientId: API_CLIENT, assertion: async () => MI_ASSERTION, organizations: ["contoso"],
    authority: `http://localhost:${entra.port}`,
  });
  oboRefused.set("carol", "interaction_required");
  await expect(strict.startLogin({ userToken: "carol" })).rejects.toThrow("AADSTS50076: interaction_required.");
  await expect(strict.startLogin({})).rejects.toThrow("no Entra token");
});

/**
 * Git in the sandbox through the proxy, in three tests on one clone (each Git command is a few programs: one test with
 * all of them did not end in its time limit on a busy computer).
 */
let adoToken = "";
const adoWork = () => join(dir, "work");

test("git in the sandbox clones an ADO repository with the URL of the Clone button, and the first push makes main", async () => {
  adoToken = await sandboxGitconfig("alice", "ado1");
  const work = adoWork();
  // The URL of the "Clone" button of ADO: with the organization as the user name, and a project with a space.
  const clone = await run(["clone", "https://contoso@dev.azure.com/contoso/My%20Project/_git/app", work]);
  expect(clone.err).not.toContain("fatal");
  expect(clone.code).toBe(0);
  writeFileSync(join(work, "file.txt"), "from the sandbox\n");
  expect((await run(["add", "file.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "First"], work)).code).toBe(0);
  // An empty repository has no protected branch: the first push can make main.
  expect((await run(["push", "origin", "HEAD:main"], work)).code).toBe(0);
}, GIT_TEST_TIMEOUT);

test("git in the sandbox: main is protected now, and a push to another branch works", async () => {
  const work = adoWork();
  // The repository is not empty now: main is protected.
  writeFileSync(join(work, "file.txt"), "second\n");
  expect((await run(["commit", "-am", "Second"], work)).code).toBe(0);
  const refused = await run(["push", "origin", "HEAD:main"], work);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("protected branch");
  expect((await run(["push", "origin", "HEAD:feature/x"], work)).code).toBe(0);
}, GIT_TEST_TIMEOUT);

test("git in the sandbox: the other URL forms work, and ADO sees only the ADO token of the engineer", async () => {
  const token = adoToken;
  // The other forms: the old visualstudio.com form, and the SSH form (sent to HTTPS by the gitconfig).
  expect((await run(["ls-remote", "https://contoso.visualstudio.com/DefaultCollection/My%20Project/_git/app"])).out).toContain("refs/heads/feature/x");
  expect((await run(["ls-remote", "https://dev.azure.com/contoso/My%20Project/_git/app"])).out).toContain("refs/heads/main");
  const ssh = await run(["clone", "git@ssh.dev.azure.com:v3/contoso/tools/tools", join(dir, "tools")]);
  expect(ssh.err).not.toContain("fatal");
  expect(ssh.code).toBe(0);

  // ADO saw only the ADO token of the engineer, never the sandbox token; and only "_git" paths, never "<repo>.git".
  expect([...seenAuthorization].join()).not.toContain(token);
  expect([...seenAuthorization].every((value) => value.startsWith("Bearer ") && issued.get(value.slice(7))?.person === "alice")).toBe(true);
  expect(adoPaths.every((path) => path.includes("/_git/") && !path.includes(".git/"))).toBe(true);
  const audit = (await store.listAudit(20)).filter((entry) => entry.action === "git.push");
  expect(audit[0]).toMatchObject({ actor: "sandbox:ado1", detail: { host: "dev.azure.com", repository: "contoso/My%20Project/_git/app" } });
}, GIT_TEST_TIMEOUT);

test("the proxy refuses an organization that is not in the list, before any request to ADO", async () => {
  const token = await sandboxGitconfig("alice", "ado2");
  const before = adoPaths.length;
  const response = await fetch(`http://localhost:${control.port}/git/dev.azure.com/other/p/_git/r/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Basic ${Buffer.from(`sand:${token}`).toString("base64")}` },
  });
  expect(response.status).toBe(404);
  expect(adoPaths.length).toBe(before);
  // With no rewrite for the organization, Git does not send the URL to the proxy at all.
  // The HTTP proxy closes the connection: the call never reaches the real dev.azure.com. A closed port as the proxy would
  // do the same, but on Windows a refused connection takes 2 seconds or more (the system tries again), too slow for this test.
  const closing = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        proxyConnections += 1;
        socket.end();
      },
      data() {},
    },
  });
  proxy = closing;
  expect((await run(["-c", `http.proxy=http://127.0.0.1:${closing.port}`, "ls-remote", "https://other@dev.azure.com/other/p/_git/r"])).code).not.toBe(0);
  expect(proxyConnections).toBeGreaterThan(0);
  expect(adoPaths.length).toBe(before);
});

test("the control plane renews the ADO login with the client that got it, and asks for a new login when Entra refuses", async () => {
  const before = (await store.getCredential("alice", "azure-devops"))!;
  clock = new Date(clock.getTime() + 55 * 60_000);
  const service = new ControlPlane({
    store, allowedUsers: new Set(["alice", "bob"]),
    verifier: { async verify() { throw new IdentityError("no"); } },
    sealer: await AesSealer.fromBase64(Buffer.alloc(32, 9).toString("base64")),
    providers: [], gitHosts: [host], now: () => clock,
  });
  expect(await service.refreshDue()).toBe(2);
  const after = (await store.getCredential("alice", "azure-devops"))!;
  expect(after.status).toBe("ok");
  expect(after.sealed).not.toBe(before.sealed);
  const refreshes = entraForms.filter((form) => form.get("grant_type") === "refresh_token");
  // alice: on-behalf-of, thus the API client with the managed identity. bob: the device code of the CLI client, with no assertion.
  expect(refreshes.map((form) => form.get("client_id")).sort()).toEqual([API_CLIENT, CLI_CLIENT].sort());

  // Entra refuses the refresh token (90 days with no use, or a revoked session): the person must log in again.
  refreshTokens.clear();
  clock = new Date(clock.getTime() + 55 * 60_000);
  await service.refreshDue();
  expect((await store.getCredential("alice", "azure-devops"))!.status).toBe("needs_login");
});

test("a Git policy for Azure DevOps names organization/project/repository, and a named credential is a managed identity", () => {
  const settings = (git: unknown, gitApps: unknown = {}) =>
    parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT }, gitApps, identities: [{ name: "a", blueprint: "dev", clientId: MI_DEFAULT, users: ["*"], git }] }));
  const parsed = settings(
    { "dev.azure.com": { app: "ado", repositories: ["contoso/My Project/app", "contoso/tools/_git/tools.git"], access: "write" } },
    { ado: { host: "dev.azure.com", managedIdentity: MI_READ.toUpperCase() } },
  );
  expect(parsed.gitApps).toEqual({ ado: { host: "dev.azure.com", managedIdentity: MI_READ } });
  expect(parsed.identities[0]!.git!["dev.azure.com"]).toEqual([{ app: "ado", repositories: ["contoso/My Project/app", "contoso/tools/tools"], access: "write" }]);

  expect(() => settings({ "dev.azure.com": { repositories: ["contoso/app"] } })).toThrow('"organization/project/repository"');
  expect(() => settings({ "dev.azure.com": { repositories: ["contoso/p/*"] } })).toThrow("no wildcards");
  expect(() => settings({}, { ado: { host: "github.com", managedIdentity: MI_READ } })).toThrow("only for the host dev.azure.com");
  expect(() => settings({}, { ado: { host: "dev.azure.com", appId: "1", key: "k" } })).toThrow('"managedIdentity" only');
  expect(() => settings({}, { ado: { host: "dev.azure.com", managedIdentity: "sand-ado-git-id" } })).toThrow("client ID (a GUID)");
  // A GitHub App cannot be the credential of an Azure DevOps policy, and the reverse.
  expect(() =>
    settings({ "dev.azure.com": { app: "gh", repositories: ["contoso/p/r"] } }, { gh: { host: "github.com", appId: "1", key: "https://v.vault.azure.net/keys/k/0123456789abcdef0123456789abcdef" } }),
  ).toThrow('names the App "gh" of the host github.com');
});

test("the proxy path forms of Azure DevOps give the repository name of a policy", () => {
  const name = (text: string) => repositoryName(text, "dev.azure.com");
  expect(name("contoso/My%20Project/_git/app")).toBe("contoso/My Project/app");
  expect(name("contoso/tools/_git/tools.git")).toBe("contoso/tools/tools");
  // The short form: the project has the name of the repository.
  expect(name("contoso/_git/tools")).toBe("contoso/tools/tools");
  expect(name("contoso/_git")).toBeNull();
  expect(name("contoso/p/_git/_git")).toBeNull();
  expect(name("contoso/p/../r")).toBeNull();
  // Other hosts keep "owner/name".
  expect(repositoryName("org/repo.git")).toBe("org/repo");
  expect(repositoryName("contoso/p/r")).toBeNull();
});

test("the managed identity credential keeps one token until shortly before its end, and gets a new source after a refusal", async () => {
  let now = new Date("2026-01-01T00:00:00Z");
  let sources = 0;
  let tokens = 0;
  const credential = new ManagedIdentityGitCredential({
    clientId: MI_DEFAULT,
    now: () => now,
    source: () => {
      sources += 1;
      return { async getToken() { tokens += 1; return { token: `t${tokens}`, expiresOnTimestamp: now.getTime() + 3600_000 }; } };
    },
  });
  const policy = { repositories: ["contoso/p/r"], access: "read" as const };
  // Two requests at the same time make one token request.
  expect(await Promise.all([credential.authorization("a", "r", policy), credential.authorization("b", "r", policy)])).toEqual(["Bearer t1", "Bearer t1"]);
  now = new Date(now.getTime() + 54 * 60_000);
  expect(await credential.authorization("a", "r", policy)).toBe("Bearer t1");
  now = new Date(now.getTime() + 2 * 60_000);
  expect(await credential.authorization("a", "r", policy)).toBe("Bearer t2");
  // Azure DevOps refused the token: a new source, because the old one can hold the token in its memory.
  await credential.refused("Bearer t1");
  expect(sources).toBe(1);
  await credential.refused("Bearer t2");
  expect(sources).toBe(2);
  expect(await credential.authorization("a", "r", policy)).toBe("Bearer t3");

  const failing = new ManagedIdentityGitCredential({ clientId: MI_DEFAULT, source: () => ({ async getToken() { throw new Error("no IMDS"); } }) });
  await expect(failing.authorization("a", "r", policy)).rejects.toMatchObject({ status: 502, message: expect.stringContaining("no IMDS") });
});

test("an agent identity with a Git policy uses the managed identity for Azure DevOps, never the login of the engineer", async () => {
  const LOCAL = { backend: "docker", location: "laptop", state: "running" };
  const sandbox = async (id: string, identity: string) => {
    expect((await api(`/v1/sandboxes/${id}`, "alice", "PUT", { ...LOCAL, name: id, identity })).status).toBe(200);
    return ((await (await api(`/v1/sandboxes/${id}/token`, "alice", "POST")).json()) as { token: string }).token;
  };
  const remote = (token: string, path: string) => `http://sand:${token}@localhost:${control.port}/git/dev.azure.com/${path}`;
  writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n");

  const writer = await sandbox("agent-writer", "agent-ado");
  seenAuthorization.clear();
  const work = join(dir, "agent-work");
  expect((await run(["clone", remote(writer, "contoso/tools/_git/tools"), work])).code).toBe(0);
  writeFileSync(join(work, "agent.txt"), "from an agent\n");
  expect((await run(["add", "agent.txt"], work)).code).toBe(0);
  expect((await run(["commit", "-m", "Agent"], work)).code).toBe(0);
  const push = await run(["push", "origin", "HEAD:feature/agent"], work);
  expect(push.err).not.toContain("fatal");
  expect(push.code).toBe(0);
  // ADO saw only tokens of the default managed identity: one token for the clone and the push.
  expect([...seenAuthorization].every((value) => issued.get(value.slice(7))?.person === `mi:${MI_DEFAULT}`)).toBe(true);
  expect(identityTokenRequests[MI_DEFAULT]).toBe(1);
  const audit = (await store.listAudit(20)).filter((entry) => entry.action === "git.push");
  expect(audit[0]).toMatchObject({
    actor: "sandbox:agent-writer",
    detail: { host: "dev.azure.com", repository: "contoso/tools/_git/tools", credential: "managed-identity", identity: "agent-ado", app: "default" },
  });

  // The policy is the limit: another repository is refused before any request to ADO.
  const paths = adoPaths.length;
  expect((await run(["ls-remote", remote(writer, "contoso/My%20Project/_git/app")])).code).not.toBe(0);
  expect(adoPaths.length).toBe(paths);

  // A read policy with a named credential: clone with that managed identity, and no push.
  const reader = await sandbox("agent-reader", "agent-ado-read");
  seenAuthorization.clear();
  const read = join(dir, "agent-read");
  const clone = await run(["clone", remote(reader, "contoso/My%20Project/_git/app"), read]);
  expect(clone.code).toBe(0);
  expect([...seenAuthorization].every((value) => issued.get(value.slice(7))?.person === `mi:${MI_READ}`)).toBe(true);
  writeFileSync(join(read, "x.txt"), "x\n");
  expect((await run(["add", "x.txt"], read)).code).toBe(0);
  expect((await run(["commit", "-m", "X"], read)).code).toBe(0);
  const refused = await run(["push", "origin", "HEAD:feature/x2"], read);
  expect(refused.code).not.toBe(0);
  // Git does not show the reason of a 403. The proxy gives it.
  const answer = await fetch(`http://localhost:${control.port}/git/dev.azure.com/contoso/My%20Project/_git/app/info/refs?service=git-receive-pack`, {
    headers: { authorization: `Bearer ${reader}` },
  });
  expect(answer.status).toBe(403);
  expect(await answer.text()).toContain("permits only clone and fetch");
}, GIT_TEST_TIMEOUT);
