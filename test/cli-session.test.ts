import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { Catalog } from "../src/engine/catalog.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore, type SandboxEntry } from "../src/control/store.ts";
import { Session as SessionSchema } from "../src/contract/session.ts";
import { FakeBridge } from "./fake-bridge.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
const homes: string[] = [];
const home = () => {
  const path = mkdtempSync(join(tmpdir(), "sand-cli-session-flow-"));
  homes.push(path);
  return path;
};

afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

test("sand send creates one chat session and reuses it for later prompts", async () => {
  const cliHome = home();
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "cli-session", alg: "RS256" }] }),
  );
  const store = new SqliteStore();
  const sessions = await sqliteSessionStore();
  const service = new ControlPlane({
    store,
    sessions,
    allowedUsers: new Set([ALICE]),
    verifier,
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
  });
  const token = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
    .setProtectedHeader({ alg: "RS256", kid: "cli-session" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
  const run = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, mainPath, ...args], {
      env: {
        ...process.env,
        SAND_HOME: cliHome,
        SAND_BACKEND: "fake",
        SAND_AZURE_SUBSCRIPTION: "",
        SAND_AZURE_RESOURCE_GROUP: "",
        SAND_AZURE_GROUP: "",
        SAND_AZURE_REGION: "",
        SAND_CONTROL_TOKEN: token,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  };

  expect((await run(["new", "demo", "--backend", "fake", "--harness", "omp"])).exitCode).toBe(0);
  const catalog = new Catalog(join(cliHome, "catalog.db"));
  const sandboxId = catalog.getByName("demo")!.id;
  catalog.close();
  await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
  await store.putSandbox({
    userId: ALICE,
    sandboxId,
    name: "demo",
    backend: "fake",
    location: "test",
    endpoint: null,
    state: "stopped",
    command: null,
    cloud: null,
    identity: null,
    credentialsOutside: false,
    updatedAt: new Date().toISOString(),
  } as SandboxEntry);

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => service.fetch(request) });
  try {
    if (server.port === undefined) throw new Error("the local control server did not bind a port");
    writeFileSync(join(cliHome, "config.json"), JSON.stringify({ control: { url: `http://127.0.0.1:${server.port}`, clientId: CLIENT } }));
    const first = await run(["send", "demo", "first prompt", "--max-time", "1s", "--json"]);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toContain("--max-time is enforced only while sand wait is running");
    const firstReceipt = z.object({ sessionId: z.string(), promptId: z.string() }).parse(JSON.parse(first.stdout));
    const catalogAfterSend = new Catalog(join(cliHome, "catalog.db"));
    const placementRef = catalogAfterSend.getByName("demo")!.placement!.ref;
    catalogAfterSend.close();
    const fakeState = z.object({
      sandboxes: z.record(z.string(), z.object({ files: z.record(z.string(), z.object({ data: z.string(), mode: z.number() })) })),
    }).parse(JSON.parse(readFileSync(join(cliHome, "fake-backend.json"), "utf8")));
    const tokenText = Buffer.from(fakeState.sandboxes[placementRef]!.files["/state/home/.sand/token"]!.data, "base64").toString();
    const sandboxToken = tokenText.split("\n")[1]!;
    const bridge = new FakeBridge(service.fetch, firstReceipt.sessionId, sandboxToken);
    await bridge.connect();
    try {
      await bridge.idle();
      const second = await run(["send", "demo", "second prompt", "--json"]);
      expect(second.exitCode).toBe(0);
      const secondReceipt = z.object({ sessionId: z.string(), promptId: z.string() }).parse(JSON.parse(second.stdout));
      expect(secondReceipt.sessionId).toBe(firstReceipt.sessionId);
      expect(secondReceipt.promptId).not.toBe(firstReceipt.promptId);
      await bridge.idle();
      // With no running turn, --steer and --interrupt send a normal prompt.
      const steered = await run(["send", "demo", "third prompt", "--steer", "--json"]);
      expect(steered.exitCode).toBe(0);
      expect(JSON.parse(steered.stdout)).toMatchObject({ sessionId: firstReceipt.sessionId, delivery: "steer", alreadyRunning: false });
      await bridge.idle();
      const interrupting = await run(["send", "demo", "fourth prompt", "--interrupt", "--json"]);
      expect(interrupting.exitCode).toBe(0);
      expect(JSON.parse(interrupting.stdout)).toMatchObject({ sessionId: firstReceipt.sessionId, delivery: "interrupt", interrupted: false, alreadyRunning: false });
      await bridge.idle();
      const readSession = () => service.fetch(new Request(`http://control.test/v1/sessions/${firstReceipt.sessionId}`, { headers: { authorization: `Bearer ${token}` } }));
      expect((await (await readSession()).json() as { config: { approvalMode: string } }).config.approvalMode).toBe("auto");
      const changedMode = await run(["session", "mode", "demo", "ask", "--json"]);
      expect(changedMode.exitCode).toBe(0);
      expect(JSON.parse(changedMode.stdout)).toMatchObject({ sessionId: firstReceipt.sessionId, approvalMode: "ask", status: "pending" });
      await bridge.idle();
      expect((await (await readSession()).json() as { config: { approvalMode: string; approvalStatus: string } }).config)
        .toMatchObject({ approvalMode: "ask", approvalStatus: "applied" });
      const visible = await service.fetch(new Request(`http://control.test/v1/sessions/${firstReceipt.sessionId}`, { headers: { authorization: `Bearer ${token}` } }));
      const snapshot = await visible.json() as { session: unknown; queue: unknown[]; items: { item: { text?: string } }[] };
      expect(SessionSchema.parse(snapshot.session).currentSandboxId).toBe(sandboxId);
      expect(snapshot.queue).toEqual([]);
      expect(snapshot.items.map((entry) => entry.item.text).filter(Boolean)).toEqual([
        "first prompt", "done: first prompt", "second prompt", "done: second prompt",
        "third prompt", "done: third prompt", "fourth prompt", "done: fourth prompt",
      ]);
      const listed = await service.fetch(new Request(`http://control.test/v1/sessions?sandbox=${encodeURIComponent(sandboxId)}`, { headers: { authorization: `Bearer ${token}` } }));
      const sessionList = await listed.json() as { sessions: unknown[] };
      expect(sessionList.sessions.map((session) => SessionSchema.parse(session).mode).filter((mode) => mode === "chat")).toHaveLength(1);
    } finally {
      bridge.disconnect();
    }
  } finally {
    server.stop(true);
  }
}, 60_000);
