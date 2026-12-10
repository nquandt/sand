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

test("sand new with a chat harness makes the chat session at once (no terminal row)", async () => {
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

  await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => service.fetch(request) });
  try {
    writeFileSync(join(cliHome, "config.json"), JSON.stringify({ control: { url: `http://127.0.0.1:${server.port}`, clientId: CLIENT } }));
    const made = await run(["new", "demo", "--backend", "fake", "--harness", "omp"]);
    expect(made.exitCode).toBe(0);
    // The fake backend has no sand-bridge-start: the session exists, but its bridge does not start.
    expect(made.stderr).toContain("the chat of the sandbox did not start");
    const catalog = new Catalog(join(cliHome, "catalog.db"));
    const sandboxId = catalog.getByName("demo")!.id;
    catalog.close();
    const listed = await service.fetch(new Request(`http://control.test/v1/sessions?sandbox=${encodeURIComponent(sandboxId)}`, { headers: { authorization: `Bearer ${token}` } }));
    const modes = ((await listed.json()) as { sessions: unknown[] }).sessions.map((session) => SessionSchema.parse(session).mode);
    expect(modes.filter((mode) => mode === "chat")).toHaveLength(1);

    // A sandbox with no harness gets no chat session.
    const plain = await run(["new", "plain", "--backend", "fake"]);
    expect(plain.exitCode).toBe(0);
    expect(plain.stderr).not.toContain("the chat of the sandbox");
  } finally {
    server.stop(true);
  }
});
