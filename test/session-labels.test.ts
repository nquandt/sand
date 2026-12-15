import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { FakeBackend } from "../src/backends/fake.ts";
import { labelProblem, parseLabelFilter, CreateSessionBody } from "../src/contract/session.ts";
import type { ServiceApp } from "../src/contract/service.ts";
import type { Gateway } from "../src/control/gateway.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteDb } from "../src/control/sessions/db.ts";
import { migrate } from "../src/control/sessions/schema.ts";
import { openDatabase, SqliteStore, type UsageEntry } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** Labels on sessions, the label filters, and the usage per session and per label (docs/control-plane.md). */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE = "33333333-3333-3333-3333-333333333333";
const PERSON_CLIENT = "66666666-6666-6666-6666-666666666666";
const ALICE = "aaaaaaaa-0000-0000-0000-00000000000a";
const BOB = "bbbbbbbb-0000-0000-0000-00000000000b";
const SERVICES: ServiceApp[] = [{ appId: SERVICE, name: "planner", modes: ["delegated"] }];

let verifier: EntraVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "lbl-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
});

const token = (oid: string, client = PERSON_CLIENT) =>
  new SignJWT({ tid: TENANT, oid, scp: "sand.use", azp: client, preferred_username: `${oid.slice(0, 4)}@example.test` })
    .setProtectedHeader({ alg: "RS256", kid: "lbl-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

async function setup() {
  const db = openDatabase(":memory:");
  const source = { read: () => db, write: async () => db };
  const store = new SqliteStore(source);
  const sessions = await sqliteSessionStore(source);
  const gateway: Gateway = { async handle() { return Response.json({ ok: true }); }, close() {} };
  const service = new ControlPlane({
    store,
    sessions,
    verifier,
    services: SERVICES,
    allowedUsers: new Set([ALICE, BOB]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud: new FakeBackend({ kind: "azure" }),
    cloudLocation: "testregion",
    link: new FakeLink(),
    linkEndpoint: new FakeLink().endpoint,
    gateway,
  });
  const call = async (method: string, path: string, bearer: string, input?: unknown) => {
    const answer = await service.fetch(new Request(`https://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
    }));
    const text = await answer.text();
    return { status: answer.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const make = async (bearer: string, labels?: Record<string, string>, title = "t") => {
    const answer = await call("POST", "/v1/sessions", bearer, { harness: "omp", backend: "azure", title, ...(labels ? { labels } : {}) });
    expect(answer.status).toBe(201);
    return answer.body.session as { id: string; labels: Record<string, string>; via: string | null };
  };
  const ids = (answer: { body: any }) => (answer.body.sessions as { id: string }[]).map((s) => s.id).sort();
  return { db, store, sessions, gateway, service, call, make, ids };
}

// A time relative to now: the usage queries use a window of days back from now, so a fixed date fails later.
const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

const entry = (over: Partial<UsageEntry>): UsageEntry => ({
  at: daysAgo(1), userId: ALICE, sandboxId: null, provider: "p", model: "m",
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.5, ...over,
});

describe("label validation", () => {
  test("keys, values, count, and the reserved prefix", () => {
    expect(labelProblem("planner.project", "p1")).toBeNull();
    expect(labelProblem("a/b-c_d.e", "")).toBeNull();
    for (const key of ["", "Upper", "-lead", "has space", "x".repeat(64), "ü"]) expect(labelProblem(key, "v")).not.toBeNull();
    expect(labelProblem("k", "x".repeat(257))).not.toBeNull();
    expect(labelProblem("k", "line\nbreak")).not.toBeNull();
    const body = (labels: unknown) => CreateSessionBody.safeParse({ harness: "omp", backend: "azure", labels }).success;
    expect(body({ "planner.project": "p1" })).toBe(true);
    expect(body(Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, "v"])))).toBe(true);
    expect(body(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"])))).toBe(false);
    expect(body({ "sand.owner": "x" })).toBe(false);
    expect(body({ k: 1 })).toBe(false);
  });

  test("the filter parser: key=value, the first equals sign splits, AND of many", () => {
    expect(parseLabelFilter(["a=b", "c=d=e"])).toEqual({ a: "b", c: "d=e" });
    expect(parseLabelFilter(["a="])).toEqual({ a: "" });
    for (const bad of [["a"], ["=b"], ["A=b"], ["a=b", "a=c"]]) expect(() => parseLabelFilter(bad)).toThrow();
  });

  test("the API answers 400 for a bad label and for the reserved prefix; labels come back on the session", async () => {
    const { call, make } = await setup();
    const alice = await token(ALICE);
    const bad = await call("POST", "/v1/sessions", alice, { harness: "omp", backend: "azure", labels: { "sand.owner": "me" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message ?? bad.body.message ?? JSON.stringify(bad.body)).toContain("sand.");
    expect((await call("POST", "/v1/sessions", alice, { harness: "omp", backend: "azure", labels: { "Bad Key": "x" } })).status).toBe(400);
    const made = await make(alice, { "planner.project": "p1", "planner.role": "dev" });
    expect(made.labels).toEqual({ "planner.project": "p1", "planner.role": "dev" });
    const read = await call("GET", `/v1/sessions/${made.id}`, alice);
    expect(read.body.session.labels).toEqual(made.labels);
    expect((await make(alice)).labels).toEqual({});
    expect((await call("GET", "/v1/sessions?label=nokey", alice)).status).toBe(400);
  });
});

describe("the list filter", () => {
  test("label=k=v is repeatable and ANDs; the person's own scope holds", async () => {
    const { call, make, ids } = await setup();
    const alice = await token(ALICE);
    const bob = await token(BOB);
    const a1 = await make(alice, { "planner.project": "p1", "planner.role": "dev" });
    const a2 = await make(alice, { "planner.project": "p1", "planner.role": "review" });
    const a3 = await make(alice, { "planner.project": "p2", "planner.role": "dev" });
    const a4 = await make(alice);
    const b1 = await make(bob, { "planner.project": "p1", "planner.role": "dev" });

    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1", alice))).toEqual([a1.id, a2.id].sort());
    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1&label=planner.role=dev", alice))).toEqual([a1.id]);
    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1&label=planner.role=nobody", alice))).toEqual([]);
    expect(ids(await call("GET", "/v1/sessions", alice))).toEqual([a1.id, a2.id, a3.id, a4.id].sort());
    // Bob sees only his own session, with the same label, and cannot read Alice's.
    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1", bob))).toEqual([b1.id]);
    expect((await call("GET", `/v1/sessions/${a1.id}`, bob)).status).toBe(404);
  });

  test("a service sees only its own labeled sessions, and the person sees all of them", async () => {
    const { call, make, ids } = await setup();
    const alice = await token(ALICE);
    const obo = await token(ALICE, SERVICE);
    const own = await make(alice, { "planner.project": "p1" });
    const viaService = await make(obo, { "planner.project": "p1" });
    expect(viaService.via).toBe(SERVICE);
    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1", obo))).toEqual([viaService.id]);
    expect(ids(await call("GET", "/v1/sessions?label=planner.project=p1", alice))).toEqual([own.id, viaService.id].sort());
    // The reserved prefix is closed to a service too.
    expect((await call("POST", "/v1/sessions", obo, { harness: "omp", backend: "azure", labels: { "sand.x": "1" } })).status).toBe(400);
  });

  test("the list stream: ?label= filters the session.changed signals", async () => {
    const { service, make } = await setup();
    const alice = await token(ALICE);
    const hit = await make(alice, { "planner.project": "p1" });
    const miss = await make(alice, { "planner.project": "p2" });
    const controller = new AbortController();
    const answer = await service.fetch(new Request("https://control.test/v1/stream?label=planner.project=p1", {
      headers: { authorization: `Bearer ${alice}` }, signal: controller.signal,
    }));
    expect(answer.status).toBe(200);
    // Emit through the hub the way the API does (a prompt of each session changes its status).
    const hub = (service as any).sessions.hub as import("../src/control/sessions/hub.ts").Hub;
    hub.emitList(ALICE, { id: miss.id, labels: { "planner.project": "p2" }, status: "idle", attention: "none", statusVersion: 2, lastSeq: 1 });
    hub.emitList(ALICE, { id: hit.id, labels: { "planner.project": "p1" }, status: "idle", attention: "none", statusVersion: 2, lastSeq: 1 });
    const reader = answer.body!.getReader();
    let text = "";
    const end = Date.now() + 3000;
    while (!text.includes(hit.id) && Date.now() < end) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    expect(text).toContain(hit.id);
    expect(text).not.toContain(miss.id);
  });
});

describe("usage per session and per label", () => {
  test("usage rows carry the chat session of the sandbox", async () => {
    const { db, call, make, gateway, service } = await setup();
    const alice = await token(ALICE);
    expect((await call("PUT", "/v1/sandboxes/sbx_a", alice, { name: "a", backend: "azure", location: "x", state: "running" })).status).toBe(200);
    const made = await call("POST", "/v1/sessions", alice, { harness: "omp", backend: "azure", sandboxId: "sbx_a", labels: { "planner.project": "p1" } });
    expect(made.status).toBe(201);
    gateway.onUsage!({ userId: ALICE, peer: "sandbox:sbx_a", provider: "p", model: "m", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, costUsd: 0.2 });
    gateway.onUsage!({ userId: ALICE, peer: `user:${ALICE}`, provider: "p", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
    await service.flushUsage();
    const rows = db.query<{ sandbox_id: string | null; session_id: string | null }, []>("SELECT sandbox_id, session_id FROM usage ORDER BY sandbox_id NULLS LAST").all();
    expect(rows).toEqual([{ sandbox_id: "sbx_a", session_id: made.body.session.id }, { sandbox_id: null, session_id: null }]);
    await make(alice);
    const total = await call("GET", `/v1/usage?days=1&session=${made.body.session.id}`, alice);
    expect(total.status).toBe(200);
  });

  test("sums by session, by label, with filters; owner scoped", async () => {
    const { store, call, make } = await setup();
    const alice = await token(ALICE);
    const bob = await token(BOB);
    const s1 = await make(alice, { "planner.project": "p1", "planner.role": "dev" });
    const s2 = await make(alice, { "planner.project": "p1", "planner.role": "review" });
    const s3 = await make(alice, { "planner.project": "p2" });
    const bobs = await make(bob, { "planner.project": "p1" });
    await store.addUsage(entry({ sessionId: s1.id, input: 10, output: 1, costUsd: 0.5 }));
    await store.addUsage(entry({ sessionId: s1.id, input: 20, output: 2, costUsd: 0.25, at: daysAgo(2) }));
    await store.addUsage(entry({ sessionId: s2.id, input: 100, output: 10, costUsd: 1 }));
    await store.addUsage(entry({ sessionId: s3.id, input: 1000, output: 100, costUsd: 2 }));
    await store.addUsage(entry({ sessionId: null, input: 5, output: 5, costUsd: 0.1 }));
    await store.addUsage(entry({ userId: BOB, sessionId: bobs.id, input: 99999, costUsd: 99 }));
    const q = (path: string, bearer = alice) => call("GET", `/v1/usage?days=7&${path}`, bearer);

    // Plain: unchanged shape, no session column, all rows of the person.
    const plain = await call("GET", "/v1/usage?days=7", alice);
    expect(plain.body.usage.reduce((n: number, row: any) => n + row.input, 0)).toBe(1135);
    expect(plain.body.usage.every((row: any) => !("sessionId" in row))).toBe(true);

    const bySession = await q("groupBy=session");
    expect(bySession.body.groupBy).toBe("session");
    expect(bySession.body.groups.map((g: any) => [g.key, g.requests, g.input, g.output, g.costUsd])).toEqual([
      [s3.id, 1, 1000, 100, 2],
      [s2.id, 1, 100, 10, 1],
      [s1.id, 2, 30, 3, 0.75],
      [null, 1, 5, 5, 0.1],
    ]);

    const byProject = await q("groupBy=label:planner.project");
    expect(byProject.body.groups.map((g: any) => [g.key, g.sessions, g.requests, g.input, g.costUsd])).toEqual([
      ["p2", 1, 1, 1000, 2],
      ["p1", 2, 3, 130, 1.75],
      [null, 0, 1, 5, 0.1],
    ]);
    // Bob's tokens and his label value never show in Alice's sums.
    expect(JSON.stringify(byProject.body)).not.toContain("99999");

    // Filter by one label: the plain rows of those sessions only.
    const p1 = await q("label=planner.project=p1");
    const rows = p1.body.usage as { input: number; costUsd: number }[];
    expect([rows.reduce((n, row) => n + row.input, 0), rows.reduce((n, row) => n + row.costUsd, 0)]).toEqual([130, 1.75]);
    // Two labels AND; a session filter; the two together intersect.
    expect((await q("label=planner.project=p1&label=planner.role=dev&groupBy=session")).body.groups.map((g: any) => g.key)).toEqual([s1.id]);
    expect((await q(`session=${s2.id}&groupBy=session`)).body.groups.map((g: any) => [g.key, g.input])).toEqual([[s2.id, 100]]);
    expect((await q(`session=${s2.id}&label=planner.role=dev&groupBy=session`)).body.groups).toEqual([]);
    // Another person's session ID gives nothing (rows are owner scoped), and Bob sees only his own.
    expect((await q(`session=${bobs.id}&groupBy=session`)).body.groups).toEqual([]);
    expect((await q("groupBy=session", bob)).body.groups.map((g: any) => [g.key, g.input])).toEqual([[bobs.id, 99999]]);
    expect((await q("groupBy=nonsense")).status).toBe(400);
    expect((await q("groupBy=label:Bad Key")).status).toBe(400);
    expect((await q("label=bad")).status).toBe(400);
  });

  test("a service reads only the rows of its own sandboxes (via), also with labels", async () => {
    const { store, call, make } = await setup();
    const alice = await token(ALICE);
    const obo = await token(ALICE, SERVICE);
    const own = await make(alice, { "planner.project": "p1" });
    const svc = await make(obo, { "planner.project": "p1" });
    await store.addUsage(entry({ sessionId: own.id, input: 10, costUsd: 1 }));
    await store.addUsage(entry({ sessionId: svc.id, via: SERVICE, input: 200, costUsd: 3 }));
    // The person sees both; the service sees only its own.
    const person = await call("GET", "/v1/usage?label=planner.project=p1&groupBy=session", alice);
    expect(person.body.groups.map((g: any) => g.input).sort((a: number, b: number) => a - b)).toEqual([10, 200]);
    const seen = await call("GET", "/v1/usage?label=planner.project=p1&groupBy=label:planner.project", obo);
    expect(seen.status).toBe(200);
    expect(seen.body.groups.map((g: any) => [g.key, g.sessions, g.input, g.costUsd])).toEqual([["p1", 1, 200, 3]]);
    // Asking for the person's session by ID gives the service nothing.
    expect((await call("GET", `/v1/usage?session=${own.id}&groupBy=session`, obo)).body.groups).toEqual([]);
    expect((await call("GET", "/v1/usage", obo)).body.usage.reduce((n: number, row: any) => n + row.input, 0)).toBe(200);
  });
});

describe("the schema change", () => {
  test("session_labels and usage.session_id: migration runs twice, on an old database too", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE usage (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT NOT NULL, sandbox_id TEXT,
      provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL)`);
    db.exec("INSERT INTO usage (at, user_id, provider, model, input, output, cache_read, cache_write, cost_usd) VALUES ('2026-11-27', 'u', 'p', 'm', 1, 1, 0, 0, 0.1)");
    for (let round = 0; round < 2; round++) {
      // The session tables migrate on top of an old usage table (the usage column is covered by the next test).
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(usage)").all();
      if (!columns.some((c) => c.name === "session_id")) db.exec("ALTER TABLE usage ADD COLUMN session_id TEXT");
      const sessions = new SqliteDb({ read: () => db, write: async () => db });
      await migrate(sessions);
      await migrate(sessions);
      expect(db.query<{ name: string }, []>("PRAGMA table_info(session_labels)").all().map((c) => c.name)).toEqual(["session_id", "key", "value"]);
      expect(db.query("SELECT count(*) AS n FROM usage WHERE session_id IS NULL").get()).toEqual({ n: 1 });
    }
  });

  test("sessions.switchboard_profile: added to an old sessions table, twice; an old row has none", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, owner_user_id TEXT NOT NULL,
      visibility TEXT NOT NULL, mode TEXT NOT NULL, source TEXT NOT NULL, harness TEXT NOT NULL,
      status TEXT NOT NULL, status_version INTEGER NOT NULL, attention TEXT NOT NULL,
      current_sandbox_id TEXT, backend TEXT NOT NULL, capabilities TEXT NOT NULL, native TEXT, config TEXT,
      native_key TEXT, payer TEXT, agent_identity TEXT,
      last_seq INTEGER NOT NULL, last_turn_end_seq INTEGER NOT NULL, bridge_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT)`);
    db.exec(`INSERT INTO sessions (id, project_id, title, owner_user_id, visibility, mode, source, harness, status, status_version,
      attention, backend, capabilities, last_seq, last_turn_end_seq, created_at, updated_at)
      VALUES ('ses_old', 'prj_1', 'old', 'u', 'private', 'chat', 'bridge', 'omp', 'idle', 1, 'none', 'fake', '[]', 0, 0, 't', 't')`);
    const sessions = new SqliteDb({ read: () => db, write: async () => db });
    await migrate(sessions);
    await migrate(sessions);
    expect(db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all().some((c) => c.name === "switchboard_profile")).toBe(true);
    expect(db.query("SELECT switchboard_profile FROM sessions WHERE id = 'ses_old'").get()).toEqual({ switchboard_profile: null });
  });

  test("openDatabase adds usage.session_id to a database file of an older version, twice", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const folder = mkdtempSync(join(tmpdir(), "sand-lbl-"));
    try {
      const path = join(folder, "old.db");
      const old = new Database(path);
      old.exec(`CREATE TABLE usage (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT NOT NULL, sandbox_id TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL)`);
      old.close();
      for (let round = 0; round < 2; round++) {
        const db = openDatabase(path);
        expect(db.query<{ name: string }, []>("PRAGMA table_info(usage)").all().some((c) => c.name === "session_id")).toBe(true);
        db.close();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
