import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { ON_BEHALF_OF_HEADER, SERVICE_ROLE, type ServiceApp, type ServiceEvent } from "../src/contract/service.ts";
import type { OpenRequest } from "../src/contract/session.ts";
import type { Gateway } from "../src/control/gateway.ts";
import { checkServices, EntraVerifier, parsePersonClients, parseServices } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, type ServiceOptions } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { RUN_POLICY_DEPRECATION } from "../src/control/sessions/api.ts";
import { migrate } from "../src/control/sessions/schema.ts";
import { SqliteDb } from "../src/control/sessions/db.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** Service callers (docs/service-callers.md): a service with its own app registration calls /v1 for a person. */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE = "33333333-3333-3333-3333-333333333333";
const APP_SERVICE = "44444444-4444-4444-4444-444444444444";
const UNKNOWN = "55555555-5555-5555-5555-555555555555";
const PERSON_CLIENT = "66666666-6666-6666-6666-666666666666";
const SERVICE_PRINCIPAL = "77777777-7777-7777-7777-777777777777";
const ALICE = "aaaaaaaa-0000-0000-0000-00000000000a";
const BOB = "bbbbbbbb-0000-0000-0000-00000000000b";
const ADMIN = "cccccccc-0000-0000-0000-00000000000c";
const SANDBOX_LINK = "ab".repeat(32);
/** S7: the policy that a session of an app-only service for a person must carry. */
const RUN_POLICY = { git: "read", repositories: ["nquandt/sand"] };

const SERVICES: ServiceApp[] = [
  { appId: SERVICE, name: "planner", modes: ["delegated", "app"] },
  { appId: APP_SERVICE, name: "nightly", modes: ["app"] },
];

let verifier: EntraVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "svc-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
});

const signed = (claims: Record<string, unknown>) =>
  new SignJWT({ tid: TENANT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "svc-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

/** A delegated user token. `client`: the app that asked for it (the OBO flow of a service gives the service's app ID). */
const userToken = (oid: string, client = PERSON_CLIENT) =>
  signed({ oid, scp: "sand.use", azp: client, preferred_username: `${oid.slice(0, 4)}@example.test` });

/** An app-only token (client credentials): no scope, the app role, the service principal as oid. */
const appToken = (client: string, roles: string[] = [SERVICE_ROLE], extra: Record<string, unknown> = { idtyp: "app" }) =>
  signed({ oid: SERVICE_PRINCIPAL, sub: SERVICE_PRINCIPAL, roles, azp: client, ...extra });

class LinkedCloud extends FakeBackend {
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

async function setup(services: ServiceApp[] = SERVICES, extra: Partial<ServiceOptions> = {}, db = openDatabase(":memory:")) {
  const source = { read: () => db, write: async () => db };
  const store = new SqliteStore(source);
  const link = new FakeLink();
  const gateway: Gateway = { async handle() { return Response.json({ ok: true }); }, close() {} };
  const sessions = await sqliteSessionStore(source);
  const service = new ControlPlane({
    store,
    sessions,
    verifier,
    services,
    allowedUsers: new Set([ALICE, BOB]),
    adminUsers: new Set([ADMIN]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud: new LinkedCloud({ kind: "azure" }),
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
    link,
    gateway,
    ...extra,
  });
  const call = async (method: string, path: string, token: string, input?: unknown, headers: Record<string, string> = {}) => {
    const answer = await service.fetch(new Request(`https://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    }));
    const text = await answer.text();
    return { status: answer.status, body: (text ? JSON.parse(text) : null) as any };
  };
  return { db, store, sessions, link, gateway, service, call };
}


describe("the allow list", () => {
  test("SAND_SERVICES: empty by default, a malformed value stops the start, app IDs are lower case", () => {
    expect(parseServices(undefined)).toEqual([]);
    expect(parseServices("")).toEqual([]);
    expect(parseServices(`[{"appId":"${SERVICE.toUpperCase().replace(/3/g, "A")}","name":"planner","modes":["app"]}]`)[0]!.appId)
      .toBe(SERVICE.replace(/3/g, "a"));
    for (const bad of [
      "{",
      "{}",
      `[{"appId":"not-a-uuid","name":"x","modes":["app"]}]`,
      `[{"appId":"${SERVICE}","name":"Bad Name","modes":["app"]}]`,
      `[{"appId":"${SERVICE}","name":"x","modes":[]}]`,
      `[{"appId":"${SERVICE}","name":"x","modes":["root"]}]`,
      `[{"appId":"${SERVICE}","name":"x","modes":["app"],"admin":true}]`,
      `[{"appId":"${SERVICE}","name":"a","modes":["app"]},{"appId":"${SERVICE}","name":"b","modes":["app"]}]`,
    ]) {
      expect(() => parseServices(bad)).toThrow(/SAND_SERVICES/);
    }
  });
});

describe("service callers", () => {
  test("an unknown service app gets 403; so does an app token with no role, and a mode that is not allowed", async () => {
    const { call } = await setup();
    expect((await call("GET", "/v1/me", await appToken(UNKNOWN), undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(403);
    expect((await call("GET", "/v1/me", await appToken(SERVICE, []), undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(403);
    expect((await call("GET", "/v1/me", await appToken(SERVICE, ["Other.Role"]), undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(403);
    // "nightly" may call only with an app-only token.
    expect((await call("GET", "/v1/me", await userToken(ALICE, APP_SERVICE))).status).toBe(403);
    // With no services configured, an app-only token is never accepted.
    const none = await setup([]);
    expect((await none.call("GET", "/v1/me", await appToken(SERVICE), undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(403);
    // A delegated token of an unlisted client stays a plain user token (as before this change).
    const plain = await call("GET", "/v1/me", await userToken(ALICE, UNKNOWN));
    expect(plain.status).toBe(200);
    expect(plain.body.service).toBeUndefined();
  });

  test("an allow-listed OBO token creates a session for the user; the rows have the user and the service", async () => {
    const { db, call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const me = await call("GET", "/v1/me", obo);
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(ALICE);
    expect(me.body.admin).toBe(false);
    expect(me.body.service).toEqual({ appId: SERVICE, name: "planner", mode: "delegated" });

    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", title: "from the service" });
    expect(made.status).toBe(201);
    expect(made.body.session.ownerUserId).toBe(ALICE);
    expect(made.body.session.via).toBe(SERVICE);
    const row = db.query<{ owner_user_id: string; via: string | null }, [string]>("SELECT owner_user_id, via FROM sessions WHERE id = ?")
      .get(made.body.session.id);
    expect(row).toEqual({ owner_user_id: ALICE, via: SERVICE });

    // The audit has the person as the actor and the service next to it.
    const audit = db.query<{ actor: string; action: string; via: string | null }, []>("SELECT actor, action, via FROM audit WHERE action = 'service.session'").all();
    expect(audit).toEqual([{ actor: `user:${ALICE}`, action: "service.session", via: SERVICE }]);

    // The person sees the session with its service; a session of the person has no service.
    const person = await userToken(ALICE);
    const own = await call("POST", "/v1/sessions", person, { harness: "omp", backend: "azure", title: "mine" });
    expect(own.body.session.via).toBeNull();
    const all = (await call("GET", "/v1/sessions", person)).body.sessions as any[];
    expect(all.map((s) => [s.title, s.via]).sort()).toEqual([["from the service", SERVICE], ["mine", null]]);

    // The service sees only its own sessions.
    const seen = (await call("GET", "/v1/sessions", obo)).body.sessions as any[];
    expect(seen.map((s) => s.id)).toEqual([made.body.session.id]);
    expect((await call("GET", `/v1/sessions/${own.body.session.id}`, obo)).status).toBe(404);
    expect((await call("PATCH", `/v1/sessions/${own.body.session.id}`, obo, { title: "taken" })).status).toBe(404);
    expect((await call("GET", `/v1/sessions/${made.body.session.id}`, obo)).status).toBe(200);
  });

  test("a sandbox of a service, its chat session and its model usage carry the service", async () => {
    const { db, link, gateway, service, call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", sandbox: { new: { name: "svc-box" } } });
    expect(made.status).toBe(201);
    const sandboxId = made.body.sandbox.sandboxId as string;
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);

    const sandbox = db.query<{ user_id: string; via: string | null }, [string]>("SELECT user_id, via FROM sandboxes WHERE sandbox_id = ?").get(sandboxId);
    expect(sandbox).toEqual({ user_id: ALICE, via: SERVICE });
    // One chat session for the sandbox (ensureChat found the session of the request), with the service.
    const chats = db.query<{ via: string | null }, [string]>("SELECT via FROM sessions WHERE current_sandbox_id = ? AND mode = 'chat'").all(sandboxId);
    expect(chats).toEqual([{ via: SERVICE }]);
    // The service and the person both see the sandbox, with its service.
    expect(((await call("GET", "/v1/sandboxes", obo)).body.sandboxes as any[]).map((s) => [s.sandboxId, s.via])).toEqual([[sandboxId, SERVICE]]);
    expect(((await call("GET", "/v1/sandboxes", await userToken(ALICE))).body.sandboxes as any[]).map((s) => s.via)).toEqual([SERVICE]);

    gateway.onUsage!({
      userId: ALICE, peer: `sandbox:${sandboxId}`, provider: "github-copilot", model: "gpt-5",
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01,
    });
    gateway.onUsage!({
      userId: ALICE, peer: `user:${ALICE}`, provider: "github-copilot", model: "gpt-5",
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0,
    });
    await service.flushUsage();
    const usage = db.query<{ user_id: string; sandbox_id: string | null; via: string | null }, []>("SELECT user_id, sandbox_id, via FROM usage ORDER BY sandbox_id NULLS LAST").all();
    expect(usage).toEqual([
      { user_id: ALICE, sandbox_id: sandboxId, via: SERVICE },
      { user_id: ALICE, sandbox_id: null, via: null },
    ]);

    // A sandbox of the person is not the service's: it cannot read, stop or remove it, or put a session on it.
    const person = await userToken(ALICE);
    expect((await call("PUT", "/v1/sandboxes/sbx_person", person, { name: "mine", backend: "azure", location: "x", state: "running" })).status).toBe(200);
    expect((await call("GET", "/v1/sandboxes/sbx_person", obo)).status).toBe(404);
    expect((await call("POST", "/v1/sandboxes/sbx_person/stop", obo)).status).toBe(404);
    expect((await call("DELETE", "/v1/sandboxes/sbx_person", obo)).status).toBe(404);
    expect((await call("POST", "/v1/sandboxes", obo, { sandboxId: "sbx_person", name: "other" })).status).toBe(409);
    expect((await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", mode: "terminal", sandboxId: "sbx_person" })).status).toBe(404);
  });


  test("a service waits only for prompts in sessions with its own via", async () => {
    const { call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure" });
    const sessionId = made.body.session.id as string;
    const sent = await call("POST", `/v1/sessions/${sessionId}/prompts`, obo, { clientRequestId: "service-wait-prompt", content: "queued" });
    const promptId = sent.body.prompt.id as string;
    const path = `/v1/sessions/${sessionId}/prompts/${promptId}/wait?timeout=0`;
    expect((await call("GET", path, obo)).body.status).toBe("running");

    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    const otherService = await appToken(APP_SERVICE);
    expect((await call("GET", path, otherService, undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(404);
  });

  test("a service lists only the repositories of its authorized person", async () => {
    const { call } = await setup();
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    expect((await call("GET", "/v1/repositories", app)).status).toBe(403);
    expect((await call("GET", "/v1/repositories", app, undefined, asAlice)).status).toBe(403);

    const delegated = await call("GET", "/v1/repositories", await userToken(ALICE, SERVICE));
    expect(delegated).toEqual({ status: 200, body: { host: null, login: "missing", repositories: [] } });
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, await userToken(ALICE))).status).toBe(200);
    const listed = await call("GET", "/v1/repositories", app, undefined, asAlice);
    expect(listed).toEqual({ status: 200, body: { host: null, login: "missing", repositories: [] } });
    expect(JSON.stringify(listed)).not.toContain("access_token");
    expect((await call("DELETE", `/v1/services/${SERVICE}/grant`, await userToken(ALICE))).status).toBe(200);
    expect((await call("GET", "/v1/repositories", app, undefined, asAlice)).status).toBe(403);
  });
  test("mode app: no grant is 403, a grant allows, a revoke is 403 again", async () => {
    const { db, call } = await setup();
    const person = await userToken(ALICE);
    // The person signs in once (the user record), then the service calls with an app-only token.
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    expect((await call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(403);
    expect((await call("GET", "/v1/repositories/check?repo=owner%2Frepo", app, undefined, asAlice)).status).toBe(403);
    expect((await call("GET", "/v1/me", app)).status).toBe(403);

    const list = await call("GET", "/v1/services", person);
    expect(list.status).toBe(200);
    expect(list.body.services.map((s: any) => [s.appId, s.name, s.grant])).toEqual([[SERVICE, "planner", null], [APP_SERVICE, "nightly", null]]);

    const granted = await call("PUT", `/v1/services/${SERVICE}/grant`, person);
    expect(granted.status).toBe(200);
    expect(granted.body.grant.revokedAt).toBeNull();
    const me = await call("GET", "/v1/me", app, undefined, asAlice);
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(ALICE);
    expect(me.body.service).toEqual({ appId: SERVICE, name: "planner", mode: "app" });
    const made = await call("POST", "/v1/sessions", app, { harness: "omp", backend: "azure", title: "nightly" }, asAlice);
    expect(made.status).toBe(201);
    expect(made.body.session.via).toBe(SERVICE);
    expect(made.body.session.ownerUserId).toBe(ALICE);

    const revoked = await call("DELETE", `/v1/services/${SERVICE}/grant`, person);
    expect(revoked.body).toEqual({ revoked: true });
    expect((await call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(403);
    expect((await call("GET", `/v1/sessions/${made.body.session.id}`, app, undefined, asAlice)).status).toBe(403);
    // The row stays, with the time of the revoke.
    const rows = db.query<{ user_id: string; app_id: string; revoked_at: string | null }, []>("SELECT user_id, app_id, revoked_at FROM service_grants").all();
    expect(rows.length).toBe(1);
    expect(rows[0]!.revoked_at).not.toBeNull();
    const actions = db.query<{ action: string; actor: string }, []>("SELECT action, actor FROM audit WHERE action LIKE 'service.%' AND action <> 'service.refused' ORDER BY seq").all();
    expect(actions).toEqual([
      { action: "service.grant", actor: `user:${ALICE}` },
      { action: "service.session", actor: `user:${ALICE}` },
      { action: "service.revoke", actor: `user:${ALICE}` },
    ]);
    // Each refused call is in the audit too, with the service. The person in the header is only a claim: the actor
    // is the app, and the claimed person is in the detail.
    const refused = db.query<{ actor: string; via: string; detail: string }, []>("SELECT actor, via, detail FROM audit WHERE action = 'service.refused' ORDER BY seq").all();
    expect(refused.map((row) => [row.actor, row.via, JSON.parse(row.detail).onBehalfOf ?? null])).toEqual([
      [`app:${SERVICE}`, SERVICE, ALICE],
      [`app:${SERVICE}`, SERVICE, ALICE],
      [`app:${SERVICE}`, SERVICE, null],
      [`app:${SERVICE}`, SERVICE, ALICE],
      [`app:${SERVICE}`, SERVICE, ALICE],
    ]);
  });

  test("a grant is only for a service with mode app, and only the person makes it", async () => {
    const { call } = await setup([{ appId: SERVICE, name: "planner", modes: ["delegated"] }]);
    const person = await userToken(ALICE);
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(409);
    expect((await call("PUT", `/v1/services/${UNKNOWN}/grant`, person)).status).toBe(404);
    // A service cannot grant itself, not with a delegated token either.
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, await userToken(ALICE, SERVICE))).status).toBe(403);
    expect((await call("GET", "/v1/services", await userToken(ALICE, SERVICE))).status).toBe(403);
  });

  test("a service cannot act for user B with the grant of user A", async () => {
    const { call } = await setup();
    const alice = await userToken(ALICE);
    expect((await call("GET", "/v1/me", await userToken(BOB))).status).toBe(200);
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, alice)).status).toBe(200);
    const app = await appToken(SERVICE);
    expect((await call("GET", "/v1/me", app, undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(200);
    expect((await call("GET", "/v1/me", app, undefined, { [ON_BEHALF_OF_HEADER]: BOB })).status).toBe(403);
    expect((await call("GET", "/v1/sessions", app, undefined, { [ON_BEHALF_OF_HEADER]: BOB })).status).toBe(403);
    // The grant is per service too: the other app-only service gets nothing from it.
    expect((await call("GET", "/v1/me", await appToken(APP_SERVICE), undefined, { [ON_BEHALF_OF_HEADER]: ALICE })).status).toBe(403);
    // A delegated token cannot name a different person in the header.
    expect((await call("GET", "/v1/me", await userToken(ALICE, SERVICE), undefined, { [ON_BEHALF_OF_HEADER]: BOB })).status).toBe(403);
  });

  test("a service cannot reach the admin routes or the closed paths, not even for an administrator", async () => {
    const { call } = await setup();
    const asAdmin = await userToken(ADMIN, SERVICE);
    // The administrator's own token can.
    expect((await call("GET", "/v1/admin/users", await userToken(ADMIN))).status).toBe(200);
    const me = await call("GET", "/v1/me", asAdmin);
    expect(me.body.admin).toBe(false);
    const repositoryCheck = await call("GET", "/v1/repositories/check?repo=owner%2Frepo", asAdmin);
    expect(repositoryCheck).toMatchObject({ status: 200, body: { repo: "owner/repo", host: null, login: "missing", reachable: false, defaultBranch: null } });
    expect((await call("GET", "/v1/admin/users", asAdmin)).status).toBe(403);
    expect((await call("PUT", `/v1/admin/users/${BOB}`, asAdmin, { email: "b@example.test", enabled: false })).status).toBe(403);
    for (const [method, path] of [
      ["GET", "/v1/logins"],
      ["POST", "/v1/usage"],
      ["GET", "/v1/identities"],
      ["GET", "/v1/search?q=x"],
      ["GET", "/v1/stream"],
      ["GET", "/v1/link"],
      ["POST", "/v1/sessions/import"],
      ["PUT", "/v1/sandboxes/sbx_x"],
      ["POST", "/v1/sandboxes/sbx_x/token"],
      ["POST", "/v1/sandboxes/sbx_x/exec"],
      ["GET", "/v1/sandboxes/sbx_x/file?path=/etc/hosts"],
      ["POST", "/v1/sandboxes/sbx_x/terminal"],
      ["DELETE", "/v1/sandboxes/sbx_x/placement"],
      ["POST", "/gateway/v1/chat/completions"],
      ["GET", "/identity/token"],
    ] as const) {
      const answer = await call(method, path, asAdmin, method === "GET" ? undefined : {});
      // The identity endpoint reads only the sandbox header, thus a service token there is not even a caller (401).
      const expected = path === "/identity/token" ? 401 : 403;
      expect([path, answer.status]).toEqual([path, expected]);
    }
    // The app-only token too, with a grant of the administrator.
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, await userToken(ADMIN))).status).toBe(200);
    const app = await appToken(SERVICE);
    expect((await call("GET", "/v1/admin/users", app, undefined, { [ON_BEHALF_OF_HEADER]: ADMIN })).status).toBe(403);
    expect((await call("GET", "/gateway/v1/models", app, undefined, { [ON_BEHALF_OF_HEADER]: ADMIN })).status).toBe(403);
  });

  test("a removed person stops the service for them at once", async () => {
    const { call } = await setup();
    const admin = await userToken(ADMIN);
    expect((await call("GET", "/v1/me", await userToken(ALICE, SERVICE))).status).toBe(200);
    expect((await call("PUT", `/v1/admin/users/${ALICE}`, admin, { email: "a@example.test", enabled: false })).status).toBe(200);
    expect((await call("GET", "/v1/me", await userToken(ALICE, SERVICE))).status).toBe(403);
  });
  test("the app event feed is ordered, label-filtered, resumable, and transcript-free", async () => {
    const { call, sessions } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const created = await call("POST", "/v1/sessions", obo, {
      harness: "omp",
      backend: "azure",
      title: "private session title",
      prompt: "private prompt marker",
      clientRequestId: "event-create-key-1",
      labels: { "planner.dispatch": "dispatch-a", "planner.project": "project-a" },
    });
    expect(created.status).toBe(201);
    const sessionId = created.body.session.id as string;
    const app = await appToken(SERVICE);
    const first = await call("GET", "/v1/events?after=0&label=planner.dispatch%3Ddispatch-a&wait=0", app);
    expect(first.status).toBe(200);
    expect(first.body.events.map((event: { type: string }) => event.type)).toEqual(["session.created", "prompt.queued"]);
    expect(first.body.events[0].labels).toEqual({ "planner.dispatch": "dispatch-a", "planner.project": "project-a" });
    expect(JSON.stringify(first.body)).not.toContain("private prompt marker");
    expect(JSON.stringify(first.body)).not.toContain("private session title");

    const firstCursor = first.body.cursor as number;
    const promptId = first.body.events[1].promptId as string;
    await sessions.startNextPrompt(sessionId);
    await sessions.append(sessionId, [{
      type: "turn.completed",
      actor: "bridge",
      promptId,
      data: { type: "turn.completed", turnId: "turn-a", stopReason: "end" },
    }]);
    const queued = await sessions.queuePrompt(sessionId, {
      clientRequestId: "event-prompt-key-2",
      content: "another private prompt marker",
      intent: "queue",
      author: ALICE,
      via: SERVICE,
    });
    await sessions.startNextPrompt(sessionId);
    await sessions.interruptProcessingPrompt(sessionId, queued.prompt.id, "bridge_lost", "private failure text");
    await sessions.append(sessionId, [{ type: "runtime.exited", actor: "bridge", data: { type: "runtime.exited", code: 1, message: "private runtime exit text" } }]);
    const canceled = await sessions.queuePrompt(sessionId, {
      clientRequestId: "event-prompt-key-3",
      content: "private canceled prompt marker",
      intent: "queue",
      author: ALICE,
      via: SERVICE,
    });
    await sessions.cancelPrompt(sessionId, canceled.prompt.id, ALICE);
    const failed = await sessions.queuePrompt(sessionId, {
      clientRequestId: "event-prompt-key-4",
      content: "private fourth prompt marker",
      intent: "queue",
      author: ALICE,
      via: SERVICE,
    });
    await sessions.startNextPrompt(sessionId);
    await sessions.append(sessionId, [{
      type: "turn.failed",
      actor: "bridge",
      data: { type: "turn.failed", turnId: "turn-c", message: "private failure code text", code: "harness_error" },
    }]);
    await call("PATCH", `/v1/sessions/${sessionId}`, obo, { archived: true });

    const resumed = await call("GET", `/v1/events?after=${firstCursor}&label=planner.dispatch%3Ddispatch-a&wait=0`, app);
    expect(resumed.status).toBe(200);
    expect(resumed.body.events.map((event: { type: string }) => event.type)).toEqual([
      "prompt.started", "prompt.done", "prompt.queued", "prompt.started", "prompt.interrupted", "sandbox.lost",
      "prompt.queued", "prompt.canceled", "prompt.queued", "prompt.started", "prompt.failed", "session.stopped", "session.deleted",
    ]);
    expect(resumed.body.events.find((event: { type: string }) => event.type === "prompt.interrupted")).toMatchObject({
      promptId: queued.prompt.id,
      errorCode: "bridge_lost",
    });
    expect(resumed.body.events.find((event: { type: string }) => event.type === "prompt.canceled")).toMatchObject({
      promptId: canceled.prompt.id,
      status: "canceled",
    });
    expect(resumed.body.events.find((event: { type: string }) => event.type === "prompt.failed")).toMatchObject({
      promptId: failed.prompt.id,
      errorCode: "harness_error",
    });
    expect(JSON.stringify(resumed.body)).not.toContain("private failure text");
    expect(JSON.stringify(resumed.body)).not.toContain("another private prompt marker");
    expect(JSON.stringify(resumed.body)).not.toContain("private runtime exit text");
    expect(resumed.body.cursor).toBeGreaterThan(firstCursor);
    expect(JSON.stringify(resumed.body)).not.toContain("private fourth prompt marker");
    expect(JSON.stringify(resumed.body)).not.toContain("private canceled prompt marker");
    expect(JSON.stringify(resumed.body)).not.toContain("private failure code text");
  });

  test("an app service long poll wakes on its own new session event", async () => {
    const { call, sessions } = await setup();
    const app = await appToken(SERVICE);
    const empty = await call("GET", "/v1/events?after=0&wait=0", app);
    expect(empty.body).toEqual({ events: [], cursor: 0, more: false });
    const original = sessions.serviceEventsAfter.bind(sessions);
    const observed = Promise.withResolvers<void>();
    let reads = 0;
    sessions.serviceEventsAfter = async (via, after, labels, limit) => {
      const page = await original(via, after, labels, limit);
      if (++reads === 2) observed.resolve();
      return page;
    };
    // This in-process HTTP test exercises Request.signal and the server's real timeout; Fetch has no fake-clock seam here.
    const waiting = call("GET", "/v1/events?after=0&wait=5", app);
    // The second feed read occurs after the long-poll waiter subscribes, so the following create tests the wake path.
    expect(await Promise.race([observed.promise.then(() => true), waiting.then(() => false)])).toBe(true);
    const made = await call("POST", "/v1/sessions", await userToken(ALICE, SERVICE), { harness: "omp", backend: "azure" });
    expect(made.status).toBe(201);
    const result = await waiting;
    expect(result.status).toBe(200);
    expect(result.body.events.map((event: { type: string }) => event.type)).toContain("session.created");
  });

  test("the feed isolates app identities and refuses people, delegated services, and services without the role", async () => {
    const { call, sessions } = await setup();
    const made = await call("POST", "/v1/sessions", await userToken(ALICE, SERVICE), { harness: "omp", backend: "azure" });
    expect(made.status).toBe(201);
    await sessions.createSession({
      ownerUserId: BOB,
      tenantId: TENANT,
      title: "another service's session",
      harness: "omp",
      backend: "azure",
      mode: "chat",
      source: "bridge",
      via: APP_SERVICE,
    });
    const feed = await call("GET", "/v1/events?wait=0", await appToken(SERVICE));
    expect(feed.status).toBe(200);
    expect(feed.body.events.every((event: { sessionId: string }) => event.sessionId === made.body.session.id)).toBe(true);
    expect((await call("GET", "/v1/events?wait=0", await userToken(ALICE))).status).toBe(403);
    expect((await call("GET", "/v1/events?wait=0", await userToken(ALICE, SERVICE))).status).toBe(403);
    expect((await call("GET", "/v1/events?wait=0", await appToken(SERVICE, []))).status).toBe(403);
  });

  test("an expired event cursor returns 410 and the current cursor", async () => {
    const { db, call, sessions } = await setup();
    await sessions.createSession({
      ownerUserId: ALICE,
      tenantId: TENANT,
      title: "retained session",
      harness: "omp",
      backend: "azure",
      mode: "chat",
      source: "bridge",
      via: SERVICE,
    });
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    db.query("UPDATE service_events SET at = ? WHERE via = ?").run(old, SERVICE);
    const expired = await call("GET", "/v1/events?after=0&wait=0", await appToken(SERVICE));
    expect(expired.status).toBe(410);
    expect(expired.body).toMatchObject({ error: { code: "cursor_expired" }, cursor: 1 });
  });

  test("event pages cap at 500 and report more", async () => {
    const { call, sessions } = await setup();
    for (let index = 0; index < 501; index++) {
      await sessions.createSession({
        ownerUserId: ALICE,
        tenantId: TENANT,
        title: `page session ${index}`,
        harness: "omp",
        backend: "azure",
        mode: "chat",
        source: "bridge",
        via: SERVICE,
      });
    }
    const app = await appToken(SERVICE);
    const first = await call("GET", "/v1/events?after=0&wait=0", app);
    expect(first.body.events).toHaveLength(500);
    expect(first.body.more).toBe(true);
    const second = await call("GET", `/v1/events?after=${first.body.cursor}&wait=0`, app);
    expect(second.body.events).toHaveLength(1);
    expect(second.body.more).toBe(false);
  });
  test("a service reads the event feed with its app token and no on-behalf-of header", async () => {
    const { call } = await setup();
    const dispatchId = "dispatch-http";
    const made = await call("POST", "/v1/sessions", await userToken(ALICE, SERVICE), {
      harness: "omp",
      backend: "azure",
      labels: { "planner.dispatch": dispatchId },
    });
    expect(made.status).toBe(201);
    const query = new URLSearchParams({ after: "0", wait: "0", label: `planner.dispatch=${dispatchId}` });
    const page = await call("GET", `/v1/events?${query}`, await appToken(SERVICE));
    expect(page.status).toBe(200);
    expect(page.body.events.map((event: { type: string }) => event.type)).toEqual(["session.created"]);
    expect(page.body.events[0]).toMatchObject({ sessionId: made.body.session.id, labels: { "planner.dispatch": dispatchId } });
  });
});

describe("the schema change", () => {
  test("is idempotent and adds the columns to an old SQLite database", async () => {
    const folder = mkdtempSync(join(tmpdir(), "sand-svc-"));
    try {
      const path = join(folder, "old.db");
      const old = new Database(path);
      old.exec(`CREATE TABLE sandboxes (user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL,
        location TEXT NOT NULL, endpoint TEXT, state TEXT NOT NULL, command TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, sandbox_id));
        CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
        CREATE TABLE usage (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT NOT NULL, sandbox_id TEXT,
          provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
          cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL);`);
      old.exec("INSERT INTO audit (at, actor, action, detail) VALUES ('2026-01-01', 'user:x', 'old.event', '{}')");
      old.close();
      for (let round = 0; round < 2; round++) {
        const db = openDatabase(path);
        for (const table of ["sandboxes", "audit", "usage"]) {
          expect(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === "via")).toBe(true);
        }
        const store = new SqliteStore({ read: () => db, write: async () => db });
        expect(await store.listAudit(10)).toEqual([{ at: "2026-01-01", actor: "user:x", action: "old.event", detail: {} }]);
        const sessions = new SqliteDb({ read: () => db, write: async () => db });
        await migrate(sessions);
        await migrate(sessions);
        expect(db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all().some((c) => c.name === "via")).toBe(true);
        db.close();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

/** Read a stream until it ends. A stream that does not end fails the test at its timeout. */
async function ends(answer: Response): Promise<true> {
  const reader = answer.body!.getReader();
  while (!(await reader.read()).done);
  return true;
}

/** Read a stream until its text has `text`. False: the stream ended first. */
async function receives(answer: Response, text: string): Promise<boolean> {
  const reader = answer.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) return false;
    seen += decoder.decode(next.value, { stream: true });
    if (seen.includes(text)) {
      reader.releaseLock();
      return true;
    }
  }
}

describe("the review fixes", () => {
  test("M1: a deleted sandbox of a service leaves its sessions; an ID that comes back for the person is not the service's", async () => {
    const { db, link, service, call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const person = await userToken(ALICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", sandbox: { new: { name: "svc-box" } } });
    expect(made.status).toBe(201);
    const sessionId = made.body.session.id as string;
    const sandboxId = made.body.sandbox.sandboxId as string;
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);

    // L1: a second chat session on the sandbox: a conflict with no session ID of the person.
    const again = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", mode: "chat", sandboxId });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe("the sandbox has a chat session");

    expect((await call("DELETE", `/v1/sandboxes/${sandboxId}`, obo)).status).toBe(200);
    const row = db.query<{ current_sandbox_id: string | null; archived_at: string | null }, [string]>(
      "SELECT current_sandbox_id, archived_at FROM sessions WHERE id = ?").get(sessionId)!;
    expect(row.current_sandbox_id).toBeNull();
    expect(row.archived_at).not.toBeNull();

    // The person makes a sandbox with the same ID. The session of the service does not get it.
    expect((await call("PUT", `/v1/sandboxes/${sandboxId}`, person, { name: "secret-box", backend: "azure", location: "x", state: "stopped", endpoint: SANDBOX_LINK })).status).toBe(200);
    const bridge = await call("POST", `/v1/sessions/${sessionId}/bridge`, obo);
    expect(bridge.status).toBe(409);
    expect(JSON.stringify(bridge.body)).not.toContain("secret-box");

    // A binding from before the fix (the session still names the ID): the via check refuses it, with no name.
    db.query("UPDATE sessions SET current_sandbox_id = ?, archived_at = NULL, status = 'paused' WHERE id = ?").run(sandboxId, sessionId);
    const stale = await call("POST", `/v1/sessions/${sessionId}/bridge`, obo);
    expect(stale.status).toBe(404);
    expect(JSON.stringify(stale.body)).not.toContain("secret-box");
    // A prompt does not wake the sandbox of the person.
    const prompt = await call("POST", `/v1/sessions/${sessionId}/prompts`, obo, { clientRequestId: "prompt-0001", content: "hello", intent: "queue" });
    expect(prompt.status).toBe(202);
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);
    const events = db.query<{ data: string }, [string]>("SELECT data FROM events WHERE session_id = ?").all(sessionId);
    const items = db.query<{ data: string }, [string]>("SELECT data FROM items WHERE session_id = ?").all(sessionId);
    expect([...events, ...items].some((row) => row.data.includes("secret-box"))).toBe(false);
    // L2: the prompt shows the service.
    expect(db.query<{ source: string }, [string]>("SELECT source FROM prompts WHERE session_id = ?").get(sessionId)!.source).toBe(`service:${SERVICE}`);
    expect(events.some((event) => event.data.includes(`"via":"${SERVICE}"`))).toBe(true);
  });

  test("M1: a move by the person takes the sandbox from the service", async () => {
    const { call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const made = await call("POST", "/v1/sandboxes", obo, { name: "svc-move" });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    expect((await call("GET", `/v1/sandboxes/${id}`, obo)).status).toBe(200);
    // The person moves it to a workstation: a different backend and place.
    const moved = await call("PUT", `/v1/sandboxes/${id}`, await userToken(ALICE), { backend: "docker", location: "laptop" });
    expect(moved.status).toBe(200);
    expect((await call("GET", `/v1/sandboxes/${id}`, obo)).status).toBe(404);
    expect(((await call("GET", "/v1/sandboxes", await userToken(ALICE))).body.sandboxes as any[]).find((s) => s.sandboxId === id).via).toBeNull();
  });

  test("L1: a name in use tells the service nothing of the person; an ID in use gets one answer", async () => {
    const { call } = await setup();
    expect((await call("PUT", "/v1/sandboxes/sbx_person", await userToken(ALICE), { name: "private-name", backend: "azure", location: "x", state: "running" })).status).toBe(200);
    const service = await userToken(ALICE, SERVICE);
    // A name is not unique (0.20.0): the service gets a new sandbox, and sees only its own.
    const answer = await call("POST", "/v1/sandboxes", service, { name: "private-name" });
    expect(answer.status).toBe(201);
    expect(answer.body.sandbox.sandboxId).not.toBe("sbx_person");
    const listed = (await call("GET", "/v1/sandboxes?name=private-name", service)).body.sandboxes as any[];
    expect(listed.map((s) => s.sandboxId)).toEqual([answer.body.sandbox.sandboxId]);
    const taken = await call("POST", "/v1/sandboxes", service, { name: "other", sandboxId: "sbx_person" });
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe("the sandbox cannot have this name or ID; choose a different one");
  });

  test("M2: a revoke and a removed person end the open streams; a stream of a service ends with its token", async () => {
    const { call, service } = await setup();
    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    const made = await call("POST", "/v1/sessions", app, { harness: "omp", backend: "azure", title: "streamed" }, asAlice);
    const open = (token: string, headers: Record<string, string> = {}) =>
      service.fetch(new Request(`https://control.test/v1/sessions/${made.body.session.id}/stream`, { headers: { authorization: `Bearer ${token}`, ...headers } }));

    const byApp = await open(app, asAlice);
    expect(byApp.status).toBe(200);
    const byPerson = await open(person);
    expect(byPerson.status).toBe(200);
    // The stream of the person is ready: it sent its first status.
    expect(await receives(byPerson, "event: status")).toBe(true);
    const closedApp = ends(byApp);
    expect((await call("DELETE", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    expect(await closedApp).toBe(true);
    // The stream of the person stays: the prompt after the revoke sends it a status (a closed stream sends nothing).
    const seen = receives(byPerson, "event: status");
    expect((await call("POST", `/v1/sessions/${made.body.session.id}/prompts`, person, { clientRequestId: "prompt-after-revoke", content: "after the revoke", intent: "queue" })).status).toBe(202);
    expect(await seen).toBe(true);

    // A removed person: the streams of the person and of a delegated service end.
    const obo = await userToken(ALICE, SERVICE);
    const delegated = await open(obo);
    const mine = await open(person);
    const closed = Promise.all([ends(delegated), ends(mine)]);
    expect((await call("PUT", `/v1/admin/users/${ALICE}`, await userToken(ADMIN), { email: "a@example.test", enabled: false })).status).toBe(200);
    expect(await closed).toEqual([true, true]);
  });

  test("M2: the stream of a service ends at the end of its token", async () => {
    const { call, service } = await setup();
    const short = await new SignJWT({ tid: TENANT, oid: ALICE, scp: "sand.use", azp: SERVICE, preferred_username: "a@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "svc-test" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime(Math.floor(Date.now() / 1000) + 2)
      .sign(privateKey);
    const made = await call("POST", "/v1/sessions", short, { harness: "omp", backend: "azure", title: "short" });
    expect(made.status).toBe(201);
    const stream = await service.fetch(new Request(`https://control.test/v1/sessions/${made.body.session.id}/stream`, { headers: { authorization: `Bearer ${short}` } }));
    expect(stream.status).toBe(200);
    expect(await ends(stream)).toBe(true);
  });

  test("M3: SAND_PERSON_CLIENTS refuses a delegated token of any other app; not set, all apps as before", async () => {
    expect(parsePersonClients(undefined)).toBeNull();
    expect(parsePersonClients("")).toBeNull();
    expect([...parsePersonClients(`["${PERSON_CLIENT.toUpperCase()}"]`, [CLIENT, undefined])!]).toEqual([PERSON_CLIENT, CLIENT]);
    for (const bad of ["{", "{}", `["not-a-uuid"]`, "[1]"]) expect(() => parsePersonClients(bad)).toThrow(/SAND_PERSON_CLIENTS/);

    const { call } = await setup(SERVICES, { personClients: new Set([PERSON_CLIENT]) });
    expect((await call("GET", "/v1/me", await userToken(ALICE))).status).toBe(200);
    expect((await call("GET", "/v1/me", await userToken(ALICE, UNKNOWN))).status).toBe(403);
    // An allowed service is not a person client, and still works as a service.
    const obo = await call("GET", "/v1/me", await userToken(ALICE, SERVICE));
    expect(obo.status).toBe(200);
    expect(obo.body.service.appId).toBe(SERVICE);
    const open = await setup();
    expect((await open.call("GET", "/v1/me", await userToken(ALICE, UNKNOWN))).status).toBe(200);
  });

  test("L3: a service cannot be an app that sand trusts in a different role; no token for sand's own API", async () => {
    expect(() => checkServices(SERVICES, { "the API of sand": SERVICE.toUpperCase() })).toThrow(/own app registration/);
    expect(() => checkServices(SERVICES, { "the agent identity x": APP_SERVICE })).toThrow(/agent identity x/);
    expect(() => checkServices(SERVICES, { "the sand CLI": undefined }, new Set([SERVICE]))).toThrow(/SAND_PERSON_CLIENTS/);
    expect(() => checkServices(SERVICES, { "the API of sand": CLIENT, "the sand CLI": PERSON_CLIENT }, new Set([PERSON_CLIENT]))).not.toThrow();

    const { call, service } = await setup(SERVICES, { apiClientId: CLIENT });
    const person = await userToken(ALICE);
    expect((await call("PUT", "/v1/sandboxes/sbx_local", person, { name: "local", backend: "docker", location: "laptop", state: "running" })).status).toBe(200);
    const issued = await call("POST", "/v1/sandboxes/sbx_local/token", person);
    expect(issued.status).toBe(201);
    for (const resource of [`api://${CLIENT}`, CLIENT, `api://${CLIENT.toUpperCase()}/`]) {
      const answer = await service.fetch(new Request(`https://control.test/identity/token?resource=${encodeURIComponent(resource)}`, { headers: { "x-identity-header": issued.body.token } }));
      expect([resource, answer.status]).toEqual([resource, 403]);
    }
  });

  test("L4: a token with no scope is app-only only with idtyp app, or with oid = sub and no name of a person", async () => {
    const { call } = await setup();
    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    const status = async (extra: Record<string, unknown>) => (await call("GET", "/v1/me", await appToken(SERVICE, [SERVICE_ROLE], extra), undefined, asAlice)).status;
    expect(await status({ idtyp: "app" })).toBe(200);
    expect(await status({})).toBe(200);
    expect(await status({ idtyp: "user" })).toBe(401);
    expect(await status({ sub: "other-subject" })).toBe(401);
    expect(await status({ preferred_username: "a@example.test" })).toBe(401);
    expect(await status({ upn: "a@example.test" })).toBe(401);
  });

  test("grants expire (90 days by default); a new grant renews; a revoked grant stays revoked when the app comes back", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const first = await setup(SERVICES, { now: () => now });
    const person = await userToken(ALICE);
    expect((await first.call("GET", "/v1/me", person)).status).toBe(200);
    const granted = await first.call("PUT", `/v1/services/${SERVICE}/grant`, person);
    expect(granted.body.grant).toEqual({ appId: SERVICE, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-04-01T00:00:00.000Z", revokedAt: null });
    const listed = (await first.call("GET", "/v1/services", person)).body.services.find((s: any) => s.appId === SERVICE);
    expect(listed.grant.expiresAt).toBe("2026-04-01T00:00:00.000Z");
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    now = new Date("2026-03-31T23:59:00Z");
    expect((await first.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(200);
    now = new Date("2026-04-01T00:00:00Z");
    expect((await first.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(403);
    // A new grant renews it.
    const renewed = await first.call("PUT", `/v1/services/${SERVICE}/grant`, person);
    expect(renewed.body.grant.expiresAt).toBe("2026-06-30T00:00:00.000Z");
    expect((await first.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(200);

    const made = await first.call("POST", "/v1/sessions", app, { harness: "omp", backend: "azure" }, asAlice);
    const sessionId = made.body.session.id as string;
    const sent = await first.call("POST", `/v1/sessions/${sessionId}/prompts`, app, { clientRequestId: "expiry-wait-prompt", content: "queued" }, asAlice);
    const promptId = sent.body.prompt.id as string;
    now = new Date("2026-06-30T00:00:00Z");
    expect((await first.call("GET", `/v1/sessions/${sessionId}/prompts/${promptId}/wait?timeout=0`, app, undefined, asAlice)).status).toBe(403);
    now = new Date("2026-04-01T00:00:00Z");
    // A shorter setting applies.
    const short = await setup(SERVICES, { now: () => now, serviceGrantDays: 1 });
    expect((await short.call("GET", "/v1/me", person)).status).toBe(200);
    expect((await short.call("PUT", `/v1/services/${SERVICE}/grant`, person)).body.grant.expiresAt).toBe("2026-04-02T00:00:00.000Z");

    // L6: revoke, the app leaves the list, comes back: still refused, until the person grants again.
    expect((await first.call("DELETE", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const without = await setup([], { now: () => now }, first.db);
    expect((await without.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(403);
    const back = await setup(SERVICES, { now: () => now }, first.db);
    expect((await back.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(403);
    expect((await back.call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    expect((await back.call("GET", "/v1/me", app, undefined, asAlice)).status).toBe(200);
  });
});

describe("the second review", () => {
  /** The bridge path of a sandbox, past its token check (the sandbox token is not the subject here). */
  const bridgeOf = (service: ControlPlane, sandboxId: string, sessionId: string) =>
    (service as any).sessions.bridge(
      new Request(`https://control.test/bridge/v1/sessions/${sessionId}/commands`),
      ["bridge", "v1", "sessions", sessionId, "commands"],
      sandboxId,
      ALICE,
    ) as Promise<Response>;
  const status = async (answer: Promise<Response>) => {
    try {
      const response = await answer;
      await response.body?.cancel();
      return response.status;
    } catch (error) {
      return (error as { status?: number }).status ?? 500;
    }
  };

  test("M-1: a move by the person detaches the sessions of the service; a stale binding gets no bridge and no chat", async () => {
    const { db, link, service, call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", sandbox: { new: { name: "svc-moved" } } });
    expect(made.status).toBe(201);
    const sessionId = made.body.session.id as string;
    const sandboxId = made.body.sandbox.sandboxId as string;
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);
    // Before the move, the bridge of the service session connects.
    expect(await status(bridgeOf(service, sandboxId, sessionId))).toBe(200);

    expect((await call("PUT", `/v1/sandboxes/${sandboxId}`, await userToken(ALICE), { backend: "docker", location: "laptop" })).status).toBe(200);
    const row = db.query<{ current_sandbox_id: string | null; archived_at: string | null }, [string]>(
      "SELECT current_sandbox_id, archived_at FROM sessions WHERE id = ?").get(sessionId)!;
    expect(row.current_sandbox_id).toBeNull();
    expect(row.archived_at).not.toBeNull();
    // The sandbox has no chat session now: the person can make one (no 409).
    expect(db.query("SELECT id FROM sessions WHERE current_sandbox_id = ?").all(sandboxId)).toEqual([]);
    const audit = db.query<{ detail: string }, []>("SELECT detail FROM audit WHERE action = 'sandbox.unservice'").get()!;
    expect(JSON.parse(audit.detail).sessions).toEqual([sessionId]);
    // The service cannot prompt it into the person's sandbox.
    expect((await call("GET", `/v1/sessions/${sessionId}`, obo)).body.session.currentSandboxId).toBeNull();

    // A binding from before the fix: the bridge is refused (the sandbox is not of the service), and the chat of the
    // sandbox is a new session of the person, not the session of the service.
    db.query("UPDATE sessions SET current_sandbox_id = ?, archived_at = NULL, status = 'paused' WHERE id = ?").run(sandboxId, sessionId);
    expect(await status(bridgeOf(service, sandboxId, sessionId))).toBe(404);
    const chat = await (service as any).sessions.ensureChat({ id: ALICE, tenant: TENANT }, { sandboxId, name: "svc-moved", backend: "docker", harness: "omp", via: null });
    expect(chat.sessionId).not.toBe(sessionId);
    expect(db.query<{ via: string | null }, [string]>("SELECT via FROM sessions WHERE id = ?").get(chat.sessionId)!.via).toBeNull();
    expect(db.query<{ current_sandbox_id: string | null }, [string]>("SELECT current_sandbox_id FROM sessions WHERE id = ?").get(sessionId)!.current_sandbox_id).toBeNull();
  });

  test("M-1, L-3: a revoke ends the bridge stream of a session of the service and refuses a new one", async () => {
    const { link, service, call } = await setup();
    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    const made = await call("POST", "/v1/sessions", app, { harness: "omp", backend: "azure", sandbox: { new: { name: "svc-revoked" } }, policy: RUN_POLICY }, asAlice);
    expect(made.status).toBe(201);
    const sessionId = made.body.session.id as string;
    const sandboxId = made.body.sandbox.sandboxId as string;
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);
    const open = await bridgeOf(service, sandboxId, sessionId);
    expect(open.status).toBe(200);
    const closed = ends(open);
    expect((await call("DELETE", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    expect(await closed).toBe(true);
  });

  test("M-1: a bridge of a session of an app-only service is refused after the revoke", async () => {
    const appOnly: ServiceApp[] = [{ appId: APP_SERVICE, name: "nightly", modes: ["app"] }];
    const { link, service, call } = await setup(appOnly);
    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    const made = await call("POST", "/v1/sessions", await appToken(APP_SERVICE), { harness: "omp", backend: "azure", sandbox: { new: { name: "nightly-box" } }, policy: RUN_POLICY }, asAlice);
    expect(made.status).toBe(201);
    await service.sessions!.settled();
    expect(link.runs.length).toBe(1);
    const ids = [made.body.sandbox.sandboxId as string, made.body.session.id as string] as const;
    expect(await status(bridgeOf(service, ...ids))).toBe(200);
    expect((await call("DELETE", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    expect(await status(bridgeOf(service, ...ids))).toBe(404);
  });

  test("M-2: a service chooses no identity, environment, egress, or image outside SAND_SERVICE_IMAGES", async () => {
    const { call } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const make = (input: Record<string, unknown>) => call("POST", "/v1/sandboxes", obo, input);
    expect((await make({ name: "a1", identity: "agent" })).status).toBe(400);
    expect((await make({ name: "a2", spec: { env: { TOKEN: "x" } } })).status).toBe(400);
    expect((await make({ name: "a3", spec: { egress: { allow: ["evil.example"] } } })).status).toBe(400);
    expect((await make({ name: "a4", image: "evil/image:latest" })).status).toBe(400);
    const plain = await make({ name: "a5", identity: null });
    expect(plain.status).toBe(201);
    expect(plain.body.sandbox.identity ?? null).toBeNull();
    expect((await make({ name: "a6", image: "sand-base" })).status).toBe(201);

    const listed = await setup(SERVICES, { serviceImages: ["sand-base", "planner/worker:1"] });
    expect((await listed.call("POST", "/v1/sandboxes", obo, { name: "b1", image: "planner/worker:1" })).status).toBe(201);
    expect((await listed.call("POST", "/v1/sandboxes", obo, { name: "b2", image: "planner/worker:2" })).status).toBe(400);
    // The person still chooses the image.
    expect((await listed.call("POST", "/v1/sandboxes", await userToken(ALICE), { name: "b3", image: "my/image:1" })).status).toBe(201);
  });

  test("M-3, L-8: with services, SAND_PERSON_CLIENTS is required; an empty list or a bad client ID stops the start", () => {
    expect(() => parsePersonClients(undefined, [PERSON_CLIENT], true)).toThrow(/must be set when SAND_SERVICES/);
    expect(() => parsePersonClients("", [], true)).toThrow(/must be set when SAND_SERVICES/);
    expect(parsePersonClients(undefined, [PERSON_CLIENT], false)).toBeNull();
    expect(() => parsePersonClients("[]")).toThrow(/empty/);
    expect(() => parsePersonClients("[]", [undefined, ""])).toThrow(/empty/);
    expect(() => parsePersonClients(`["${PERSON_CLIENT}"]`, ["not-a-guid"])).toThrow(/not-a-guid/);
    expect([...parsePersonClients("[]", [PERSON_CLIENT], true)!]).toEqual([PERSON_CLIENT]);
  });

  test("L-1: a grant of an app that left SAND_SERVICES is listed as unlisted, and the person can revoke it", async () => {
    const first = await setup();
    const person = await userToken(ALICE);
    expect((await first.call("GET", "/v1/me", person)).status).toBe(200);
    expect((await first.call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const later = await setup([], {}, first.db);
    const listed = (await later.call("GET", "/v1/services", person)).body;
    expect(listed.services).toEqual([]);
    expect((listed.unlisted as any[]).map((s) => [s.appId, s.grant.revokedAt])).toEqual([[SERVICE, null]]);
    expect((await later.call("DELETE", `/v1/services/${SERVICE}/grant`, person)).body.revoked).toBe(true);
    expect(((await later.call("GET", "/v1/services", person)).body.unlisted as any[])[0].grant.revokedAt).not.toBeNull();
    // An app with no grant and not listed: 404.
    expect((await later.call("DELETE", `/v1/services/${UNKNOWN}/grant`, person)).status).toBe(404);
  });

  test("L-4: no token for sand's identifier URIs, nor a token whose audience is sand's API", async () => {
    const { service, call } = await setup(SERVICES, { apiClientId: CLIENT, apiIdentifierUris: ["https://sand.example.test"] });
    const person = await userToken(ALICE);
    expect((await call("PUT", "/v1/sandboxes/sbx_local", person, { name: "local", backend: "docker", location: "laptop", state: "running" })).status).toBe(200);
    const issued = await call("POST", "/v1/sandboxes/sbx_local/token", person);
    expect(issued.status).toBe(201);
    for (const resource of ["https://sand.example.test", "https://SAND.example.test/", "https://sand.example.test/.default"]) {
      const answer = await service.fetch(new Request(`https://control.test/identity/token?resource=${encodeURIComponent(resource)}`, { headers: { "x-identity-header": issued.body.token } }));
      expect([resource, answer.status]).toEqual([resource, 403]);
    }
  });
});

describe("the service relay (docs/service-callers.md, Relay)", () => {
  const RELAY = { url: "https://planner.example.test/sand-relay", audience: "api://planner-relay", mcp: true };
  const RELAYED: ServiceApp[] = [
    { appId: SERVICE, name: "planner", modes: ["delegated", "app"], relay: RELAY },
    { appId: APP_SERVICE, name: "nightly", modes: ["app"], relay: { ...RELAY, url: "https://nightly.example.test" } },
    { appId: UNKNOWN, name: "plain", modes: ["delegated"] },
  ];

  async function relaySetup() {
    const cloud = new LinkedCloud({ kind: "azure", requestRules: true });
    const relayed: string[] = [];
    const relayFetch = (async (input: string | URL | Request) => {
      relayed.push(String(input));
      return Response.json({ ok: true });
    }) as typeof fetch;
    const env = await setup(RELAYED, { cloud, relayTokens: { token: async () => "mi-token" }, relayFetch });
    /** A new sandbox through POST /v1/sessions, and the egress ticket from its egress rules. */
    const make = async (token: string, name: string, headers: Record<string, string> = {}) => {
      const runs = env.link.runs.length;
      const made = await env.call("POST", "/v1/sessions", token, { harness: "omp", backend: "azure", sandbox: { new: { name } }, policy: RUN_POLICY }, headers);
      expect(made.status).toBe(201);
      await env.service.sessions!.settled();
      expect(env.link.runs.length).toBeGreaterThan(runs);
      const sandboxId = made.body.sandbox.sandboxId as string;
      const entry = await env.store.getSandbox(ALICE, sandboxId);
      const rule = (cloud.rules.get(entry!.cloud!.ref) ?? []).find((item) => item.path === "/relay/*");
      return { sandboxId, sessionId: made.body.session.id as string, token: rule!.headers.authorization!.replace(/^Bearer /, "") };
    };
    const relay = (token: string, path = "/relay/planner/mcp") => env.call("POST", path, token, { jsonrpc: "2.0", id: 1, method: "ping" });
    return { ...env, cloud, relayed, make, relay };
  }

  /** Each refusal is the same 403 with no service name or address in it. */
  const refusedPlain = (answer: { status: number; body: any }) => {
    expect(answer.status).toBe(403);
    const text = JSON.stringify(answer.body);
    for (const word of ["planner", "nightly", "plain", "example.test", SERVICE, APP_SERVICE]) expect(text).not.toContain(word);
  };

  test("a sandbox of the service reaches it; the 403 matrix fails closed and names no service", async () => {
    const { db, relayed, make, relay, call } = await relaySetup();
    const obo = await userToken(ALICE, SERVICE);
    const own = await make(obo, "relay-own");
    expect((await relay(own.token)).status).toBe(200);
    expect(relayed).toEqual([`${RELAY.url}/mcp`]);

    // A wrong service name, also the name of another service with a relay, and no name.
    for (const path of ["/relay/nightly/mcp", "/relay/other/mcp", "/relay/PLANNER/mcp", "/relay", "/relay/"]) {
      refusedPlain(await relay(own.token, path));
    }

    // A person, a service token (delegated and app-only) and an unknown bearer: not a sandbox.
    refusedPlain(await relay(await userToken(ALICE)));
    expect((await relay(obo)).status).toBe(403);
    expect((await relay(await appToken(SERVICE), "/relay/planner/mcp")).status).toBe(403);
    expect((await relay("sbt_unknown")).status).toBe(401);

    // A sandbox of the person (no via), with the credentials outside.
    const person = await make(await userToken(ALICE), "relay-person");
    refusedPlain(await relay(person.token));

    // A sandbox of a service with no relay.
    const plain = await make(await userToken(ALICE, UNKNOWN), "relay-plain");
    refusedPlain(await relay(plain.token, "/relay/plain/mcp"));

    // The credentials inside the sandbox: the sandbox holds its token, thus the token proves nothing about the proxy.
    // The egress ticket of the rules is valid only while the proxy holds the credentials: 401, before the relay check.
    db.query("UPDATE sandboxes SET credentials = NULL WHERE sandbox_id = ?").run(own.sandboxId);
    expect((await relay(own.token)).status).toBe(401);
    db.query("UPDATE sandboxes SET credentials = 'outside' WHERE sandbox_id = ?").run(own.sandboxId);
    expect((await relay(own.token)).status).toBe(200);

    // No chat session of the service on the sandbox.
    db.query("UPDATE sessions SET current_sandbox_id = NULL WHERE id = ?").run(own.sessionId);
    refusedPlain(await relay(own.token));
    db.query("UPDATE sessions SET current_sandbox_id = ? WHERE id = ?").run(own.sandboxId, own.sessionId);
    expect((await relay(own.token)).status).toBe(200);

    // The service left SAND_SERVICES' relay: the via no longer has a relay. (A record with no via, as after a move.)
    db.query("UPDATE sandboxes SET via = NULL WHERE sandbox_id = ?").run(own.sandboxId);
    refusedPlain(await relay(own.token));
    db.query("UPDATE sandboxes SET via = ? WHERE sandbox_id = ?").run(SERVICE, own.sandboxId);

    // Only the calls that passed went to the service.
    expect(relayed).toHaveLength(3);
    expect(db.query("SELECT COUNT(*) AS n FROM audit WHERE action = 'relay.call'").get()).toEqual({ n: 3 });
    // The egress ticket still works on the relay, and never on "/v1".
    expect((await call("GET", "/v1/me", own.token)).status).toBe(401);
    expect((await relay(own.token)).status).toBe(200);
  });

  test("a revoked grant of an app-only service and a removed person close the relay", async () => {
    const { relayed, make, relay, call } = await relaySetup();
    const person = await userToken(ALICE);
    expect((await call("GET", "/v1/me", person)).status).toBe(200);
    expect((await call("PUT", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    const nightly = await make(await appToken(APP_SERVICE), "relay-nightly", { [ON_BEHALF_OF_HEADER]: ALICE });
    expect((await relay(nightly.token, "/relay/nightly/mcp")).status).toBe(200);
    expect(relayed).toEqual(["https://nightly.example.test/mcp"]);
    // The sandbox of nightly cannot reach planner.
    refusedPlain(await relay(nightly.token, "/relay/planner/mcp"));

    expect((await call("DELETE", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    refusedPlain(await relay(nightly.token, "/relay/nightly/mcp"));
    expect((await call("PUT", `/v1/services/${APP_SERVICE}/grant`, person)).status).toBe(200);
    expect((await relay(nightly.token, "/relay/nightly/mcp")).status).toBe(200);

    const own = await make(await userToken(ALICE, SERVICE), "relay-removed");
    expect((await relay(own.token)).status).toBe(200);
    expect((await call("PUT", `/v1/admin/users/${ALICE}`, await userToken(ADMIN), { email: "a@example.test", enabled: false })).status).toBe(200);
    refusedPlain(await relay(own.token));
    refusedPlain(await relay(nightly.token, "/relay/nightly/mcp"));
    expect(relayed).toHaveLength(3);
  });

  test("the service list for a person does not show the relay settings", async () => {
    const { call } = await relaySetup();
    const list = await call("GET", "/v1/services", await userToken(ALICE));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain("example.test");
    expect(list.body.services.map((item: any) => Object.keys(item).sort())[0]).toEqual(["appId", "grant", "modes", "name"]);
  });
});

describe("S7: the run policy of a session that a service makes for a person (docs/service-callers.md)", () => {
  async function granted() {
    const env = await setup();
    const person = await userToken(ALICE);
    expect((await env.call("GET", "/v1/me", person)).status).toBe(200);
    expect((await env.call("PUT", `/v1/services/${SERVICE}/grant`, person)).status).toBe(200);
    const app = await appToken(SERVICE);
    const asAlice = { [ON_BEHALF_OF_HEADER]: ALICE };
    /** A create, with the headers of the answer. */
    const create = async (input: Record<string, unknown>, token = app, headers: Record<string, string> = asAlice) => {
      const answer = await env.service.fetch(new Request("https://control.test/v1/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: JSON.stringify({ harness: "omp", backend: "azure", sandbox: { new: {} }, ...input }),
      }));
      return { status: answer.status, headers: answer.headers, body: (await answer.json()) as any };
    };
    const patch = (id: string, policy: unknown, token = app, headers: Record<string, string> = asAlice) =>
      env.call("PATCH", `/v1/sessions/${id}`, token, { policy }, headers);
    return { ...env, person, app, create, patch };
  }

  test("in the window, an app-only service without git and repositories gets 201, the deprecation header and one audit record", async () => {
    const { create, store } = await granted();
    const missing = async () => (await store.listAudit(100)).filter((entry) => entry.action === "session.policy_missing");
    // The shape of a caller of 0.31.0 (Orchestra): a new sandbox, no policy.
    for (const input of [{}, { policy: { git: "read" } }, { policy: { repositories: ["nquandt/sand"] } }, { policy: { pullRequest: "none" } }]) {
      const made = await create(input);
      expect([JSON.stringify(input), made.status, made.headers.get("x-sand-deprecation")]).toEqual([JSON.stringify(input), 201, RUN_POLICY_DEPRECATION]);
    }
    const rows = await missing();
    expect(rows).toHaveLength(4);
    expect(rows.at(-1)).toMatchObject({
      via: SERVICE, detail: { caller: `service:${SERVICE}`, owner: `user:${ALICE}`, sessionId: expect.any(String), sandboxId: expect.any(String) },
    });
    // A retry with the same clientRequestId: the header again, no second record.
    const clientRequestId = crypto.randomUUID();
    for (let i = 0; i < 2; i++) {
      const again = await create({ clientRequestId });
      expect([again.status, again.headers.get("x-sand-deprecation")]).toEqual([201, RUN_POLICY_DEPRECATION]);
    }
    expect(await missing()).toHaveLength(5);
    // With the policy: no header, no record, and the policy is kept.
    const made = await create({ policy: RUN_POLICY });
    expect(made.status).toBe(201);
    expect(made.headers.get("x-sand-deprecation")).toBeNull();
    expect(made.body.session.policy).toEqual(RUN_POLICY);
    expect(await missing()).toHaveLength(5);
  });

  test("a person's own session and a delegated token of a service need no policy, as before", async () => {
    const { create, person, sessions } = await granted();
    const own = await create({}, person, {});
    expect(own.status).toBe(201);
    expect(own.body.session.policy).toBeNull();
    expect(await sessions.sandboxPolicy(ALICE, own.body.sandbox.sandboxId)).toBeNull();
    expect((await create({}, await userToken(ALICE, SERVICE), {})).status).toBe(201);
  });

  test("a policy update can only narrow: a new repository or git read to push-branch is 403 policy_widening", async () => {
    const { create, patch, person, sessions } = await granted();
    const made = await create({ policy: { git: "read", repositories: ["nquandt/sand", "nquandt/other"] } });
    expect(made.status).toBe(201);
    const id = made.body.session.id as string;
    const sandboxId = made.body.sandbox.sandboxId as string;
    for (const wider of [
      { git: "read", repositories: ["nquandt/sand", "contoso/tool"] },
      { git: "push-branch", branchPrefix: "agent/x/", repositories: ["nquandt/sand"] },
    ]) {
      const refused = await patch(id, wider);
      expect([refused.status, refused.body.error.code]).toEqual([403, "policy_widening"]);
    }
    // In the window a service may leave a field out, but leaving out the repositories widens the policy.
    expect((await patch(id, { git: "read" })).body.error.code).toBe("policy_widening");
    expect(await sessions.sandboxPolicy(ALICE, sandboxId)).toEqual({ git: "read", repositories: ["nquandt/sand", "nquandt/other"] });
    const narrowed = await patch(id, { git: "read", repositories: ["nquandt/sand"] });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.session.policy).toEqual({ git: "read", repositories: ["nquandt/sand"] });
    // A repository that a narrower policy dropped cannot come back, also by the person.
    expect((await patch(id, { git: "read", repositories: ["nquandt/sand", "nquandt/other"] })).status).toBe(403);
    expect((await patch(id, { git: "read", repositories: ["nquandt/sand", "nquandt/other"] }, person, {})).status).toBe(403);
    expect(await sessions.sandboxPolicy(ALICE, sandboxId)).toEqual({ git: "read", repositories: ["nquandt/sand"] });
    // A person's sandbox with no policy: a first policy narrows it, then it can only narrow.
    const own = await create({}, person, {});
    expect((await patch(own.body.session.id, { git: "read" }, person, {})).status).toBe(200);
    expect((await patch(own.body.session.id, { git: "push-branch", branchPrefix: "agent/x/" }, person, {})).body.error.code).toBe("policy_widening");
  });
});

describe("E4 and E6: request rows of the event feed and who may answer (docs/elicitation.md, 3.2, 3.4 and 3.7)", () => {
  const question = (id: string) => ({
    type: "request.opened", actor: "bridge",
    data: { type: "request.opened", request: { id, kind: "question", title: "private question marker", options: ["A", "B"] } },
  });
  const permission = (id: string) => ({
    type: "request.opened", actor: "bridge",
    data: { type: "request.opened", request: { id, kind: "permission", title: "private tool marker" } },
  });

  test("E4: a service session gets one row for each change of a request, only with include=requests, and with no text", async () => {
    const { call, sessions } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", labels: { "planner.dispatch": "d1" } });
    const id = made.body.session.id as string;
    // A session of the person: no feed rows at all.
    const own = (await call("POST", "/v1/sessions", await userToken(ALICE), { harness: "omp", backend: "azure" })).body.session.id as string;
    for (const session of [id, own]) await sessions.append(session, [question("q1"), question("q2"), permission("p1")]);
    const answered = await call("POST", `/v1/sessions/${id}/requests/q1`, obo, { clientRequestId: crypto.randomUUID(), resolution: { type: "answer", values: [["A"]] } });
    expect(answered.status).toBe(200);
    await sessions.append(id, [{ type: "request.closed", actor: "bridge", data: { type: "request.closed", requestId: "q2", outcome: "canceled" } }]);
    expect((await call("POST", `/v1/sessions/${id}/requests/p1/escalate`, obo, { clientRequestId: crypto.randomUUID(), note: "private note marker" })).status).toBe(200);
    // The end of the turn cancels the open request p1.
    await sessions.append(id, [{ type: "turn.completed", actor: "bridge", data: { type: "turn.completed", turnId: "t1", stopReason: "end" } }]);

    const app = await appToken(SERVICE);
    const plain = await call("GET", "/v1/events?after=0&wait=0", app);
    expect(plain.body.events.map((event: { type: string }) => event.type)).toEqual(["session.created"]);
    const full = await call("GET", "/v1/events?after=0&wait=0&include=requests&label=planner.dispatch%3Dd1", app);
    expect(full.body.events.filter((event: ServiceEvent) => event.type.startsWith("request.")).map((event: ServiceEvent) => [event.type, event.requestId, event.requestKind, event.sessionId])).toEqual([
      ["request.opened", "q1", "question", id],
      ["request.opened", "q2", "question", id],
      ["request.opened", "p1", "permission", id],
      ["request.answered", "q1", "question", id],
      ["request.canceled", "q2", "question", id],
      ["request.escalated", "p1", "permission", id],
      ["request.canceled", "p1", "permission", id],
    ]);
    for (const marker of ["private question marker", "private tool marker", "private note marker", '"A"']) expect(JSON.stringify(full.body)).not.toContain(marker);
    // An unknown include value is ignored, as an older control plane ignores the query.
    expect((await call("GET", "/v1/events?after=0&wait=0&include=other", app)).body.events).toHaveLength(1);
  });

  test("E6: the answer matrix; a service keeps its answers and approvals only in the route parent", async () => {
    const { db, call, sessions } = await setup();
    const obo = await userToken(ALICE, SERVICE);
    const person = await userToken(ALICE);
    const made = await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure" });
    const id = made.body.session.id as string;
    // A service: parent, with no timer unless it sets one.
    expect(made.body.session.questions).toEqual({ route: "parent", escalateAfterSeconds: null, parent: `service:${SERVICE}` });
    await sessions.append(id, [question("q1"), question("q2"), permission("p1"), permission("p2")]);
    const answer = (token: string, requestId: string, resolution: unknown) =>
      call("POST", `/v1/sessions/${id}/requests/${requestId}`, token, { clientRequestId: crypto.randomUUID(), resolution });
    const audit = () => db.query<{ actor: string; via: string | null; detail: string }, []>("SELECT actor, via, detail FROM audit WHERE action = 'request.answer' ORDER BY seq").all()
      .map((row) => ({ ...row, detail: JSON.parse(row.detail) }));

    // Route parent: the service answers a question and an approval; the service is the actor, with no approver.
    expect((await answer(obo, "q1", { type: "answer", values: [["A"]] })).status).toBe(200);
    expect((await answer(obo, "p1", { type: "allow_once" })).status).toBe(200);
    expect(audit()[1]).toEqual({ actor: `service:${SERVICE}`, via: SERVICE, detail: {
      owner: `user:${ALICE}`, approver: null, sessionId: id, requestId: "p1", kind: "permission", decision: "allow_once", outcome: "ok",
    } });
    expect(JSON.stringify(audit())).not.toContain('"A"');
    // Another person sees nothing.
    expect((await answer(await userToken(BOB), "q2", { type: "answer", values: [["A"]] })).status).toBe(404);

    // The owner takes the questions: the service may read, but not answer, approve, escalate, or change it back.
    expect((await call("PATCH", `/v1/sessions/${id}`, person, { questions: { route: "human" } })).body.session.questions)
      .toEqual({ route: "human", escalateAfterSeconds: null, parent: `service:${SERVICE}` });
    expect((await call("GET", `/v1/sessions/${id}/requests?status=open`, obo)).body.requests.map((request: OpenRequest) => request.id)).toEqual(["q2", "p2"]);
    for (const refused of [
      await answer(obo, "q2", { type: "answer", values: [["A"]] }),
      await answer(obo, "p2", { type: "allow_once" }),
      await call("POST", `/v1/sessions/${id}/requests/q2/escalate`, obo, { clientRequestId: crypto.randomUUID() }),
      await call("PATCH", `/v1/sessions/${id}`, obo, { questions: { route: "parent" } }),
    ]) expect([refused.status, refused.body.error.code]).toEqual([403, "not_parent_route"]);
    // The owner answers; an approval by the owner records the owner as the approver.
    expect((await answer(person, "p2", { type: "deny" })).status).toBe(200);
    expect(audit().at(-1)).toMatchObject({ actor: `user:${ALICE}`, via: null, detail: { approver: `user:${ALICE}`, decision: "deny" } });
    expect((await answer(person, "q2", { type: "answer", values: [["B"]] })).status).toBe(200);
    // The owner gives the route back to the parent with a timer.
    const back = await call("PATCH", `/v1/sessions/${id}`, person, { questions: { route: "parent", escalateAfterSeconds: 120 } });
    expect(back.body.session.questions).toEqual({ route: "parent", escalateAfterSeconds: 120, parent: `service:${SERVICE}` });
  });
});
