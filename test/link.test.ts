import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  AZURE_ENV_PATH,
  CLAUDE_ENV_PATH,
  connectSandbox,
  OMP_MODELS_PATH,
  OUTSIDE_TOKEN,
  TOKEN_PATH,
  type ControlApi,
  type SandboxFiles,
} from "../src/client/gateway.ts";
import type { LoginStatus } from "../src/client/control.ts";
import { HANDOFF_HINT, HANDOFF_PATH, HANDOFF_SKILL, handoffScript, HINT_PATHS, RETIRED_PATHS, SKILLS, skillFiles, withHint } from "../src/client/handoff.ts";
import { copyFailure } from "../src/client/link.ts";
import { type ExecRequest, SandError } from "../src/contract/types.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { OmpProvider } from "../src/control/providers/omp.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

// ---- the module, with a fake sandbox and a fake control plane

class FakeFiles implements SandboxFiles {
  files = new Map<string, { text: string; mode?: number }>();
  async putFile(_name: string, path: string, data: Uint8Array, mode?: number) {
    this.files.set(path, { text: new TextDecoder().decode(data), mode });
  }
  async getFile(_name: string, path: string) {
    const file = this.files.get(path);
    if (!file) throw new SandError("not_found", `no file "${path}"`);
    return new TextEncoder().encode(file.text);
  }
}

class FakeControl implements ControlApi {
  tokens = 0;
  /** The options of each token request. */
  requests: ({ fresh?: boolean } | undefined)[] = [];
  statuses: LoginStatus[] = [];
  identity: string | null = null;
  outside = false;
  constructor(readonly url = "https://control.test") {}
  async logins() {
    return this.statuses;
  }
  async sandboxToken(sandboxId: string, options?: { fresh?: boolean }) {
    this.requests.push(options);
    ++this.tokens;
    return this.outside ? OUTSIDE_TOKEN : `sbt_${sandboxId}_${this.tokens}`;
  }
  async sandboxAccess() {
    return { identity: this.identity, credentialsOutside: this.outside };
  }
  async revokeSandbox() {
    return 1;
  }
}

const status = (provider: string, value: LoginStatus["status"]): LoginStatus => ({
  provider,
  status: value,
  updatedAt: null,
  lastError: null,
});
const sandbox = { id: "sb1", name: "demo" };

test("a sandbox gets one token, and the settings follow the logins", async () => {
  const files = new FakeFiles();
  const control = new FakeControl();
  control.statuses = [status("github-copilot", "ok"), status("anthropic", "needs_login")];

  const first = await connectSandbox(files, control, sandbox);
  expect(first).toEqual({ providers: ["github-copilot"], gitHosts: [], identity: null, credentialsOutside: false, newToken: true, mcp: { base: null, relays: [], platform: [], catalog: {} } });
  expect(files.files.get(TOKEN_PATH)).toEqual({ text: "https://control.test\nsbt_sb1_1\n", mode: 0o600 });
  const models = files.files.get(OMP_MODELS_PATH)!;
  expect(models.mode).toBe(0o600);
  expect(models.text).toContain(
    '  github-copilot:\n    baseUrl: "https://control.test/gateway"\n    apiKey: "sbt_sb1_1"\n    transport: pi-native\n',
  );
  expect(models.text).not.toContain("anthropic");
  const claude = files.files.get(CLAUDE_ENV_PATH)!;
  expect(claude.mode).toBe(0o600);
  expect(claude.text).toContain("export ANTHROPIC_BASE_URL='https://control.test/gateway'\n");
  expect(claude.text).toContain("export ANTHROPIC_AUTH_TOKEN='sbt_sb1_1'\n");

  // The engineer logs in to a second provider. The token stays.
  control.statuses = [status("github-copilot", "ok"), status("anthropic", "ok")];
  const second = await connectSandbox(files, control, sandbox);
  expect(second).toEqual({ providers: ["github-copilot", "anthropic"], gitHosts: [], identity: null, credentialsOutside: false, newToken: false, mcp: { base: null, relays: [], platform: [], catalog: {} } });
  expect(control.tokens).toBe(1);
  expect(files.files.get(OMP_MODELS_PATH)!.text).toContain("  anthropic:\n");
});

test("a sandbox with the credentials outside holds only the placeholder, and a move changes the kind of token", async () => {
  const files = new FakeFiles();
  const control = new FakeControl();
  control.statuses = [status("github-copilot", "ok")];
  // A sandbox on Docker has a real token. Then it moves to the cloud.
  await connectSandbox(files, control, sandbox);
  control.outside = true;
  control.identity = "agent-demo-dev";
  const link = await connectSandbox(files, control, sandbox);
  expect(link).toEqual({ providers: ["github-copilot"], gitHosts: [], identity: "agent-demo-dev", credentialsOutside: true, newToken: true, mcp: { base: "https://control.test", relays: [], platform: [], catalog: {} } });
  for (const file of files.files.values()) expect(file.text).not.toContain("sbt_");
  expect(files.files.get(TOKEN_PATH)!.text).toBe(`https://control.test\n${OUTSIDE_TOKEN}\n`);
  expect(files.files.get(AZURE_ENV_PATH)!.text).toContain(`export IDENTITY_HEADER='${OUTSIDE_TOKEN}'\n`);
  // Each call asks the control plane: thus it can set the rules of a new placement.
  expect((await connectSandbox(files, control, sandbox)).newToken).toBe(true);
  expect(control.tokens).toBe(3);
  // A fresh token: only for a sandbox with the credentials outside.
  await connectSandbox(files, control, sandbox, { fresh: true });
  expect(control.requests.slice(-2)).toEqual([undefined, { fresh: true }]);

  // A move back to Docker: the placeholder has no value there.
  control.outside = false;
  expect((await connectSandbox(files, control, sandbox, { fresh: true })).newToken).toBe(true);
  expect(control.requests.at(-1)).toBeUndefined();
  expect(files.files.get(TOKEN_PATH)!.text).toBe("https://control.test\nsbt_sb1_5\n");
  // A sandbox that holds its token keeps it, also with fresh.
  expect((await connectSandbox(files, control, sandbox, { fresh: true })).newToken).toBe(false);
});

test("a control plane that gives the wrong kind of token is refused", async () => {
  const control = new FakeControl();
  control.sandboxAccess = async () => ({ identity: null, credentialsOutside: true });
  await expect(connectSandbox(new FakeFiles(), control, sandbox)).rejects.toThrow("credentials outside");
});

test("a token of a different control plane is replaced", async () => {
  const files = new FakeFiles();
  await connectSandbox(files, new FakeControl("https://old.test"), sandbox);
  const control = new FakeControl("https://new.test");
  expect((await connectSandbox(files, control, sandbox)).newToken).toBe(true);
  expect(files.files.get(TOKEN_PATH)!.text).toBe("https://new.test\nsbt_sb1_1\n");
});

test("with no login, OMP gets an empty provider list", async () => {
  const files = new FakeFiles();
  expect((await connectSandbox(files, new FakeControl(), sandbox)).providers).toEqual([]);
  expect(files.files.get(OMP_MODELS_PATH)!.text).toContain("providers: {}\n");
});

test("a sandbox with an agent identity gets the variables of a managed identity endpoint", async () => {
  const files = new FakeFiles();
  const control = new FakeControl();
  expect((await connectSandbox(files, control, sandbox)).identity).toBeNull();
  expect(files.files.get(AZURE_ENV_PATH)!.text).toContain("unset SAND_IDENTITY IDENTITY_ENDPOINT IDENTITY_HEADER\n");

  control.identity = "agent-demo-dev";
  expect((await connectSandbox(files, control, sandbox)).identity).toBe("agent-demo-dev");
  const azure = files.files.get(AZURE_ENV_PATH)!;
  expect(azure.mode).toBe(0o600);
  expect(azure.text).toContain("export SAND_IDENTITY='agent-demo-dev'\n");
  expect(azure.text).toContain("export IDENTITY_ENDPOINT='https://control.test/identity/token'\n");
  expect(azure.text).toContain("export IDENTITY_HEADER='sbt_sb1_1'\n");

  // The engineer removes the identity. The file removes the variables.
  control.identity = null;
  await connectSandbox(files, control, sandbox);
  expect(files.files.get(AZURE_ENV_PATH)!.text).not.toContain("IDENTITY_HEADER=");
});

// ---- the CLI, with the fake backend and a real control plane on this computer

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const AGENT = "44444444-4444-4444-4444-444444444444";
const home = mkdtempSync(join(tmpdir(), "sand-link-"));
const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
let server: ReturnType<typeof Bun.serve>;
let entra: string;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256" };
  const service = new ControlPlane({
    store: new SqliteStore(),
    allowedUsers: new Set(["aaaaaaaa-0000-0000-0000-000000000001"]),
    verifier: new EntraVerifier(
      { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
      createLocalJWKSet({ keys: [jwk] }),
    ),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [new OmpProvider("omp-fake", async (_name, login) => login)],
    agents: {
      tenantId: TENANT,
      settings: {
        blueprints: { dev: "33333333-3333-3333-3333-333333333333" },
        identities: [
          { name: "agent-demo-dev", blueprint: "dev", clientId: AGENT, users: ["*"], local: true },
          { name: "agent-demo-prod", blueprint: "dev", clientId: "55555555-5555-5555-5555-555555555555", users: ["*"], local: false },
        ],
      },
      tokens: { token: async (identity, resource) => ({ accessToken: `at ${identity.name} ${resource}`, expiresOn: 2_000_000_000 }) },
    },
  });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: service.fetch });
  entra = await new SignJWT({
    oid: "aaaaaaaa-0000-0000-0000-000000000001",
    tid: TENANT,
    scp: "sand.use",
    preferred_username: "alice@example.test",
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ control: { url: `http://127.0.0.1:${server.port}`, clientId: CLIENT, tenantId: TENANT } }),
  );
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function sand(...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: {
      ...process.env,
      SAND_HOME: home,
      SAND_BACKEND: "fake",
      SAND_CONTROL_TOKEN: entra,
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

const api = (path: string, token: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });

/** A file in a sandbox of the fake backend. */
function sandboxFile(path: string): string {
  const state = readFileSync(join(home, "fake-backend.json"), "utf8");
  const match = new RegExp(`${JSON.stringify(path).replaceAll("/", "\\/")}:\\s*\\{\\s*"data":\\s*"([^"]*)"`).exec(state);
  if (!match) throw new Error(`the fake backend has no file ${path}`);
  return Buffer.from(match[1]!, "base64").toString("utf8");
}

test("sand new gives the sandbox a token, and sand delete revokes it", async () => {
  const status = await sand("login");
  expect(status.stdout).toContain("Signed in as:  alice@example.test");
  expect(status.stdout).toContain("omp-fake: none");
  expect(status.stdout).toContain("No login is good");

  const login = { refresh: "r", access: "a", expires: Date.now() + 60 * 60 * 1000 };
  expect((await api("/v1/logins/omp-fake", entra, { method: "PUT", body: JSON.stringify({ login }) })).status).toBe(200);
  expect((await sand("control", "status")).stdout).toContain("omp-fake: ok");

  const created = await sand("new", "linked", "--harness", "omp");
  // The control plane of this test has no session store: the chat of the sandbox does not start. That is only a warning.
  expect(created.stderr).toMatch(/^(sand: warning: the chat of the sandbox did not start[^\n]*the session store is not ready\n)?$/);
  expect(created.exitCode).toBe(0);
  const [url, token] = sandboxFile(TOKEN_PATH).split("\n");
  expect(url).toBe(`http://127.0.0.1:${server.port}`);
  expect(token).toStartWith("sbt_");
  expect(sandboxFile(OMP_MODELS_PATH)).toContain(`  omp-fake:\n    baseUrl: "${url}/gateway"\n    apiKey: "${token}"`);

  // The token is the identity of the sandbox, and it belongs to the engineer.
  const me = await api("/v1/me", token!);
  expect(me.status).toBe(200);
  expect(JSON.stringify(await me.json())).toContain("alice@example.test");

  const deleted = await sand("delete", "linked");
  expect(deleted.stderr).toBe("");
  expect(deleted.exitCode).toBe(0);
  expect((await api("/v1/me", token!)).status).toBe(401);

  expect((await sand("logout", "omp-fake")).exitCode).toBe(0);
  expect((await sand("login")).stdout).toContain("omp-fake: none");
}, 60_000);


test("with no control plane in the configuration, a sandbox works and gets no token", async () => {
  const bare = mkdtempSync(join(tmpdir(), "sand-bare-"));
  try {
    const run = (...args: string[]) =>
      Bun.spawn([process.execPath, mainPath, ...args], {
        env: { ...process.env, SAND_HOME: bare, SAND_BACKEND: "fake" },
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(await run("new", "alone", "--harness", "omp").exited).toBe(0);
    expect(readFileSync(join(bare, "fake-backend.json"), "utf8")).not.toContain(".sand/token");
    const login = run("login");
    expect(await login.exited).toBe(1);
    expect(await new Response(login.stderr).text()).toContain("no control plane");
    expect(await run("delete", "alone").exited).toBe(0);
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
}, 60_000);

test("connectSandbox writes the hand-off command, the skill, and one hint; the rest of an instruction file stays", async () => {
  const files = new FakeFiles();
  const control = new FakeControl();
  control.statuses = [status("github-copilot", "ok")];
  files.files.set(HINT_PATHS[0]!, { text: "# My notes\nkeep this", mode: 0o644 });
  await connectSandbox(files, control, sandbox);
  await connectSandbox(files, control, sandbox);
  const script = files.files.get(HANDOFF_PATH)!;
  expect(script.mode).toBe(0o755);
  expect(script.text).toStartWith("#!/bin/sh\n");
  expect(script.text).toContain("\nname='demo'\n");
  for (const dir of ["/state/home/.claude/skills", "/state/home/.omp/agent/skills"]) {
    expect(files.files.get(`${dir}/sand-handoff/SKILL.md`)!.text).toContain("name: sand-handoff\n");
    expect(files.files.get(`${dir}/sand-tools/SKILL.md`)!.text).toContain("name: sand-tools\n");
  }
  expect(files.files.get(HINT_PATHS[1]!)!.text).toContain("The skill `sand-tools` has the procedure.");
  const claude = files.files.get(HINT_PATHS[0]!)!.text;
  expect(claude).toStartWith("# My notes\nkeep this\n\n<!-- sand:begin -->");
  expect(claude.split("<!-- sand:begin -->")).toHaveLength(2);
  expect(files.files.get(HINT_PATHS[1]!)!.text).toBe(HANDOFF_HINT);
  // An old hint changes in place.
  expect(withHint("a\n<!-- sand:begin -->\nold\n<!-- sand:end -->\nb\n")).toBe(`a\n${HANDOFF_HINT}b\n`);
  expect(handoffScript("it's")).toContain("\nname='it'\\''s'\n");
});

test("the hint and the skills send GitHub work to the MCP gateway, and never name sand-github", () => {
  expect(Object.keys(SKILLS).sort()).toEqual(["sand-handoff", "sand-tools"]);
  for (const file of skillFiles()) expect(file.path).not.toContain("sand-github");
  for (const text of [HANDOFF_HINT, ...Object.values(SKILLS)]) {
    expect(text).not.toContain("sand-github");
    expect(text).not.toContain("/github/v1");
  }
  expect(HANDOFF_HINT).toContain("`github__*`");
  expect(HANDOFF_HINT).toContain("`tool_search`");
  expect(HANDOFF_HINT).toContain("Never run `gh auth login`, and never look for a token.");
  expect(HANDOFF_HINT).toContain("If a tool call is refused, give the message to the user.");
  expect(HANDOFF_HINT).toContain("Do not push to `main`");
  expect(HANDOFF_SKILL).toContain("`github__*`");
});

test("connectSandbox removes the old sand-github command and skills; with no exec it does nothing", async () => {
  expect(RETIRED_PATHS).toEqual([
    "/state/home/.local/bin/sand-github",
    "/state/home/.claude/skills/sand-github",
    "/state/home/.omp/agent/skills/sand-github",
  ]);
  const control = new FakeControl();
  control.statuses = [status("github-copilot", "ok")];
  const runs: ExecRequest[] = [];
  const files = Object.assign(new FakeFiles(), {
    async exec(_name: string, request: ExecRequest) {
      runs.push(request);
      return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });
  await connectSandbox(files, control, sandbox);
  expect(runs.map((run) => run.argv)).toEqual([["rm", "-rf", "--", ...RETIRED_PATHS]]);
  for (const path of files.files.keys()) expect(path).not.toContain("sand-github");
  // A failed removal does not stop the connect.
  const failing = Object.assign(new FakeFiles(), {
    async exec(): Promise<never> {
      throw new SandError("backend", "no exec");
    },
  });
  await connectSandbox(failing, control, sandbox);
  expect(failing.files.has(HANDOFF_PATH)).toBe(true);
  // A SandboxFiles with no exec: the connect writes the files and removes nothing.
  const plain = new FakeFiles();
  await connectSandbox(plain, control, sandbox);
  expect(plain.files.has(HANDOFF_PATH)).toBe(true);
});

test("a local sand-link with no copy gives a clear message", () => {
  const old = copyFailure("unknown command: get", "C:/sand/sand-link.exe");
  expect(old.code).toBe("backend");
  expect(old.message).toContain("(C:/sand/sand-link.exe) is older than 0.7.0");
  expect(old.message).toContain("cargo build --release");
  expect(copyFailure("the image is too old", "x").code).toBe("unsupported");
  expect(copyFailure("no route", "x").message).toBe("the copy failed: no route");
});
