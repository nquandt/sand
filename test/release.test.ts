import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { connectControl, readConfig } from "../src/client/config.ts";
import {
  addToPath,
  binDir,
  installSelf,
  loaderPath,
  loaderTarget,
  programPath,
  readPointer,
  rollbackProgram,
  updateProgram,
  type ReleaseSource,
} from "../src/client/release.ts";
import { currentTarget, releaseFile, type ReleaseManifest, type ReleaseTarget } from "../src/contract/release.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { DirReleases } from "../src/control/release.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { VERSION } from "../src/version.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const TARGET: ReleaseTarget = "linux-x64";

let root: string;
let token: string;
let service: ControlPlane;
let old: ControlPlane;

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Write the release folder of one version. The "program" is a text. */
function writeRelease(dir: string, version: string, program: string): ReleaseManifest {
  const manifest: ReleaseManifest = {
    schema: 1,
    version,
    commit: null,
    builtAt: "2026-01-01T00:00:00Z",
    targets: { [TARGET]: { file: releaseFile(TARGET), sha256: sha256(program), size: program.length } },
  };
  mkdirSync(join(dir, version), { recursive: true });
  writeFileSync(join(dir, version, releaseFile(TARGET)), program);
  writeFileSync(join(dir, version, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "sand-release-"));
  writeRelease(join(root, "releases"), VERSION, "program of this version");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256" };
  const verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  token = await new SignJWT({ oid: "aaaaaaaa-0000-0000-0000-000000000001", tid: TENANT, scp: "sand.use", preferred_username: "alice" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
  const options = { store: new SqliteStore(), verifier, allowedUsers: new Set(["aaaaaaaa-0000-0000-0000-000000000001"]), sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [] };
  service = new ControlPlane({ ...options, releases: new DirReleases(join(root, "releases")),
    minClient: "99.0.0",
    setup: { tenantId: TENANT, clientId: CLIENT, cliClientId: "cli-client" },
  });
  old = new ControlPlane({ ...options, store: new SqliteStore() });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function get(target: ControlPlane, path: string, withToken = true) {
  return target.fetch(
    new Request(`http://control.test${path}`, {
      headers: { "x-sand-client": "sand/0.0.1", ...(withToken ? { authorization: `Bearer ${token}` } : {}) },
    }),
  );
}

test("the release paths need a sign-in, and a CLI that is too old can use them", async () => {
  expect((await get(service, "/v1/release", false)).status).toBe(401);
  expect((await get(service, "/v1/me")).status).toBe(426);
  const manifest = await get(service, "/v1/release");
  expect(manifest.status).toBe(200);
  expect(((await manifest.json()) as ReleaseManifest).version).toBe(VERSION);

  const program = await get(service, `/v1/release/${TARGET}`);
  expect(program.status).toBe(200);
  expect(program.headers.get("x-sand-sha256")).toBe(sha256("program of this version"));
  expect(await program.text()).toBe("program of this version");

  expect((await get(service, "/v1/release/darwin-arm64")).status).toBe(404);
  expect((await get(service, "/v1/release/..%2Fx")).status).toBe(404);
  expect((await get(service, `/v1/release/${TARGET}/more`)).status).toBe(404);
  expect((await get(old, "/v1/release")).status).toBe(404);
});

/** A release source that reads the service of the test. */
function source(counter: { downloads: number }): ReleaseSource {
  return {
    async release() {
      return (await get(service, "/v1/release")).json() as Promise<ReleaseManifest>;
    },
    async downloadRelease(target) {
      counter.downloads += 1;
      return get(service, `/v1/release/${target}`);
    },
  };
}

test("an update writes a version folder, checks the program, and changes the pointer", async () => {
  const home = join(root, "home1");
  mkdirSync(home);
  const loader = join(root, "loader-program");
  writeFileSync(loader, "the first program");
  // The computer has an older version.
  expect(installSelf(home, loader, "0.0.9")).toMatchObject({ version: "0.0.9", previous: null, loaderMade: true });
  expect(readFileSync(loaderPath(home), "utf8")).toBe("the first program");
  expect(loaderTarget(home, loaderPath(home), {})).toBe(programPath(home, "0.0.9"));
  expect(loaderTarget(home, loaderPath(home), { SAND_LOADED: "1" })).toBeNull();
  expect(loaderTarget(home, programPath(home, "0.0.9"), {})).toBeNull();

  const counter = { downloads: 0 };
  const check = async () => VERSION;
  const first = await updateProgram({ home, source: source(counter), target: TARGET, execPath: loader, check });
  expect(first).toMatchObject({ version: VERSION, previous: "0.0.9", changed: true, loaderMade: false });
  expect(readFileSync(programPath(home, VERSION), "utf8")).toBe("program of this version");
  expect(readPointer(home)).toEqual({ schema: 1, current: VERSION, previous: "0.0.9" });
  // The loader did not change.
  expect(readFileSync(loaderPath(home), "utf8")).toBe("the first program");

  // A second update downloads nothing.
  const second = await updateProgram({ home, source: source(counter), target: TARGET, execPath: loader, check });
  expect(second.changed).toBe(false);
  expect(counter.downloads).toBe(1);

  expect(rollbackProgram(home)).toEqual({ schema: 1, current: "0.0.9", previous: VERSION });
  expect(loaderTarget(home, loaderPath(home), {})).toBe(programPath(home, "0.0.9"));
  // After a rollback, an update goes to the version of the control plane again, with no download.
  expect((await updateProgram({ home, source: source(counter), target: TARGET, execPath: loader, check })).changed).toBe(true);
  expect(counter.downloads).toBe(1);
  expect(readPointer(home)!.current).toBe(VERSION);
});

test("an update keeps the installed version if the download or the program is not correct", async () => {
  const home = join(root, "home2");
  mkdirSync(home);
  const loader = join(root, "loader-program-2");
  writeFileSync(loader, "the first program");
  installSelf(home, loader, "0.0.9");
  const bad: ReleaseSource = {
    ...source({ downloads: 0 }),
    downloadRelease: async () => new Response("a different program!!!"),
  };
  await expect(updateProgram({ home, source: bad, target: TARGET, execPath: loader, check: async () => VERSION })).rejects.toThrow(/not correct/);
  await expect(
    updateProgram({ home, source: source({ downloads: 0 }), target: TARGET, execPath: loader, check: async () => null }),
  ).rejects.toThrow(/does not start/);
  expect(readPointer(home)).toEqual({ schema: 1, current: "0.0.9", previous: null });
  expect(existsSync(programPath(home, VERSION))).toBe(false);
  await expect(updateProgram({ home, source: source({ downloads: 0 }), target: "darwin-arm64", execPath: loader })).rejects.toThrow(/no program for darwin-arm64/);
  expect(() => rollbackProgram(home)).toThrow(/no version before/);
});

test("an update keeps only the current version and the version before it", async () => {
  const home = join(root, "home3");
  mkdirSync(home);
  const loader = join(root, "loader-program-3");
  writeFileSync(loader, "x");
  installSelf(home, loader, "0.0.7");
  installSelf(home, loader, "0.0.8");
  installSelf(home, loader, "0.0.9");
  expect(existsSync(programPath(home, "0.0.7"))).toBe(false);
  expect(existsSync(programPath(home, "0.0.8"))).toBe(true);
  expect(readPointer(home)).toEqual({ schema: 1, current: "0.0.9", previous: "0.0.8" });
});

test("currentTarget gives the release target of a computer", () => {
  expect(currentTarget("win32", "x64")).toBe("windows-x64");
  expect(currentTarget("darwin", "arm64")).toBe("darwin-arm64");
  expect(currentTarget("linux", "arm64")).toBe("linux-arm64");
  expect(currentTarget("freebsd", "x64")).toBeNull();
});

test("a download ticket gives one program with no sign-in, and the setup path gives the settings of the CLI", async () => {
  const post = (path: string, withToken = true) =>
    service.fetch(new Request(`http://control.test${path}`, { method: "POST", headers: withToken ? { authorization: `Bearer ${token}` } : {} }));
  expect((await post(`/v1/release/${TARGET}/ticket`, false)).status).toBe(401);
  expect((await post("/v1/release/darwin-arm64/ticket")).status).toBe(404);
  const answer = await post(`/v1/release/${TARGET}/ticket`);
  expect(answer.status).toBe(201);
  const { ticket, sha256: sum } = (await answer.json()) as { ticket: string; sha256: string };
  expect(sum).toBe(sha256("program of this version"));

  const program = await get(service, `/v1/release/${TARGET}?ticket=${encodeURIComponent(ticket)}`, false);
  expect(program.status).toBe(200);
  expect(await program.text()).toBe("program of this version");
  // The ticket is for one program only, and a changed ticket is not valid.
  expect((await get(service, `/v1/release?ticket=${encodeURIComponent(ticket)}`, false)).status).toBe(401);
  expect((await get(service, `/v1/release/linux-arm64?ticket=${encodeURIComponent(ticket)}`, false)).status).toBe(401);
  expect((await get(service, `/v1/release/${TARGET}?ticket=x${encodeURIComponent(ticket)}`, false)).status).toBe(401);
  expect((await get(service, `/v1/sandboxes?ticket=${encodeURIComponent(ticket)}`, false)).status).not.toBe(200);

  // The setup path needs no sign-in, and a CLI that is too old can use it.
  const setup = await get(service, "/v1/setup", false);
  expect(await setup.json()).toEqual({ control: { clientId: CLIENT, tenantId: TENANT, scope: "sand.use" }, entra: { clientId: "cli-client", tenantId: TENANT } });
  expect((await get(old, "/v1/setup", false)).status).toBe(404);
});

test("a release download rechecks an old ticket's owner after admission is removed", async () => {
  const store = new SqliteStore();
  const options = {
    store,
    verifier: { verify: async () => ({ id: "alice", tenant: "t", login: "alice" }) },
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    releases: new DirReleases(join(root, "releases")),
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
  try {
    const admitted = new ControlPlane({ ...options, allowedUsers: new Set(["alice"]) });
    const answer = await admitted.fetch(new Request(`http://control.test/v1/release/${TARGET}/ticket`, { method: "POST", headers: { authorization: "Bearer alice" } }));
    expect(answer.status).toBe(201);
    const { ticket } = await answer.json() as { ticket: string };
    const path = `/v1/release/${TARGET}?ticket=${encodeURIComponent(ticket)}`;
    expect((await get(admitted, path, false)).status).toBe(200);
    const denied = new ControlPlane({ ...options, allowedUsers: new Set(["bob"]) });
    const response = await get(denied, path, false);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
    expect((await get(denied, `/v1/release/linux-arm64?ticket=${encodeURIComponent(ticket)}`, false)).status).toBe(401);
  } finally {
    store.close();
  }
});

test("connectControl writes the settings of the control plane and keeps the other settings", async () => {
  const home = join(root, "home-config");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ omp: { defaultModels: ["a/b"] } }));
  const setup = { control: { clientId: "api-id", tenantId: "tenant-id" }, entra: { clientId: "cli-id", tenantId: "tenant-id" } };
  const asked: string[] = [];
  const fetcher = (async (input: URL) => {
    asked.push(String(input));
    return Response.json(setup);
  }) as unknown as typeof fetch;
  const config = await connectControl(home, "https://sand.example.com/some/page", fetcher);
  expect(asked).toEqual(["https://sand.example.com/v1/setup"]);
  expect(config.control).toEqual({ url: "https://sand.example.com", clientId: "api-id", tenantId: "tenant-id" });
  expect(readConfig(home)).toMatchObject({ omp: { defaultModels: ["a/b"] }, entra: { clientId: "cli-id", tenantId: "tenant-id" } });
  await expect(connectControl(home, "http://sand.example.com", fetcher)).rejects.toThrow(/https/);
  await expect(connectControl(home, "sand", fetcher)).rejects.toThrow(/not an address/);
  const none = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  await expect(connectControl(home, "https://sand.example.com", none)).rejects.toThrow(/does not give the settings/);
});

test("addToPath writes one line to the start file of the shell", () => {
  const home = join(root, "home-path");
  const userHome = join(root, "user-path");
  mkdirSync(userHome);
  writeFileSync(join(userHome, ".zshrc"), "alias x=y");
  const options = { platform: "linux" as const, userHome, shell: "/usr/bin/zsh" };
  expect(addToPath(home, options)).toBe(join(userHome, ".zshrc"));
  expect(addToPath(home, options)).toBe(join(userHome, ".zshrc"));
  const text = readFileSync(join(userHome, ".zshrc"), "utf8");
  expect(text).toBe(`alias x=y\n\n# sand\nexport PATH="${binDir(home)}:$PATH"\n`);
  expect(addToPath(home, { ...options, shell: "/bin/bash" })).toBe(join(userHome, ".bashrc"));
  expect(addToPath(home, { ...options, platform: "darwin", shell: "/bin/bash" })).toBe(join(userHome, ".bash_profile"));
  expect(addToPath(home, { ...options, shell: "/usr/bin/fish" })).toBeNull();
});
