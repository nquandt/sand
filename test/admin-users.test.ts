import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { EntraVerifier } from "../src/control/identity.ts";
import type { GitHost } from "../src/control/git.ts";
import type { ProviderAdapter } from "../src/control/provider.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { VERSION } from "../src/version.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ADMIN = "aaaaaaaa-0000-0000-0000-000000000001";
const NORMAL = "bbbbbbbb-0000-0000-0000-000000000002";
const ADDED = "cccccccc-0000-0000-0000-000000000003";
const OTHER = "dddddddd-0000-0000-0000-000000000004";
const NOW = "2026-01-01T00:00:00.000Z";
const SANDBOX = "sbx_admin_test";
const record = { name: "one", backend: "docker", location: "laptop", state: "running", endpoint: "ab".repeat(32) };
let verifier: EntraVerifier;
let sign: (objectId: string, email?: string) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "admin-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  sign = (objectId, email = "person@example.test") => new SignJWT({ oid: objectId, tid: TENANT, scp: "sand.use", preferred_username: email })
    .setProtectedHeader({ alg: "RS256", kid: "admin-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT).setExpirationTime("5m").sign(privateKey);
});

describe("administrator-managed admission", () => {
  let store: SqliteStore;
  let sealer: AesSealer;
  let service: ControlPlane;
  let adminToken: string;
  let normalToken: string;
  let addedToken: string;
  let refreshes: number;
  let folder: string | undefined;
  let provider: ProviderAdapter;
  let gitHost: GitHost;

  function plane(allowedUsers = new Set([NORMAL]), adminUsers = new Set([ADMIN.toUpperCase()])) {
    return new ControlPlane({
      store, verifier, sealer, allowedUsers, adminUsers, providers: [provider], gitHosts: [gitHost],
      gateway: { async handle() { return Response.json({ ok: true }); }, close() {} },
      linkEndpoint: "cd".repeat(32), now: () => new Date(NOW),
      releases: {
        async manifest() { return { schema: 1, version: VERSION, commit: null, builtAt: NOW, targets: { "darwin-arm64": { file: "sand-darwin-arm64", sha256: "0".repeat(64), size: 1 } } }; },
        async open() { return { body: new Blob(["x"]).stream(), size: 1 }; },
      },
    });
  }

  async function api(method: string, path: string, token?: string, input?: unknown, target = service) {
    return target.fetch(new Request(`https://control.test${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
    }));
  }
  async function manage(objectId: string, enabled: boolean, email = "person@example.test", token = adminToken) {
    return api("PUT", `/v1/admin/users/${objectId}`, token, { email, enabled });
  }
  async function sandbox(token: string) {
    expect((await api("PUT", `/v1/sandboxes/${SANDBOX}`, token, record)).status).toBe(200);
    const issued = await api("POST", `/v1/sandboxes/${SANDBOX}/token`, token);
    expect(issued.status).toBe(201);
    return (await issued.json() as { token: string }).token;
  }

  beforeEach(async () => {
    store = new SqliteStore();
    sealer = await AesSealer.fromBase64(AesSealer.newKey());
    refreshes = 0;
    provider = { name: "provider", async refresh(login) { refreshes++; return { login, refreshAt: new Date("2027-01-01T00:00:00Z") }; } };
    gitHost = { ...provider, name: "git", host: "github.com", upstream: "https://github.com", authorization() { return "Bearer test-provider-login"; } };
    service = plane();
    [adminToken, normalToken, addedToken] = await Promise.all([sign(ADMIN, "admin@example.test"), sign(NORMAL, "normal@example.test"), sign(ADDED)]);
  });
  afterEach(async () => {
    await store.close();
    if (folder) { rmSync(folder, { recursive: true, force: true }); folder = undefined; }
  });

  test("only configured real-user admins get admin privileges; bootstrap does not promote", async () => {
    expect(await (await api("GET", "/v1/me", adminToken)).json()).toMatchObject({ admin: true, sandboxId: null });
    expect(await (await api("GET", "/v1/me", normalToken)).json()).toMatchObject({ admin: false });
    expect((await api("GET", "/v1/admin/users")).status).toBe(401);
    expect((await api("GET", "/v1/admin/users", "invalid-token")).status).toBe(401);
    expect((await api("GET", "/v1/admin/users", normalToken)).status).toBe(403);
    expect((await manage(ADDED, true, "person@example.test", normalToken)).status).toBe(403);
    const token = await sandbox(adminToken);
    expect(await (await api("GET", "/v1/me", token)).json()).toMatchObject({ admin: false });
    expect((await api("GET", "/v1/admin/users", token)).status).toBe(403);
    expect((await manage(ADDED, true, "person@example.test", token)).status).toBe(403);
    expect(await store.getAdmission(ADDED)).toBeNull();
    const noAdmins = plane(new Set([ADMIN, NORMAL]), new Set());
    expect(await (await api("GET", "/v1/me", adminToken, undefined, noAdmins)).json()).toMatchObject({ admin: false });
    expect((await api("GET", "/v1/admin/users", adminToken, undefined, noAdmins)).status).toBe(403);
  });

  test("lists bootstrap and managed entries; enabling a new normalized UUID applies immediately without promoting it", async () => {
    expect((await api("GET", "/v1/me", addedToken)).status).toBe(403);
    const initial = await (await api("GET", "/v1/admin/users", adminToken)).json() as { users: unknown[] };
    expect(initial.users).toEqual([
      { objectId: ADMIN, email: "admin@example.test", enabled: true, admin: true, source: "configured", updatedAt: null },
      { objectId: NORMAL, email: "", enabled: true, admin: false, source: "configured", updatedAt: null },
    ]);
    const response = await api("PUT", `/v1/admin/users/${ADDED.toUpperCase()}`, adminToken, { email: "label@example.test", enabled: true, admin: true });
    expect(response.status).toBe(200);
    const entry = { objectId: ADDED, email: "label@example.test", enabled: true, admin: false, source: "managed", updatedAt: NOW };
    expect(await response.json()).toEqual({ user: entry });
    expect(await (await api("GET", "/v1/me", addedToken)).json()).toMatchObject({ admin: false, user: { id: ADDED, login: "person@example.test" } });
    expect((await api("GET", "/v1/admin/users", addedToken)).status).toBe(403);
    expect((await manage(OTHER, true, "person@example.test", addedToken)).status).toBe(403);
    const sameLabel = await sign(OTHER, "label@example.test");
    expect((await api("GET", "/v1/me", sameLabel)).status).toBe(403);
    expect(await (await api("GET", "/v1/admin/users", adminToken)).json()).toMatchObject({ users: [expect.anything(), expect.anything(), entry] });
    expect(await store.listAudit(10)).toContainEqual({ at: NOW, actor: `user:${ADMIN}`, action: "admin.user.upsert", detail: { objectId: ADDED, enabled: true } });
  });

  test("unsigned-in bootstrap entries can be toggled with their empty email label", async () => {
    const listing = await (await api("GET", "/v1/admin/users", adminToken)).json() as { users: { objectId: string; email: string }[] };
    const normal = listing.users.find((entry) => entry.objectId === NORMAL)!;
    expect(normal.email).toBe("");
    expect((await manage(NORMAL, false, normal.email)).status).toBe(200);
    expect((await api("GET", "/v1/me", normalToken)).status).toBe(403);
    service = plane(new Set());
    expect((await manage(NORMAL, true, normal.email)).status).toBe(200);
    expect((await api("GET", "/v1/me", normalToken)).status).toBe(200);
    expect((await manage(ADDED, true, "")).status).toBe(400);
  });

  test("caller-owned option sets cannot mutate the configured administrators", async () => {
    const allowed = new Set([NORMAL]);
    const admins = new Set([ADMIN]);
    service = plane(allowed, admins);
    allowed.add(ADDED);
    admins.add(NORMAL);
    admins.delete(ADMIN);
    expect((await api("GET", "/v1/admin/users", normalToken)).status).toBe(403);
    expect((await api("GET", "/v1/admin/users", adminToken)).status).toBe(200);
    expect((await api("GET", "/v1/me", addedToken)).status).toBe(403);
  });

  test("configured admins cannot be disabled even when absent from bootstrap or previously disabled in storage", async () => {
    expect((await manage(ADMIN.toUpperCase(), false, "admin@example.test")).status).toBe(403);
    expect(await store.getAdmission(ADMIN)).toBeNull();
    await store.putAdmission({ objectId: ADMIN, email: "old@example.test", enabled: false, updatedAt: NOW });
    expect((await api("GET", "/v1/me", adminToken)).status).toBe(200);
    expect(await (await api("GET", "/v1/admin/users", adminToken)).json()).toMatchObject({ users: [expect.objectContaining({ objectId: ADMIN, enabled: true, admin: true }), expect.anything()] });
    expect((await manage(ADMIN, true, "admin@example.test")).status).toBe(200);
  });

  test("disabling bootstrap admission denies existing user/sandbox tokens, release and terminal tickets, and refresh paths", async () => {
    const token = await sandbox(normalToken);
    const terminal = await api("POST", `/v1/sandboxes/${SANDBOX}/terminal`, normalToken);
    const terminalTicket = (await terminal.json() as { ticket: string }).ticket;
    expect((await service.openTerminal(SANDBOX, terminalTicket)).sandboxId).toBe(SANDBOX);
    const release = await api("POST", "/v1/release/darwin-arm64/ticket", normalToken);
    const releaseTicket = (await release.json() as { ticket: string }).ticket;
    expect((await api("GET", `/v1/release/darwin-arm64?ticket=${encodeURIComponent(releaseTicket)}`)).status).toBe(200);
    await store.putCredential({ userId: NORMAL, provider: provider.name, sealed: await sealer.seal("{}", `${NORMAL}/${provider.name}`), status: "ok", refreshAt: NOW, lastError: null, updatedAt: NOW });
    const anotherInstance = plane();
    expect((await manage(NORMAL, false, "normal@example.test")).status).toBe(200);
    for (const heldToken of [normalToken, token]) {
      expect((await api("GET", "/v1/me", heldToken)).status).toBe(403);
      expect((await api("GET", "/gateway/test", heldToken)).status).toBe(403);
      const git = await service.fetch(new Request("https://control.test/git/github.com/owner/repo.git/info/refs?service=git-upload-pack", { headers: { authorization: `Basic ${Buffer.from(`user:${heldToken}`).toString("base64")}` } }));
      expect(git.status).toBe(403);
    }
    expect((await api("GET", "/v1/me", normalToken, undefined, anotherInstance)).status).toBe(403);
    expect((await service.fetch(new Request("https://control.test/identity/token?resource=https://management.azure.com", { headers: { "x-identity-header": token } }))).status).toBe(403);
    expect((await api("GET", `/v1/release/darwin-arm64?ticket=${encodeURIComponent(releaseTicket)}`)).status).toBe(403);
    await expect(service.openTerminal(SANDBOX, terminalTicket)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(await service.refreshDue()).toBe(0);
    expect(refreshes).toBe(0);
    expect(await store.getAdmission(NORMAL)).toEqual({ objectId: NORMAL, email: "normal@example.test", enabled: false, updatedAt: NOW });
    expect((await manage(NORMAL, true, "normal@example.test")).status).toBe(200);
    expect((await api("GET", "/v1/me", normalToken)).status).toBe(200);
    expect((await api("GET", "/v1/me", token)).status).toBe(200);
    expect(await service.refreshDue()).toBe(1);
    expect(refreshes).toBe(1);
  });

  test("validates UUID, bounded email and boolean state without writing rejected input", async () => {
    for (const objectId of ["not-a-uuid", "*", "aaaaaaaa-0000-0000-0000-00000000000g"]) {
      expect((await manage(objectId, true)).status).toBe(400);
    }
    for (const email of [undefined, null, 42, "", "not-an-email", "a @example.test", "a\n@example.test", "a\u0000@example.test", `${"a".repeat(250)}@example.test`]) {
      expect((await api("PUT", `/v1/admin/users/${ADDED}`, adminToken, { email, enabled: true })).status).toBe(400);
    }
    for (const enabled of [undefined, null, "true", 1]) {
      expect((await api("PUT", `/v1/admin/users/${ADDED}`, adminToken, { email: "person@example.test", enabled })).status).toBe(400);
    }
    for (const input of [null, [], "not an object"]) expect((await api("PUT", `/v1/admin/users/${ADDED}`, adminToken, input)).status).toBe(400);
    const malformed = await service.fetch(new Request(`https://control.test/v1/admin/users/${ADDED}`, { method: "PUT", headers: { authorization: `Bearer ${adminToken}` }, body: "{" }));
    expect(malformed.status).toBe(400);
    expect(await store.listAdmissions()).toEqual([]);
    expect(await store.listAudit(10)).toEqual([]);
    expect((await api("DELETE", `/v1/admin/users/${NORMAL}`, adminToken)).status).toBe(404);
    expect((await manage(ADDED, true, "o'hara@example.test")).status).toBe(200);
  });

  test("managed additions and bootstrap tombstones survive reopening an additively upgraded database", async () => {
    await store.close();
    folder = mkdtempSync(join(tmpdir(), "sand-admin-users-"));
    const path = join(folder, "control.sqlite");
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE users (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, login TEXT NOT NULL); CREATE TABLE sandboxes (user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL, location TEXT NOT NULL, endpoint TEXT, state TEXT NOT NULL, command TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, sandbox_id));");
    legacy.query("INSERT INTO users VALUES (?, ?, ?)").run(NORMAL, TENANT, "normal@example.test");
    legacy.close();
    store = new SqliteStore(path);
    service = plane();
    expect((await manage(ADDED, true)).status).toBe(200);
    expect((await manage(NORMAL, false, "normal@example.test")).status).toBe(200);
    await store.close();
    store = new SqliteStore(path);
    service = plane(new Set([NORMAL, ADDED]));
    expect((await api("GET", "/v1/me", addedToken)).status).toBe(200);
    expect((await api("GET", "/v1/me", normalToken)).status).toBe(403);
    expect(await store.getUser(NORMAL)).toEqual({ id: NORMAL, tenant: TENANT, login: "normal@example.test" });
    const users = await (await api("GET", "/v1/admin/users", adminToken)).json() as { users: { objectId: string; enabled: boolean; source: string; admin: boolean }[] };
    expect(users.users.find((entry) => entry.objectId === NORMAL)).toMatchObject({ enabled: false, source: "managed", admin: false });
    expect(users.users.find((entry) => entry.objectId === ADDED)).toMatchObject({ enabled: true, source: "managed", admin: false });
    expect((await api("GET", "/v1/admin/users", addedToken)).status).toBe(403);
    expect(await store.listAudit(10)).toHaveLength(2);
  });
});
