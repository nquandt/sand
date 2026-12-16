/**
 * The bridge in a real Docker sandbox with the real omp (docs/ui-plan.md, phase 2).
 * Off by default. It runs only with SAND_BRIDGE_DOCKER_IMAGE: a local base image with the recipe 8 or later, for example
 *   docker build -f images/base/Dockerfile --build-arg SAND_IMAGE_VERSION=8 -t sand-base:bridge-test .
 *   SAND_BRIDGE_DOCKER_IMAGE=sand-base:bridge-test bun test test/bridge-docker.test.ts
 *
 * The control plane runs in this process on 127.0.0.1. The container reaches it at host.docker.internal.
 * The sandbox has no model login: the test makes a turn and expects an answer or a failed turn, and it records which.
 *
 * A real model turn: give SAND_BRIDGE_DOCKER_CONTAINER, a running sandbox that "sand chat" or "sand agent" prepared
 * (its models.yml points to the gateway of a control plane with a login). The test then keeps that models.yml,
 * changes only the token file of the bridge to the local control plane, does not remove the container, and expects
 * turn.completed. SAND_BRIDGE_DOCKER_MODEL gives the --model of omp, and SAND_BRIDGE_DOCKER_PROMPT the prompt (both optional).
 *
 * SAND_BRIDGE_DOCKER_BUNDLE=1 (an image of recipe 46 or later): the control plane has a release with the real bridge
 * bundle (as scripts/build-release.ts makes it). The test expects that sand-bridge-start downloads it and runs it on
 * the Bun of the image, and that a second call finds that bridge ("running").
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompModels } from "../src/client/gateway.ts";
import { BRIDGE_BUNDLE_FILE, BRIDGE_BUNDLE_MIN_IMAGE, BRIDGE_FILE, BRIDGE_MIN_IMAGE, type ReleaseManifest } from "../src/contract/release.ts";
import { DirReleases } from "../src/control/release.ts";
import { VERSION } from "../src/version.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { type SandboxEntry, SqliteStore } from "../src/control/store.ts";

const IMAGE = process.env.SAND_BRIDGE_DOCKER_IMAGE;
const REUSE = process.env.SAND_BRIDGE_DOCKER_CONTAINER;
const MODEL = process.env.SAND_BRIDGE_DOCKER_MODEL;
const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const SANDBOX = "sbx-bridge-docker";
const BUNDLE = process.env.SAND_BRIDGE_DOCKER_BUNDLE === "1";

/** A release folder with the real bridge bundle of this version. The compiled bridge is a stub: it is not used. */
async function bundleRelease(root: string): Promise<DirReleases> {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "src", "bridge", "main.ts")],
    target: "bun",
    minify: true,
    define: { "process.env.SAND_BRIDGE_VERSION": JSON.stringify(VERSION) },
  });
  expect(built.success).toBe(true);
  const bundle = new Uint8Array(await built.outputs[0]!.arrayBuffer());
  const sha = (data: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const folder = join(root, VERSION);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, BRIDGE_BUNDLE_FILE), bundle);
  writeFileSync(join(folder, BRIDGE_FILE), "stub");
  const manifest: ReleaseManifest = {
    schema: 1, version: VERSION, commit: null, builtAt: new Date().toISOString(), targets: {},
    bridge: {
      file: BRIDGE_FILE, sha256: sha("stub"), size: 4, minImage: BRIDGE_MIN_IMAGE,
      bundle: { file: BRIDGE_BUNDLE_FILE, sha256: sha(bundle), size: bundle.length, minImage: BRIDGE_BUNDLE_MIN_IMAGE },
    },
  };
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
  return new DirReleases(root);
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

async function until(check: () => Promise<boolean>, what: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(200);
  }
}

describe.skipIf(!IMAGE && !REUSE)("sand-bridge in a docker sandbox", () => {
  let server: ReturnType<typeof Bun.serve>;
  let sessions: SessionStore;
  let user: string;
  let container = "";
  let releaseRoot = "";

  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const verifier = new EntraVerifier(
      { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
      createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] }),
    );
    user = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime("30m")
      .sign(privateKey);
    const store = new SqliteStore();
    sessions = await sqliteSessionStore();
    if (BUNDLE) releaseRoot = mkdtempSync(join(tmpdir(), "sand-bridge-bundle-"));
    const service = new ControlPlane({
      store, sessions, allowedUsers: new Set([ALICE]), verifier, sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [],
      ...(BUNDLE ? { releases: await bundleRelease(releaseRoot) } : {}),
    });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => service.fetch(request) });
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    await store.putSandbox({
      userId: ALICE, sandboxId: SANDBOX, name: "bridge-docker", backend: "docker", location: "pc", endpoint: null, state: "running",
      command: ["omp"], cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
    } as SandboxEntry);
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId: SANDBOX, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });

    if (REUSE) container = REUSE;
    else {
      const started = await run("docker", "run", "-d", "--rm", "--add-host", "host.docker.internal:host-gateway", "--label", "sand.test=bridge", IMAGE!, "sleep", "infinity");
      expect(started.code).toBe(0);
      container = started.out;
    }
    const written = await run(
      "docker", "exec", container, "sh", "-c",
      `mkdir -p /state/home/.sand && printf '%s\\n%s\\n' "http://host.docker.internal:${server.port}" "${token}" > /state/home/.sand/token && chmod 600 /state/home/.sand/token`,
    );
    expect(written.code).toBe(0);
    // The same provider settings as `sand` writes (src/client/gateway.ts). The control plane has no login: the gateway refuses the model request.
    if (REUSE) return;
    const models = ompModels(`http://host.docker.internal:${server.port}`, token, ["anthropic"]);
    const settings = await run("docker", "exec", container, "sh", "-c", `mkdir -p /state/home/.omp/agent && printf '%s' '${models}' > /state/home/.omp/agent/models.yml`);
    expect(settings.code).toBe(0);
  }, 60_000);

  afterAll(async () => {
    if (process.env.SAND_BRIDGE_DOCKER_LOG && container) {
      console.log((await run("docker", "exec", container, "sh", "-c", "tail -n 60 /state/sand/bridge/*/bridge.log")).out);
    }
    if (container && !REUSE) await run("docker", "rm", "-f", container);
    server?.stop(true);
    if (releaseRoot) rmSync(releaseRoot, { recursive: true, force: true });
  });

  test("the bridge connects from the container, runs the real omp, and a turn ends", async () => {
    const created = await call("POST", "/v1/sessions", { harness: "omp", backend: "docker", sandboxId: SANDBOX, title: "docker bridge" });
    expect(created.status).toBe(201);
    const id = created.body.session.id as string;

    const started = await run("docker", "exec", container, "sand-bridge-start", id, "omp", "-", ...(MODEL ? ["--model", MODEL] : []));
    // "starting": a program of the release downloads in the background, and the bridge connects after it.
    expect(started.out).toMatch(/^start(ed|ing)$/);
    expect((await run("docker", "exec", container, "sand-bridge-start", id, "omp", "-")).out).toMatch(/^(running|starting)$/);

    await until(async () => (await call("GET", `/v1/sessions/${id}`)).body.bridge === true, "the bridge connects", 60_000);
    if (BUNDLE) {
      // The bundle of the release runs on the Bun of the image, and a second call finds it.
      const processes = await run("docker", "exec", container, "pgrep", "-af", `sand-bridge.js --session ${id}`);
      expect(processes.out.split("\n")).toHaveLength(1);
      expect(processes.out).toMatch(new RegExp(`^\\d+ bun \\S+/bridgejs-${VERSION.replaceAll(".", "\\.")}/sand-bridge\\.js --session ${id} `));
      expect((await run("docker", "exec", container, "sand-bridge-start", id, "omp", "-")).out).toBe("running");
    }
    // The real omp gives its native session after `ready`.
    await until(async () => (await call("GET", `/v1/sessions/${id}`)).body.session.native !== null, "the native session", 60_000);
    const snapshot = (await call("GET", `/v1/sessions/${id}`)).body;
    expect(snapshot.session.native.harness).toBe("omp");
    expect(snapshot.session.capabilities).toContain("prompt.steer");
    console.log(`native: ${JSON.stringify(snapshot.session.native)}`);

    const sent = await call("POST", `/v1/sessions/${id}/prompts`, { clientRequestId: `docker-${Date.now()}`, content: process.env.SAND_BRIDGE_DOCKER_PROMPT ?? "Say the word hello." });
    expect(sent.status).toBe(202);
    await until(async () => (await sessions.processingPrompt(id)) === null && (await sessions.queue(id)).length === 0, "the end of the turn", 120_000);
    const events = (await sessions.eventsAfter(id, 0, 100_000)).map((e) => ({ type: e.type, data: e.data as any }));
    const end = events.find((e) => ["turn.completed", "turn.failed", "turn.canceled"].includes(e.type));
    expect(end).toBeDefined();
    console.log(`end of the turn: ${end!.type} ${JSON.stringify(end!.data)}`);
    if (end!.type === "turn.failed") expect(end!.data.message).not.toContain("[object Object]");
    if (REUSE) expect(end!.type).toBe("turn.completed");
    const items = (await call("GET", `/v1/sessions/${id}/items?limit=100`)).body.items.map((entry: any) => entry.item);
    console.log(`items: ${JSON.stringify(items.map((item: any) => ({ kind: item.kind, text: item.text?.slice?.(0, 200), status: item.status, error: item.error })))}`);
    const log = await run("docker", "exec", container, "sh", "-c", `tail -n 20 /state/sand/bridge/${id}/bridge.log`);
    console.log(`bridge.log:\n${log.out}`);
  }, 300_000);
});
