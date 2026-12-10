import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";

/** The repositories of a sandbox reach its sessions through the sandbox PUT, the create call and the bridge hello (0.9.6). */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const BOB = "bbbbbbbb-0000-0000-0000-000000000002";

let userToken: (oid: string) => Promise<string>;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  userToken = (oid) =>
    new SignJWT({ oid, tid: TENANT, scp: "sand.use", preferred_username: `${oid}@test` })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime("5m")
      .sign(privateKey);
});

describe("repositories on the control plane", () => {
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  let alice: string;
  let bob: string;
  const record = { name: "adoplus", backend: "docker", location: "pc", state: "running" };

  beforeEach(async () => {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    service = new ControlPlane({ store, sessions, allowedUsers: new Set([ALICE, BOB]), verifier, sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [] });
    alice = await userToken(ALICE);
    bob = await userToken(BOB);
  });

  async function call(method: string, path: string, token: string, body?: unknown) {
    const response = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  }

  async function sandboxToken(sandboxId: string): Promise<string> {
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    return token;
  }

  test("sand new --from: the repositories in the PUT reach the terminal session of the sandbox", async () => {
    const put = await call("PUT", "/v1/sandboxes/sbx-a", alice, { ...record, repos: [{ repo: "nquandt/adoplus", baseBranch: "main" }, { repo: "git@github.com:nquandt/femur.git" }] });
    expect(put.status).toBe(200);
    expect((await sessions.sandboxRepos(ALICE, "sbx-a")).map((r) => r.repo)).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    const list = (await call("GET", "/v1/sessions", alice)).body.sessions as any[];
    const mine = list.filter((s) => s.currentSandboxId === "sbx-a");
    for (const session of mine) expect(session.repos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
  });

  test("an old chat session gets the repositories from the next PUT; a later session carries them", async () => {
    await call("PUT", "/v1/sandboxes/sbx-b", alice, record);
    const chat = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", sandboxId: "sbx-b", title: "adoplus" });
    expect(chat.status).toBe(201);
    const id = chat.body.session.id as string;
    await sessions.setRuntime(id, { currentSandboxId: "sbx-b" });
    expect(chat.body.session.repos).toEqual([]);
    expect((await call("PUT", "/v1/sandboxes/sbx-b", alice, { repos: [{ repo: "nquandt/adoplus", baseBranch: "main" }] })).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.session.repos).toEqual(["nquandt/adoplus"]);
  });

  test("the create call with repositories stores them; a URL with a credential becomes its key", async () => {
    await call("PUT", "/v1/sandboxes/sbx-c", alice, { ...record, name: "femur" });
    const made = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", sandboxId: "sbx-c", repos: [{ repo: "https://tok:en@github.com/nquandt/femur.git", baseBranch: "main" }] });
    expect(made.status).toBe(201);
    expect(made.body.session.repos).toEqual(["nquandt/femur"]);
  });

  test("a PUT with a URL that has a credential stores the key; a bad list is refused", async () => {
    expect((await call("PUT", "/v1/sandboxes/sbx-d", alice, { ...record, repos: [{ repo: "https://x-access-token:ghs_SECRET@github.com/nquandt/adoplus.git" }] })).status).toBe(200);
    expect((await sessions.sandboxRepos(ALICE, "sbx-d")).map((r) => r.repo)).toEqual(["nquandt/adoplus"]);
    expect(JSON.stringify(await sessions.db.all("SELECT * FROM sandbox_repositories"))).not.toMatch(/SECRET|x-access-token/);
    expect((await call("PUT", "/v1/sandboxes/sbx-d", alice, { repos: "nquandt/adoplus" })).status).toBe(400);
    expect((await call("PUT", "/v1/sandboxes/sbx-d", alice, { repos: [{ repo: "not a repository" }] })).status).toBe(400);
    expect((await call("PUT", "/v1/sandboxes/sbx-d", alice, { repos: Array.from({ length: 21 }, (_, i) => ({ repo: `o/r${i}` })) })).status).toBe(400);
  });

  test("a sandbox token cannot set repositories", async () => {
    await call("PUT", "/v1/sandboxes/sbx-e", alice, record);
    const token = await sandboxToken("sbx-e");
    await call("PUT", "/v1/sandboxes/sbx-e", token, { repos: [{ repo: "evil/repo" }], state: "running" });
    expect(await sessions.sandboxRepos(ALICE, "sbx-e")).toEqual([]);
  });

  test("the hello of a bridge with repositories is display only: the last list, no credential, not inherited", async () => {
    await call("PUT", "/v1/sandboxes/sbx-f", alice, { ...record, name: "old" });
    const chat = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", sandboxId: "sbx-f" });
    const id = chat.body.session.id as string;
    await sessions.setRuntime(id, { currentSandboxId: "sbx-f" });
    const token = await sandboxToken("sbx-f");
    const hello = (repos?: string[]) => ({ messages: [{ type: "hello", harness: "fake", capabilities: [], resumeFromBridgeSeq: 0, ...(repos ? { repos } : {}) }] });
    // An old bridge sends no repositories: nothing changes.
    expect((await call("POST", `/bridge/v1/sessions/${id}/events`, token, hello())).status).toBe(200);
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual([]);
    // A URL in the report becomes its key, thus a token in it is not stored.
    expect((await call("POST", `/bridge/v1/sessions/${id}/events`, token, hello(["nquandt/adoplus", "https://u:SECRETTOKEN@github.com/nquandt/femur.git"]))).status).toBe(200);
    expect((await sessions.sessionById(id))!.repos).toEqual([]);
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    const listed = (await call("GET", "/v1/sessions", alice)).body.sessions.find((s: any) => s.id === id);
    expect(listed.repos).toEqual([]);
    expect(listed.reportedRepos).toEqual(["nquandt/adoplus", "nquandt/femur"]);
    // A later report replaces them (R13: the list of the workspace now). A hello with no repository changes nothing.
    await call("POST", `/bridge/v1/sessions/${id}/events`, token, hello(["other/repo"]));
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual(["other/repo"]);
    await call("POST", `/bridge/v1/sessions/${id}/events`, token, hello());
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual(["other/repo"]);
    // Not trusted: not in the table that the authorization reads, not on the sandbox, not for the next session.
    expect(await sessions.db.all("SELECT * FROM session_repositories")).toEqual([]);
    expect(await sessions.sandboxRepos(ALICE, "sbx-f")).toEqual([]);
    expect(JSON.stringify(await sessions.db.all("SELECT * FROM session_reported_repositories"))).not.toContain("SECRETTOKEN");
    const later = await sessions.createSession({ ownerUserId: ALICE, tenantId: TENANT, title: "later", harness: "fake", backend: "docker", mode: "terminal", source: "bridge", currentSandboxId: "sbx-f", nativeKey: "later" });
    expect(later.repos).toEqual([]);
    // The owner's own list comes first from then on; the report shows after it (R13: owned, used, reported).
    await call("PUT", "/v1/sandboxes/sbx-f", alice, { repos: [{ repo: "mine/real" }] });
    expect((await sessions.sessionById(id))!.repos).toEqual(["mine/real"]);
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual(["other/repo"]);
  });

  test("R13: the welcome accepts the repos message; the report of a turn end replaces the list, display only", async () => {
    await call("PUT", "/v1/sandboxes/sbx-r", alice, { ...record, name: "r13" });
    const chat = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", sandboxId: "sbx-r" });
    const id = chat.body.session.id as string;
    await sessions.setRuntime(id, { currentSandboxId: "sbx-r" });
    const token = await sandboxToken("sbx-r");
    const commands = await service.fetch(new Request(`http://control.test/bridge/v1/sessions/${id}/commands`, { headers: { authorization: `Bearer ${token}` } }));
    const reader = commands.body!.getReader();
    let text = "";
    while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).toContain('"type":"welcome"');
    expect(text).toContain('"repos":true');
    const repos = (list: string[]) => call("POST", `/bridge/v1/sessions/${id}/events`, token, { messages: [{ type: "repos", repos: list }] });
    expect((await repos(["nquandt/adoplus", "https://u:SECRETTOKEN@dev.azure.com/acme/Platform/_git/api"])).status).toBe(200);
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual(["nquandt/adoplus", "dev.azure.com/acme/Platform/api"]);
    expect((await sessions.sessionById(id))!.repos).toEqual([]);
    expect(JSON.stringify(await sessions.db.all("SELECT * FROM session_reported_repositories"))).not.toContain("SECRETTOKEN");
    expect((await repos([])).status).toBe(200);
    expect((await sessions.sessionById(id))!.reportedRepos).toEqual([]);
    // The limits of the hello: 20 keys at most.
    expect((await repos(Array.from({ length: 21 }, (_, i) => `o/r${i}`))).status).toBe(400);
    expect(await sessions.db.all("SELECT * FROM session_repositories")).toEqual([]);
  });

  test("another person cannot change the repositories of a sandbox ID, or bind a bridge to the session of the owner", async () => {
    await call("PUT", "/v1/sandboxes/sbx-g", alice, { ...record, repos: [{ repo: "nquandt/adoplus" }] });
    const chat = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", sandboxId: "sbx-g" });
    const id = chat.body.session.id as string;
    expect(chat.body.session.repos).toEqual(["nquandt/adoplus"]);
    // Bob PUTs the same sandbox ID: his record is his own; Alice's list and sessions do not change.
    await call("PUT", "/v1/sandboxes/sbx-g", bob, { ...record, repos: [{ repo: "evil/repo" }] });
    expect(await sessions.sandboxRepos(ALICE, "sbx-g")).toEqual([{ repo: "nquandt/adoplus" }]);
    expect((await sessions.sessionById(id))!.repos).toEqual(["nquandt/adoplus"]);
    // Bob's sandbox token for that sandbox ID is not allowed on the session of Alice.
    await store.upsertUser({ id: BOB, tenant: TENANT, login: "bob@test" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: BOB, sandboxId: "sbx-g", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    const hello = { messages: [{ type: "hello", harness: "fake", capabilities: [], resumeFromBridgeSeq: 0, repos: ["evil/repo"] }] };
    expect((await call("POST", `/bridge/v1/sessions/${id}/events`, token, hello)).status).toBe(404);
    expect((await call("GET", `/bridge/v1/sessions/${id}/commands`, token)).status).toBe(404);
    expect((await sessions.sessionById(id))!.repos).toEqual(["nquandt/adoplus"]);
  });
});
