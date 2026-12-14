import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Handoff, type Lock, type Replica } from "@sand/handoff/handoff.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { openDatabase, SqliteStore, type DatabaseSource } from "../src/control/store.ts";

/**
 * A request that got the writer database from `handoff.write()` just before the write gate closes (the role request
 * of a different copy) runs its statement after the gate. bun:sqlite then throws SQLITE_READONLY. The request must get
 * the answer of a write during a handoff (503 with Retry-After), not a 500. The test waits for log lines and for its
 * own promises, not for time.
 */

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the folder of a database that a failed test did not close stays. The failure is in the test.
    }
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

test("a write that got the writer database just before the write gate of a role request gets 503 with Retry-After, not a 500 from SQLite", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  const verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  const token = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: `${ALICE}@test` })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

  // Substitutes for the blob lease and Litestream. The last sync waits for the test, thus the writer database stays
  // open (with its gate closed) while the request runs its statement.
  let requestCount = 0;
  const lock: Lock = {
    acquire: async () => true,
    renew: async () => {},
    release: async () => {},
    nextEpoch: async () => 1,
    request: async () => {
      requestCount++;
    },
    requests: async () => String(requestCount),
  };
  const lastSync = deferred();
  const replica: Replica<Database> = {
    exists: async () => true,
    openReader: async () => new Database(":memory:"),
    restore: async () => {},
    replicate: () => {
      const exited = deferred();
      return {
        exited: exited.promise,
        stop: async () => {
          await lastSync.promise;
          exited.resolve();
        },
        kill: () => exited.resolve(),
      };
    },
  };
  const waiters: { text: string; resolve: () => void }[] = [];
  const logged = (text: string) => {
    const wait = deferred();
    waiters.push({ text, resolve: wait.resolve });
    return wait.promise;
  };
  const dir = mkdtempSync(join(tmpdir(), "sand-gate-request-"));
  dirs.push(dir);
  // The wiring of serve.ts (openStore): the real writer database of the store, the default write gate.
  const handoff = new Handoff<Database>({
    lock,
    replica,
    path: join(dir, "control.db"),
    openWriter: openDatabase,
    checkMs: 1,
    holdMs: 60_000,
    log: (message) => {
      for (const waiter of [...waiters]) {
        if (!message.includes(waiter.text)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    },
  });
  const isWriter = new Promise<void>((resolve) => handoff.onWriter(resolve));
  await handoff.start();
  await isWriter;

  // The window: write() gave the writer database, then a different copy asks for the role and the gate closes, then
  // the statement runs.
  const got = deferred();
  const gateClosed = logged("the write gate is closed");
  const source: DatabaseSource = {
    read: () => handoff.read(),
    write: async () => {
      const db = await handoff.write();
      got.resolve();
      await gateClosed;
      return db;
    },
  };
  const service = new ControlPlane({
    store: new SqliteStore(source),
    allowedUsers: new Set([ALICE]),
    verifier,
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
  });

  try {
    // The first request of a person writes the user (upsertUser in authenticate).
    const pending = service.fetch(new Request("http://control.test/v1/sandboxes", { headers: { authorization: `Bearer ${token}` } }));
    await got.promise;
    requestCount++;
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(await response.json()).toMatchObject({ error: { code: "unavailable" } });
    // The statement did not commit: the gate refused it.
    expect(handoff.read().query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  } finally {
    lastSync.resolve();
    await handoff.close();
  }
});
