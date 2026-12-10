import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { EntraVerifier, parseAllowedUsers, parseWebOrigins } from "../src/control/identity.ts";
import { LoginExpired, type ProviderAdapter } from "../src/control/provider.ts";
import { AesSealer } from "../src/control/seal.ts";
import { OmpProvider, type OmpLogin } from "../src/control/providers/omp.ts";
import { ControlPlane } from "../src/control/service.ts";
import { POSTGRES_UNSUPPORTED, POSTGRES_VARIABLES, serve } from "../src/control/serve.ts";
import { SqliteStore } from "../src/control/store.ts";
import { UnavailableError } from "@sand/handoff/handoff.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const BOB = "bbbbbbbb-0000-0000-0000-000000000002";

interface FakeLogin {
  refresh: string;
  access: string;
}

/** A provider with a device-code flow. The test sets when the engineer approves. */
class FakeProvider implements ProviderAdapter<FakeLogin, { device: string }> {
  readonly name = "fake";
  approved = false;
  revoked = false;
  refreshes = 0;

  async startLogin() {
    return {
      prompt: { url: "https://provider.test/device", code: "ABCD-1234", needsInput: false, intervalSeconds: 1 },
      pending: { device: "device-1" },
    };
  }

  async pollLogin(pending: { device: string }) {
    if (!this.approved) return null;
    return {
      login: { refresh: `refresh-for-${pending.device}`, access: "access-0" },
      refreshAt: new Date("2026-01-01T01:00:00Z"),
    };
  }

  async refresh(login: FakeLogin) {
    if (this.revoked) throw new LoginExpired("the provider revoked the login");
    this.refreshes += 1;
    return {
      login: { ...login, access: `access-${this.refreshes}` },
      refreshAt: new Date("2026-01-01T03:00:00Z"),
    };
  }
}

let sign: (claims: JWTPayload, options?: { issuer?: string; audience?: string }) => Promise<string>;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256" };
  verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [jwk] }),
  );
  sign = (claims, options = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(options.issuer ?? `https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(options.audience ?? CLIENT)
      .setExpirationTime("5m")
      .sign(privateKey);
});

const userToken = (oid: string, login: string) =>
  sign({ oid, tid: TENANT, scp: "sand.use", preferred_username: login });

test("startup admission requires explicit object IDs and normalizes case", () => {
  for (const value of [undefined, "", "[]", "null", "{}", '"alice"', "not JSON", '["*"]', '["alice"]', `["${ALICE}", 1]`]) {
    expect(() => parseAllowedUsers(value)).toThrow("SAND_ALLOWED_USERS");
  }
  expect([...parseAllowedUsers(JSON.stringify([ALICE.toUpperCase(), ALICE, BOB]))]).toEqual([ALICE, BOB]);
});

test("serve refuses a PostgreSQL configuration and names the variables, never their values", async () => {
  const previous = Object.fromEntries(["SAND_ALLOWED_USERS", "SAND_DB", ...POSTGRES_VARIABLES].map((name) => [name, process.env[name]]));
  try {
    process.env.SAND_ALLOWED_USERS = JSON.stringify([ALICE]);
    process.env.SAND_DB = "/dev/null/sand-postgres-test.sqlite";
    for (const name of POSTGRES_VARIABLES) delete process.env[name];
    process.env.SAND_DB_HOST = "db.example.test";
    process.env.SAND_DB_PASSWORD = "not-a-real-password";
    const error = await serve([]).then(() => null, (error: Error) => error);
    expect(error?.message).toContain(POSTGRES_UNSUPPORTED);
    expect(error?.message).toContain("SAND_DB_HOST, SAND_DB_PASSWORD");
    expect(error?.message).not.toContain("not-a-real-password");
    expect(error?.message).not.toContain("db.example.test");
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("serve rejects missing, empty and malformed admission before opening a store", async () => {
  const previous = { allowed: process.env.SAND_ALLOWED_USERS, db: process.env.SAND_DB, host: process.env.SAND_DB_HOST };
  try {
    process.env.SAND_DB = "/dev/null/sand-admission-test.sqlite";
    // The admission check runs first: a set SAND_DB_HOST does not hide it.
    process.env.SAND_DB_HOST = "db.example.test";
    for (const value of [undefined, "[]", '["*"]', "not JSON"]) {
      if (value === undefined) delete process.env.SAND_ALLOWED_USERS;
      else process.env.SAND_ALLOWED_USERS = value;
      await expect(serve([])).rejects.toThrow("SAND_ALLOWED_USERS");
    }
  } finally {
    for (const [name, value] of Object.entries({ SAND_ALLOWED_USERS: previous.allowed, SAND_DB: previous.db, SAND_DB_HOST: previous.host })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

describe("control plane", () => {
  let store: SqliteStore;
  let provider: FakeProvider;
  let service: ControlPlane;
  let sealer: AesSealer;
  let clock: Date;
  let omp: OmpProvider;
  let ompRevoked: boolean;
  let gatewayLogins: { provider: string; login: unknown; version: string }[];
  const HOUR = 60 * 60 * 1000;

  beforeEach(async () => {
    store = new SqliteStore();
    provider = new FakeProvider();
    clock = new Date("2026-01-01T00:00:00Z");
    sealer = await AesSealer.fromBase64(AesSealer.newKey());
    ompRevoked = false;
    omp = new OmpProvider(
      "omp-fake",
      async (_name, login) => {
        if (ompRevoked) throw new LoginExpired("invalid_grant");
        return { ...login, refresh: "r2", access: "a2", expires: clock.getTime() + 8 * HOUR };
      },
      () => clock,
    );
    service = new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set([ALICE, BOB]),
      sealer,
      providers: [provider, omp],
      gateway: {
        async handle(_userId, logins) {
          gatewayLogins = logins;
          return Response.json({ ok: true });
        },
        close() {},
      },
      now: () => clock,
    });
  });

  async function call(method: string, path: string, token?: string, body?: unknown) {
    const response = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  }

  async function login(token: string) {
    const started = await call("POST", "/v1/logins/fake/start", token);
    provider.approved = true;
    return call("POST", "/v1/logins/fake/poll", token, { ticket: started.body.ticket });
  }

  test("health needs no token, all other paths do", async () => {
    expect((await call("GET", "/healthz")).status).toBe(200);
    expect((await call("GET", "/v1/me")).status).toBe(401);
    expect((await call("GET", "/v1/me", "not-a-token")).status).toBe(401);
  });

  test("an Entra token of the tenant with the scope gives the user", async () => {
    const result = await call("GET", "/v1/me", await userToken(ALICE, "alice@example.test"));
    expect(result.status).toBe(200);
    expect(result.body.user).toEqual({ id: ALICE, tenant: TENANT, login: "alice@example.test" });
  });

  test("missing or empty admission denies a valid caller before persisting the user", async () => {
    const alice = await userToken(ALICE, "alice");
    for (const allowedUsers of [undefined, new Set<string>(), new Set([BOB]), new Set(["*"])]) {
      const denied = new ControlPlane({ store, verifier, sealer, providers: [], allowedUsers });
      const response = await denied.fetch(new Request("http://control.test/v1/me", { headers: { authorization: `Bearer ${alice}` } }));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
      expect(await store.getUser(ALICE)).toBeNull();
      const invalid = await denied.fetch(new Request("http://control.test/v1/me", { headers: { authorization: "Bearer not-a-token" } }));
      expect(invalid.status).toBe(401);
    }
    const admitted = new ControlPlane({ store, verifier, sealer, providers: [], allowedUsers: new Set([ALICE.toUpperCase()]) });
    expect((await admitted.fetch(new Request("http://control.test/v1/me", { headers: { authorization: `Bearer ${alice}` } }))).status).toBe(200);
  });

  test("public setup publishes the selected delegated scope", async () => {
    for (const scope of [undefined, "user_impersonation"]) {
      const setup = new ControlPlane({ store, verifier, sealer, providers: [], setup: { tenantId: TENANT, clientId: CLIENT, cliClientId: "cli", scope } });
      const response = await setup.fetch(new Request("http://control.test/v1/setup"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ control: { tenantId: TENANT, clientId: CLIENT, scope: scope ?? "sand.use" }, entra: { tenantId: TENANT, clientId: "cli" } });
    }
  });

  test("tokens with a wrong tenant, audience or scope are refused", async () => {
    const other = "99999999-9999-9999-9999-999999999999";
    const wrongIssuer = await sign(
      { oid: ALICE, tid: other, scp: "sand.use" },
      { issuer: `https://login.microsoftonline.com/${other}/v2.0` },
    );
    const wrongAudience = await sign({ oid: ALICE, tid: TENANT, scp: "sand.use" }, { audience: "some-other-api" });
    const noScope = await sign({ oid: ALICE, tid: TENANT, scp: "other.scope" });
    for (const token of [wrongIssuer, wrongAudience, noScope]) {
      expect((await call("GET", "/v1/me", token)).status).toBe(401);
    }
  });

  test("a login is pending until the engineer approves, then it is stored sealed", async () => {
    const alice = await userToken(ALICE, "alice");
    const started = await call("POST", "/v1/logins/fake/start", alice);
    expect(started.body.prompt.code).toBe("ABCD-1234");
    const pending = await call("POST", "/v1/logins/fake/poll", alice, { ticket: started.body.ticket });
    expect(pending.body.status).toBe("pending");

    provider.approved = true;
    const done = await call("POST", "/v1/logins/fake/poll", alice, { ticket: started.body.ticket });
    expect(done.body.status).toBe("ok");

    const listed = await call("GET", "/v1/logins", alice);
    expect(listed.body.logins[0]).toEqual({
      provider: "fake",
      kind: "model",
      host: null,
      flow: "service",
      status: "ok",
      updatedAt: clock.toISOString(),
      lastError: null,
    });
    const stored = await store.getCredential(ALICE, "fake");
    expect(stored?.sealed).not.toContain("refresh-for");
  });

  test("a login ticket of one user does not work for a different user", async () => {
    const started = await call("POST", "/v1/logins/fake/start", await userToken(ALICE, "alice"));
    provider.approved = true;
    const stolen = await call("POST", "/v1/logins/fake/poll", await userToken(BOB, "bob"), {
      ticket: started.body.ticket,
    });
    expect(stolen.status).toBe(400);
    expect(await store.getCredential(BOB, "fake")).toBeNull();
  });

  test("the logins of one user are not visible to a different user", async () => {
    await login(await userToken(ALICE, "alice"));
    const listed = await call("GET", "/v1/logins", await userToken(BOB, "bob"));
    expect(listed.body.logins[0].status).toBe("none");
  });

  test("the refresh job refreshes a login only when it is due", async () => {
    await login(await userToken(ALICE, "alice"));
    expect(await service.refreshDue()).toBe(0);
    clock = new Date("2026-01-01T01:30:00Z");
    expect(await service.refreshDue()).toBe(1);
    expect(provider.refreshes).toBe(1);
    expect((await store.getCredential(ALICE, "fake"))?.refreshAt).toBe("2026-01-01T03:00:00.000Z");
    expect(await service.refreshDue()).toBe(0);
  });

  test("the refresh job leaves a removed owner's credentials untouched", async () => {
    await login(await userToken(ALICE, "alice"));
    const before = await store.getCredential(ALICE, "fake");
    clock = new Date("2026-01-01T01:30:00Z");
    const denied = new ControlPlane({ store, verifier, sealer, providers: [provider], allowedUsers: new Set([BOB]), now: () => clock });
    expect(await denied.refreshDue()).toBe(0);
    expect(provider.refreshes).toBe(0);
    expect(await store.getCredential(ALICE, "fake")).toEqual(before);
  });

  test("a gateway request refreshes a due login first, and only one time", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    clock = new Date("2026-01-01T01:30:00Z");
    // No timer ran: this is the condition after the service was asleep.
    const responses = await Promise.all([call("GET", "/gateway/v1/models", alice), call("GET", "/gateway/v1/models", alice)]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(provider.refreshes).toBe(1);
    expect(gatewayLogins).toEqual([{ provider: "fake", login: expect.objectContaining({ access: "access-1" }), version: clock.toISOString() }]);
  });

  function gatewayService(handle: (logins: { provider: string; login: unknown; version: string }[]) => Response, waitMs = 2_000) {
    return new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set([ALICE, BOB]),
      sealer,
      providers: [provider, omp],
      gateway: { async handle(_userId, logins) { return handle(logins); }, close() {} },
      gatewayUnavailableWaitMs: waitMs,
      now: () => clock,
    });
  }

  const gatewayCall = (gateway: ControlPlane, token: string, init: RequestInit = {}) =>
    gateway.fetch(new Request("http://control.test/gateway/v1/models", { ...init, headers: { authorization: `Bearer ${token}` } }));

  test("a model request waits while the database is in a handoff, then completes", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    const real = store.listCredentials.bind(store);
    let failures = 2;
    store.listCredentials = async (userId: string) => {
      if (failures-- > 0) throw new UnavailableError("the database is not ready");
      return real(userId);
    };
    const gateway = gatewayService(() => Response.json({ ok: true }));
    const response = await gatewayCall(gateway, alice);
    expect(response.status).toBe(200);
    expect(failures).toBeLessThan(0);
    expect(await response.json()).toEqual({ ok: true });
    expect(gateway.activeGatewayRequests).toBe(0);
  });

  test("a model request that stays unavailable gets a retryable 503", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    store.listCredentials = async () => {
      throw new UnavailableError("the database is not ready");
    };
    const gateway = gatewayService(() => Response.json({ ok: true }), 300);
    const response = await gatewayCall(gateway, alice);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    const body = (await response.json()) as any;
    expect(body.error.message).toContain("503 Service Unavailable");
    expect(gateway.activeGatewayRequests).toBe(0);
  });

  test("a due login that cannot be refreshed during a handoff still serves the request", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    clock = new Date("2026-01-01T01:30:00Z");
    store.putCredential = async () => {
      throw new UnavailableError("this instance is not the writer now");
    };
    let seen: unknown[] = [];
    const gateway = gatewayService((logins) => {
      seen = logins;
      return Response.json({ ok: true });
    });
    const response = await gatewayCall(gateway, alice);
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("a model answer stream counts as active until it ends", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    const gateway = gatewayService(() => new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    const response = await gatewayCall(gateway, alice);
    expect(response.status).toBe(200);
    expect(gateway.activeGatewayRequests).toBe(1);
    const reading = response.text();
    push.enqueue(new TextEncoder().encode("data: 1\n\n"));
    push.close();
    expect(await reading).toBe("data: 1\n\n");
    expect(gateway.activeGatewayRequests).toBe(0);
  });

  test("a login that the provider revoked changes to needs_login", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    provider.revoked = true;
    clock = new Date("2026-01-01T01:30:00Z");
    await service.refreshDue();
    const listed = await call("GET", "/v1/logins", alice);
    expect(listed.body.logins[0].status).toBe("needs_login");
    expect(listed.body.logins[0].lastError).toContain("revoked");
    // The job does not try a login again that only the engineer can repair.
    clock = new Date("2026-01-02T00:00:00Z");
    expect(await service.refreshDue()).toBe(0);
  });

  test("a sandbox token identifies the sandbox and its engineer", async () => {
    const alice = await userToken(ALICE, "alice");
    const issued = await call("POST", "/v1/sandboxes/sbx_1/token", alice);
    expect(issued.status).toBe(201);
    expect(issued.body.token).toStartWith("sbt_");
    const me = await call("GET", "/v1/me", issued.body.token);
    expect(me.body).toEqual({ user: { id: ALICE, tenant: TENANT, login: "alice" }, sandboxId: "sbx_1", admin: false });
    // The store holds the hash only.
    expect(await store.getSandboxToken(issued.body.token)).toBeNull();
  });

  test("removing an owner denies existing root and child sandbox capabilities", async () => {
    const alice = await userToken(ALICE, "alice");
    const root = (await call("POST", "/v1/sandboxes/root/token", alice)).body.token;
    const child = (await call("POST", "/v1/sandboxes/child/token", root)).body.token;
    const denied = new ControlPlane({ store, verifier, sealer, providers: [provider], allowedUsers: new Set([BOB]) });
    for (const token of [root, child]) {
      for (const [method, path] of [["GET", "/v1/me"], ["GET", "/azure/forward"], ["POST", "/v1/sandboxes/new-child/token"], ["GET", "/identity/token?resource=https://management.azure.com/"]]) {
        const response = await denied.fetch(new Request(`http://control.test${path}`, { method, headers: { authorization: `Bearer ${token}`, "x-identity-header": token } }));
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
      }
    }
    expect((await denied.fetch(new Request("http://control.test/v1/me", { headers: { authorization: "Bearer sbt_invalid" } }))).status).toBe(401);
    expect((await denied.fetch(new Request("http://control.test/v1/me", { headers: { authorization: `Bearer ${await userToken(BOB, "bob")}` } }))).status).toBe(200);
  });

  test("a sandbox cannot change logins", async () => {
    const issued = await call("POST", "/v1/sandboxes/sbx_1/token", await userToken(ALICE, "alice"));
    expect((await call("POST", "/v1/logins/fake/start", issued.body.token)).status).toBe(403);
    expect((await call("DELETE", "/v1/logins/fake", issued.body.token)).status).toBe(403);
  });

  test("a revoke of a sandbox also revokes its children, and only those", async () => {
    const alice = await userToken(ALICE, "alice");
    const root = (await call("POST", "/v1/sandboxes/root/token", alice)).body.token;
    const child = (await call("POST", "/v1/sandboxes/child/token", root)).body.token;
    const grandchild = (await call("POST", "/v1/sandboxes/grandchild/token", child)).body.token;
    const other = (await call("POST", "/v1/sandboxes/other/token", alice)).body.token;

    // A different engineer cannot revoke it.
    const byBob = await call("DELETE", "/v1/sandboxes/root", await userToken(BOB, "bob"));
    expect(byBob.body.revoked).toBe(0);

    const revoked = await call("DELETE", "/v1/sandboxes/root", alice);
    expect(revoked.body.revoked).toBe(3);
    for (const token of [root, child, grandchild]) {
      expect((await call("GET", "/v1/me", token)).status).toBe(401);
    }
    expect((await call("GET", "/v1/me", other)).status).toBe(200);
  });

  test("changes are in the audit record", async () => {
    const alice = await userToken(ALICE, "alice");
    await login(alice);
    await call("POST", "/v1/sandboxes/sbx_1/token", alice);
    const actions = (await store.listAudit(10)).map((entry) => entry.action);
    expect(actions).toEqual(["sandbox.token", "login.create"]);
  });

  test("an uploaded login is stored sealed and refreshed before it expires", async () => {
    const alice = await userToken(ALICE, "alice");
    const login: OmpLogin = { refresh: "refresh-value-of-the-test", access: "a1", expires: clock.getTime() + 8 * HOUR, email: "a@example.test" };
    expect((await call("PUT", "/v1/logins/omp-fake", alice, { login })).status).toBe(200);
    expect((await call("PUT", "/v1/logins/omp-fake", alice, { login: { access: "a1" } })).status).toBe(400);
    expect((await call("PUT", "/v1/logins/fake", alice, { login })).status).toBe(405);
    expect((await store.getCredential(ALICE, "omp-fake"))?.sealed).not.toContain("refresh-value-of-the-test");

    clock = new Date(clock.getTime() + 7 * HOUR);
    expect(await service.refreshDue()).toBe(0);
    clock = new Date(clock.getTime() + 55 * 60 * 1000);
    expect(await service.refreshDue()).toBe(1);
    const stored = await store.getCredential(ALICE, "omp-fake");
    expect(stored?.refreshAt).toBe(new Date(clock.getTime() + 8 * HOUR - 10 * 60 * 1000).toISOString());

    ompRevoked = true;
    clock = new Date(clock.getTime() + 8 * HOUR);
    await service.refreshDue();
    expect((await store.getCredential(ALICE, "omp-fake"))?.status).toBe("needs_login");
  });

  test("a login that does not expire has no refresh time", async () => {
    const tenYears = clock.getTime() + 10 * 365 * 24 * HOUR;
    await call("PUT", "/v1/logins/omp-fake", await userToken(ALICE, "alice"), {
      login: { refresh: "t", access: "t", expires: tenYears },
    });
    expect((await store.getCredential(ALICE, "omp-fake"))?.refreshAt).toBeNull();
  });
  test("SAND_WEB_ORIGINS allows a service web origin through API preflight and stream errors", async () => {
    expect([...parseWebOrigins('["https://planner.example.test"]')]).toEqual(["https://planner.example.test"]);
    for (const bad of ["not JSON", '["http://planner.example.test"]', '["https://planner.example.test/app"]']) {
      expect(() => parseWebOrigins(bad)).toThrow("SAND_WEB_ORIGINS");
    }
    const origin = "https://planner.example.test";
    service = new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set([ALICE, BOB]),
      sealer,
      providers: [provider, omp],
      webOrigins: parseWebOrigins(JSON.stringify([origin])),
    });
    const preflight = await service.fetch(new Request("http://control.test/v1/stream", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization, content-type, last-event-id" },
    }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");
    const allowedHeaders = preflight.headers.get("access-control-allow-headers")!.split(",").map((header) => header.trim().toLowerCase());
    expect(allowedHeaders).toContain("last-event-id");
    // HttpApi.request/stream in packages/client-core/src/http.ts sends these as headers; clientRequestId is JSON body data.
    const clientCoreHeaders = ["authorization", "content-type", "last-event-id"];
    for (const header of clientCoreHeaders) expect(allowedHeaders).toContain(header);
    expect([...allowedHeaders].sort()).toEqual(["authorization", "content-type", "last-event-id", "x-sand-client-version", "x-sand-on-behalf-of"].sort());
    const stream = await service.fetch(new Request("http://control.test/v1/stream", {
      headers: { origin, authorization: `Bearer ${await userToken(ALICE, "alice")}` },
    }));
    expect(stream.status).toBe(503);
    expect(stream.headers.get("access-control-allow-origin")).toBe(origin);
    const refused = await service.fetch(new Request("http://control.test/v1/stream", {
      method: "OPTIONS", headers: { origin: "https://other.example.test" },
    }));
    expect(refused.status).toBe(403);
    expect(refused.headers.has("access-control-allow-origin")).toBe(false);
  });
});
