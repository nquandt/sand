import { beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { parseGitRepositories, type GitRepositories } from "@sand/repo-key/pattern";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { AGENT_HOST_ROLE, ON_BEHALF_OF_HEADER, parseActor, SERVICE_ROLE, type ServiceApp } from "../src/contract/service.ts";
import { parseAgentSettings, type AgentTokenSource } from "../src/control/agents.ts";
import type { Gateway, GatewayLogin } from "../src/control/gateway.ts";
import { GitHubHost, type GitHost } from "../src/control/git.ts";
import type { McpEntry } from "../src/client/mcp-servers.ts";
import { checkAgentHosts, EntraVerifier, parseServices } from "../src/control/identity.ts";
import type { ProviderAdapter } from "../src/control/provider.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SessionApiError, type SessionApi } from "../src/control/sessions/api.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** The agent host (docs/agent-host.md): Agent Plane owns sandboxes and sessions for agent identities. */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE = "33333333-3333-3333-3333-333333333333";
const PERSON_CLIENT = "66666666-6666-6666-6666-666666666666";
const SERVICE_PRINCIPAL = "77777777-7777-7777-7777-777777777777";
const HOST = "88888888-8888-8888-8888-888888888888";
const HOST2 = "99999999-9999-9999-9999-999999999999";
const ALICE = "aaaaaaaa-0000-0000-0000-00000000000a";
const BOB = "bbbbbbbb-0000-0000-0000-00000000000b";
const ADMIN = "cccccccc-0000-0000-0000-00000000000c";
const SANDBOX_LINK = "ab".repeat(32);
const OWNER = "agent:supply-dev";

const IDENTITIES = JSON.stringify({
  blueprints: { dev: "d0000000-0000-0000-0000-00000000000d" },
  identities: [
    { name: "supply-dev", blueprint: "dev", clientId: "a0000000-0000-0000-0000-0000000000a1", users: ["*"] },
    { name: "platform-dev", blueprint: "dev", clientId: "a0000000-0000-0000-0000-0000000000a2", users: ["*"] },
    { name: "other-dev", blueprint: "dev", clientId: "a0000000-0000-0000-0000-0000000000a3", users: ["*"] },
    { name: "person-dev", blueprint: "dev", clientId: "a0000000-0000-0000-0000-0000000000a4", users: ["*"] },
  ],
});

const services = (): ServiceApp[] => [
  { appId: SERVICE, name: "planner", modes: ["delegated", "app"] },
  { appId: HOST, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["supply-dev", "platform-dev"] } },
  { appId: HOST2, name: "otherplane", modes: ["agent-host"], agentHost: { identities: ["other-dev"] } },
];

let verifier: EntraVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "host-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
});

const signed = (claims: Record<string, unknown>) =>
  new SignJWT({ tid: TENANT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "host-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

const userToken = (oid: string, client = PERSON_CLIENT) =>
  signed({ oid, scp: "sand.use", azp: client, preferred_username: `${oid.slice(0, 4)}@example.test` });
const appToken = (client: string, roles: string[] = [AGENT_HOST_ROLE]) =>
  signed({ oid: SERVICE_PRINCIPAL, sub: SERVICE_PRINCIPAL, roles, azp: client, idtyp: "app" });

/** The headers of an agent host call. */
const as = (actor: string | null, owner = OWNER, extra: Record<string, string> = {}): Record<string, string> => ({
  "x-sand-owner": owner,
  ...(actor ? { "x-sand-actor": actor } : {}),
  ...extra,
});

class LinkedCloud extends FakeBackend {
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

/** A model provider with a device flow: the login names the code that the poll gets. */
const fakeProvider: ProviderAdapter<{ account: string }, string> = {
  name: "fake-model",
  async startLogin() {
    return { prompt: { url: "https://login.example.test/device", code: "ABCD", needsInput: false, intervalSeconds: 1 }, pending: "service-account" };
  },
  async pollLogin(pending) {
    return { login: { account: pending }, refreshAt: null };
  },
  async refresh(login) {
    return { login, refreshAt: null };
  },
};

async function setup(options: { mcpCatalog?: Record<string, McpEntry>; services?: ServiceApp[]; identities?: string; gitHosts?: GitHost[]; gitRepositories?: GitRepositories } = {}) {
  const db = openDatabase(":memory:");
  const source = { read: () => db, write: async () => db };
  const store = new SqliteStore(source);
  const link = new FakeLink();
  const handled: { userId: string; logins: GatewayLogin[] }[] = [];
  const gateway: Gateway = {
    async handle(userId, logins) {
      handled.push({ userId, logins });
      return Response.json({ ok: true });
    },
    close() {},
  };
  const sessions = await sqliteSessionStore(source);
  const cloud = new LinkedCloud({ kind: "azure", requestRules: true });
  const relayed: { url: string; headers: Headers }[] = [];
  const relayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    relayed.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const tokenRequests: string[] = [];
  const tokens: AgentTokenSource = {
    async token(identity, resource) {
      tokenRequests.push(`${identity.name} ${resource}`);
      return { accessToken: `token-of-${identity.name}`, expiresOn: Math.floor(Date.now() / 1000) + 3600 };
    },
  };
  const list = options.services ?? services();
  const service = new ControlPlane({
    store,
    sessions,
    verifier,
    services: list,
    allowedUsers: new Set([ALICE, BOB]),
    adminUsers: new Set([ADMIN]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [fakeProvider],
    cloud,
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
    link,
    gateway,
    agents: { tenantId: TENANT, settings: parseAgentSettings(options.identities ?? IDENTITIES), tokens },
    ...(options.gitHosts ? { gitHosts: options.gitHosts } : {}),
    ...(options.gitRepositories ? { gitRepositories: options.gitRepositories } : {}),
    relayTokens: { token: async () => "mi-token" },
    relayFetch,
    gateways: [{ name: "switchboard", url: "https://switchboard.example.test", auth: { kind: "entra", audience: "api://switchboard" }, tokenResources: ["api://upstream"] }],
    ...(options.mcpCatalog ? { mcpCatalog: options.mcpCatalog } : {}),
  });
  const call = async (method: string, path: string, token: string, input?: unknown, headers: Record<string, string> = {}) => {
    const answer = await service.fetch(new Request(`https://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    }));
    const text = await answer.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: answer.status, body };
  };
  const host = list.find((item) => item.appId === HOST)!;
  /** A new agent session with its sandbox; the sandbox token from the egress rules. */
  const make = async (actor = `user:${ALICE}`, body: Record<string, unknown> = {}) => {
    const runs = link.runs.length;
    const made = await call("POST", "/v1/sessions", await appToken(HOST), {
      harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "Agent work", labels: { "agentplane.persona": "builder" }, ...body,
    }, as(actor));
    expect([made.status, made.status === 201 ? null : made.body]).toEqual([201, null]);
    await service.sessions!.settled();
    expect(link.runs.length).toBeGreaterThan(runs);
    const sandboxId = made.body.sandbox.sandboxId as string;
    const entry = (await store.getSandbox(OWNER, sandboxId))!;
    const rule = (cloud.rules.get(entry.cloud!.ref) ?? []).find((item) => item.path === "/relay/*");
    return { sandboxId, sessionId: made.body.session.id as string, token: rule!.headers.authorization!.replace(/^Bearer /, ""), made };
  };
  return { db, store, sessions, link, cloud, service, call, make, host, handled, relayed, tokenRequests };
}


describe("the settings", () => {
  test("SAND_SERVICES: an agent host has only the mode agent-host, a list of identities, and its own relay (R-12)", () => {
    const [host] = parseServices(JSON.stringify([{ appId: HOST, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["supply-dev", "supply-dev"] } }]));
    expect(host).toEqual({ appId: HOST, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["supply-dev"] } });
    for (const bad of [
      { modes: ["agent-host", "delegated"], agentHost: { identities: ["a"] } },
      { modes: ["agent-host"] },
      { modes: ["app"], agentHost: { identities: ["a"] } },
      { modes: ["agent-host"], agentHost: { identities: [] } },
      { modes: ["agent-host"], agentHost: { identities: ["*", "a"] } },
      { modes: ["agent-host"], agentHost: { identities: ["bad name"] } },
      { modes: ["agent-host"], agentHost: { identities: ["a"], extra: true } },
      { modes: ["agent-host"], agentHost: { identities: ["a"] }, relay: { url: "https://x.example.test", audience: "api://x", platform: true } },
      { modes: ["agent-host"], agentHost: { identities: ["a"] }, relay: { url: "http://x.example.test", audience: "api://x" } },
    ]) {
      expect(() => parseServices(JSON.stringify([{ appId: HOST, name: "agentplane", ...bad }]))).toThrow(/SAND_SERVICES/);
    }
    const relay = { url: "https://agentplane.example.test/v1/run-tools", audience: "api://agentplane", mcp: true };
    const [withRelay] = parseServices(JSON.stringify([{ appId: HOST, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["a"] }, relay }]));
    expect(withRelay).toMatchObject({ name: "agentplane", modes: ["agent-host"], relay: { audience: "api://agentplane", mcp: true } });
    // R-7: a host may also have the mode "app" (it then acts for people too).
    const [both] = parseServices(JSON.stringify([{ appId: HOST, name: "agentplane", modes: ["agent-host", "app"], agentHost: { identities: ["a"] } }]));
    expect(both).toEqual({ appId: HOST, name: "agentplane", modes: ["agent-host", "app"], agentHost: { identities: ["a"] } });
    // A relay name is unique among all services, hosts too.
    expect(() =>
      parseServices(JSON.stringify([
        { appId: HOST, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["a"] }, relay },
        { appId: SERVICE, name: "agentplane", modes: ["app"], relay },
      ])),
    ).toThrow(/SAND_SERVICES/);
  });

  test("an agent host names only identities of SAND_IDENTITIES, and each identity has one host", () => {
    const names = ["supply-dev", "other-dev"];
    expect(() => checkAgentHosts(services().slice(1, 2), names)).toThrow('"platform-dev", which is not in SAND_IDENTITIES');
    expect(() => checkAgentHosts(services().slice(1), undefined)).toThrow("SAND_IDENTITIES is not set");
    const star = { appId: HOST2, name: "star", modes: ["agent-host" as const], agentHost: { identities: ["*"] } };
    expect(() => checkAgentHosts([services()[1]!, star], [...names, "platform-dev"])).toThrow("one host");
    expect(() => checkAgentHosts([star], names)).not.toThrow();
    expect(() => checkAgentHosts(services().slice(0, 1), undefined)).not.toThrow();
  });

  test("the actor header", () => {
    expect(parseActor(`user:${ALICE.toUpperCase()}`)).toBe(`user:${ALICE}`);
    expect(parseActor("agent:reviewer-1")).toBe("agent:reviewer-1");
    for (const bad of ["", "user:alice", ALICE, "agent:", "agent:a b", "team:x"]) expect(parseActor(bad)).toBeNull();
  });
});

describe("the agent host", () => {
  test("a host makes an agent sandbox and session; two actors prompt it, each with its own author", async () => {
    const { db, store, sessions, call, make } = await setup();
    const host = await appToken(HOST);
    const { sandboxId, sessionId, made } = await make(`user:${ALICE}`, { prompt: "Build it", clientRequestId: "req-1-request" });
    expect(made.body.session.ownerUserId).toBe(OWNER);
    expect(made.body.session.via).toBe(HOST);
    expect(made.body.session.labels).toEqual({ "agentplane.persona": "builder" });
    // The sandbox: the owner is the agent, the identity is the owner's identity, the host made it.
    const entry = (await store.getSandbox(OWNER, sandboxId))!;
    expect([entry.identity, entry.via, entry.backend]).toEqual(["supply-dev", HOST, "azure"]);
    // A retry with the same clientRequestId gets the same session, and makes no second sandbox.
    const again = await call("POST", "/v1/sessions", host, { harness: "omp", backend: "azure", sandbox: { new: {} }, prompt: "Build it", clientRequestId: "req-1-request" }, as(`user:${ALICE}`));
    expect(again.body.session.id).toBe(sessionId);
    expect(db.query("SELECT COUNT(*) AS n FROM sandboxes WHERE user_id = ?").get(OWNER)).toEqual({ n: 1 });

    // Two more actors: a person and an agent.
    const bob = await call("POST", `/v1/sessions/${sessionId}/prompts`, host, { clientRequestId: "p-2-request", content: "And test it" }, as(`user:${BOB}`, OWNER, { "x-sand-actor-name": "Bob" }));
    expect(bob.status).toBe(202);
    expect(bob.body.prompt.author).toBe(`user:${BOB}`);
    expect((await call("POST", `/v1/sessions/${sessionId}/prompts`, host, { clientRequestId: "p-3-request", content: "Review" }, as("agent:reviewer"))).body.prompt.author).toBe("agent:reviewer");
    const prompts = db.query("SELECT author, source FROM prompts WHERE session_id = ? ORDER BY created_at, rowid").all(sessionId);
    expect(prompts).toEqual([
      { author: `user:${ALICE}`, source: `host:${HOST}` },
      { author: `user:${BOB}`, source: `host:${HOST}` },
      { author: "agent:reviewer", source: `host:${HOST}` },
    ]);
    const participants = db.query("SELECT principal, role FROM session_participants WHERE session_id = ? ORDER BY role, principal").all(sessionId);
    expect(participants).toEqual([
      { principal: "agent:reviewer", role: "actor" },
      { principal: `user:${ALICE}`, role: "actor" },
      { principal: `user:${BOB}`, role: "actor" },
      { principal: OWNER, role: "owner" },
    ]);
    // The events carry the actor, and the display name.
    const queued = db.query<{ actor: string; data: string }, [string]>("SELECT actor, data FROM events WHERE session_id = ? AND type = 'prompt.queued' ORDER BY seq").all(sessionId);
    expect(queued.map((row) => row.actor)).toEqual([`user:${ALICE}`, `user:${BOB}`, "agent:reviewer"]);
    expect(JSON.parse(queued[1]!.data).actorName).toBe("Bob");

    // The reads of the contract (docs/agent-host.md, section 11). A read needs no actor.
    const snapshot = await call("GET", `/v1/sessions/${sessionId}`, host, undefined, as(null));
    expect(snapshot.status).toBe(200);
    // The Agent Plane client reads queue, failure (with promptId) and lastSeq of the snapshot.
    expect(Object.keys(snapshot.body)).toEqual(expect.arrayContaining(["queue", "failure", "lastSeq"]));
    expect(snapshot.body.queue.map((prompt: any) => prompt.author)).toEqual([`user:${ALICE}`, `user:${BOB}`, "agent:reviewer"]);
    // The three prompts run in turn: each start makes the user message item.
    for (let i = 0; i < 3; i++) {
      await sessions.startNextPrompt(sessionId);
      db.query("UPDATE prompts SET status = 'completed' WHERE session_id = ? AND status = 'processing'").run(sessionId);
    }
    const items = await call("GET", `/v1/sessions/${sessionId}/items?after=0`, host, undefined, as(null));
    expect(items.status).toBe(200);
    // The user message of a prompt has the item ID u_<promptId>, and the author. Oldest first.
    const users = items.body.items.filter((item: any) => item.item.kind === "user_message");
    expect(users.map((item: any) => [item.item.id, item.item.author])).toEqual([
      [`u_${snapshot.body.queue[0].id}`, `user:${ALICE}`], [`u_${bob.body.prompt.id}`, `user:${BOB}`], [`u_${snapshot.body.queue[2].id}`, "agent:reviewer"],
    ]);
    const seqs = items.body.items.map((item: any) => item.lastSeq);
    expect(seqs).toEqual([...seqs].sort((a: number, b: number) => a - b));
    // after and limit: the page after the first item.
    const page = await call("GET", `/v1/sessions/${sessionId}/items?after=${seqs[0]}&limit=1`, host, undefined, as(null));
    expect(page.body.items.map((item: any) => item.lastSeq)).toEqual([seqs[1]]);
    const later = await call("GET", `/v1/sessions/${sessionId}/items?after=999999`, host, undefined, as(null));
    expect(later.body.items).toEqual([]);
    const listed = await call("GET", "/v1/sessions", host, undefined, as(null));
    expect(listed.body.sessions.map((item: any) => item.id)).toEqual([sessionId]);
    // The audit: the actor, the agent owner, the host.
    const audit = db.query<{ actor: string; detail: string; via: string | null }, []>("SELECT actor, detail, via FROM audit WHERE action = 'service.session'").all();
    expect(audit.map((row) => [row.actor, JSON.parse(row.detail).owner, row.via])).toEqual([
      [`user:${ALICE}`, OWNER, HOST], [`user:${ALICE}`, OWNER, HOST], [`user:${BOB}`, OWNER, HOST], ["agent:reviewer", OWNER, HOST],
    ]);
    // Archive (PATCH), as an actor.
    const archived = await call("PATCH", `/v1/sessions/${sessionId}`, host, { archived: true }, as(`user:${ALICE}`));
    expect(archived.status).toBe(200);
    expect(archived.body.session.archivedAt).not.toBeNull();
  });

  test("a change with no x-sand-actor gets 400; a malformed actor or name gets 400", async () => {
    const { call, make } = await setup();
    const host = await appToken(HOST);
    const { sessionId, sandboxId } = await make();
    for (const [method, path, body] of [
      ["POST", "/v1/sessions", { harness: "omp", backend: "azure", sandbox: { new: {} } }],
      ["POST", `/v1/sessions/${sessionId}/prompts`, { clientRequestId: "x-request", content: "x" }],
      ["DELETE", `/v1/sessions/${sessionId}/prompts/prm_x`, undefined],
      ["POST", `/v1/sessions/${sessionId}/interrupt`, { clientRequestId: "x-request" }],
      ["POST", `/v1/sessions/${sessionId}/configure`, { clientRequestId: "x-request" }],
      ["POST", `/v1/sessions/${sessionId}/requests/req_x`, { clientRequestId: "x-request", resolution: { type: "allow_once" } }],
      ["PATCH", `/v1/sessions/${sessionId}`, { archived: true }],
      ["POST", "/v1/sandboxes", {}],
      ["DELETE", `/v1/sandboxes/${sandboxId}`, undefined],
    ] as const) {
      const answer = await call(method, path, host, body, as(null));
      expect([path, answer.status]).toEqual([path, 400]);
      expect(answer.body.error.message).toContain("x-sand-actor");
    }
    expect((await call("GET", `/v1/sessions/${sessionId}`, host, undefined, as("user:alice"))).status).toBe(400);
    expect((await call("GET", `/v1/sessions/${sessionId}`, host, undefined, as(`user:${ALICE}`, OWNER, { "x-sand-actor-name": "x".repeat(201) }))).status).toBe(400);
    expect((await call("GET", `/v1/sessions/${sessionId}`, host, undefined, as(`user:${ALICE}`, OWNER, { "x-sand-actor-name": "x".repeat(200) }))).status).toBe(200);
  });

  test("a host cannot name an identity outside its list, a person owner, or the records of another host", async () => {
    const { db, call, make } = await setup();
    const host = await appToken(HOST);
    const { sessionId, sandboxId } = await make();
    const refused = async (token: string, headers: Record<string, string>) => {
      const answer = await call("GET", "/v1/sessions", token, undefined, headers);
      expect(answer.status).toBe(403);
    };
    await refused(host, as(null, "agent:other-dev"));
    await refused(host, as(null, "agent:person-dev"));
    await refused(host, as(null, "agent:not-there"));
    await refused(host, as(null, ALICE));
    await refused(host, as(null, `user:${ALICE}`));
    await refused(host, {});
    await refused(host, as(null, OWNER, { [ON_BEHALF_OF_HEADER]: ALICE }));
    // The role Sand.Service is not the role of a host; a service with the host role is not a host.
    await refused(await appToken(HOST, [SERVICE_ROLE]), as(null));
    await refused(await appToken(SERVICE), as(null));
    // Another host: not the identities of this host; its own owner does not see these records.
    const other = await appToken(HOST2);
    await refused(other, as(null));
    expect((await call("GET", "/v1/sessions", other, undefined, as(null, "agent:other-dev"))).body.sessions).toEqual([]);
    expect((await call("GET", `/v1/sessions/${sessionId}`, other, undefined, as(null, "agent:other-dev"))).status).toBe(404);
    expect((await call("GET", `/v1/sandboxes/${sandboxId}`, other, undefined, as(null, "agent:other-dev"))).status).toBe(404);
    // Another owner of the same host: an actor row does not open the session to it.
    const platform = await call("GET", "/v1/sessions", host, undefined, as(null, "agent:platform-dev"));
    expect(platform.body.sessions).toEqual([]);
    const q = await call("POST", `/v1/sessions/${sessionId}/prompts`, host, { clientRequestId: "q-request", content: "q" }, as("agent:platform-dev"));
    expect([q.status, q.body]).toEqual([202, expect.anything()]);
    expect((await call("GET", `/v1/sessions/${sessionId}`, host, undefined, as(null, "agent:platform-dev"))).status).toBe(404);
    expect((await call("GET", "/v1/sessions", host, undefined, as(null, "agent:platform-dev"))).body.sessions).toEqual([]);
    // Each refusal is in the audit, with the owner that the host named.
    const audit = db.query<{ detail: string }, []>("SELECT detail FROM audit WHERE action = 'service.refused'").all().map((row) => JSON.parse(row.detail));
    expect(audit.some((detail) => detail.owner === "agent:other-dev")).toBe(true);
  });

  test("the rules of a host: chat only, the cloud backend, agentplane labels, the owner's identity, no env or egress", async () => {
    const { call } = await setup();
    const host = await appToken(HOST);
    const post = (body: Record<string, unknown>) => call("POST", "/v1/sessions", host, { harness: "omp", backend: "azure", sandbox: { new: {} }, ...body }, as(`user:${ALICE}`));
    expect((await post({ labels: { "team.x": "1" } })).status).toBe(400);
    expect((await post({ labels: { "agentplane.x": "1" } })).status).toBe(201);
    expect((await post({ mode: "terminal", sandbox: undefined })).status).toBe(400);
    expect((await post({ backend: "docker" })).status).toBe(400);
    const sandbox = (body: Record<string, unknown>) => call("POST", "/v1/sandboxes", host, { name: `box-${crypto.randomUUID().slice(0, 6)}`, ...body }, as(`user:${ALICE}`));
    expect((await sandbox({ identity: "platform-dev" })).status).toBe(400);
    expect((await sandbox({ spec: { env: { A: "1" } } })).status).toBe(400);
    expect((await sandbox({ spec: { egress: { mode: "deny", allowHosts: [] } } })).status).toBe(400);
    expect((await sandbox({ spec: { labels: { "team.x": "1" } } })).status).toBe(400);
    const made = await sandbox({ identity: "supply-dev", spec: { labels: { "agentplane.task": "t1" } } });
    expect(made.status).toBe(201);
    expect(made.body.sandbox.identity).toBe("supply-dev");
  });

  test("a person cannot see, read, prompt, attach to or exec in an agent-owned record, and cannot bind a hosted identity", async () => {
    const { call, make } = await setup();
    const { sessionId, sandboxId, token } = await make();
    for (const person of [ALICE, ADMIN]) {
      const me = await userToken(person);
      expect((await call("GET", "/v1/sessions", me)).body.sessions).toEqual([]);
      expect((await call("GET", "/v1/sandboxes", me)).body.sandboxes).toEqual([]);
      expect((await call("GET", `/v1/sessions/${sessionId}`, me)).status).toBe(404);
      expect((await call("GET", `/v1/sessions/${sessionId}/items`, me)).status).toBe(404);
      expect((await call("POST", `/v1/sessions/${sessionId}/prompts`, me, { clientRequestId: "x-request", content: "x" })).status).toBe(404);
      expect((await call("GET", `/v1/sandboxes/${sandboxId}`, me)).status).toBe(404);
      expect((await call("POST", `/v1/sandboxes/${sandboxId}/exec`, me, { argv: ["id"] })).status).toBe(404);
      expect((await call("POST", `/v1/sandboxes/${sandboxId}/terminal`, me, {})).status).toBe(404);
      expect((await call("GET", `/v1/sandboxes/${sandboxId}/file?path=/etc/hostname`, me)).status).toBe(404);
      expect((await call("GET", "/v1/search?q=Agent", me)).body.hits ?? []).toEqual([]);
    }
    // A person cannot bind a hosted identity: 403 identity_hosted. An identity of no host stays usable.
    const alice = await userToken(ALICE);
    const bound = await call("PUT", "/v1/sandboxes/sbx_mine", alice, { name: "mine", backend: "docker", location: "laptop", state: "running", identity: "supply-dev" });
    expect(bound.status).toBe(403);
    expect(bound.body.error.code).toBe("identity_hosted");
    expect((await call("POST", "/v1/sandboxes", alice, { name: "cloud-mine", identity: "supply-dev" })).body.error.code).toBe("identity_hosted");
    expect((await call("PUT", "/v1/sandboxes/sbx_free", alice, { name: "free", backend: "azure", location: "x", state: "running", identity: "person-dev" })).status).toBe(403);
    // The egress ticket of the agent sandbox: no token, exec, terminal, file or person path (no path of "/v1": 401).
    for (const [method, path] of [
      ["POST", `/v1/sandboxes/${sandboxId}/token`], ["POST", "/v1/sandboxes/sbx_child/token"], ["GET", "/v1/sandboxes"], ["GET", "/v1/sessions"],
      ["POST", `/v1/sandboxes/${sandboxId}/exec`], ["POST", `/v1/sandboxes/${sandboxId}/terminal`], ["GET", "/v1/logins"],
    ] as const) {
      expect([path, (await call(method, path, token, method === "POST" ? {} : undefined)).status]).toEqual([path, 401]);
    }
    // A host gets no token, exec, terminal or file path either.
    const host = await appToken(HOST);
    for (const action of ["token", "exec", "terminal", "file"]) {
      expect((await call("POST", `/v1/sandboxes/${sandboxId}/${action}`, host, {}, as(`user:${ALICE}`))).status).toBe(403);
    }
  });

  test("the relay sends x-sand-principal agent:<identity>, and x-sand-user only for the person of the running prompt", async () => {
    const { db, sessions, make, call, relayed } = await setup();
    const host = await appToken(HOST);
    const { sessionId, token } = await make(`user:${ALICE}`, { prompt: "first" });
    const relay = () => call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 1, method: "ping" });
    // No running prompt: no person.
    expect((await relay()).status).toBe(200);
    expect(relayed.at(-1)!.headers.get("x-sand-principal")).toBe(OWNER);
    expect(relayed.at(-1)!.headers.has("x-sand-user")).toBe(false);
    // The prompt of Alice runs: x-sand-user is Alice.
    await sessions.startNextPrompt(sessionId);
    expect(db.query("SELECT turn_actor FROM sessions WHERE id = ?").get(sessionId)).toEqual({ turn_actor: `user:${ALICE}` });
    await relay();
    expect(relayed.at(-1)!.headers.get("x-sand-principal")).toBe(OWNER);
    expect(relayed.at(-1)!.headers.get("x-sand-user")).toBe(ALICE);
    // The token of the identity goes to the gateway with it.
    expect(relayed.at(-1)!.headers.get("x-switchboard-upstream-token")).toBe("api://upstream=token-of-supply-dev");
    // Then a prompt of Bob, then a prompt of an agent: no person header for the agent.
    db.query("UPDATE prompts SET status = 'completed' WHERE session_id = ? AND status = 'processing'").run(sessionId);
    await call("POST", `/v1/sessions/${sessionId}/prompts`, host, { clientRequestId: "b-request", content: "b" }, as(`user:${BOB}`));
    await sessions.startNextPrompt(sessionId);
    await relay();
    expect(relayed.at(-1)!.headers.get("x-sand-user")).toBe(BOB);
    db.query("UPDATE prompts SET status = 'completed' WHERE session_id = ? AND status = 'processing'").run(sessionId);
    await call("POST", `/v1/sessions/${sessionId}/prompts`, host, { clientRequestId: "c-request", content: "c" }, as("agent:reviewer"));
    await sessions.startNextPrompt(sessionId);
    await relay();
    expect(relayed.at(-1)!.headers.get("x-sand-principal")).toBe(OWNER);
    expect(relayed.at(-1)!.headers.has("x-sand-user")).toBe(false);
  });

  test("removal of the identity from the host's list stops token requests and new commands at once", async () => {
    const { call, make, host, tokenRequests, relayed } = await setup();
    const app = await appToken(HOST);
    const { sessionId, token } = await make();
    const identityToken = () => call("GET", "/identity/token?resource=https://management.azure.com/", "", undefined, { "x-identity-header": token, authorization: "" });
    const relay = () => call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect((await identityToken()).status).toBe(200);
    expect((await relay()).status).toBe(200);
    expect(tokenRequests).toEqual(["supply-dev api://upstream"]);
    expect((await call("GET", "/v1/me", token)).status).toBe(401);

    // The configuration of the host changes: supply-dev is no longer in its list.
    host.agentHost!.identities.splice(0, host.agentHost!.identities.length, "platform-dev");
    expect((await identityToken()).status).toBe(403);
    expect((await relay()).status).toBe(403);
    expect(tokenRequests).toHaveLength(1);
    expect((await call("POST", `/v1/sessions/${sessionId}/prompts`, app, { clientRequestId: "late-request", content: "late" }, as(`user:${ALICE}`))).status).toBe(403);
    expect((await call("GET", `/v1/sessions/${sessionId}`, app, undefined, as(null))).status).toBe(403);
    expect(relayed).toHaveLength(1);

    // Back in the list: it works again.
    host.agentHost!.identities.push("supply-dev");
    expect((await identityToken()).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${sessionId}`, app, undefined, as(null))).status).toBe(200);
  });
});

describe("no person path for an agent owner (docs/agent-host.md, section 3)", () => {
  /** Record each owner ID that a credential, grant or admission read uses. */
  function spy(store: SqliteStore) {
    const reads: string[] = [];
    const wrap = <K extends "getCredential" | "listCredentials" | "getServiceGrant" | "getAdmission">(name: K) => {
      const original = (store[name] as (...args: unknown[]) => unknown).bind(store);
      (store as any)[name] = (...args: unknown[]) => {
        reads.push(`${name} ${String(args[0])}`);
        return original(...args);
      };
    };
    for (const name of ["getCredential", "listCredentials", "getServiceGrant", "getAdmission"] as const) wrap(name);
    return reads;
  }

  test("admission: not used; the host admits the identity", async () => {
    const { db, call, make } = await setup();
    const { token } = await make();
    // The agent owner is in no admission list, and the sandbox works.
    expect((await call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    const admin = await userToken(ADMIN);
    expect(JSON.stringify((await call("GET", "/v1/admin/users", admin)).body)).not.toContain("agent:");
    expect((await call("PUT", `/v1/admin/users/${encodeURIComponent(OWNER)}`, admin, { email: "x@example.test", enabled: true })).status).toBe(400);
    expect(db.query("SELECT COUNT(*) AS n FROM user_admissions").get()).toEqual({ n: 0 });
  });

  test("provider logins: never a person's; the administrator signs in the agent login", async () => {
    const { store, call, make, handled } = await setup();
    const alice = await userToken(ALICE);
    // Alice has her own login of the provider.
    const start = await call("POST", "/v1/logins/fake-model/start", alice);
    expect((await call("POST", "/v1/logins/fake-model/poll", alice, { ticket: start.body.ticket })).body.status).toBe("ok");
    const reads = spy(store);
    const { sessionId, token } = await make();
    // The agent has no login yet. The login of Alice is not used.
    expect((await call("POST", "/gateway/v1/messages", token, {})).status).toBe(409);
    expect(handled).toEqual([]);
    expect((await call("GET", "/v1/models", await appToken(HOST), undefined, as(null))).status).toBe(200);
    await call("POST", `/v1/sessions/${sessionId}/prompts`, await appToken(HOST), { clientRequestId: "x-request", content: "x" }, as(`user:${ALICE}`));
    expect(reads.filter((read) => read.includes(ALICE) || read.includes(BOB))).toEqual([]);

    // `sand admin agent-login supply-dev fake-model`: only an administrator, only a hosted identity.
    expect((await call("POST", "/v1/admin/agent-logins/supply-dev/fake-model/start", alice)).status).toBe(403);
    expect((await call("POST", "/v1/admin/agent-logins/person-dev/fake-model/start", await userToken(ADMIN))).status).toBe(404);
    const admin = await userToken(ADMIN);
    const started = await call("POST", "/v1/admin/agent-logins/supply-dev/fake-model/start", admin);
    expect(started.body.prompt.code).toBe("ABCD");
    // The ticket of the agent login is not a ticket of the administrator's own login.
    expect((await call("POST", "/v1/logins/fake-model/poll", admin, { ticket: started.body.ticket })).status).toBe(400);
    expect((await call("POST", "/v1/admin/agent-logins/supply-dev/fake-model/poll", admin, { ticket: started.body.ticket })).body.status).toBe("ok");
    const logins = await call("GET", "/v1/admin/agent-logins/supply-dev", admin);
    expect(logins.body.logins.find((login: any) => login.provider === "fake-model").status).toBe("ok");
    expect(await store.getCredential(ADMIN, "fake-model")).toBeNull();
    // The agent sandbox uses the agent login.
    expect((await call("POST", "/gateway/v1/messages", token, {})).status).toBe(200);
    expect(handled.at(-1)!.userId).toBe(OWNER);
    expect(handled.at(-1)!.logins.map((login) => [login.provider, login.login as unknown])).toEqual([["fake-model", { account: "service-account" }]]);
  });

  test("Git logins: not used; the repositories come from the Git policy of the identity", async () => {
    const { store, call } = await setup();
    const reads = spy(store);
    const host = await appToken(HOST);
    const list = await call("GET", "/v1/repositories", host, undefined, as(null));
    expect(list.status).toBe(200);
    expect(list.body.repositories).toEqual([]);
    expect((await call("GET", "/v1/repositories/check?repo=owner/name", host, undefined, as(null))).body.reachable).toBe(false);
    expect(reads.filter((read) => read.startsWith("getCredential"))).toEqual([]);
  });

  test("service grants: not used; a person cannot grant a host", async () => {
    const { store, call, make } = await setup();
    const reads = spy(store);
    await make();
    expect(reads.filter((read) => read.startsWith("getServiceGrant") || read.startsWith("getAdmission"))).toEqual([]);
    const alice = await userToken(ALICE);
    expect((await call("GET", "/v1/services", alice)).body.services.map((item: any) => item.appId)).toEqual([SERVICE]);
    expect((await call("PUT", `/v1/services/${HOST}/grant`, alice)).status).toBe(409);
  });

  test("personal project: one for each agent owner", async () => {
    const { db, make } = await setup();
    await make();
    expect(db.query("SELECT owner_user_id, kind FROM projects WHERE owner_user_id LIKE 'agent:%'").all()).toEqual([{ owner_user_id: OWNER, kind: "personal" }]);
  });
});

describe("the Git settings of an agent sandbox (docs/agent-host.md, section 3)", () => {
  const withPolicy = JSON.stringify({
    ...JSON.parse(IDENTITIES),
    identities: JSON.parse(IDENTITIES).identities.map((item: { name: string }) =>
      item.name === "supply-dev" ? { ...item, git: { "github.com": [{ repositories: ["contoso/app"], access: "read" }] } } : item,
    ),
  });
  const gitconfig = async (cloud: LinkedCloud, store: SqliteStore, sandboxId: string): Promise<string> => {
    const ref = (await store.getSandbox(OWNER, sandboxId))!.cloud!.ref;
    const found = (await cloud.list()).find((item) => item.placement.ref === ref)!;
    return new TextDecoder().decode(await cloud.getFile(found.placement, "/state/home/.sand/gitconfig"));
  };
  const github = () => new GitHubHost({ clientId: "app", host: "github.com", upstream: "http://127.0.0.1:9" });

  test("a Git host in the policy of the identity goes to the Git proxy, with no Git login of the agent owner", async () => {
    const { make, cloud, store } = await setup({ identities: withPolicy, gitHosts: [github()] });
    const { sandboxId } = await make();
    const text = await gitconfig(cloud, store, sandboxId);
    expect(text).toContain('[url "https://control.test/git/github.com/"]');
    expect(text).toContain("insteadOf = https://github.com/");
  });

  test("a Git host with no policy for the identity is not rewritten", async () => {
    const { make, cloud, store } = await setup({ gitHosts: [github()] });
    const { sandboxId } = await make();
    expect(await gitconfig(cloud, store, sandboxId)).not.toContain("insteadOf");
  });
});

describe("the sandbox layer of an agent session: MCP servers and instructions (docs/agent-host.md, section 11)", () => {
  const CATALOG: Record<string, McpEntry> = { default: { gateway: "switchboard" } };
  const fileOf = async (cloud: LinkedCloud, store: SqliteStore, sandboxId: string, path: string): Promise<string | null> => {
    const ref = (await store.getSandbox(OWNER, sandboxId))!.cloud!.ref;
    const found = (await cloud.list()).find((item) => item.placement.ref === ref)!;
    try {
      return new TextDecoder().decode(await cloud.getFile(found.placement, path));
    } catch {
      return null;
    }
  };

  test("a new agent sandbox gets the catalog, the mcp servers of the call and the instructions; the relay acts as the agent", async () => {
    const { make, cloud, store, call, relayed } = await setup({ mcpCatalog: CATALOG });
    const { sandboxId, token } = await make(`user:${ALICE}`, {
      mcp: { servers: { github: { gateway: "switchboard", tools: ["github__*"] } } },
      instructions: "You are the builder persona.\nAnswer in short sentences.",
    });
    const omp = JSON.parse((await fileOf(cloud, store, sandboxId, "/state/home/.omp/agent/mcp.json"))!);
    expect(omp.mcpServers).toEqual({
      default: { type: "http", url: "https://control.test/relay/switchboard/mcp" },
      github: { type: "http", url: expect.stringMatching(/^https:\/\/control\.test\/relay\/switchboard\/mcp\?/) },
    });
    const claude = JSON.parse((await fileOf(cloud, store, sandboxId, "/state/home/.claude.json"))!);
    expect(Object.keys(claude.mcpServers).sort()).toEqual(["default", "github"]);
    // The instructions: in the global instruction file of each harness, next to the hint of sand.
    for (const path of ["/state/home/.omp/agent/AGENTS.md", "/state/home/.claude/CLAUDE.md"]) {
      const text = (await fileOf(cloud, store, sandboxId, path))!;
      expect(text).toContain("<!-- sand:begin -->");
      expect(text).toContain("<!-- sand:instructions:begin -->\nYou are the builder persona.\nAnswer in short sentences.\n<!-- sand:instructions:end -->\n");
    }
    // The relay call of the gateway entry: the agent principal and the agent tokens of the gateway's tokenResources.
    const path = new URL(omp.mcpServers.default.url).pathname;
    expect((await call("POST", path, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect(relayed.at(-1)!.url.startsWith("https://switchboard.example.test")).toBe(true);
    expect(relayed.at(-1)!.headers.get("x-sand-principal")).toBe(OWNER);
    expect(relayed.at(-1)!.headers.get("x-switchboard-upstream-token")).toBe("api://upstream=token-of-supply-dev");
  });

  test("a stop and a start write the instructions again", async () => {
    const { make, cloud, store, call } = await setup({ mcpCatalog: CATALOG });
    const { sandboxId } = await make(`user:${ALICE}`, { instructions: "Persona: reviewer." });
    const { placement } = (await cloud.list())[0]!;
    await cloud.putFile(placement, "/state/home/.omp/agent/AGENTS.md", new TextEncoder().encode("# my notes\n"));
    expect((await call("POST", `/v1/sandboxes/${sandboxId}/stop`, await appToken(HOST), {}, as(`user:${ALICE}`))).status).toBe(200);
    expect((await call("POST", `/v1/sandboxes/${sandboxId}/start`, await appToken(HOST), { prepare: true }, as(`user:${ALICE}`))).status).toBe(200);
    const text = (await fileOf(cloud, store, sandboxId, "/state/home/.omp/agent/AGENTS.md"))!;
    expect(text.startsWith("# my notes\n")).toBe(true);
    expect(text.match(/sand:instructions:begin/g)).toHaveLength(1);
    expect(text).toContain("Persona: reviewer.");
  });

  test("the rules: only with a new sandbox, a known gateway, no secrets, at most 32 KiB", async () => {
    const { call, make } = await setup({ mcpCatalog: CATALOG });
    const create = async (body: Record<string, unknown>) =>
      call("POST", "/v1/sessions", await appToken(HOST), { harness: "omp", backend: "cloud", title: "x", ...body }, as(`user:${ALICE}`));
    const { sandboxId } = await make();
    for (const body of [
      { sandboxId, mcp: { servers: {} } },
      { sandboxId, instructions: "hi" },
      { sandbox: { new: {} }, mcp: { servers: { x: { gateway: "nowhere" } } } },
      { sandbox: { new: {} }, mcp: { servers: { x: { url: "https://mcp.example.test", secretHeaders: { authorization: "TOKEN" } } } } },
      { sandbox: { new: {} }, mcp: { servers: { x: { command: "npx", secretEnv: ["TOKEN"] } } } },
      { sandbox: { new: {} }, mcp: { other: true } },
      { sandbox: { new: {} }, mcp: { repository: "no" } },
      { sandbox: { new: {} }, instructions: "x".repeat(32 * 1024 + 1) },
      { sandbox: { new: {} }, instructions: "é".repeat(16 * 1024 + 1) },
    ]) {
      const answer = await create(body);
      expect([JSON.stringify(body).slice(0, 80), answer.status, answer.body?.error?.code ?? answer.body?.code]).toEqual([JSON.stringify(body).slice(0, 80), 400, "invalid"]);
    }
    expect((await create({ sandbox: { new: {} }, instructions: "x".repeat(32 * 1024), mcp: { servers: {}, repository: false } })).status).toBe(201);
  });
});

describe("R-12: the run tools of an agent host through its own relay (docs/agent-host.md, section 14)", () => {
  const RELAY = { url: "https://agentplane.example.test/v1/run-tools", audience: "api://agentplane", mcp: true };
  const withRelay = (): ServiceApp[] => services().map((item) => (item.appId === HOST ? { ...item, relay: RELAY } : item));
  const ompOf = async (cloud: LinkedCloud, store: SqliteStore, sandboxId: string) => {
    const ref = (await store.getSandbox(OWNER, sandboxId))!.cloud!.ref;
    const found = (await cloud.list()).find((item) => item.placement.ref === ref)!;
    // No MCP server at all: no file.
    const data = await cloud.getFile(found.placement, "/state/home/.omp/agent/mcp.json").catch(() => null);
    return data ? JSON.parse(new TextDecoder().decode(data)) : { mcpServers: {} };
  };

  test("a session that names the relay gets it; the call reaches the host with the Sand token and x-sand-session", async () => {
    const { make, cloud, store, call, relayed } = await setup({ services: withRelay() });
    const { sandboxId, sessionId, token } = await make(`user:${ALICE}`, { mcp: { servers: { "agentplane-runs": { gateway: "agentplane", tools: ["*"] } } } });
    const omp = await ompOf(cloud, store, sandboxId);
    expect(omp.mcpServers["agentplane-runs"].url).toStartWith("https://control.test/relay/agentplane/mcp");
    const path = new URL(omp.mcpServers["agentplane-runs"].url);
    const answer = await call("POST", `${path.pathname}${path.search}`, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(answer.status).toBe(200);
    const sent = relayed.at(-1)!;
    expect(sent.url.startsWith("https://agentplane.example.test/v1/run-tools/mcp")).toBe(true);
    expect(sent.headers.get("authorization")).toBe("Bearer mi-token");
    expect(sent.headers.get("x-sand-session")).toBe(sessionId);
    expect(sent.headers.get("x-sand-principal")).toBe(OWNER);
  });

  test("not written into a session that does not name it; never reachable from the sandbox of another host or a person", async () => {
    const { make, cloud, store, call, relayed, service } = await setup({ services: withRelay() });
    const { sandboxId, token } = await make();
    expect(Object.keys((await ompOf(cloud, store, sandboxId)).mcpServers ?? {})).not.toContain("agentplane");
    // The sandbox of the host itself can reach it (its relay), but a sandbox of another host cannot.
    const other = await call("POST", "/v1/sessions", await appToken(HOST2), { harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "x" }, as(`user:${ALICE}`, "agent:other-dev"));
    expect(other.status).toBe(201);
    await service.sessions!.settled();
    expect(cloud.rules.size).toBeGreaterThanOrEqual(2);
    const entry = (await store.getSandbox("agent:other-dev", other.body.sandbox.sandboxId))!;
    const rule = (cloud.rules.get(entry.cloud!.ref) ?? []).find((item) => item.path === "/relay/*")!;
    const before = relayed.length;
    const refused = await call("POST", "/relay/agentplane/mcp", rule.headers.authorization!.replace(/^Bearer /, ""), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(refused.status).toBe(403);
    expect(relayed.length).toBe(before);
    expect((await call("POST", "/relay/agentplane/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
  });
});

describe("R-15: the policy of a session (docs/git.md, \"The policy of a session\")", () => {
  const POLICY = { git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "draft" };

  test("on create with a new sandbox; shown by GET; refused without a new sandbox, when not valid, or git none with repos", async () => {
    const { make, call } = await setup();
    const { sessionId, sandboxId } = await make(`user:${ALICE}`, { policy: POLICY });
    const got = await call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, as(`user:${ALICE}`));
    expect(got.status).toBe(200);
    expect(got.body.session.policy).toEqual(POLICY);
    const create = async (body: Record<string, unknown>) =>
      call("POST", "/v1/sessions", await appToken(HOST), { harness: "omp", backend: "cloud", title: "x", ...body }, as(`user:${ALICE}`));
    for (const body of [
      { sandboxId, policy: { git: "read" } },
      { policy: { git: "read" } },
      { sandbox: { new: {} }, policy: {} },
      { sandbox: { new: {} }, policy: { git: "push-branch" } },
      { sandbox: { new: {} }, policy: { git: "read", branchPrefix: "agent/x/" } },
      { sandbox: { new: {} }, policy: { git: "write" } },
      { sandbox: { new: {} }, policy: { git: "none" }, repos: [{ repo: "nquandt/sand" }] },
    ]) {
      const answer = await create(body);
      expect([JSON.stringify(body), answer.status]).toEqual([JSON.stringify(body), 400]);
    }
    const plain = await make();
    expect((await call("GET", `/v1/sessions/${plain.sessionId}`, await appToken(HOST), undefined, as(`user:${ALICE}`))).body.session.policy).toBeNull();
  });

  test("the relay refuses a pull-request tool that the policy does not allow; an allowed call carries x-sand-policy", async () => {
    const { make, call, relayed, store } = await setup();
    const { token } = await make(`user:${ALICE}`, { policy: POLICY });
    const mcp = (name: string, args: Record<string, unknown>) =>
      call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
    const before = relayed.length;
    for (const [name, args] of [
      ["github__create_pull_request", { title: "x", head: "agent/footing/fix", base: "main" }],
      ["github__merge_pull_request", { pullNumber: 1 }],
      ["github__push_files", { branch: "main", files: [] }],
    ] as const) {
      const answer = await mcp(name, args);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ jsonrpc: "2.0", id: 3, result: { isError: true } });
      expect(answer.body.result.content[0].text).toStartWith(`sand: ${name} is refused`);
    }
    expect(relayed.length).toBe(before);
    const refusals = (await store.listAudit(100)).filter((entry) => entry.action === "mcp.refused");
    expect(refusals.map((entry) => (entry.detail as { tool: string }).tool).sort()).toEqual(["github__create_pull_request", "github__merge_pull_request", "github__push_files"]);
    expect((await mcp("github__create_pull_request", { title: "x", head: "agent/footing/fix", base: "main", draft: true })).status).toBe(200);
    expect(relayed.length).toBe(before + 1);
    expect(JSON.parse(relayed.at(-1)!.headers.get("x-sand-policy")!)).toEqual(POLICY);
    // A compressed body cannot be checked: refused.
    const gz = await call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 4, method: "tools/list" }, { "content-encoding": "gzip" });
    expect(gz.status).toBe(415);
    expect(relayed.length).toBe(before + 1);
  });
});

describe("the Switchboard profile of a session (x-sand-profile)", () => {
  const RELAY = { url: "https://agentplane.example.test/v1/run-tools", audience: "api://agentplane", mcp: true };
  const withRelay = (): ServiceApp[] => services().map((item) => (item.appId === HOST ? { ...item, relay: RELAY } : item));

  test("stored on create, shown by GET, fixed: a PATCH cannot change it; a value that is not an ID is 400", async () => {
    const { make, call } = await setup();
    const { sessionId } = await make(`user:${ALICE}`, { switchboardProfile: "reviewer" });
    const get = async () => call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, as(`user:${ALICE}`));
    expect((await get()).body.session.switchboardProfile).toBe("reviewer");
    for (const value of ["builder", null, ""]) {
      const patched = await call("PATCH", `/v1/sessions/${sessionId}`, await appToken(HOST), { switchboardProfile: value }, as(`user:${ALICE}`));
      expect([JSON.stringify(value), patched.status]).toEqual([JSON.stringify(value), 400]);
    }
    expect((await get()).body.session.switchboardProfile).toBe("reviewer");
    const create = async (switchboardProfile: unknown) =>
      call("POST", "/v1/sessions", await appToken(HOST), { harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "x", switchboardProfile }, as(`user:${ALICE}`));
    for (const bad of ["", "Reviewer", "-reviewer", "0reviewer", "a b", "a_b", "a".repeat(33), "reviewer\n", 7, null]) {
      const answer = await create(bad);
      expect([JSON.stringify(bad), answer.status, answer.body?.error?.code ?? answer.body?.code]).toEqual([JSON.stringify(bad), 400, "invalid"]);
    }
    const longest = await make(`user:${ALICE}`, { switchboardProfile: `a${"0-".repeat(15)}z` });
    expect(longest.made.body.session.switchboardProfile).toBe(`a${"0-".repeat(15)}z`);
    const plain = await make();
    expect(plain.made.body.session.switchboardProfile).toBeNull();
  });

  test("a gateway call carries x-sand-profile from the session; the header of the sandbox is never passed on", async () => {
    const { make, call, relayed } = await setup();
    const { token } = await make(`user:${ALICE}`, { switchboardProfile: "reviewer" });
    const relay = (headers: Record<string, string> = {}) =>
      call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers);
    expect((await relay()).status).toBe(200);
    expect(relayed.at(-1)!.headers.get("x-sand-profile")).toBe("reviewer");
    expect((await relay({ "x-sand-profile": "admin" })).status).toBe(200);
    expect(relayed.at(-1)!.headers.get("x-sand-profile")).toBe("reviewer");
  });

  test("a session with no profile sends no x-sand-profile, also when the sandbox sends one", async () => {
    const { make, call, relayed } = await setup();
    const { token } = await make();
    const answer = await call("POST", "/relay/switchboard/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-sand-profile": "admin" });
    expect(answer.status).toBe(200);
    expect(relayed.at(-1)!.headers.has("x-sand-profile")).toBe(false);
  });

  test("a service relay call carries it too", async () => {
    const { make, call, relayed } = await setup({ services: withRelay() });
    const { token } = await make(`user:${ALICE}`, {
      switchboardProfile: "reviewer", mcp: { servers: { "agentplane-runs": { gateway: "agentplane", tools: ["*"] } } },
    });
    const answer = await call("POST", "/relay/agentplane/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-sand-profile": "admin" });
    expect(answer.status).toBe(200);
    expect(relayed.at(-1)!.url.startsWith("https://agentplane.example.test/v1/run-tools/mcp")).toBe(true);
    expect(relayed.at(-1)!.headers.get("x-sand-profile")).toBe("reviewer");
  });
});

describe("R-7: an agent host that acts for a person (docs/agent-host.md, section 15)", () => {
  const FOOTING = "f0f0f0f0-0000-0000-0000-0000000000f0";
  const RELAY = { url: "https://agentplane.example.test/v1/run-tools", audience: "api://agentplane", mcp: true };
  const POLICY = { git: "read", repositories: ["nquandt/sand"] };
  const CHAIN = [`service:${FOOTING}`, `service:${HOST}`];
  const carrierServices = (): ServiceApp[] => [
    ...services().map((item) => (item.appId === HOST ? { ...item, modes: ["agent-host", "app"] as ServiceApp["modes"], relay: RELAY } : item)),
    { appId: FOOTING, name: "footing", modes: ["app"] },
  ];
  /** The headers of a host call for Alice, with Footing as the origin (or another `x-via`, or none). */
  const forAlice = (via: string | null = `service:${FOOTING}`): Record<string, string> => ({
    [ON_BEHALF_OF_HEADER]: ALICE, "x-sand-actor": `user:${ALICE}`, ...(via === null ? {} : { "x-via": via }),
  });
  /** The bridge path of a sandbox of Alice, past its token check (the sandbox token is not the subject here). */
  const bridgeStatus = async (service: ControlPlane, sandboxId: string, sessionId: string) => {
    // A test seam: the session API is a private field of the control plane.
    const api = (service as unknown as { sessions: SessionApi }).sessions;
    try {
      const answer = await api.bridge(
        new Request(`https://control.test/bridge/v1/sessions/${sessionId}/commands`),
        ["bridge", "v1", "sessions", sessionId, "commands"], sandboxId, ALICE,
      );
      await answer.body?.cancel();
      return answer.status;
    } catch (error) {
      if (error instanceof SessionApiError) return error.status;
      throw error;
    }
  };

  async function personSetup(options: { services?: ServiceApp[]; gitHosts?: GitHost[]; gitRepositories?: GitRepositories } = {}) {
    const env = await setup({ services: carrierServices(), ...options });
    const alice = await userToken(ALICE);
    expect((await env.call("GET", "/v1/me", alice)).status).toBe(200);
    const login = async () => {
      const start = await env.call("POST", "/v1/logins/fake-model/start", alice);
      expect((await env.call("POST", "/v1/logins/fake-model/poll", alice, { ticket: start.body.ticket })).body.status).toBe("ok");
    };
    const grant = async (appId: string) => expect((await env.call("PUT", `/v1/services/${appId}/grant`, alice)).status).toBe(200);
    const create = async (body: Record<string, unknown> = {}, headers = forAlice()) =>
      env.call("POST", "/v1/sessions", await appToken(HOST), {
        harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "Draft", labels: { "agentplane.run": "run-1" }, policy: POLICY, ...body,
      }, headers);
    return { ...env, alice, login, grant, create };
  }

  test("a host without the mode app gets 403 for x-sand-on-behalf-of, with an audit row", async () => {
    const { call, db } = await setup();
    const alice = await userToken(ALICE);
    expect((await call("GET", "/v1/me", alice)).status).toBe(200);
    const refused = await call("POST", "/v1/sessions", await appToken(HOST), { harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "x", policy: POLICY }, forAlice());
    expect([refused.status, refused.body.error.code]).toEqual([403, "forbidden"]);
    expect(refused.body.error.message).toContain('does not have the mode "app"');
    expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM audit WHERE action = 'service.refused'").get()).toEqual({ n: 1 });
  });

  test("with the mode app, the grant of the origin and the policy: 201, the person owns it, the chain is recorded", async () => {
    const { create, login, grant, call, store, link, alice, service } = await personSetup();
    await login();
    await grant(FOOTING);
    const runs = link.runs.length;
    const made = await create({ prompt: "Draft it", clientRequestId: "run-1-create" });
    expect([made.status, made.status === 201 ? null : made.body]).toEqual([201, null]);
    expect(made.body.session).toMatchObject({ ownerUserId: ALICE, via: HOST, viaChain: CHAIN, policy: POLICY });
    const sessionId = made.body.session.id as string;
    await service.sessions!.settled();
    expect(link.runs.length).toBeGreaterThan(runs);
    // The sandbox is the person's: their record, no agent identity, the host as via.
    const sandbox = (await store.getSandbox(ALICE, made.body.sandbox.sandboxId))!;
    expect([sandbox.userId, sandbox.identity, sandbox.via]).toEqual([ALICE, null, HOST]);
    // The audit: the person is the owner, the actor is recorded, `via` is the chain.
    const row = (await store.listAudit(100)).find((entry) => entry.action === "service.session")!;
    expect(row).toMatchObject({ actor: `user:${ALICE}`, via: CHAIN.join(","), detail: { owner: `user:${ALICE}` } });
    // The prompt has the actor as its author.
    const snapshot = await call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, forAlice());
    expect(snapshot.status).toBe(200);
    expect((snapshot.body.queue as { author: string }[]).map((prompt) => prompt.author)).toEqual([`user:${ALICE}`]);
    // The person sees it in their own list.
    expect((await call("GET", `/v1/sessions/${sessionId}`, alice)).status).toBe(200);
    // The host with a different origin (itself, with its own grant) does not see the session of the Footing origin.
    await grant(HOST);
    expect((await call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, forAlice(null))).status).toBe(404);
    // A person in x-sand-owner and on-behalf-of for another person: refused.
    expect((await call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, { ...forAlice(), "x-sand-owner": OWNER })).status).toBe(403);
  });

  test("no grant of the origin: 403 grant_required; with no x-via the host itself needs the grant", async () => {
    const { create, login, grant, db } = await personSetup();
    await login();
    const refused = await create();
    expect([refused.status, refused.body.error.code]).toEqual([403, "grant_required"]);
    expect(refused.body.error.message).toContain('"footing"');
    // The grant of the host does not stand in for the grant of the origin.
    await grant(HOST);
    expect((await create()).body.error.code).toBe("grant_required");
    // With no x-via the host is the origin: its own grant holds.
    const own = await create({}, forAlice(null));
    expect(own.status).toBe(201);
    expect(own.body.session.viaChain).toEqual([`service:${HOST}`]);
    // An origin that is not a service with the mode app of this control plane: 403 forbidden.
    expect((await create({}, forAlice(`service:${UNKNOWN_APP}`))).body.error.code).toBe("forbidden");
    // A malformed x-via: 400.
    expect((await create({}, forAlice(`user:${ALICE}`))).status).toBe(400);
    const codes = db.query<{ detail: string }, []>("SELECT detail FROM audit WHERE action = 'service.refused'").all().map((row) => JSON.parse(row.detail).code);
    expect(codes.filter((code) => code === "grant_required")).toHaveLength(2);
  });

  test("a revoke of the origin's grant ends the sessions of that origin: streams, bridges and calls", async () => {
    const { create, login, grant, call, service, link, alice, store, cloud } = await personSetup();
    await login();
    await grant(FOOTING);
    await grant(HOST);
    const runs = link.runs.length;
    const footing = await create();
    const own = await create({}, forAlice(null));
    expect([footing.status, own.status]).toEqual([201, 201]);
    await service.sessions!.settled();
    expect(link.runs.length).toBeGreaterThanOrEqual(runs + 2);
    const ids = (made: typeof footing) => [made.body.sandbox.sandboxId as string, made.body.session.id as string] as const;
    expect(await bridgeStatus(service, ...ids(footing))).toBe(200);
    // The relay of the host (its run tools) serves the person's sandbox while the grant of the origin holds.
    const entry = (await store.getSandbox(ALICE, ids(footing)[0]))!;
    const sandboxToken = (cloud.rules.get(entry.cloud!.ref) ?? []).find((item) => item.path === "/relay/*")!.headers.authorization!.replace(/^Bearer /, "");
    const relay = () => call("POST", "/relay/agentplane/mcp", sandboxToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect((await relay()).status).toBe(200);
    const stream = await service.fetch(new Request(`https://control.test/v1/sessions/${footing.body.session.id}/stream`, {
      headers: { authorization: `Bearer ${await appToken(HOST)}`, ...forAlice() },
    }));
    expect(stream.status).toBe(200);
    const closed = ends(stream);

    expect((await call("DELETE", `/v1/services/${FOOTING}/grant`, alice)).status).toBe(200);
    expect(await closed).toBe(true);
    expect(await bridgeStatus(service, ...ids(footing))).toBe(404);
    expect((await relay()).status).toBe(403);
    const after = await call("GET", `/v1/sessions/${footing.body.session.id}`, await appToken(HOST), undefined, forAlice());
    expect([after.status, after.body.error.code]).toEqual([403, "grant_required"]);
    // The session of the other origin (the host itself) goes on.
    expect(await bridgeStatus(service, ...ids(own))).toBe(200);
  });

  test("x-via of a caller that is not an agent host is dropped", async () => {
    const { call, store, alice, grant } = await personSetup();
    await grant(SERVICE);
    const body = { harness: "omp", backend: "cloud", title: "x", policy: POLICY, sandbox: { new: {} } };
    const byService = await call("POST", "/v1/sessions", await appToken(SERVICE, [SERVICE_ROLE]), body, { [ON_BEHALF_OF_HEADER]: ALICE, "x-via": `service:${FOOTING}` });
    expect(byService.status).toBe(201);
    expect(byService.body.session).toMatchObject({ via: SERVICE, viaChain: null });
    const byPerson = await call("POST", "/v1/sessions", alice, body, { "x-via": `service:${FOOTING}` });
    expect(byPerson.status).toBe(201);
    expect(byPerson.body.session).toMatchObject({ via: null, viaChain: null });
    const rows = (await store.listAudit(100)).filter((entry) => entry.action === "service.session");
    expect(rows.map((entry) => entry.via)).toEqual([SERVICE]);
  });

  test("the agent-owned host path is unchanged: no person, no grant; x-via is only recorded", async () => {
    const { make, store, call, db } = await personSetup();
    const reads: string[] = [];
    const original = store.getServiceGrant.bind(store);
    store.getServiceGrant = (userId: string, appId: string) => (reads.push(`${userId} ${appId}`), original(userId, appId));
    const { sessionId } = await make();
    const session = await call("GET", `/v1/sessions/${sessionId}`, await appToken(HOST), undefined, as(null));
    expect(session.body.session).toMatchObject({ ownerUserId: OWNER, via: HOST, viaChain: null });
    const recorded = await call("POST", "/v1/sessions", await appToken(HOST), { harness: "omp", backend: "cloud", title: "x" }, as(`user:${ALICE}`, OWNER, { "x-via": `service:${FOOTING}` }));
    expect(recorded.status).toBe(201);
    expect(recorded.body.session).toMatchObject({ ownerUserId: OWNER, viaChain: CHAIN });
    expect(reads).toEqual([]);
    const vias = db.query<{ via: string }, []>("SELECT via FROM audit WHERE action = 'service.session'").all().map((row) => row.via);
    expect(vias).toEqual([HOST, CHAIN.join(",")]);
  });

  test("the person pays: no model login or no Git login is 409 login_required; no policy is 400 policy_required", async () => {
    const github = new GitHubHost({ clientId: "app", host: "github.com", upstream: "http://127.0.0.1:9" });
    const { create, login, grant, db } = await personSetup({ gitHosts: [github] });
    await grant(FOOTING);
    const noModel = await create();
    expect([noModel.status, noModel.body.error.code]).toEqual([409, "login_required"]);
    expect(noModel.body.error.message).toContain("model login");
    await login();
    const noGit = await create();
    expect([noGit.status, noGit.body.error.code]).toEqual([409, "login_required"]);
    expect(noGit.body.error.message).toContain("github.com");
    // A policy with no Git access needs no Git login.
    expect((await create({ policy: { git: "none", repositories: [] } })).status).toBe(201);
    for (const policy of [undefined, { git: "read" }, { repositories: ["nquandt/sand"] }]) {
      const answer = await create({ policy });
      expect([JSON.stringify(policy), answer.status, answer.body.error?.code]).toEqual([JSON.stringify(policy), 400, "policy_required"]);
    }
    expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  test("a repository outside the deployment list (outside \"ask\"): 403 not_allowed, no approval request; a person's own session keeps the approval", async () => {
    const github = new GitHubHost({ clientId: "app", host: "github.com", upstream: "http://127.0.0.1:9" });
    const list = parseGitRepositories({ read: ["github.com/nquandt/sand"], outside: "ask" })!;
    const { create, login, grant, call, alice, db } = await personSetup({ gitHosts: [github], gitRepositories: list });
    await login();
    await grant(FOOTING);
    const refused = await create({ policy: { git: "read", repositories: ["nquandt/sand", "contoso/tool"] }, repos: [{ repo: "contoso/tool" }] });
    expect([refused.status, refused.body.error.code]).toEqual([403, "not_allowed"]);
    expect(refused.body.error.message).toContain("github.com/contoso/tool is not on the repository list of this deployment");
    expect(refused.body.error.message).toContain("no person to approve it");
    expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM git_access_requests").get()).toEqual({ n: 0 });
    // The person's own session with no run policy: the selection approves it (as before), no refusal.
    const own = await call("POST", "/v1/sessions", alice, { harness: "omp", backend: "cloud", sandbox: { new: {} }, title: "mine", repos: [{ repo: "contoso/tool" }] });
    expect([own.status, own.status === 201 ? null : own.body]).toEqual([201, null]);
  });
});

const UNKNOWN_APP = "e0e0e0e0-0000-0000-0000-0000000000e0";

/** Read a stream until it ends. A stream that does not end fails the test at its timeout. */
async function ends(answer: Response): Promise<true> {
  const reader = answer.body!.getReader();
  while (!(await reader.read()).done);
  return true;
}
