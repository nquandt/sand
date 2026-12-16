/**
 * The bridge update at a safe point (docs/sandbox-updates-and-names.md, part 2, first row): a connected bridge that is
 * older than the release of the control plane stops and starts again when no turn runs; the queue waits for it.
 */
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Item } from "../src/contract/session.ts";
import { BRIDGE_BUNDLE_FILE, BRIDGE_FILE, OMP_FILE, OMP_RELEASE, toolPath, type ReleaseManifest } from "../src/contract/release.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { DirReleases } from "../src/control/release.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionApiOptions } from "../src/control/sessions/api.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { VERSION } from "../src/version.ts";
import { Changes, watchHub, watchStore } from "./changes.ts";
import { FakeBridge } from "./fake-bridge.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

let verifier: EntraVerifier;
let alice: string;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  alice = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
});

let store: SqliteStore;
let sessions: SessionStore;
let service: ControlPlane;
let root: string;
const bridges: FakeBridge[] = [];
/** The waits of a test: each write of the session store, change of the hub and command of a fake bridge. */
let changes: Changes;

/** Put a bridge in the release folder of this version. DirReleases reads the folder at each request. */
function writeBridgeRelease(): void {
  const releases = join(root, "releases");
  const manifest: ReleaseManifest = {
    schema: 1, version: VERSION, commit: null, builtAt: "2026-12-07T00:00:00Z", targets: {},
    bridge: {
      file: BRIDGE_FILE, sha256: new Bun.CryptoHasher("sha256").update("bridge").digest("hex"), size: 6, minImage: 17,
      bundle: { file: BRIDGE_BUNDLE_FILE, sha256: new Bun.CryptoHasher("sha256").update("bundle!").digest("hex"), size: 7, minImage: 46 },
    },
  };
  mkdirSync(join(releases, VERSION), { recursive: true });
  writeFileSync(join(releases, VERSION, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(releases, VERSION, BRIDGE_FILE), "bridge");
  writeFileSync(join(releases, VERSION, BRIDGE_BUNDLE_FILE), "bundle!");
}

/** The pinned OMP in the tool store (the deploy uploads it one time). */
function writeOmpTool(): void {
  const folder = join(root, "releases", toolPath("omp", OMP_RELEASE.version));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, OMP_FILE), "omp!");
}

async function makeService(sessionStreams: SessionApiOptions, withBridge = true): Promise<ControlPlane> {
  const releases = join(root, "releases");
  if (withBridge) writeBridgeRelease();
  const made = new ControlPlane({
    store, sessions, verifier, providers: [],
    allowedUsers: new Set([ALICE]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    releases: new DirReleases(releases),
    sessionStreams: { heartbeatMs: 50, resyncGap: 100, ...sessionStreams },
  });
  watchHub(made.sessions!.hub, changes);
  return made;
}

async function call(method: string, path: string, token: string, body?: unknown) {
  const response = await service.fetch(new Request(`http://control.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

/** A session with a sandbox and a sandbox token; the bridge is not connected yet. */
async function session(): Promise<{ id: string; token: string }> {
  const created = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", title: "t" });
  expect(created.status).toBe(201);
  const id = created.body.session.id as string;
  const sandboxId = `sbx-${id}`;
  await sessions.setRuntime(id, { currentSandboxId: sandboxId });
  await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
  const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
  await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
  return { id, token };
}

const notices = async (id: string) =>
  ((await call("GET", `/v1/sessions/${id}`, alice)).body.items as { item: Item }[])
    .flatMap(({ item }) => (item.kind === "notice" ? [item.text] : []));

beforeEach(() => {
  store = new SqliteStore();
  changes = new Changes();
  root = mkdtempSync(join(tmpdir(), "sand-bridge-update-"));
});

afterEach(async () => {
  service?.sessions?.stopRecovery();
  for (const bridge of bridges.splice(0)) bridge.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test("the program route gives the bridge of the release only to a sandbox", async () => {
  sessions = await sqliteSessionStore();
  watchStore(sessions, changes);
  service = await makeService({});
  const { token } = await session();
  const info = await call("GET", "/bridge/v1/program", token);
  expect(info.status).toBe(200);
  expect(info.body).toMatchObject({ version: VERSION, size: 6, minImage: 17 });
  const file = await service.fetch(new Request("http://control.test/bridge/v1/program/file", { headers: { authorization: `Bearer ${token}` } }));
  expect(await file.text()).toBe("bridge");
  expect(file.headers.get("x-sand-sha256")).toBe(info.body.sha256);
  // The bundle for the Bun of the image (0.43.0).
  expect(info.body.bundle).toEqual({ sha256: new Bun.CryptoHasher("sha256").update("bundle!").digest("hex"), size: 7, minImage: 46 });
  const bundle = await service.fetch(new Request("http://control.test/bridge/v1/program/bundle", { headers: { authorization: `Bearer ${token}` } }));
  expect(await bundle.text()).toBe("bundle!");
  expect(bundle.headers.get("x-sand-sha256")).toBe(info.body.bundle.sha256);
  expect((await call("GET", "/bridge/v1/program/bundle", alice)).status).toBe(403);
  expect((await call("GET", "/bridge/v1/program", alice)).status).toBe(403);
  expect((await call("GET", "/bridge/v1/program/other", token)).status).toBe(404);
  // OMP from the tool store (slice 6): not there, no `omp`.
  expect(info.body.omp).toBeUndefined();
  expect((await call("GET", "/bridge/v1/omp/file", token)).status).toBe(404);
  writeOmpTool();
  expect((await call("GET", "/bridge/v1/program", token)).body.omp).toEqual({ version: OMP_RELEASE.version, sha256: OMP_RELEASE.sha256, size: 4 });
  const omp = await service.fetch(new Request("http://control.test/bridge/v1/omp/file", { headers: { authorization: `Bearer ${token}` } }));
  expect(await omp.text()).toBe("omp!");
  expect((await call("GET", "/bridge/v1/omp/file", alice)).status).toBe(403);
  expect((await call("GET", "/bridge/v1/omp", token)).status).toBe(404);

  service = await makeService({}, false);
  rmSync(join(root, "releases"), { recursive: true, force: true });
  expect((await call("GET", "/bridge/v1/program", token)).status).toBe(404);
});

test("an idle bridge of the image updates to the bridge of the release; the next prompt runs on the new bridge", async () => {
  sessions = await sqliteSessionStore();
  watchStore(sessions, changes);
  let starts = 0;
  let old!: FakeBridge;
  service = await makeService({
    startBridge: async () => {
      starts++;
      if (service.sessions!.hub.hasBridge(old.sessionId)) return "running";
      const next = FakeBridge.restart(old, (request) => service.fetch(request), (old as unknown as { token: string }).token);
      next.processNumber++;
      next.helloExtra = { bridgeVersion: VERSION, image: "17" };
      bridges.push(next);
      await next.connect();
      return "started";
    },
  });
  const { id, token } = await session();
  old = new FakeBridge(service.fetch, id, token);
  old.changes = changes;
  old.helloExtra = { image: "17" };
  old.stopOnShutdown = true;
  bridges.push(old);
  await old.connect();

  await changes.when(() => old.commands.some((command) => command.type === "shutdown"));
  await changes.when(async () => (await notices(id)).some((text) => text.includes(`now ${VERSION}`)));
  expect(starts).toBe(1);
  expect((await sessions.sessionById(id))?.status).toBe("idle");

  const sent = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "after update" });
  expect(sent.status).toBeLessThan(300);
  const promptId = sent.body.prompt.id as string;
  await changes.when(async () => (await sessions.prompt(id, promptId))?.status === "completed");
  expect(bridges.at(-1)!.commands.some((command) => command.type === "prompt.start")).toBe(true);
  // No second update: the bridge is current.
  expect(bridges.at(-1)!.commands.some((command) => command.type === "shutdown")).toBe(false);
});

test("no update: an old image, a bridge that is current, no bridge in the release, or an old bridge that sends no image", async () => {
  sessions = await sqliteSessionStore();
  watchStore(sessions, changes);
  let starts = 0;
  service = await makeService({ startBridge: async () => { starts++; return "started"; } });
  for (const hello of [{ image: "16" }, { image: "17", bridgeVersion: VERSION }, {}]) {
    const { id, token } = await session();
    const bridge = new FakeBridge(service.fetch, id, token);
    bridge.changes = changes;
    bridge.helloExtra = hello;
    bridges.push(bridge);
    await bridge.connect();
    const sent = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "hi" });
    await changes.when(async () => (await sessions.prompt(id, sent.body.prompt.id))?.status === "completed");
    expect(bridge.commands.some((command) => command.type === "shutdown")).toBe(false);
  }
  service.sessions?.stopRecovery();
  service = await makeService({ startBridge: async () => { starts++; return "started"; } }, false);
  rmSync(join(root, "releases"), { recursive: true, force: true });
  const { id, token } = await session();
  const bridge = new FakeBridge(service.fetch, id, token);
  bridge.changes = changes;
  bridge.helloExtra = { image: "17" };
  bridges.push(bridge);
  await bridge.connect();
  const sent = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "hi" });
  await changes.when(async () => (await sessions.prompt(id, sent.body.prompt.id))?.status === "completed");
  expect(bridge.commands.some((command) => command.type === "shutdown")).toBe(false);
  expect(starts).toBe(0);
});

test("a busy bridge updates at the turn end; the queued prompt runs after the update", async () => {
  sessions = await sqliteSessionStore();
  watchStore(sessions, changes);
  let old!: FakeBridge;
  service = await makeService({
    startBridge: async () => {
      if (service.sessions!.hub.hasBridge(old.sessionId)) return "running";
      const next = FakeBridge.restart(old, (request) => service.fetch(request), (old as unknown as { token: string }).token);
      next.manual = false;
      next.processNumber++;
      next.helloExtra = { bridgeVersion: VERSION, image: "17" };
      bridges.push(next);
      await next.connect();
      return "started";
    },
  }, false);
  const { id, token } = await session();
  old = new FakeBridge(service.fetch, id, token);
  old.changes = changes;
  old.helloExtra = { image: "17" };
  old.stopOnShutdown = true;
  old.manual = true;
  bridges.push(old);
  await old.connect();
  const first = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "long" });
  const firstId = first.body.prompt.id as string;
  await changes.when(async () => (await sessions.processingPrompt(id))?.id === firstId);
  // A deploy during the turn: the release now has a newer bridge.
  writeBridgeRelease();
  const second = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "next" });
  const secondId = second.body.prompt.id as string;
  // The prompt of the POST waits for the turn that runs. The update that the dispatch may start in the background
  // finds the turn and does nothing; else it makes the session "moving" first and sends `shutdown`.
  await service.sessions!.settled();
  expect((await sessions.processingPrompt(id))?.id).toBe(firstId);
  expect((await sessions.sessionById(id))?.status).not.toBe("moving");
  expect(old.commands.some((command) => command.type === "shutdown")).toBe(false);

  await old.emit([{ type: "turn.completed", turnId: `turn_${firstId}`, stopReason: "end" }], firstId);
  await changes.when(() => old.commands.some((command) => command.type === "shutdown"));
  expect(old.commands.some((command) => command.type === "prompt.start" && command.promptId === secondId)).toBe(false);
  await changes.when(async () => (await sessions.prompt(id, secondId))?.status === "completed");
  expect(bridges.at(-1)!.commands.some((command) => command.type === "prompt.start" && command.promptId === secondId)).toBe(true);
});

test("image roll: a bridge on an older recipe rolls at the safe point; a hold, a current recipe or a stuck image does not", async () => {
  sessions = await sqliteSessionStore();
  watchStore(sessions, changes);
  const rolls: string[] = [];
  let due = true;
  let current!: FakeBridge;
  service = await makeService({
    imageRoll: {
      recipe: 17,
      due: async () => due,
      roll: async () => {
        rolls.push(current.sessionId);
        changes.bump();
        // The retirement stops the old bridge; new compute connects a bridge that still has recipe 16 (not pushed).
        current.disconnect();
        await changes.when(() => !service.sessions!.hub.hasBridge(current.sessionId));
        await sessions.setRuntime(current.sessionId, { status: "idle" });
        const next = FakeBridge.restart(current, (request) => service.fetch(request), (current as unknown as { token: string }).token);
        next.processNumber++;
        next.helloExtra = { image: "16", bridgeVersion: VERSION };
        bridges.push(next);
        await next.connect();
        current = next;
      },
    },
  }, false);
  const { id, token } = await session();
  current = new FakeBridge(service.fetch, id, token);
  current.changes = changes;
  current.helloExtra = { image: "16", bridgeVersion: VERSION };
  bridges.push(current);
  await current.connect();
  await changes.when(() => rolls.length === 1);
  // The new compute has the old recipe: no second roll. The prompt runs.
  const sent = await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "hi" });
  await changes.when(async () => (await sessions.prompt(id, sent.body.prompt.id))?.status === "completed");
  expect(rolls.length).toBe(1);
  expect((await notices(id)).some((text) => text.includes("recipe 16 to 17"))).toBe(true);

  // A hold (due is false) and a current recipe: no roll.
  due = false;
  const second = await session();
  current = new FakeBridge(service.fetch, second.id, second.token);
  current.changes = changes;
  current.helloExtra = { image: "16" };
  bridges.push(current);
  await current.connect();
  const third = await session();
  const fresh = new FakeBridge(service.fetch, third.id, third.token);
  fresh.changes = changes;
  fresh.helloExtra = { image: "17", bridgeVersion: VERSION };
  bridges.push(fresh);
  await fresh.connect();
  for (const s of [second, third]) {
    const p = await call("POST", `/v1/sessions/${s.id}/prompts`, alice, { clientRequestId: crypto.randomUUID(), content: "hi" });
    await changes.when(async () => (await sessions.prompt(s.id, p.body.prompt.id))?.status === "completed");
  }
  expect(rolls.length).toBe(1);
  due = true;
});
