import { beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { relayUrlProblem, type ServiceApp } from "../src/contract/service.ts";
import type { Gateway } from "../src/control/gateway.ts";
import { EntraVerifier, parseServices } from "../src/control/identity.ts";
import { type McpGateway, parseGateways } from "../src/contract/gateway.ts";
import { parseMcpCatalog } from "../src/control/gateways.ts";
import { AgentTokenError, parseAgentSettings } from "../src/control/agents.ts";
import { CachedRelayTokens, RELAY_BODY_LIMIT, relayScope, relayTarget, type RelayTokenSource } from "../src/control/relay.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, type ServiceOptions } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** The service relay (docs/service-callers.md, "Relay"): a sandbox of a service calls that service through sand. */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE = "33333333-3333-3333-3333-333333333333";
const PERSON_CLIENT = "66666666-6666-6666-6666-666666666666";
const ALICE = "aaaaaaaa-0000-0000-0000-00000000000a";
const SANDBOX_LINK = "ab".repeat(32);
const RELAY_URL = "https://planner.example.test/sand-relay";
const AUDIENCE = "api://planner-relay";

const RELAY_SERVICES: ServiceApp[] = [
  { appId: SERVICE, name: "planner", modes: ["delegated", "app"], relay: { url: RELAY_URL, audience: AUDIENCE, mcp: true } },
];

let verifier: EntraVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "relay-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
});

const userToken = (oid: string, client = PERSON_CLIENT) =>
  new SignJWT({ tid: TENANT, oid, scp: "sand.use", azp: client, preferred_username: "alice@example.test" })
    .setProtectedHeader({ alg: "RS256", kid: "relay-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

class LinkedCloud extends FakeBackend {
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

/** A fake of the token source: it counts the calls and gives a token that the test can find. */
class FakeTokens implements RelayTokenSource {
  readonly scopes: string[] = [];
  async token(scope: string): Promise<string> {
    this.scopes.push(scope);
    return "mi-token-for-relay";
  }
}

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestInit["redirect"];
}

async function setup(
  answer: (seen: Seen) => Response = () => Response.json({ ok: true }),
  extra: Partial<ServiceOptions> = {},
  madeBy: "service" | "person" = "service",
  sessionMcp?: unknown,
) {
  const db = openDatabase(":memory:");
  const source = { read: () => db, write: async () => db };
  const store = new SqliteStore(source);
  const link = new FakeLink();
  const gateway: Gateway = { async handle() { return Response.json({ ok: true }); }, close() {} };
  const sessions = await sqliteSessionStore(source);
  const cloud = new LinkedCloud({ kind: "azure", requestRules: true });
  const tokens = new FakeTokens();
  const seen: Seen[] = [];
  const relayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
    const body = init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "";
    const item = { url: String(input), method: init?.method ?? "GET", headers, body, redirect: init?.redirect };
    seen.push(item);
    return answer(item);
  }) as typeof fetch;
  const service = new ControlPlane({
    store,
    sessions,
    verifier,
    services: RELAY_SERVICES,
    allowedUsers: new Set([ALICE]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
    link,
    gateway,
    relayTokens: tokens,
    relayFetch,
    ...extra,
  });
  const obo = await userToken(ALICE, madeBy === "service" ? SERVICE : PERSON_CLIENT);
  const made = await service.fetch(new Request("https://control.test/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${obo}`, "content-type": "application/json" },
    body: JSON.stringify({ harness: "omp", backend: "azure", sandbox: { new: { name: "relay-box" } }, labels: { "planner/thread": "t-1", note: "café" }, ...(sessionMcp !== undefined ? { mcp: sessionMcp } : {}) }),
  }));
  expect(made.status).toBe(201);
  const created = (await made.json()) as { sandbox: { sandboxId: string }; session: { id: string } };
  const sandboxId = created.sandbox.sandboxId;
  await service.sessions!.settled();
  expect(link.runs.length).toBeGreaterThan(0);
  const entry = await store.getSandbox(ALICE, sandboxId);
  const rules = cloud.rules.get(entry!.cloud!.ref) ?? [];
  const rule = rules.find((item) => item.path === "/relay/*");
  expect(rule).toBeDefined();
  const sandboxToken = rule!.headers.authorization!.replace(/^Bearer /, "");
  expect(sandboxToken).toMatch(/^sbe_/);
  const relay = (method: string, path: string, init: { headers?: Record<string, string>; body?: RequestInit["body"] } = {}) =>
    service.fetch(new Request(`https://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${sandboxToken}`, ...init.headers },
      body: init.body,
    }));
  const call = (method: string, path: string, body?: unknown) =>
    service.fetch(new Request(`https://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${obo}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  return { db, store, service, seen, tokens, relay, call, cloud, sandboxId, sessionId: created.session.id };
}

describe("relay settings", () => {
  test("SAND_SERVICES: a relay is https with no userinfo, query or fragment, and a non-empty audience", () => {
    const entry = (relay: unknown) => JSON.stringify([{ appId: SERVICE, name: "planner", modes: ["app"], relay }]);
    expect(parseServices(entry({ url: `${RELAY_URL}/`, audience: ` ${AUDIENCE} `, mcp: true }))[0]!.relay)
      .toEqual({ url: RELAY_URL, audience: AUDIENCE, mcp: true });
    expect(parseServices(entry({ url: RELAY_URL, audience: AUDIENCE }))[0]!.relay).toEqual({ url: RELAY_URL, audience: AUDIENCE });
    for (const bad of [
      { url: "http://planner.example.test", audience: AUDIENCE },
      { url: "https://user:pw@planner.example.test", audience: AUDIENCE },
      { url: "https://planner.example.test/?a=1", audience: AUDIENCE },
      { url: "https://planner.example.test/?", audience: AUDIENCE },
      { url: "https://planner.example.test/#x", audience: AUDIENCE },
      { url: "not a url", audience: AUDIENCE },
      { url: RELAY_URL, audience: "" },
      { url: RELAY_URL, audience: "   " },
      { url: RELAY_URL },
      { url: RELAY_URL, audience: AUDIENCE, header: "x" },
    ]) {
      expect(() => parseServices(entry(bad))).toThrow(/SAND_SERVICES/);
    }
    expect(relayUrlProblem(RELAY_URL)).toBeNull();
    // Two relays with the same name: the path would be ambiguous.
    const two = JSON.stringify([
      { appId: SERVICE, name: "planner", modes: ["app"], relay: { url: RELAY_URL, audience: AUDIENCE } },
      { appId: "44444444-4444-4444-4444-444444444444", name: "planner", modes: ["app"], relay: { url: RELAY_URL, audience: AUDIENCE } },
    ]);
    expect(() => parseServices(two)).toThrow(/more than one/);
  });

  test("the control plane refuses a relay audience of sand's own API", async () => {
    const options = {
      store: new SqliteStore({ read: () => openDatabase(":memory:"), write: async () => openDatabase(":memory:") }),
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      apiClientId: CLIENT,
    };
    const own: ServiceApp[] = [{ appId: SERVICE, name: "planner", modes: ["app"], relay: { url: RELAY_URL, audience: `api://${CLIENT}` } }];
    expect(() => new ControlPlane({ ...options, services: own })).toThrow(/API of sand/);
  });

  test("the scope, the target and the token cache", async () => {
    expect(relayScope("api://x")).toBe("api://x/.default");
    expect(relayScope("api://x/")).toBe("api://x/.default");
    expect(relayScope("api://x/.default")).toBe("api://x/.default");
    expect(relayTarget(RELAY_URL, "/mcp", "?a=1")?.href).toBe(`${RELAY_URL}/mcp?a=1`);
    expect(relayTarget(RELAY_URL, "", "")?.href).toBe(RELAY_URL);
    expect(relayTarget("https://h.test", "/mcp", "")?.href).toBe("https://h.test/mcp");
    for (const rest of ["/../x", "/%2e%2e/x", "/a%2fb", "/a\\b", "x", "//evil.test/x"]) {
      const target = relayTarget(RELAY_URL, rest, "");
      if (target) expect(target.href.startsWith(`${RELAY_URL}/`)).toBe(true);
    }
    expect(relayTarget(RELAY_URL, "/../x", "")).toBeNull();
    expect(relayTarget(RELAY_URL, "/%2e%2e/x", "")).toBeNull();
    expect(relayTarget(RELAY_URL, "/a%2fb", "")).toBeNull();

    let now = 1_000_000;
    const calls: string[] = [];
    const cache = new CachedRelayTokens(async (scope) => {
      calls.push(scope);
      return { token: `t${calls.length}`, expiresOnTimestamp: now + 60 * 60 * 1000 };
    }, () => now);
    expect(await cache.token("a/.default")).toBe("t1");
    expect(await cache.token("a/.default")).toBe("t1");
    expect(await cache.token("b/.default")).toBe("t2");
    // Near the end of the token: a new one.
    now += 56 * 60 * 1000;
    expect(await cache.token("a/.default")).toBe("t3");
    // One request for one scope at a time.
    now += 2 * 60 * 60 * 1000;
    const [x, y] = await Promise.all([cache.token("c/.default"), cache.token("c/.default")]);
    expect(x).toBe(y);
    expect(calls).toEqual(["a/.default", "b/.default", "a/.default", "c/.default"]);
  });
});

describe("the relay path", () => {
  test("a POST goes to the relay address with the allow-listed headers, sand's token and the facts of the call", async () => {
    const { db, seen, tokens, relay, sandboxId, sessionId } = await setup((item) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "m-1", "set-cookie": "s=1", "x-service": "yes" },
      }),
    );
    const answer = await relay("POST", "/relay/planner/mcp?x=1", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        "mcp-session-id": "m-1",
        cookie: "c=1",
        "x-api-key": "k",
        "x-sand-user": "someone-else",
        "x-sand-profile": "admin",
        "x-other": "o",
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(answer.headers.get("set-cookie")).toBeNull();
    expect(answer.headers.get("mcp-session-id")).toBe("m-1");
    expect(answer.headers.get("x-service")).toBe("yes");

    expect(tokens.scopes).toEqual([`${AUDIENCE}/.default`]);
    expect(seen).toHaveLength(1);
    const [call] = seen;
    expect(call!.url).toBe(`${RELAY_URL}/mcp?x=1`);
    expect(call!.method).toBe("POST");
    expect(call!.redirect).toBe("manual");
    expect(call!.body).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    const { "x-sand-request-id": requestId, "x-sand-labels": labels, ...rest } = call!.headers;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(labels!)).toEqual({ "planner/thread": "t-1", note: "café" });
    expect(labels).not.toContain("é");
    expect(rest).toEqual({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "mcp-session-id": "m-1",
      authorization: "Bearer mi-token-for-relay",
      "x-sand-principal": `user:${ALICE}`,
      "x-sand-user": ALICE,
      "x-sand-sandbox": sandboxId,
      "x-sand-session": sessionId,
    });

    const rows = db.query<{ actor: string; detail: string; via: string | null }, []>("SELECT actor, detail, via FROM audit WHERE action = 'relay.call'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(`sandbox:${sandboxId}`);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ sandboxId, service: "planner", method: "POST", path: "/mcp", status: 200 });
    // No body, query, token or label in the audit.
    const all = JSON.stringify(db.query("SELECT * FROM audit").all());
    expect(all).not.toContain("mi-token-for-relay");
    expect(all).not.toContain("ping");
    expect(all).not.toContain("x=1");
    expect(all).not.toContain("sbt_");
  });

  test("GET and DELETE go on; other methods get 405", async () => {
    const { seen, relay } = await setup();
    expect((await relay("GET", "/relay/planner/mcp")).status).toBe(200);
    expect((await relay("DELETE", "/relay/planner/mcp", { headers: { "mcp-session-id": "m-1" } })).status).toBe(200);
    expect(seen.map((item) => [item.method, item.url, item.body])).toEqual([
      ["GET", `${RELAY_URL}/mcp`, ""],
      ["DELETE", `${RELAY_URL}/mcp`, ""],
    ]);
    expect((await relay("PUT", "/relay/planner/mcp", { body: "{}" })).status).toBe(405);
    expect((await relay("PATCH", "/relay/planner/mcp", { body: "{}" })).status).toBe(405);
    expect(seen).toHaveLength(2);
  });

  test("a body larger than 1 MiB gets 413 and does not go to the service", async () => {
    const { seen, tokens, relay } = await setup();
    const big = "x".repeat(RELAY_BODY_LIMIT + 1);
    expect((await relay("POST", "/relay/planner/mcp", { body: big })).status).toBe(413);
    // A body with no length header is measured too.
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } });
    expect((await relay("POST", "/relay/planner/mcp", { body: stream })).status).toBe(413);
    expect(seen).toHaveLength(0);
    expect(tokens.scopes).toHaveLength(0);
    expect((await relay("POST", "/relay/planner/mcp", { body: "x".repeat(RELAY_BODY_LIMIT) })).status).toBe(200);
  });

  test("a redirect of the service is not followed: the answer goes back as it is, with no cookie", async () => {
    const { seen, relay } = await setup(() =>
      new Response(null, { status: 302, headers: { location: "https://elsewhere.test/x", "set-cookie": "s=1" } }),
    );
    const answer = await relay("GET", "/relay/planner/mcp");
    expect(answer.status).toBe(302);
    expect(answer.headers.get("set-cookie")).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.redirect).toBe("manual");
  });

  test("a failed call and a failed token are 502 with no address; the audit has the status", async () => {
    const failing = await setup(() => {
      throw new TypeError("connect ECONNREFUSED planner.example.test");
    });
    const answer = await failing.relay("POST", "/relay/planner/mcp", { body: "{}" });
    expect(answer.status).toBe(502);
    expect(await answer.text()).not.toContain("planner.example.test");
    const row = failing.db.query<{ detail: string }, []>("SELECT detail FROM audit WHERE action = 'relay.call'").get()!;
    expect(JSON.parse(row.detail).status).toBe(502);

    const noToken = await setup(undefined, {
      relayTokens: { token: async () => { throw new Error("no identity for api://planner-relay"); } },
    });
    const refused = await noToken.relay("POST", "/relay/planner/mcp", { body: "{}" });
    expect(refused.status).toBe(502);
    expect(await refused.text()).not.toContain("planner-relay");
    expect(noToken.seen).toHaveLength(0);

    const none = await setup(undefined, { relayTokens: undefined });
    expect((await none.relay("GET", "/relay/planner/mcp")).status).toBe(503);
    expect(none.seen).toHaveLength(0);
  });

  test("a path with dot segments does not leave the relay address", async () => {
    const { seen, relay } = await setup();
    for (const path of ["/relay/planner/a%2f..%2fadmin", "/relay/planner/a%5cb"]) {
      expect((await relay("GET", path)).status).toBe(400);
    }
    // The URL parser already removes a plain "..": the name then does not match.
    expect((await relay("GET", "/relay/planner/../other/x")).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

const GATEWAY = "44444444-4444-4444-4444-444444444444";
const GATEWAY_URL = "https://switchboard.example.test";
const GATEWAY_AUDIENCE = "api://switchboard";
const WITH_PLATFORM: ServiceApp[] = [
  ...RELAY_SERVICES,
  { appId: GATEWAY, name: "switchboard", modes: [], relay: { url: GATEWAY_URL, audience: GATEWAY_AUDIENCE, mcp: true, platform: true } },
];

describe("platform relay", () => {
  test("SAND_SERVICES: a platform relay may have no mode; another service may not", () => {
    const parsed = parseServices(JSON.stringify([
      { appId: GATEWAY, name: "switchboard", modes: [], relay: { url: GATEWAY_URL, audience: GATEWAY_AUDIENCE, mcp: true, platform: true } },
    ]));
    expect(parsed[0]!.relay).toEqual({ url: GATEWAY_URL, audience: GATEWAY_AUDIENCE, mcp: true, platform: true });
    expect(() => parseServices(JSON.stringify([
      { appId: GATEWAY, name: "switchboard", modes: [], relay: { url: GATEWAY_URL, audience: GATEWAY_AUDIENCE } },
    ]))).toThrow("needs a mode");
  });

  test("a sandbox that a person made reaches the platform relay with the facts and sand's token", async () => {
    const { seen, tokens, relay, sandboxId } = await setup(undefined, { services: WITH_PLATFORM }, "person");
    const answer = await relay("POST", "/relay/switchboard/mcp", {
      headers: { "content-type": "application/json", "mcp-protocol-version": "2025-06-18", cookie: "a=b" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(answer.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${GATEWAY_URL}/mcp`);
    expect(seen[0]!.headers.authorization).toBe("Bearer mi-token-for-relay");
    expect(seen[0]!.headers["x-sand-user"]).toBe(ALICE);
    expect(seen[0]!.headers["x-sand-sandbox"]).toBe(sandboxId);
    expect(seen[0]!.headers["x-sand-labels"]).toBeDefined();
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(tokens.scopes).toEqual([`${GATEWAY_AUDIENCE}/.default`]);
  });

  test("a sandbox that another service made reaches the platform relay too", async () => {
    const { seen, relay } = await setup(undefined, { services: WITH_PLATFORM });
    expect((await relay("POST", "/relay/switchboard/mcp", { body: "{}" })).status).toBe(200);
    expect((await relay("POST", "/relay/planner/mcp", { body: "{}" })).status).toBe(200);
    expect(seen.map((item) => item.url)).toEqual([`${GATEWAY_URL}/mcp`, `${RELAY_URL}/mcp`]);
  });

  test("a person's sandbox still cannot reach a service relay that is not a platform relay", async () => {
    const { seen, relay } = await setup(undefined, { services: WITH_PLATFORM }, "person");
    expect((await relay("POST", "/relay/planner/mcp", { body: "{}" })).status).toBe(403);
    expect((await relay("POST", "/relay/nothing/mcp", { body: "{}" })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

const SHARED_URL = "https://mcp-gw.example.test";
const LITELLM_URL = "https://litellm.example.test";
const GATEWAYS: McpGateway[] = [
  { name: "corp", url: GATEWAY_URL, auth: { kind: "entra", audience: GATEWAY_AUDIENCE }, default: true },
  { name: "shared", url: SHARED_URL, auth: { kind: "sharedKey", header: "x-api-key" } },
  { name: "litellm", url: LITELLM_URL, mcpPath: "/mcp", auth: { kind: "personKey", header: "x-litellm-api-key", prefix: "Bearer " } },
];

describe("MCP gateways (SAND_GATEWAYS)", () => {
  test("parseGateways checks names, addresses and key headers", () => {
    expect(parseGateways(JSON.stringify([{ name: "corp", url: `${GATEWAY_URL}/`, auth: { kind: "entra", audience: "api://x" } }]))[0]!.url).toBe(GATEWAY_URL);
    expect(parseGateways("")).toEqual([]);
    expect(() => parseGateways("{")).toThrow("SAND_GATEWAYS");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: "http://x", auth: { kind: "entra", audience: "x" } }]))).toThrow("https");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: GATEWAY_URL, auth: { kind: "sharedKey", header: "x-sand-user" } }]))).toThrow("SAND_GATEWAYS");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: GATEWAY_URL, auth: { kind: "sharedKey", header: "X-Sand-Profile" } }]))).toThrow("SAND_GATEWAYS");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: GATEWAY_URL, auth: { kind: "magic" } }]))).toThrow("SAND_GATEWAYS");
    const two = { name: "a", url: GATEWAY_URL, auth: { kind: "entra", audience: "x" } };
    expect(() => parseGateways(JSON.stringify([two, two]))).toThrow("more than once");
  });

  test("parseMcpCatalog: defaults, gateway names, no secrets", () => {
    expect(parseMcpCatalog(undefined, GATEWAYS, [])).toEqual({ corp: { gateway: "corp", required: true } });
    expect(parseMcpCatalog(JSON.stringify({ docs: { url: "https://docs.example/mcp" }, corp: { gateway: "corp", required: true } }), GATEWAYS, [])).toEqual({
      docs: { url: "https://docs.example/mcp" },
      corp: { gateway: "corp", required: true },
    });
    expect(() => parseMcpCatalog(JSON.stringify({ x: { gateway: "nope" } }), GATEWAYS, [])).toThrow("not in SAND_GATEWAYS");
    expect(parseMcpCatalog(JSON.stringify({ p: { gateway: "planner" } }), [], ["planner"])).toEqual({ p: { gateway: "planner" } });
    expect(() => parseMcpCatalog(JSON.stringify({ k: { command: "x", secretEnv: ["K"] } }), GATEWAYS, [])).toThrow("not allowed here");
    expect(() => parseMcpCatalog("[", GATEWAYS, [])).toThrow("SAND_MCP_SERVERS");
  });

  test("the control plane refuses a sharedKey gateway with no key, and a name that a service relay has", async () => {
    const base = {
      store: new SqliteStore({ read: () => openDatabase(":memory:"), write: async () => openDatabase(":memory:") }),
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    };
    expect(() => new ControlPlane({ ...base, gateways: GATEWAYS })).toThrow("SAND_GATEWAY_KEY_SHARED");
    expect(() => new ControlPlane({ ...base, services: RELAY_SERVICES, gateways: [{ name: "planner", url: GATEWAY_URL, auth: { kind: "entra", audience: "x" } }] }))
      .toThrow("name of a service relay");
  });

  test("entra: sand's token, the identity headers with the principal, no cookie", async () => {
    const { seen, tokens, relay, sandboxId } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "k-123" } }, "person");
    const answer = await relay("POST", "/relay/corp/mcp", { headers: { "content-type": "application/json", cookie: "a=b" }, body: "{}" });
    expect(answer.status).toBe(200);
    expect(seen[0]!.url).toBe(`${GATEWAY_URL}/mcp`);
    expect(seen[0]!.headers.authorization).toBe("Bearer mi-token-for-relay");
    expect(seen[0]!.headers["x-sand-principal"]).toBe(`user:${ALICE}`);
    expect(seen[0]!.headers["x-sand-user"]).toBe(ALICE);
    expect(seen[0]!.headers["x-sand-sandbox"]).toBe(sandboxId);
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(tokens.scopes).toEqual([`${GATEWAY_AUDIENCE}/.default`]);
  });

  test("enforced tools use stored patterns, reject direct and call_tool bypasses, and audit refusals", async () => {
    const mcp = { servers: {
      selected: { gateway: "corp", tools: ["github__get_me"], enforce: true },
      extra: { gateway: "corp", tools: ["github__read_issue"] },
    } };
    const { seen, relay, store } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "test-key" } }, "person", mcp);
    const toolCall = (name: string, args: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

    const direct = await relay("POST", "/relay/corp/mcp?load=github__*", { body: JSON.stringify(toolCall("github__search_repositories")) });
    expect(direct.status).toBe(200);
    const directAnswer = await direct.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(directAnswer.result.isError).toBe(true);
    expect(directAnswer.result.content[0]?.text).toContain("github__search_repositories is refused");

    const wrapped = await relay("POST", "/relay/corp/mcp", {
      body: JSON.stringify(toolCall("call_tool", { name: "github__search_repositories", arguments: {} })),
    });
    const wrappedAnswer = await wrapped.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(wrappedAnswer.result.isError).toBe(true);
    expect(wrappedAnswer.result.content[0]?.text).toContain("github__search_repositories is refused");

    expect((await relay("POST", "/relay/corp/mcp", { body: JSON.stringify(toolCall("github__get_me")) })).status).toBe(200);
    expect((await relay("POST", "/relay/corp/mcp", { body: JSON.stringify(toolCall("github__read_issue")) })).status).toBe(200);
    expect(seen).toHaveLength(2);
    const refused = (await store.listAudit(100)).filter((event) => event.action === "mcp.refused");
    expect(refused).toHaveLength(2);
    expect(refused.map((event) => event.detail.tool).sort()).toEqual(["call_tool", "github__search_repositories"]);
  });

  test("enforce false preserves the old gateway behavior", async () => {
    const mcp = { servers: { selected: { gateway: "corp", tools: ["github__get_me"], enforce: false } } };
    const { seen, relay } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "test-key" } }, "person", mcp);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "github__search_repositories" } });
    expect((await relay("POST", "/relay/corp/mcp", { body })).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("sharedKey: the key of the deployment in its header, no identity headers by default", async () => {
    const { seen, tokens, relay } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "k-123" } }, "person");
    expect((await relay("POST", "/relay/shared/mcp", { body: "{}" })).status).toBe(200);
    expect(seen[0]!.url).toBe(`${SHARED_URL}/mcp`);
    expect(seen[0]!.headers["x-api-key"]).toBe("k-123");
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.headers["x-sand-user"]).toBeUndefined();
    expect(tokens.scopes).toEqual([]);
  });

  test("personKey: 401 with no key; the person stores a key, the relay sends it, a delete removes it", async () => {
    const { seen, relay, call, store } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "k-123" } }, "person");
    const missing = await relay("POST", "/relay/litellm/mcp", { body: "{}" });
    expect(missing.status).toBe(401);
    expect(await missing.text()).toContain("sand gateway login litellm");
    expect(seen).toHaveLength(0);

    const list = async () => ((await (await call("GET", "/v1/gateways")).json()) as { gateways: { name: string; key?: string }[]; catalog: Record<string, unknown> });
    expect((await list()).gateways.find((item) => item.name === "litellm")!.key).toBe("none");
    expect((await list()).catalog).toEqual({});
    expect((await call("PUT", "/v1/gateways/litellm/key", { key: "sk-litellm-1" })).status).toBe(200);
    expect((await call("PUT", "/v1/gateways/corp/key", { key: "x" })).status).toBe(400);
    expect((await call("PUT", "/v1/gateways/litellm/key", { key: "a\nb" })).status).toBe(400);
    expect((await list()).gateways.find((item) => item.name === "litellm")!.key).toBe("ok");
    // The store holds the key sealed, never in clear.
    const stored = await store.getCredential(ALICE, "gateway:litellm");
    expect(stored!.sealed).not.toContain("sk-litellm-1");

    expect((await relay("POST", "/relay/litellm/mcp", { body: "{}" })).status).toBe(200);
    expect(seen[0]!.headers["x-litellm-api-key"]).toBe("Bearer sk-litellm-1");
    expect(seen[0]!.headers["x-sand-user"]).toBeUndefined();

    expect(((await (await call("DELETE", "/v1/gateways/litellm/key")).json()) as { removed: boolean }).removed).toBe(true);
    expect((await relay("POST", "/relay/litellm/mcp", { body: "{}" })).status).toBe(401);
  });

  test("the sandbox view names the platform relays, the gateways and the catalog", async () => {
    const { call, sandboxId } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "k-123" }, mcpCatalog: { corp: { gateway: "corp", required: true } } }, "person");
    const view = (await (await call("GET", `/v1/sandboxes/${sandboxId}`)).json()) as { sandbox: Record<string, unknown> };
    expect(view.sandbox.mcpRelays).toEqual([]);
    expect(view.sandbox.mcpGateways).toEqual(["corp", "shared", "litellm"]);
    expect(view.sandbox.mcpCatalog).toEqual({ corp: { gateway: "corp", required: true } });
  });

  test("a create call with mcp: refused secrets and unknown gateways; the prepared sandbox gets the servers", async () => {
    const { call, cloud } = await setup(undefined, { gateways: GATEWAYS, gatewayKeys: { shared: "k-123" }, mcpCatalog: { corp: { gateway: "corp", required: true } } }, "person");
    const make = (name: string, mcp: unknown) => call("POST", "/v1/sandboxes", { name, harness: "omp", prepare: true, mcp });
    expect((await make("bad-1", { servers: { k: { command: "x", secretEnv: ["K"] } } })).status).toBe(400);
    expect((await make("bad-2", { servers: { g: { gateway: "nope" } } })).status).toBe(400);
    expect((await make("bad-3", { servers: {}, other: 1 })).status).toBe(400);
    const made = await make("good", { servers: { jira: { gateway: "litellm", path: "/mcp/jira" }, tool: { command: "tool" } }, repository: false });
    expect(made.status).toBe(201);
    const { sandbox } = (await made.json()) as { sandbox: { sandboxId: string; cloud: { ref: string } } };
    const placement = { backend: "azure" as const, ref: sandbox.cloud.ref, generation: 1 };
    const omp = JSON.parse(new TextDecoder().decode(await cloud.getFile(placement, "/state/home/.omp/agent/mcp.json")));
    expect(omp.mcpServers).toEqual({
      corp: { type: "http", url: "https://control.test/relay/corp/mcp" },
      jira: { type: "http", url: "https://control.test/relay/litellm/mcp/jira" },
      tool: { command: "tool", args: [] },
    });
  });
});

const ADO = "499b84ac-1321-427f-aa17-267ca6975798";
const AGENT_CLIENT = "77777777-7777-7777-7777-777777777777";

describe("agent tokens for a gateway (tokenResources)", () => {
  const agents = () => {
    const resources: string[] = [];
    return {
      resources,
      option: {
        settings: parseAgentSettings(JSON.stringify({
          blueprints: { dev: "88888888-8888-8888-8888-888888888888" },
          identities: [{ name: "agent-team", blueprint: "dev", clientId: AGENT_CLIENT, users: ["*"], local: false }],
        })),
        tenantId: TENANT,
        tokens: {
          async token(identity: { clientId: string }, resource: string) {
            resources.push(resource);
            if (resource === "api://refused") throw new AgentTokenError("Entra refused the token");
            return { accessToken: `agent-token:${identity.clientId}:${resource}`, expiresOn: 1_900_000_000 };
          },
        },
      },
    };
  };
  const withTokens = (tokenResources: string[]): McpGateway[] => [
    { name: "corp", url: GATEWAY_URL, auth: { kind: "entra", audience: GATEWAY_AUDIENCE }, default: true, tokenResources },
  ];

  test("parseGateways: resources need the identity headers and a valid name", () => {
    const entra = { name: "a", url: GATEWAY_URL, auth: { kind: "entra", audience: "x" } };
    expect(parseGateways(JSON.stringify([{ ...entra, tokenResources: [ADO] }]))[0]!.tokenResources).toEqual([ADO]);
    expect(() => parseGateways(JSON.stringify([{ ...entra, identityHeaders: false, tokenResources: [ADO] }]))).toThrow("identity headers");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: GATEWAY_URL, auth: { kind: "sharedKey", header: "x-k" }, tokenResources: [ADO] }]))).toThrow("identity headers");
    expect(() => parseGateways(JSON.stringify([{ ...entra, tokenResources: ["bad resource"] }]))).toThrow("SAND_GATEWAYS");
    expect(() => parseGateways(JSON.stringify([{ ...entra, tokenResources: ["a", "b", "c", "d", "e"] }]))).toThrow("SAND_GATEWAYS");
    expect(() => parseGateways(JSON.stringify([{ name: "a", url: GATEWAY_URL, auth: { kind: "sharedKey", header: "x-switchboard-upstream-token" } }]))).toThrow("SAND_GATEWAYS");
  });

  test("the control plane refuses a token resource that is the API of sand", async () => {
    const base = {
      store: new SqliteStore({ read: () => openDatabase(":memory:"), write: async () => openDatabase(":memory:") }),
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      apiClientId: CLIENT,
    };
    expect(() => new ControlPlane({ ...base, gateways: withTokens([`api://${CLIENT}`]) })).toThrow("token resource");
  });

  test("an agent sandbox sends one token of its identity for each resource; a person's sandbox sends none", async () => {
    const { option, resources } = agents();
    const { seen, relay, store, sandboxId } = await setup(undefined, { gateways: withTokens([ADO, "api://other"]), agents: option }, "person");

    // A sandbox of a person: the principal is the person, and no agent token goes to the gateway.
    expect((await relay("POST", "/relay/corp/mcp", { body: "{}" })).status).toBe(200);
    expect(seen[0]!.headers["x-sand-principal"]).toBe(`user:${ALICE}`);
    expect(seen[0]!.headers["x-switchboard-upstream-token"]).toBeUndefined();
    expect(resources).toEqual([]);

    // The same sandbox with an agent identity: a token for each resource, in one header (joined with ", ").
    const entry = await store.getSandbox(ALICE, sandboxId);
    await store.putSandbox({ ...entry!, identity: "agent-team" });
    expect((await relay("POST", "/relay/corp/mcp", { body: "{}" })).status).toBe(200);
    expect(seen[1]!.headers["x-sand-principal"]).toBe("agent:agent-team");
    expect(seen[1]!.headers["x-switchboard-upstream-token"]).toBe(
      `${ADO}=agent-token:${AGENT_CLIENT}:${ADO}, api://other=agent-token:${AGENT_CLIENT}:api://other`,
    );
    expect(seen[1]!.headers.authorization).toBe("Bearer mi-token-for-relay");
    expect(resources).toEqual([ADO, "api://other"]);
  });

  test("a token that sand cannot get is left out; the call still goes to the gateway", async () => {
    const { option } = agents();
    const { seen, relay, store, sandboxId } = await setup(undefined, { gateways: withTokens(["api://refused", ADO]), agents: option }, "person");
    const entry = await store.getSandbox(ALICE, sandboxId);
    await store.putSandbox({ ...entry!, identity: "agent-team" });
    expect((await relay("POST", "/relay/corp/mcp", { body: "{}" })).status).toBe(200);
    expect(seen[0]!.headers["x-switchboard-upstream-token"]).toBe(`${ADO}=agent-token:${AGENT_CLIENT}:${ADO}`);
  });

  test("a sandbox token cannot set the header itself", async () => {
    const { option } = agents();
    const { seen, relay } = await setup(undefined, { gateways: withTokens([ADO]), agents: option }, "person");
    expect((await relay("POST", "/relay/corp/mcp", { headers: { "x-switchboard-upstream-token": `${ADO}=forged` }, body: "{}" })).status).toBe(200);
    expect(seen[0]!.headers["x-switchboard-upstream-token"]).toBeUndefined();
  });
});
