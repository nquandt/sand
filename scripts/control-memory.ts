/**
 * Measure a local control plane with file-backed SQLite and the same session API/fake bridge as its tests.
 * Run: bun scripts/control-memory.ts
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { heapStats } from "bun:jsc";
import { AesSealer } from "../src/control/seal.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { openStores } from "../src/control/sessions/open.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";
import { FakeBridge, readSse } from "../test/fake-bridge.ts";
import type { AdapterEvent } from "../src/contract/session.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const MiB = 1024 * 1024;
const folder = mkdtempSync(join(tmpdir(), "sand-control-memory-"));
const dbPath = join(folder, "control.db");
const db = openDatabase(dbPath);
const source = { read: () => db, write: async () => db, close: () => db.close() };
const cleanup = () => rmSync(folder, { recursive: true, force: true });

try {
  const { sessions } = await openStores(source);
  const store = new SqliteStore(source);
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  const verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [jwk] }),
  );
  const service = new ControlPlane({
    store,
    sessions,
    allowedUsers: new Set([ALICE]),
    verifier,
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    sessionStreams: { heartbeatMs: 60_000, resyncGap: 5000 },
  });
  const userToken = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "memory@test" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
  const call = (method: string, path: string, token: string, body?: unknown, signal?: AbortSignal) =>
    service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    }));

  const sample = (checkpoint: string) => {
    Bun.gc(true);
    const memory = process.memoryUsage();
    const jsc = heapStats();
    const sqliteBytes = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].reduce(
      (bytes, path) => bytes + (existsSync(path) ? statSync(path).size : 0),
      0,
    );
    console.log([
      checkpoint,
      (memory.rss / MiB).toFixed(1),
      (memory.heapUsed / MiB).toFixed(1),
      (jsc.heapSize / MiB).toFixed(1),
      (sqliteBytes / MiB).toFixed(1),
    ].join("\t"));
  };


  console.log("checkpoint\tRSS MiB\theapUsed MiB\tJSC heap MiB\tSQLite files MiB");
  sample("start");

  const created = await call("POST", "/v1/sessions", userToken, { harness: "fake", backend: "docker", title: "memory" });
  if (created.status !== 201) throw new Error(`session create failed: ${created.status} ${await created.text()}`);
  const { session } = await created.json() as { session: { id: string } };
  const sandboxId = `sbx-${session.id}`;
  await sessions.setRuntime(session.id, { currentSandboxId: sandboxId });
  const bridgeToken = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
  await store.putSandboxToken({
    hash: await hashToken(bridgeToken), userId: ALICE, sandboxId, parentHash: null,
    createdAt: new Date().toISOString(), revokedAt: null,
  });
  const bridge = new FakeBridge(service.fetch, session.id, bridgeToken);
  await bridge.connect();

  const streamAbort = new AbortController();
  let firstFrame = false;
  const response = await call("GET", `/v1/sessions/${session.id}/stream`, userToken, undefined, streamAbort.signal);
  if (response.status !== 200) throw new Error(`session stream failed: ${response.status}`);
  const streamDone = readSse(response, () => { firstFrame = true; }, streamAbort.signal);
  const firstFrameDeadline = Date.now() + 5000;
  while (!firstFrame && Date.now() < firstFrameDeadline) await Bun.sleep(5);
  if (!firstFrame) throw new Error("session stream did not send its initial frame");

  const batchSize = 500;
  for (const target of [1000, 10_000, 50_000]) {
    for (let start = bridge.bridgeSeq; start < target;) {
      const count = Math.min(batchSize, target - start);
      // Small, durable events plus occasional transcript items measure event and stream retention without dominated FTS work.
      const events: AdapterEvent[] = Array.from({ length: count }, (_, offset) => {
        const index = start + offset + 1;
        if (index % 100 === 0) {
          return { type: "item.upsert", item: { kind: "assistant_message", id: `m${index}`, text: `transcript item ${index}` } };
        }
        return { type: "turn.started", turnId: `turn-${index}`, origin: "agent" };
      });
      await bridge.emit(events);
      start += count;
    }
    sample(`${target} events`);
  }

  streamAbort.abort();
  await streamDone;
  bridge.disconnect();
  await Bun.sleep(25);
  sample("streams closed");
  await store.close();
} finally {
  cleanup();
}
