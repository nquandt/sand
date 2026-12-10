import { afterAll, beforeAll, expect, test } from "bun:test";
import { GIT_CONFIG_PATH, GIT_IDENTITY_WARNING_PATH, connectSandbox, gitConfig, type ControlApi, type SandboxFiles } from "../src/client/gateway.ts";
import type { LoginStatus } from "../src/client/control.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import { GitHubHost, LOGIN_PATTERN } from "../src/control/git.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { SandError } from "../src/contract/types.ts";
import { FakeLink } from "./fake-link.ts";

/** The Git identity from GitHub (slice 1): EMU logins with an underscore, and a visible failure when GitHub does not give it. */

const HOST = "github.test";
/** What the fake GitHub answers for `GET /user`: a status, or a body. */
let answer: { status: number; body: unknown } = { status: 200, body: {} };
let github: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  github = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/v3/user") return new Response("not found", { status: 404 });
      if (request.headers.get("authorization") !== "Bearer gh-access") return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(answer.body, { status: answer.status });
    },
  });
});
afterAll(() => github.stop(true));

const EMU = { id: 7, login: "alice_contoso", name: "Alice Contoso" };

test("an EMU login with an underscore is accepted, and the noreply address carries it", async () => {
  answer = { status: 200, body: { ...EMU, email: "private@example.test" } };
  const host = new GitHubHost({ clientId: "app", host: HOST, upstream: `http://localhost:${github.port}` });
  const account = await host.account({ access: "gh-access" } as any);
  expect(account).toEqual({ name: "Alice Contoso", email: `7+alice_contoso@users.noreply.${HOST}` });
});

test("the login pattern rejects what it must, and accepts the forms GitHub uses", () => {
  for (const bad of ["a\nb", "a b", "a@b", "a]b", "a<b", "a>b", "a[b", '"a', "", "-a", "a-", "x".repeat(65)]) {
    expect(LOGIN_PATTERN.test(bad)).toBe(false);
  }
  for (const good of ["alice", "alice-gh", "alice_contoso", "a", "x".repeat(64)]) {
    expect(LOGIN_PATTERN.test(good)).toBe(true);
  }
});

test("GitHub gives a login that is not allowed: the account call fails and names no token", async () => {
  const host = new GitHubHost({ clientId: "app", host: HOST, upstream: `http://localhost:${github.port}` });
  for (const bad of ["a\nb", "a b", "a@b", "a]b", "x".repeat(65)]) {
    answer = { status: 200, body: { id: 7, login: bad, name: "N" } };
    const failure = host.account({ access: "gh-access" } as any);
    await expect(failure).rejects.toThrow(`${HOST} gave an account with no id or login`);
    await failure.catch((error: Error) => expect(error.message).not.toContain("gh-access"));
  }
});

test("a 401 from GitHub says the login expired and to sign in", async () => {
  answer = { status: 401, body: { message: "Bad credentials" } };
  const host = new GitHubHost({ clientId: "app", host: HOST, upstream: `http://localhost:${github.port}` });
  await expect(host.account({ access: "gh-expired" } as any)).rejects.toThrow("sign in");
});

test("the Git config of an underscore login has the name and the escaped e-mail", () => {
  const text = gitConfig("https://control.test", [HOST], { name: 'Alice "Q" Contoso', email: `7+alice_contoso@users.noreply.${HOST}` });
  expect(text).toContain("[user]\n");
  expect(text).toContain('\tname = "Alice \\"Q\\" Contoso"\n');
  expect(text).toContain(`\temail = "7+alice_contoso@users.noreply.${HOST}"\n`);
});

// ---- the control plane: /v1/logins

class RecordingFiles implements SandboxFiles {
  files = new Map<string, string>();
  async putFile(_name: string, path: string, data: Uint8Array) {
    this.files.set(path, new TextDecoder().decode(data));
  }
  async getFile(_name: string, path: string) {
    const text = this.files.get(path);
    if (text === undefined) throw new SandError("not_found", `no file "${path}"`);
    return new TextEncoder().encode(text);
  }
}

class FakeControl implements ControlApi {
  readonly url = "https://control.test";
  constructor(private readonly statuses: LoginStatus[]) {}
  async logins() {
    return this.statuses;
  }
  async sandboxToken() {
    return "sbt_sb1_1";
  }
  async sandboxAccess() {
    return { identity: null, credentialsOutside: false };
  }
  async revokeSandbox() {
    return 0;
  }
}

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

async function setup(access: string) {
  const store = new SqliteStore();
  const sealer = await AesSealer.fromBase64(AesSealer.newKey());
  const service = new ControlPlane({
    store,
    sessions: await sqliteSessionStore(),
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer,
    providers: [],
    gitHosts: [new GitHubHost({ clientId: "app", host: HOST, upstream: `http://localhost:${github.port}` })],
    cloud: new FakeBackend({ kind: "azure" }),
    cloudLocation: "testregion",
    linkEndpoint: new FakeLink().endpoint,
    link: new FakeLink(),
  });
  const call = async (method: string, path: string) => {
    const reply = await service.fetch(new Request(`http://control.test${path}`, { method, headers: { authorization: "Bearer alice" } }));
    return { status: reply.status, body: (await reply.json()) as any };
  };
  await call("GET", "/v1/sandboxes"); // Makes the user record.
  await store.putCredential({
    userId: "id-alice",
    provider: "github",
    sealed: await sealer.seal(JSON.stringify({ access }), "id-alice/github"),
    status: "ok",
    refreshAt: null,
    lastError: null,
    updatedAt: new Date().toISOString(),
  });
  return { call };
}

test("/v1/logins gives the identity of an EMU login, and no error", async () => {
  answer = { status: 200, body: { ...EMU } };
  const { call } = await setup("gh-access");
  const github = (await call("GET", "/v1/logins")).body.logins.find((login: any) => login.provider === "github");
  expect(github.gitUser).toEqual({ name: "Alice Contoso", email: `7+alice_contoso@users.noreply.${HOST}` });
  expect(github.gitUserError).toBeUndefined();
});

test("/v1/logins with a login that is not allowed: gitUser null and gitUserError set", async () => {
  answer = { status: 200, body: { id: 7, login: "a b", name: "N" } };
  const { call } = await setup("gh-access");
  const github = (await call("GET", "/v1/logins")).body.logins.find((login: any) => login.provider === "github");
  expect(github.gitUser).toBeNull();
  expect(github.gitUserError).toContain("GitHub identity lookup failed");
  expect(github.gitUserError).toContain(`${HOST} gave an account with no id or login`);
});

test("/v1/logins with an expired GitHub login: gitUserError tells the person to sign in", async () => {
  answer = { status: 401, body: {} };
  const { call } = await setup("gh-expired");
  const github = (await call("GET", "/v1/logins")).body.logins.find((login: any) => login.provider === "github");
  expect(github.gitUser).toBeNull();
  expect(github.gitUserError).toContain("sign in");
});

// ---- the sandbox: connectSandbox writes the warning file and returns the error

function gitStatus(extra: Partial<LoginStatus>): LoginStatus {
  return { provider: "github", kind: "git", host: HOST, status: "ok", updatedAt: null, lastError: null, ...extra } as LoginStatus;
}

test("connectSandbox writes the reason for a missing Git identity, and returns it", async () => {
  const files = new RecordingFiles();
  const control = new FakeControl([gitStatus({ gitUser: null, gitUserError: "GitHub identity lookup failed: the GitHub login expired; sign in again" })]);
  const link = await connectSandbox(files, control, { id: "sb1", name: "demo" }, { outside: false });
  expect(link.gitUserError).toBe("GitHub identity lookup failed: the GitHub login expired; sign in again");
  expect(files.files.get(GIT_IDENTITY_WARNING_PATH)).toBe("GitHub identity lookup failed: the GitHub login expired; sign in again\n");
  expect(files.files.get(GIT_CONFIG_PATH)).not.toContain("[user]");
});

test("connectSandbox clears the warning file when the identity is fine, and writes the underscore identity", async () => {
  const files = new RecordingFiles();
  files.files.set(GIT_IDENTITY_WARNING_PATH, "old\n");
  const control = new FakeControl([gitStatus({ gitUser: { name: "Alice Contoso", email: `7+alice_contoso@users.noreply.${HOST}` } })]);
  const link = await connectSandbox(files, control, { id: "sb1", name: "demo" });
  expect(link.gitUserError).toBeUndefined();
  expect(files.files.get(GIT_IDENTITY_WARNING_PATH)).toBe("");
  expect(files.files.get(GIT_CONFIG_PATH)).toContain(`email = "7+alice_contoso@users.noreply.${HOST}"`);
});
