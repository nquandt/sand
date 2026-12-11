import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { NativeMirror, type PutFile } from "../src/bridge/mirror.ts";
import { Spool } from "../src/bridge/spool.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { DirSessionFiles, FileOffsetConflict, validFileKey, type SessionFileStore } from "../src/control/session-files.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const HASH = "a".repeat(64);

const folders: string[] = [];
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "sand-files-"));
  folders.push(path);
  return path;
}
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);
async function text(stream: ReadableStream<Uint8Array> | null): Promise<string | null> {
  return stream ? new Response(stream).text() : null;
}

describe("file keys", () => {
  test("only known areas and safe relative segments", () => {
    expect(validFileKey("native/.omp/agent/sessions/x/1_a.jsonl")).toBe(true);
    expect(validFileKey(`objects/${HASH}`)).toBe(true);
    expect(validFileKey("native")).toBe(false);
    expect(validFileKey("other/file")).toBe(false);
    expect(validFileKey("native/../etc/passwd")).toBe(false);
    expect(validFileKey("native/./x")).toBe(false);
    expect(validFileKey("native//x")).toBe(false);
    expect(validFileKey("native/a b")).toBe(false);
    expect(validFileKey("objects/ABC")).toBe(false);
    expect(validFileKey(`objects/${HASH}/x`)).toBe(false);
  });
});

describe("DirSessionFiles", () => {
  test("appends only at the end; offset 0 starts again; list, read, remove", async () => {
    const files = new DirSessionFiles(folder());
    expect(await files.write("s1", "native/a.jsonl", 0, bytes("one\n"))).toBe(4);
    expect(await files.write("s1", "native/a.jsonl", 4, bytes("two\n"))).toBe(8);
    // A retry of the same part gets the conflict with the size of the store.
    const conflict = await files.write("s1", "native/a.jsonl", 4, bytes("two\n")).catch((error) => error);
    expect(conflict).toBeInstanceOf(FileOffsetConflict);
    expect((conflict as FileOffsetConflict).size).toBe(8);
    expect(await text(await files.read("s1", "native/a.jsonl"))).toBe("one\ntwo\n");
    await files.write("s1", `objects/${HASH}`, 0, bytes("x"));
    expect(await files.list("s1")).toEqual([
      { key: "native/a.jsonl", size: 8 },
      { key: `objects/${HASH}`, size: 1 },
    ]);
    expect(await files.write("s1", "native/a.jsonl", 0, bytes("new\n"))).toBe(4);
    expect(await text(await files.read("s1", "native/a.jsonl"))).toBe("new\n");
    expect(await files.read("s1", "native/none.jsonl")).toBeNull();
    expect(await files.list("s2")).toEqual([]);
    await files.remove("s1");
    expect(await files.list("s1")).toEqual([]);
  });

  test("refuses bad keys and session IDs", async () => {
    const files = new DirSessionFiles(folder());
    await expect(files.write("s1", "native/../x", 0, bytes("x"))).rejects.toThrow();
    await expect(files.write("../s1", "native/x", 0, bytes("x"))).rejects.toThrow();
  });
});

describe("bridge file route", () => {
  let verifier: EntraVerifier;
  let userToken: (oid: string) => Promise<string>;
  let store: SqliteStore;
  let sessions: SessionStore;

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

  beforeEach(async () => {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
  });

  async function setup(sessionFiles?: SessionFileStore, filesMaxBytes?: number) {
    const service = new ControlPlane({
      store, sessions, allowedUsers: new Set([ALICE]), verifier, providers: [],
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      sessionStreams: { heartbeatMs: 50, ...(filesMaxBytes ? { filesMaxBytes } : {}) },
      ...(sessionFiles ? { sessionFiles } : {}),
    });
    const alice = await userToken(ALICE);
    const created = await service.fetch(new Request("http://control.test/v1/sessions", {
      method: "POST", headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" },
      body: JSON.stringify({ harness: "fake", backend: "docker", title: "t" }),
    }));
    expect(created.status).toBe(201);
    const id = ((await created.json()) as any).session.id as string;
    const tokenFor = async (sandboxId: string) => {
      await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
      const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
      await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
      return token;
    };
    await sessions.setRuntime(id, { currentSandboxId: "sbx-1" });
    const token = await tokenFor("sbx-1");
    const put = async (key: string, offset: number, body: string, as = token) => {
      const response = await service.fetch(new Request(
        `http://control.test/bridge/v1/sessions/${id}/files?key=${encodeURIComponent(key)}&offset=${offset}`,
        { method: "PUT", headers: { authorization: `Bearer ${as}`, "content-type": "application/octet-stream" }, body },
      ));
      return { status: response.status, body: (await response.json()) as any };
    };
    return { service, id, token, tokenFor, put };
  }

  test("writes parts, answers a wrong offset with 409 and the size", async () => {
    const files = new DirSessionFiles(folder());
    const { id, put } = await setup(files);
    expect(await put("native/s.jsonl", 0, "one\n")).toEqual({ status: 200, body: { size: 4 } });
    expect(await put("native/s.jsonl", 4, "two\n")).toEqual({ status: 200, body: { size: 8 } });
    const conflict = await put("native/s.jsonl", 2, "x");
    expect(conflict.status).toBe(409);
    expect(conflict.body.size).toBe(8);
    expect(conflict.body.error.code).toBe("conflict");
    expect(await text(await files.read(id, "native/s.jsonl"))).toBe("one\ntwo\n");
    expect((await put("native/../x", 0, "x")).status).toBe(400);
    expect((await put("native/x", -1, "x")).status).toBe(400);
  });

  test("only the current sandbox of the session can write", async () => {
    const { id, tokenFor, put } = await setup(new DirSessionFiles(folder()));
    const other = await tokenFor("sbx-2");
    expect((await put("native/s.jsonl", 0, "x", other)).status).toBe(404);
    // After a move, the old sandbox cannot write.
    const moved = await tokenFor("sbx-1");
    await sessions.setRuntime(id, { currentSandboxId: "sbx-2" });
    expect((await put("native/s.jsonl", 0, "x", moved)).status).toBe(404);
    expect((await put("native/s.jsonl", 0, "x", other)).status).toBe(200);
  });

  test("a quota for each session", async () => {
    const { put } = await setup(new DirSessionFiles(folder()), 10);
    expect((await put("native/a.jsonl", 0, "12345678")).status).toBe(200);
    expect((await put("native/b.jsonl", 0, "123")).status).toBe(413);
    // Starting a file again does not count its old size.
    expect((await put("native/a.jsonl", 0, "1234567890")).status).toBe(200);
  });

  test("501 without a file store", async () => {
    const { put } = await setup();
    expect((await put("native/s.jsonl", 0, "x")).status).toBe(501);
  });
});

describe("NativeMirror", () => {
  /** A put on a folder store, as the route does it. */
  function storePut(files: DirSessionFiles, sessionId = "s1"): { put: PutFile; calls: Array<[string, number, number]> } {
    const calls: Array<[string, number, number]> = [];
    const put: PutFile = async (key, offset, data) => {
      calls.push([key, offset, data.length]);
      try {
        return { status: 200, size: await files.write(sessionId, key, offset, data) };
      } catch (error) {
        if (error instanceof FileOffsetConflict) return { status: 409, size: error.size };
        throw error;
      }
    };
    return { put, calls };
  }

  function layout() {
    const home = folder();
    const state = folder();
    const sessionDir = join(home, ".omp", "agent", "sessions", "-workspace");
    mkdirSync(join(sessionDir, "1_abc", "blobs"), { recursive: true });
    const sessionFile = join(sessionDir, "1_abc.jsonl");
    return { home, state, sessionFile, artifact: join(sessionDir, "1_abc", "blobs", "b1") };
  }

  test("sends only new bytes of a .jsonl file and changed files as objects", async () => {
    const { home, state, sessionFile, artifact } = layout();
    const files = new DirSessionFiles(folder());
    const { put, calls } = storePut(files);
    writeFileSync(sessionFile, "line1\n");
    writeFileSync(artifact, "blob-v1");
    // One file time for both versions of the artifact: a write within one tick of the clock of the kernel keeps it.
    const tick = new Date();
    utimesSync(artifact, tick, tick);
    const options = { home, roots: () => [sessionFile, sessionFile.slice(0, -6)], put, statePath: join(state, "mirror.json"), partBytes: 4 };
    const mirror = new NativeMirror(options);
    await mirror.sync();
    const key = "native/.omp/agent/sessions/-workspace/1_abc.jsonl";
    expect(await text(await files.read("s1", key))).toBe("line1\n");
    const v1 = createHash("sha256").update("blob-v1").digest("hex");
    expect(await text(await files.read("s1", `objects/${v1}`))).toBe("blob-v1");

    appendFileSync(sessionFile, "line2\n");
    calls.length = 0;
    // A new mirror reads the state file: a bridge restart does not send the old bytes again.
    await new NativeMirror(options).sync();
    expect(calls.every(([k, offset]) => k === key && offset >= 6)).toBe(true);
    expect(await text(await files.read("s1", key))).toBe("line1\nline2\n");

    writeFileSync(artifact, "blob-v2");
    utimesSync(artifact, tick, tick);
    await mirror.sync();
    const v2 = createHash("sha256").update("blob-v2").digest("hex");
    expect(await text(await files.read("s1", `objects/${v2}`))).toBe("blob-v2");
    // The old object stays: an older checkpoint can name it.
    expect(await text(await files.read("s1", `objects/${v1}`))).toBe("blob-v1");
  });

  test("continues at the size of the store after a conflict", async () => {
    const { home, state, sessionFile } = layout();
    const files = new DirSessionFiles(folder());
    const { put } = storePut(files);
    writeFileSync(sessionFile, "line1\nline2\n");
    const key = "native/.omp/agent/sessions/-workspace/1_abc.jsonl";
    // The store has the first line from an earlier bridge whose state file is gone.
    await files.write("s1", key, 0, bytes("line1\n"));
    writeFileSync(join(state, "mirror.json"), JSON.stringify({ files: { [key.slice(7)]: { size: 3, mtimeMs: 0 } } }));
    await new NativeMirror({ home, roots: () => [sessionFile], put, statePath: join(state, "mirror.json") }).sync();
    expect(await text(await files.read("s1", key))).toBe("line1\nline2\n");
  });

  test("a file that became smaller starts again", async () => {
    const { home, state, sessionFile } = layout();
    const files = new DirSessionFiles(folder());
    const { put } = storePut(files);
    writeFileSync(sessionFile, "a long first version\n");
    const mirror = new NativeMirror({ home, roots: () => [sessionFile], put, statePath: join(state, "mirror.json") });
    await mirror.sync();
    writeFileSync(sessionFile, "short\n");
    await mirror.sync();
    expect(await text(await files.read("s1", "native/.omp/agent/sessions/-workspace/1_abc.jsonl"))).toBe("short\n");
  });

  test("stops on 501 and skips files outside home", async () => {
    const { home, state, sessionFile } = layout();
    writeFileSync(sessionFile, "x\n");
    const outside = join(folder(), "outside.jsonl");
    writeFileSync(outside, "x\n");
    const keys: string[] = [];
    const mirror = new NativeMirror({
      home, roots: () => [outside, sessionFile], statePath: join(state, "mirror.json"), log: () => {},
      put: async (key) => (keys.push(key), { status: 501 }),
    });
    await mirror.sync();
    expect(mirror.enabled).toBe(false);
    expect(keys).toEqual(["native/.omp/agent/sessions/-workspace/1_abc.jsonl"]);
    await mirror.sync();
    expect(keys.length).toBe(1);
  });

  test("a failure keeps the state; the next sync sends the rest", async () => {
    const { home, state, sessionFile } = layout();
    const files = new DirSessionFiles(folder());
    const real = storePut(files).put;
    let fail = true;
    writeFileSync(sessionFile, "line1\n");
    const mirror = new NativeMirror({
      home, roots: () => [sessionFile], statePath: join(state, "mirror.json"), log: () => {},
      put: async (key, offset, data) => (fail ? { status: 503 } : real(key, offset, data)),
    });
    await mirror.sync();
    expect(existsSync(join(state, "mirror.json"))).toBe(false);
    fail = false;
    await mirror.sync();
    expect(await text(await files.read("s1", "native/.omp/agent/sessions/-workspace/1_abc.jsonl"))).toBe("line1\n");
  });
});

describe("Spool.adopt", () => {
  test("a new spool continues after the events that the control plane has", () => {
    const spool = Spool.open(folder());
    spool.add([{ promptId: "p1", event: { type: "turn.started", turnId: "t1", origin: "prompt" } }]);
    expect(spool.bridgeSeq).toBe(1);
    spool.adopt(40);
    expect(spool.bridgeSeq).toBe(41);
    expect(spool.entries.map((entry) => entry.bridgeSeq)).toEqual([41]);
    spool.ack(40);
    expect(spool.entries.length).toBe(1);
    const again = Spool.open(spool.folder);
    expect(again.bridgeSeq).toBe(41);
    expect(again.entries.map((entry) => entry.bridgeSeq)).toEqual([41]);
    // An older ack changes nothing.
    again.adopt(10);
    expect(again.bridgeSeq).toBe(41);
  });
});
