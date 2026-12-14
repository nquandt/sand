import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { Catalog } from "../src/engine/catalog.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { Prompt as PromptSchema, Session as SessionSchema } from "../src/contract/session.ts";
import { rememberSessionPrompt } from "../src/client/session-prompt.ts";
import { VERSION } from "../src/version.ts";
import { main } from "../src/cli/main.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const home = mkdtempSync(join(tmpdir(), "sand-cli-"));
const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function sand(...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: {
      ...process.env,
      SAND_HOME: home,
      SAND_BACKEND: "fake",
      SAND_AZURE_SUBSCRIPTION: "",
      SAND_AZURE_RESOURCE_GROUP: "",
      SAND_AZURE_GROUP: "",
      SAND_AZURE_REGION: "",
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
}

test("the CLI keeps a sandbox between processes", async () => {
  expect((await sand("new", "demo", "--env", "GREETING=hello")).exitCode).toBe(0);

  const list = await sand("list", "--json");
  expect(JSON.parse(list.stdout)).toMatchObject([{ name: "demo", state: "running" }]);

  const echo = await sand("exec", "demo", "--", "echo", "--json", "is", "not", "an", "option");
  expect(echo.stdout).toBe("--json is not an option\n");

  expect((await sand("exec", "demo", "--", "printenv", "GREETING")).stdout).toBe("hello\n");
  expect((await sand("exec", "demo", "--", "sh", "-c", "exit 7")).exitCode).toBe(7);

  expect((await sand("stop", "demo")).stdout).toContain("stopped");
  const stopped = await sand("exec", "demo", "--", "true");
  expect(stopped.exitCode).toBe(1);
  expect(stopped.stderr).toContain("bad_state");

  expect((await sand("start", "demo")).exitCode).toBe(0);
  expect((await sand("delete", "demo")).exitCode).toBe(0);
  expect((await sand("list")).stdout).toBe("No sandboxes.\n");
}, 60_000);

test("names are not unique: the newest wins, a note names the others, delete wants the ID, --fresh, labels and list filters", async () => {
  const first = JSON.parse((await sand("new", "dup", "--label", "team=core", "--json")).stdout);
  expect(first.spec.labels).toEqual({ team: "core" });
  const second = JSON.parse((await sand("new", "dup", "--json")).stdout);
  expect(second.id).not.toBe(first.id);
  const short = (id: string) => id.replace(/^sbx_/, "").slice(0, 8);

  // A name selects the newest sandbox, with a note on stderr; an ID start selects any sandbox, with no note.
  const shown = await sand("show", "dup");
  expect(JSON.parse(shown.stdout).id).toBe(second.id);
  expect(shown.stderr).toContain(`2 sandboxes have the name "dup"`);
  expect(shown.stderr).toContain(short(first.id));
  const byId = await sand("show", short(first.id));
  expect(JSON.parse(byId.stdout).id).toBe(first.id);
  expect(byId.stderr).toBe("");

  // Labels: set, remove, show; a "sand." key is refused.
  expect((await sand("label", short(first.id), "env=dev", "team-")).stdout).toBe("env=dev\n");
  expect((await sand("label", short(first.id), "sand.owner=x")).exitCode).toBe(2);
  expect((await sand("new", "bad", "--label", "sand.x=1")).exitCode).toBe(2);

  // The list filters: --name and --label (all must match).
  const listed = async (...args: string[]) => (JSON.parse((await sand("list", "--json", ...args)).stdout) as { id: string }[]).map((r) => r.id).sort();
  expect(await listed("--name", "dup")).toEqual([first.id, second.id].sort());
  expect(await listed("--label", "env=dev")).toEqual([first.id]);
  expect(await listed("--label", "env=dev", "--name", "other")).toEqual([]);
  expect((await sand("list")).stdout).toContain("env=dev");

  // --fresh: a new sandbox like the newest one with the name; the old one stays.
  expect((await sand("label", "dup", "size=big")).exitCode).toBe(0);
  const fresh = await sand("new", "dup", "--fresh", "--json");
  expect(fresh.exitCode).toBe(0);
  const made = JSON.parse(fresh.stdout);
  expect(made.name).toBe("dup");
  expect(made.spec.labels).toEqual({ size: "big" });
  expect(await listed("--name", "dup")).toHaveLength(3);
  expect((await sand("new", "nothing", "--fresh")).exitCode).toBe(1);

  // --egress (spec.egress, as the web sends it): --fresh keeps the egress; an --egress option wins over it.
  const denied = JSON.parse((await sand("new", "eg", "--egress", "deny", "--json")).stdout);
  expect(denied.spec.egress).toEqual({ mode: "deny", allowHosts: [] });
  expect(JSON.parse((await sand("new", "eg", "--fresh", "--json")).stdout).spec.egress).toEqual({ mode: "deny", allowHosts: [] });
  const listedHosts = JSON.parse((await sand("new", "eg", "--fresh", "--egress", "allow-list", "--allow-host", "example.com", "--json")).stdout);
  expect(listedHosts.spec.egress).toEqual({ mode: "allow-list", allowHosts: ["example.com"] });
  expect((await sand("new", "eg2", "--egress", "closed")).exitCode).toBe(2);
  expect((await sand("new", "eg2", "--allow-host", "example.com")).exitCode).toBe(2);

  // A delete refuses a name that more than one sandbox has, and deletes one sandbox by its ID.
  const refused = await sand("delete", "dup");
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("give the ID");
  expect(await listed("--name", "dup")).toHaveLength(3);
  for (const id of [first.id, second.id, made.id]) expect((await sand("delete", id)).exitCode).toBe(0);
  expect(await listed("--name", "dup")).toEqual([]);
}, 60_000);

/**
 * The CLI in this process (main of src/cli/main.ts), with the environment of `sand` above: no new Bun process for each
 * command. A test with many processes did not end in 5 s on a busy computer. The tests above run the real program.
 */
async function sandInProcess(...args: string[]) {
  const env = { SAND_HOME: home, SAND_BACKEND: "fake", SAND_AZURE_SUBSCRIPTION: "", SAND_AZURE_RESOURCE_GROUP: "", SAND_AZURE_GROUP: "", SAND_AZURE_REGION: "" };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const stderr: string[] = [];
  const errorSpy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => void stderr.push(parts.join(" ")));
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  try {
    return { exitCode: await main(args), stderr: stderr.join("\n") };
  } finally {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("the CLI reports errors with exit codes", async () => {
  expect((await sandInProcess("show", "missing")).exitCode).toBe(1);
  expect((await sandInProcess("new", "Bad Name")).exitCode).toBe(2);
  expect((await sandInProcess("nonsense")).exitCode).toBe(2);
  const badOption = await sandInProcess("list", "--no-such-option");
  expect(badOption.exitCode).toBe(2);
  expect(badOption.stderr).toStartWith("sand: invalid:");
  const azure = await sandInProcess("new", "demo2", "--backend", "azure");
  // The test home has no azure settings, thus the backend makes no Azure call.
  expect(azure.exitCode).toBe(2);
  expect(azure.stderr).toContain("the azure backend has no value for");
});

test("sand wait uses the latest saved control-plane prompt", async () => {
  const cliHome = mkdtempSync(join(tmpdir(), "sand-cli-session-"));
  let server: { port: number | undefined; stop(closeActiveConnections?: boolean): void } | undefined;
  try {
    const runCli = async (args: string[], token?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, SAND_HOME: cliHome, SAND_BACKEND: "fake" };
      delete env.SAND_CONTROL_TOKEN;
      if (token) env.SAND_CONTROL_TOKEN = token;
      const child = Bun.spawn([process.execPath, mainPath, ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };

    expect((await runCli(["new", "demo", "--backend", "fake"])).exitCode).toBe(0);
    const catalog = new Catalog(join(cliHome, "catalog.db"));
    const sandboxId = catalog.getByName("demo")!.id;
    catalog.close();

    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const verifier = new EntraVerifier(
      { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
      createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "cli-test", alg: "RS256" }] }),
    );
    const service = new ControlPlane({
      store: new SqliteStore(),
      sessions: await sqliteSessionStore(),
      allowedUsers: new Set([ALICE]),
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    const token = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
      .setProtectedHeader({ alg: "RS256", kid: "cli-test" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime("5m")
      .sign(privateKey);

    const runningServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => service.fetch(request) });
    server = runningServer;
    if (runningServer.port === undefined) throw new Error("the local control server did not bind a port");
    const controlUrl = `http://127.0.0.1:${runningServer.port}`;
    const call = async (method: string, path: string, body?: unknown) => service.fetch(new Request(`${controlUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "fake" });
    const madeBody = z.object({ session: SessionSchema }).parse(await made.json());
    const sessionId = madeBody.session.id;
    const sent = await call("POST", `/v1/sessions/${sessionId}/prompts`, { clientRequestId: "cli-wait-prompt-1", content: "still queued" });
    const sentBody = z.object({ prompt: PromptSchema }).parse(await sent.json());
    const promptId = sentBody.prompt.id;

    writeFileSync(join(cliHome, "config.json"), JSON.stringify({ control: { url: controlUrl, clientId: CLIENT } }));
    rememberSessionPrompt(cliHome, { sandboxId, sessionId, promptId });
    const waiting = await runCli(["wait", "demo", "--timeout", "0", "--json"], token);
    expect(waiting.exitCode).toBe(124);
    expect(JSON.parse(waiting.stdout)).toMatchObject({ sessionId, promptId, status: "running", promptStatus: "queued" });
  } finally {
    server?.stop(true);
    rmSync(cliHome, { recursive: true, force: true });
  }
}, 60_000);

test("without a control plane, sand send keeps the in-sandbox turn path", async () => {
  expect((await sand("new", "legacy", "--harness", "omp")).exitCode).toBe(0);
  const sent = await sand("send", "legacy", "prompt");
  expect(sent.exitCode).toBe(1);
  expect(sent.stderr).toContain("turn command failed in the sandbox");
});

test("sand --version and -v print the version", async () => {
  for (const flag of ["--version", "-v"]) {
    const result = await sand(flag);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith(`sand ${VERSION}`);
  }
});
