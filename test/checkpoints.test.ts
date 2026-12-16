import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { readFileSync, statSync } from "node:fs";
import { Checkpointer, isSecretName, withoutCredentials } from "../src/bridge/checkpoint.ts";
import { restore, writeBody } from "../src/bridge/restore.ts";
import { type CheckpointManifest, RestorePlan } from "../src/contract/session.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer, type Sealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { DirSessionFiles } from "../src/control/session-files.ts";
import { sealContext } from "../src/control/sessions/api.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// Real `git` and `sand` processes: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

const folders: string[] = [];
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "sand-ckp-"));
  folders.push(path);
  return path;
}
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function manifest(part: Partial<CheckpointManifest> = {}): CheckpointManifest {
  return {
    version: 1, at: new Date().toISOString(), bridgeSeq: 0, native: [], repos: [], files: [], excluded: [], excludedMore: 0,
    rebuildable: [], harnessVersion: null, image: null, ...part,
  };
}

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

async function setup(options: { sealer?: Sealer | null; filesMaxBytes?: number } = {}) {
  const files = new DirSessionFiles(folder());
  const sealer = options.sealer === undefined ? await AesSealer.fromBase64(AesSealer.newKey()) : options.sealer;
  const service = new ControlPlane({
    store, sessions, allowedUsers: new Set([ALICE]), verifier, providers: [],
    sealer: sealer ?? (undefined as unknown as Sealer), // a control plane without a seal key
    sessionStreams: { heartbeatMs: 50, ...(options.filesMaxBytes ? { filesMaxBytes: options.filesMaxBytes } : {}) },
    sessionFiles: files,
  });
  const alice = await userToken(ALICE);
  const created = await service.fetch(new Request("http://control.test/v1/sessions", {
    method: "POST", headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" },
    body: JSON.stringify({ harness: "fake", backend: "docker", title: "t" }),
  }));
  expect(created.status).toBe(201);
  const id = ((await created.json()) as any).session.id as string;
  await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
  const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
  await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId: "sbx-1", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
  await sessions.setRuntime(id, { currentSandboxId: "sbx-1" });
  const put = async (key: string, offset: number, body: Uint8Array | string, total?: number) => {
    const response = await service.fetch(new Request(
      `http://control.test/bridge/v1/sessions/${id}/files?key=${encodeURIComponent(key)}&offset=${offset}${total === undefined ? "" : `&total=${total}`}`,
      { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body },
    ));
    const json = (await response.json()) as any;
    return { status: response.status, size: typeof json?.size === "number" ? json.size : undefined, body: json };
  };
  const post = async (body: CheckpointManifest) => {
    const response = await service.fetch(new Request(`http://control.test/bridge/v1/sessions/${id}/checkpoints`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: (await response.json()) as any };
  };
  const owner = async (path: string) => {
    const response = await service.fetch(new Request(`http://control.test/v1/sessions/${id}${path}`, { headers: { authorization: `Bearer ${alice}` } }));
    return { status: response.status, body: (await response.json()) as any };
  };
  const bridgeGet = (path: string) =>
    service.fetch(new Request(`http://control.test/bridge/v1/sessions/${id}/${path}`, { headers: { authorization: `Bearer ${token}` } }));
  return { service, files, sealer, id, put, post, owner, bridgeGet };
}

describe("sealed files", () => {
  test("the store keeps a secret file sealed; the body must match the key", async () => {
    const { files, sealer, id, put } = await setup();
    const secret = "TOKEN=abc\n";
    const key = `sealed/${sha(secret)}`;
    expect((await put(key, 0, secret)).status).toBe(200);
    const stored = await new Response(await files.read(id, key)).text();
    expect(stored).not.toContain("TOKEN");
    const opened = await sealer!.open(stored, sealContext({ ownerUserId: ALICE, id }, sha(secret)));
    expect(Buffer.from(opened, "base64").toString()).toBe(secret);
    // A second upload of the same file writes nothing.
    expect((await put(key, 0, secret)).status).toBe(200);
    expect((await put(`sealed/${sha("other")}`, 0, secret)).status).toBe(400);
    expect((await put(key, 5, secret)).status).toBe(400);
  });

  test("501 without a seal key", async () => {
    const { put } = await setup({ sealer: null });
    expect((await put(`sealed/${sha("x")}`, 0, "x")).status).toBe(501);
  });
});

describe("objects with a total", () => {
  test("a retry of a stored object does not truncate it", async () => {
    const { files, id, put } = await setup();
    const key = `objects/${sha("abcdef")}`;
    expect((await put(key, 0, "abc", 6)).status).toBe(200);
    expect((await put(key, 3, "def")).status).toBe(200);
    // The first part again, with the full size: the store has it, so it writes nothing.
    expect(await put(key, 0, "abc", 6)).toMatchObject({ status: 200, size: 6 });
    expect(await new Response(await files.read(id, key)).text()).toBe("abcdef");
    expect((await put(key, 0, "abc", -1)).status).toBe(400);
  });
});

describe("checkpoint route", () => {
  test("refuses a checkpoint before the events and with missing files; then stores it", async () => {
    const { put, post, owner } = await setup();
    const data = "hello\n";
    const file = { path: "notes.txt", hash: sha(data), size: data.length, mode: 0o644, secret: false };
    const early = await post(manifest({ bridgeSeq: 3, files: [file] }));
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("events_pending");
    const missing = await post(manifest({ files: [file], native: [{ path: ".omp/a.jsonl", size: 10 }] }));
    expect(missing.status).toBe(409);
    expect(missing.body.error.code).toBe("missing_files");
    expect(missing.body.missing.sort()).toEqual([`objects/${file.hash}`, "native/.omp/a.jsonl"].sort());
    expect((await put(`objects/${file.hash}`, 0, data)).status).toBe(200);
    expect((await put("native/.omp/a.jsonl", 0, "0123456789AB")).status).toBe(200);
    const saved = await post(manifest({ files: [file], native: [{ path: ".omp/a.jsonl", size: 10 }] }));
    expect(saved.status).toBe(200);
    expect(saved.body.id).toStartWith("ckp_");
    const list = await owner("/checkpoints");
    expect(list.status).toBe(200);
    expect(list.body.checkpoints).toHaveLength(1);
    expect(list.body.checkpoints[0]).toMatchObject({ id: saved.body.id, sandboxId: "sbx-1", files: 1, repos: 0, excluded: 0 });
    const session = await owner("");
    expect(session.body.session.savedAt).toBe(saved.body.at);
  });

  test("a bad manifest gets 400", async () => {
    const { post } = await setup();
    const bad = manifest({ files: [{ path: "../x", hash: sha("x"), size: 1, mode: 0o644, secret: false }] });
    expect((await post(bad)).status).toBe(400);
  });
});

describe("Checkpointer", () => {
  function git(dir: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: dir });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString();
  }

  // Each `git` is a process: on a busy Windows machine one takes about 0.1 s, and a test with tens of them ran into the
  // test timeout. Thus the Git work of a test is only what it checks: the workspaces are made once (Git), and each test
  // gets a copy (file system only).
  const templates = { full: "", oneRepo: "" };
  beforeAll(() => {
    templates.full = mkdtempSync(join(tmpdir(), "sand-ckp-template-"));
    makeWorkspace(templates.full);
    // The same with no nested repository (it is untracked in app/: a removal leaves app/ as it is).
    templates.oneRepo = mkdtempSync(join(tmpdir(), "sand-ckp-template-"));
    cpSync(templates.full, templates.oneRepo, { recursive: true });
    rmSync(join(templates.oneRepo, "app", "vendor"), { recursive: true, force: true });
  });
  afterAll(() => {
    for (const path of Object.values(templates)) if (path) rmSync(path, { recursive: true, force: true });
  });

  function workspace(kind: keyof typeof templates = "full") {
    const ws = folder();
    cpSync(templates[kind], ws, { recursive: true });
    return { ws, repo: join(ws, "app"), nested: join(ws, "app", "vendor", "lib") };
  }

  function makeWorkspace(ws: string) {
    const repo = join(ws, "app");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\nlocal.db\n");
    writeFileSync(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    git(repo, "remote", "add", "origin", "https://user:secret@example.com/o/r.git");
    // The work in progress: a change, a staged file, an untracked file, ignored files, a secret, a nested repository.
    writeFileSync(join(repo, "tracked.txt"), "one\ntwo\n");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    writeFileSync(join(repo, ".env"), "KEY=value\n");
    writeFileSync(join(repo, "local.db"), "db");
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "i.js"), "x");
    const nested = join(repo, "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q");
    writeFileSync(join(nested, "lib.txt"), "lib\n");
    // A file outside a repository and a big file.
    writeFileSync(join(ws, "scratch.md"), "notes\n");
    writeFileSync(join(ws, "big.bin"), new Uint8Array(2048));
  }

  async function checkpointer(ws: string, api: Awaited<ReturnType<typeof setup>>) {
    const state = folder();
    const temp = join(state, "tmp");
    mkdirSync(temp);
    const logs: string[] = [];
    const make = () => new Checkpointer({
      workspace: ws, put: api.put, post: api.post, bridgeSeq: () => 0, statePath: join(state, "checkpoint.json"), tempDir: temp,
      log: (line) => logs.push(line), limits: { fileBytes: 1024 }, eventWaitMs: 1, eventWaitTries: 2,
    });
    return { make, logs, state };
  }

  test("keeps the Git state, the files outside Git, and the secrets; the bundle restores the work", async () => {
    const { ws, repo } = workspace();
    const api = await setup();
    const { make } = await checkpointer(ws, api);
    const result = await make().run();
    expect(result?.id).toStartWith("ckp_");
    const list = await api.owner("/checkpoints");
    expect(list.body.checkpoints).toHaveLength(1);
    const latest = await sessions.latestCheckpoint(api.id);
    const saved = latest!.manifest as CheckpointManifest;
    expect(saved.repos.map((r) => r.path).sort()).toEqual(["app", "app/vendor/lib"]);
    const app = saved.repos.find((r) => r.path === "app")!;
    expect(app.ref).toBe("refs/heads/main");
    expect(app.remotes).toEqual([{ name: "origin", url: "https://example.com/o/r.git" }]);
    expect(app.index).not.toBeNull();
    const paths = saved.files.map((f) => `${f.path}${f.secret ? " (secret)" : ""}`).sort();
    expect(paths).toEqual(["app/.env (secret)", "app/local.db", "scratch.md"]);
    expect(saved.excluded).toEqual([{ path: "big.bin", size: 2048, reason: "too_large" }]);
    expect(saved.rebuildable).toEqual(["app/node_modules"]);
    // The real repository did not change.
    expect(git(repo, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual(["A  staged.txt", " M tracked.txt", "?? untracked.txt", "?? vendor/"].sort());
    // The bundle has the WIP commit with the work, and no secret.
    const bundle = join(folder(), "b.bundle");
    writeFileSync(bundle, new Uint8Array(await new Response(await api.files.read(api.id, `objects/${app.bundle}`)).arrayBuffer()));
    const clone = join(folder(), "clone");
    git(folder(), "clone", "-q", bundle, clone);
    git(clone, "fetch", "-q", bundle, "refs/sand/wip");
    expect(git(clone, "show", `${app.wip}:tracked.txt`)).toBe("one\ntwo\n");
    expect(git(clone, "show", `${app.wip}:untracked.txt`)).toBe("new\n");
    expect(git(clone, "show", `${app.wip}:staged.txt`)).toBe("staged\n");
    expect(git(clone, "ls-tree", "-r", "--name-only", app.wip)).not.toContain(".env");
    expect(git(clone, "ls-tree", "-r", "--name-only", app.wip)).not.toContain("vendor");
    // The nested repository has no commit. Its WIP commit has its file.
    const lib = saved.repos.find((r) => r.path === "app/vendor/lib")!;
    expect(lib.head).toBeNull();
    const libBundle = join(folder(), "l.bundle");
    writeFileSync(libBundle, new Uint8Array(await new Response(await api.files.read(api.id, `objects/${lib.bundle}`)).arrayBuffer()));
    const libClone = folder();
    git(libClone, "init", "-q");
    git(libClone, "fetch", "-q", libBundle, "refs/sand/wip");
    expect(git(libClone, "show", "FETCH_HEAD:lib.txt")).toBe("lib\n");
  });

  test("a second checkpoint sends nothing new; a new instance reads the state", async () => {
    // One repository (its bundle, its index, a secret, an ignored file) and files outside Git.
    const { ws } = workspace("oneRepo");
    const api = await setup();
    const puts: string[] = [];
    const counted = { ...api, put: async (key: string, offset: number, data: Uint8Array | string, total?: number) => (puts.push(key), api.put(key, offset, data, total)) };
    const { make } = await checkpointer(ws, counted);
    await make().run();
    const first = puts.length;
    expect(first).toBeGreaterThan(0);
    // A new instance with one changed file: it sends only that file, not the repository or the other files again.
    writeFileSync(join(ws, "scratch.md"), "changed\n");
    expect(await make().run()).not.toBeNull();
    expect(puts.slice(first)).toEqual([`objects/${sha("changed\n")}`]);
  });

  test("a file written again with the same size and file time names the new object", async () => {
    // No repository: the test checks the files, and Git is not needed.
    const ws = folder();
    const file = join(ws, "scratch.md");
    // One file time for both versions: a write within one tick of the clock of the kernel keeps it. The time is not
    // older than RACY_MS at either stat (here: in the future), as for two writes in one tick: the cache must not trust
    // it, also when the setup below is slow (a time of "now" became trusted on a slow runner).
    const tick = new Date(Date.now() + 10 * 60_000);
    writeFileSync(file, "notes-1\n");
    utimesSync(file, tick, tick);
    const api = await setup();
    const { make } = await checkpointer(ws, api);
    const checkpoints = make();
    expect(await checkpoints.run()).not.toBeNull();
    writeFileSync(file, "notes-2\n");
    utimesSync(file, tick, tick);
    expect(await checkpoints.run()).not.toBeNull();
    const saved = (await sessions.latestCheckpoint(api.id))!.manifest as CheckpointManifest;
    expect(saved.files.map((f) => [f.path, f.hash])).toEqual([["scratch.md", sha("notes-2\n")]]);
    expect(await new Response(await api.files.read(api.id, `objects/${sha("notes-2\n")}`)).text()).toBe("notes-2\n");
  });

  test("without a seal key a secret file is excluded; missing_files forgets the known keys", async () => {
    // No repository: the test checks the files, and Git is not needed.
    const ws = folder();
    writeFileSync(join(ws, ".env"), "KEY=value\n");
    writeFileSync(join(ws, "scratch.md"), "notes\n");
    const api = await setup({ sealer: null });
    const { make } = await checkpointer(ws, api);
    await make().run();
    const saved = (await sessions.latestCheckpoint(api.id))!.manifest as CheckpointManifest;
    expect(saved.excluded).toContainEqual({ path: ".env", size: 10, reason: "no_seal_key" });
    expect(saved.files.map((file) => file.path)).toEqual(["scratch.md"]);
    // The store loses its files: the next checkpoint fails once, then sends all files again.
    await api.files.remove(api.id);
    (api.service as any).sessionApi?.fileSizes?.clear?.();
    const checkpoints = make();
    const failed = await checkpoints.run().catch((error) => error);
    expect(String(failed)).toContain("missing_files");
    expect(await checkpoints.run()).not.toBeNull();
  });

  test("withoutCredentials and isSecretName", () => {
    expect(withoutCredentials("https://x:y@host/p")).toBe("https://host/p");
    expect(withoutCredentials("git@github.com:o/r.git")).toBe("git@github.com:o/r.git");
    expect(isSecretName(".env")).toBe(true);
    expect(isSecretName(".env.local")).toBe(true);
    expect(isSecretName("id_rsa")).toBe(true);
    expect(isSecretName("server.pem")).toBe(true);
    expect(isSecretName("env.ts")).toBe(false);
  });
});

describe("restore", () => {
  function git(dir: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: dir });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString();
  }
  const status = (dir: string) => git(dir, "status", "--porcelain").split("\n").filter(Boolean).sort();

  async function planOf(api: Awaited<ReturnType<typeof setup>>) {
    const response = await api.bridgeGet("restore");
    expect(response.status).toBe(200);
    return RestorePlan.parse(await response.json());
  }
  const download = (api: Awaited<ReturnType<typeof setup>>) => async (key: string, dest: string) => {
    const response = await api.bridgeGet(`files?key=${encodeURIComponent(key)}`);
    if (response.status === 404) return false;
    expect(response.status).toBe(200);
    await writeBody(response, dest);
    return true;
  };

  test("a checkpoint restores into an empty workspace: Git state, index, files, secrets; the note lists the gaps", async () => {
    // A remote with history: the bundle excludes the remote-tracking commits, thus the restore fetches them.
    const remote = folder();
    git(remote, "init", "-q", "--bare");
    const ws = folder();
    const repo = join(ws, "app");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
    writeFileSync(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "-u", "origin", "main");
    writeFileSync(join(repo, "local.txt"), "local\n");
    git(repo, "add", "local.txt");
    git(repo, "commit", "-q", "-m", "local commit");
    writeFileSync(join(repo, "tracked.txt"), "one\ntwo\n");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "staged.txt"), "staged\nand changed\n");
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    writeFileSync(join(repo, ".env"), "KEY=value\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "i.js"), "x");
    writeFileSync(join(ws, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(ws, "big.bin"), new Uint8Array(2048));
    const api = await setup();
    const state = folder();
    mkdirSync(join(state, "tmp"));
    const saved = await new Checkpointer({
      workspace: ws, put: api.put, post: api.post, bridgeSeq: () => 0, statePath: join(state, "checkpoint.json"), tempDir: join(state, "tmp"),
      limits: { fileBytes: 1024 }, eventWaitMs: 1, eventWaitTries: 2, image: () => "12",
    }).run();
    expect(saved).not.toBeNull();

    const plan = await planOf(api);
    expect(plan.checkpoint?.id).toBe(saved!.id);
    expect(plan.checkpoint?.manifest.repos[0]?.staged).toMatch(/^[0-9a-f]{40}$/);
    const ws2 = folder();
    const result = await restore({ workspace: ws2, home: folder(), tempDir: folder(), plan, download: download(api), image: "13" });
    expect(result.problems).toEqual([]);
    const repo2 = join(ws2, "app");
    expect(git(repo2, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
    expect(git(repo2, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
    expect(git(repo2, "rev-parse", "refs/remotes/origin/main")).toBe(git(repo, "rev-parse", "refs/remotes/origin/main"));
    expect(status(repo2)).toEqual(status(repo));
    expect(git(repo2, "diff", "--cached", "--name-only").trim()).toBe("staged.txt");
    expect(git(repo2, "show", ":staged.txt")).toBe("staged\n");
    expect(readFileSync(join(repo2, "staged.txt"), "utf8")).toBe("staged\nand changed\n");
    expect(readFileSync(join(repo2, ".env"), "utf8")).toBe("KEY=value\n");
    if (process.platform !== "win32") expect(statSync(join(ws2, "run.sh")).mode & 0o111).not.toBe(0);
    expect(git(repo2, "for-each-ref", "refs/sand")).toBe("");
    expect(result.note).toContain("big.bin (too_large)");
    expect(result.note).toContain("app/node_modules");
    expect(result.note).toContain("image recipe of this sandbox (13)");
  });

  test("the native files: an append file gets only the bytes of the checkpoint, at its local path", async () => {
    const home = folder();
    const plan = RestorePlan.parse({
      checkpoint: {
        id: "ckp_1", at: "2026-11-30T00:00:00Z", sandboxId: "sbx-0",
        manifest: {
          version: 1, at: "2026-11-30T00:00:00Z", bridgeSeq: 3, native: [{ path: "ckp_0/.omp/s.jsonl", size: 3, local: ".omp/s.jsonl" }],
          repos: [], files: [], excluded: [], rebuildable: [], harnessVersion: null,
        },
      },
      native: { harness: "omp", version: 1, data: {} }, toolsAfter: [{ itemId: "t1", name: "bash", status: "running" }], itemsAfter: 2,
    });
    const keys: string[] = [];
    const result = await restore({
      workspace: folder(), home, tempDir: folder(), plan, image: null,
      download: async (key, dest) => (keys.push(key), await Bun.write(dest, "abcdef"), true),
    });
    expect(keys).toEqual(["native/ckp_0/.omp/s.jsonl"]);
    expect(readFileSync(join(home, ".omp", "s.jsonl"), "utf8")).toBe("abc");
    expect(result.note).toContain("- bash (running)");
  });

  test("the plan lists the tool calls after the checkpoint; a sealed file comes back open", async () => {
    const api = await setup();
    const tool = (id: string, name: string, status: string) => ({ type: "item.upsert", item: { kind: "tool_call", id, name, status, detail: { kind: "other" } } });
    await sessions.bridgeEvents(api.id, [{ bridgeSeq: 1, event: tool("t1", "bash", "completed") }]);
    const secret = "TOKEN=abc\n";
    await api.put(`sealed/${sha(secret)}`, 0, secret);
    expect((await api.post(manifest({ bridgeSeq: 1 }))).status).toBe(200);
    await sessions.bridgeEvents(api.id, [{ bridgeSeq: 2, event: tool("t2", "edit", "running") }]);
    const plan = await planOf(api);
    expect(plan.toolsAfter).toEqual([{ itemId: "t2", name: "edit", status: "running" }]);
    expect(plan.itemsAfter).toBe(1);
    expect(await (await api.bridgeGet(`files?key=sealed/${sha(secret)}`)).text()).toBe(secret);
    expect((await api.bridgeGet(`files?key=objects/${"0".repeat(64)}`)).status).toBe(404);
  });

  test("the plan process counts the harness restarts that sent no hello (the item IDs)", async () => {
    const api = await setup();
    // The bridge started the harness again after a crash (process 2) in the same connection: no new hello.
    const message = (id: string) => ({ type: "item.upsert", item: { kind: "assistant_message", id, text: "x" } });
    await sessions.bridgeEvents(api.id, [{ bridgeSeq: 1, event: message("proc1/msg-1/1") }, { bridgeSeq: 2, event: message("proc12/msg-2/1") }]);
    expect((await planOf(api)).process).toBe(12);
  });

  test("the session config keeps all models of the harness, also the Claude 4.x models (a nudge, not a block)", async () => {
    const api = await setup();
    const models = [
      { id: "anthropic/claude-haiku-4-5", label: "Haiku 4.5" }, { id: "anthropic/claude-haiku-5-5", label: "Haiku 5.5" }, { id: "openai/gpt-6", label: "GPT 6" },
      { id: "anthropic/anthropic/claude-opus-4-8", label: "Opus 4.8" },
    ];
    await sessions.bridgeEvents(api.id, [{ bridgeSeq: 1, event: { type: "config.changed", config: { model: "anthropic/claude-haiku-5-5", models } } as { type: string }}]);
    const kept = models.map((m) => m.id);
    expect(((await sessions.config(api.id))?.models ?? []).map((m) => m.id)).toEqual(kept);
    const event = (await sessions.eventsAfter(api.id, 0)).find((e) => e.type === "config.changed") as any;
    expect(event.data.config.models.map((m: { id: string }) => m.id)).toEqual(kept);
  });
});

